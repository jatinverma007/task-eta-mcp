import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { AmbiguousTaskError, snapshot, type TaskStore } from "./store.js";

export const NAME = "task-eta";
export const VERSION = "1.2.3";
const WIDGET_URI = "ui://task-eta/progress-v1.html";

export const INSTRUCTIONS = `Task ETA shows the user how long your current piece of work will take.
Use it for any task with 3 or more steps or that will take more than about a minute.
Always pass the task_id from start_task to every later call: one server may be shared by several chats, and calls without an id are refused when more than one task is running.
1. Before starting, call start_task with a short title and your planned steps, in order. Give each step a size: "small" (quick look or edit), "medium" (typical step) or "large" (builds, full test runs, big changes). Add estimated_minutes if you have a rough idea of the total.
2. Each time you finish a step, call complete_step (no arguments needed for the next step in order).
3. One task per piece of work. If your plan changes, call add_steps or skip steps (complete_step with skipped=true) on the same task. Never start a second task for the same work; if you really must start over, call finish_task with outcome "cancelled" on the old one first. If you pick up work that's already being tracked (for example after a model switch), call get_progress with no task_id to list running tasks and continue with that id. If a planned step turns out to be unnecessary, call complete_step with skipped=true.
4. When everything is finished, call finish_task (outcome "cancelled" if you stopped early).
After each call, show the returned status line to the user unchanged. Honest sizes make the estimate accurate: a large step counts as 4 small ones.`;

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

  const taskId = z
    .string()
    .optional()
    .describe("The task_id returned by start_task. Always pass it; it can only be left out when exactly one task is running.");
  const plannedStep = z.union([
    z.string().min(1),
    z.object({
      title: z.string().min(1).describe("Short phrase for the step."),
      size: z.enum(["small", "medium", "large"]).optional().describe("Relative effort: small ≈ quick look or edit, medium ≈ typical step, large ≈ build, test run, big change. A large step counts as 4 small ones."),
    }),
  ]);
  const stepList = z
    .array(plannedStep)
    .min(1)
    .max(100);

  const ui = { ui: { resourceUri: WIDGET_URI }, "openai/outputTemplate": WIDGET_URI };
  const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  const reply = (task: ReturnType<TaskStore["get"]>, extra?: string) => {
    const snap = snapshot(task);
    const lines = [`${snap.title} — ${snap.statusLine}`];
    if (snap.status === "running" && snap.currentStep) lines.push(`Now: ${snap.currentStep}`);
    if (extra) lines.push(extra);
    return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: snap as unknown as Record<string, unknown> };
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
      description:
        "Call before starting multi-step work. Records the planned steps and starts the clock so the user can see elapsed time, steps done, and estimated time left. Returns a task_id.",
      inputSchema: z.object({
        title: z.string().min(1).describe("Short name for the whole task, e.g. 'Refactor login screen'."),
        steps: stepList.describe("Planned steps in order. Give each a size (small, medium, large) so the estimate accounts for slow steps like builds and test runs; plain strings count as medium."),
        estimated_minutes: z.number().positive().max(24 * 60).optional().describe("Your rough guess for the whole task, used until the first step finishes."),
      }),
      annotations: writes,
      _meta: ui,
    },
    async ({ title, steps, estimated_minutes }) => {
      try {
        const { task, reused } = store.create(title, steps, estimated_minutes, server.server.getClientVersion()?.name);
        const base = dashboardUrl?.();
        const lead = reused ? "This task was already started, so it continues (no duplicate created).\n" : "";
        return reply(task, `${lead}task_id: ${task.id} (pass this in every later call)${base ? `\nLive countdown: ${base}/t/${task.id}` : ""}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "complete_step",
    {
      title: "Mark a step finished",
      description: "Call right after finishing a step. Marks the next pending step done (or a specific one) and returns the updated estimate.",
      inputSchema: z.object({
        task_id: taskId,
        step: z.number().int().positive().optional().describe("1-based step number. Leave out for the next pending step."),
        note: z.string().optional().describe("Optional short result, e.g. '12 tests passing'."),
        skipped: z.boolean().optional().describe("True if the step turned out to be unnecessary."),
      }),
      annotations: writes,
    },
    async ({ task_id, step, note, skipped }) => {
      try {
        return reply(store.completeStep(task_id, { step, note, skip: skipped }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "add_steps",
    {
      title: "Add steps to a task",
      description: "Call when the work turns out bigger than planned. Appends steps to the end of the plan; the estimate grows to match.",
      inputSchema: z.object({ task_id: taskId, steps: stepList.describe("Steps to append, as titles or {title, size}.") }),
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
      description: "Returns elapsed time, steps done out of total, and estimated time left for a task. Use when the user asks how long is left.",
      inputSchema: z.object({ task_id: taskId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: ui,
    },
    async ({ task_id }) => {
      try {
        const task = store.get(task_id);
        const snap = store.view(task);
        const lines = [`${snap.title} — ${snap.statusLine}`];
        if (snap.status === "running" && snap.currentStep) lines.push(`Now: ${snap.currentStep}`);
        return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: snap as unknown as Record<string, unknown> };
      } catch (e) {
        if (e instanceof AmbiguousTaskError) {
          const lines = e.candidates.map((t) => `• ${t.id} — ${t.title}: ${snapshot(t).statusLine}`);
          return { content: [{ type: "text" as const, text: `${e.candidates.length} tasks are running:\n${lines.join("\n")}\nPass task_id to see one.` }] };
        }
        return fail(e);
      }
    },
  );

  server.registerTool(
    "finish_task",
    {
      title: "Finish a task",
      description: "Call when the whole task is complete (or stopped early). Stops the clock and marks any remaining steps.",
      inputSchema: z.object({
        task_id: taskId,
        outcome: z.enum(["done", "cancelled"]).default("done").describe("'done' when finished, 'cancelled' if you stopped early."),
      }),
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
