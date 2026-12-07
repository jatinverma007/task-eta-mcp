import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { AmbiguousTaskError, stepKind, type TaskStore } from "./store.js";

export const NAME = "task-eta";
export { VERSION } from "./version.js";
import { VERSION } from "./version.js";
const WIDGET_URI = "ui://task-eta/progress-v1.html";
/** Where the full task snapshot goes in tool results (for the in-chat card, not the model). */
export const SNAPSHOT_META = "task-eta/snapshot";

// Kept short on purpose: instructions and tool descriptions are sent with every request.
export const INSTRUCTIONS = `task-eta shows the user an ETA for multi-step work (3+ steps).
1. start_task with a title, planned steps and project (repo name). Size steps: small, medium (default), large (builds, test runs).
2. After each step, complete_step with the task_id. Always pass task_id.
3. Plan changed? add_steps, or complete_step with skipped=true, on the same task. Don't start a second task for the same work.
Launching subagents? complete_step with start=[their step numbers], then complete each as it returns.
4. When done, finish_task (outcome "cancelled" if stopped early).
Lost the task_id? get_progress with no id lists running tasks.`;

export interface ServerOptions {
  store: TaskStore;
  /** Base URL of the live dashboard, e.g. http://127.0.0.1:4545. Omit when there is none. */
  dashboardUrl?: () => string | undefined;
}

let widgetHtml: string | undefined;
function widget(): string {
  widgetHtml ??= readFileSync(new URL("./widget.html", import.meta.url), "utf8");
  return widgetHtml;
}

export function createServer({ store, dashboardUrl }: ServerOptions): McpServer {
  const server = new McpServer({ name: NAME, version: VERSION }, { instructions: INSTRUCTIONS });

  const taskId = z.string().optional().describe("From start_task.");
  const plannedStep = z.union([
    z.string().min(1),
    z.object({ title: z.string().min(1), size: z.enum(["small", "medium", "large"]).optional() }),
  ]);
  const stepList = z
    .array(plannedStep)
    .min(1)
    .max(100);

  const ui = { ui: { resourceUri: WIDGET_URI }, "openai/outputTemplate": WIDGET_URI };
  const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  // The model gets one short line. The full snapshot goes in _meta, which apps pass to
  // their UI (the in-chat card) but not to the model, so it costs no tokens.
  const reply = (task: ReturnType<TaskStore["get"]>, extra?: string) => {
    const snap = store.view(task);
    const parts = [snap.statusLine.replace(/^⏱ /, "")];
    if (snap.status === "running" && snap.parallel) parts.push(`${snap.parallel} steps running at once`);
    else if (snap.status === "running" && snap.currentStep) {
      parts.push(`next: ${snap.currentStep}`);
      // Builds and test runs are where estimates go wrong; measured live, they don't.
      if (store.local && !snap.commands.length && stepKind(snap.currentStep) !== "work")
        parts.push(`tip: prefix its long shell command with "npx -y task-eta-mcp run --task ${snap.id} --" for a live estimate`);
    }
    if (extra) parts.unshift(extra);
    return { content: [{ type: "text" as const, text: parts.join(" · ") }], _meta: { [SNAPSHOT_META]: snap } };
  };

  const fail = (err: unknown) => ({
    isError: true,
    content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
  });

  registerAppResource(server, "Task progress", WIDGET_URI, { description: "Live countdown for a task" }, async () => ({
    contents: [{ uri: WIDGET_URI, mimeType: RESOURCE_MIME_TYPE, text: widget() }],
  }));

  registerAppTool(
    server,
    "start_task",
    {
      title: "Start a task timer",
      description: "Start the ETA clock for multi-step work. Returns task_id.",
      inputSchema: z.object({
        title: z.string().min(1),
        steps: stepList.describe("In order. String or {title, size}."),
        estimated_minutes: z.number().positive().max(24 * 60).optional().describe("Optional rough total."),
        project: z.string().max(80).optional().describe("Repo or app name."),
      }),
      annotations: writes,
      _meta: ui,
    },
    async ({ title, steps, estimated_minutes, project }) => {
      try {
        const { task, reused } = store.create(title, steps, estimated_minutes, server.server.getClientVersion()?.name, undefined, project);
        const base = dashboardUrl?.();
        const lead = `${reused ? "already started, continuing · " : ""}task_id: ${task.id}${base ? ` · live: ${base}/t/${task.id}` : ""}`;
        return reply(task, lead);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "complete_step",
    {
      title: "Mark a step finished",
      description: "Mark the next step (or a given step) done.",
      inputSchema: z.object({
        task_id: taskId,
        step: z.number().int().positive().optional().describe("1-based; default next."),
        note: z.string().optional(),
        skipped: z.boolean().optional(),
        start: z.array(z.number().int().min(1)).max(100).optional().describe("Steps starting now (subagents)"),
      }),
      annotations: writes,
    },
    async ({ task_id, step, note, skipped, start }) => {
      try {
        // Check the steps to start first, so a bad number changes nothing.
        if (start?.length) store.checkStartable(task_id, start);
        const task = store.completeStep(task_id, { step, note, skip: skipped });
        return reply(start?.length ? store.startSteps(task.id, start) : task);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "add_steps",
    {
      title: "Add steps to a task",
      description: "Append steps when the plan grows.",
      inputSchema: z.object({ task_id: taskId, steps: stepList }),
      annotations: writes,
    },
    async ({ task_id, steps }) => {
      try {
        return reply(store.addSteps(task_id, steps));
      } catch (e) {
        return fail(e);
      }
    },
  );

  registerAppTool(
    server,
    "get_progress",
    {
      title: "Show task progress",
      description: "Elapsed, steps done and time left. No id: lists running tasks.",
      inputSchema: z.object({ task_id: taskId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: ui,
    },
    async ({ task_id }) => {
      try {
        const task = store.get(task_id);
        return reply(task, task.title);
      } catch (e) {
        if (e instanceof AmbiguousTaskError) {
          const lines = e.candidates.map((t) => `${t.id}: ${t.title} (${store.view(t).statusLine.replace(/^⏱ /, "")})`);
          return { content: [{ type: "text" as const, text: `Running:\n${lines.join("\n")}` }] };
        }
        return fail(e);
      }
    },
  );

  server.registerTool(
    "finish_task",
    {
      title: "Finish a task",
      description: "Stop the clock when the work is done or abandoned.",
      inputSchema: z.object({ task_id: taskId, outcome: z.enum(["done", "cancelled"]).default("done") }),
      annotations: writes,
    },
    async ({ task_id, outcome }) => {
      try {
        return reply(store.finish(task_id, outcome ?? "done"));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
