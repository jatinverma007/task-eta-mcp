// Claude Code hooks adapter: tracks progress from Claude Code's own task list, so the
// ETA keeps working even when the model never calls the task-eta tools.
//
// Claude Code runs `task-eta-mcp hook` on each event and pipes the event as JSON to stdin.
// Each run is a short-lived process; everything lives in the shared task folder.
import { createHash } from "node:crypto";
import { closeSync, openSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { stepKey, TaskStore, type PlannedStep, type Task } from "./store.js";

export const HOOK_SOURCE = "Claude Code (hooks)";

export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  task_id?: string;
  task_subject?: string;
  tool_name?: string;
  tool_input?: { todos?: { content?: string; status?: string }[] };
  reason?: string;
}

/** The session id is hashed so raw Claude Code ids never land in the task folder. */
export const sessionKey = (id: string) => createHash("sha256").update(id).digest("base64url").slice(0, 16);

/** Settings to add to ~/.claude/settings.json (or a project's .claude/settings.json). */
export function hooksConfig(command = "task-eta-mcp hook") {
  const run = [{ type: "command", command, timeout: 10 }];
  return {
    hooks: {
      TaskCreated: [{ hooks: run }],
      TaskCompleted: [{ hooks: run }],
      PostToolUse: [{ matcher: "TodoWrite", hooks: run }],
      Stop: [{ hooks: run }],
      SessionEnd: [{ hooks: run }],
    },
  };
}

/**
 * Handles one hook event. Returns a short description of what changed (for tests and
 * debugging); never throws for bad input, because a failing hook must not get in the
 * way of Claude Code.
 */
export function handleHook(input: HookInput, opts: { dir?: string } = {}): string {
  const event = input.hook_event_name;
  if (!input.session_id || !event) return "ignored: no session or event";
  const dir = opts.dir ?? TaskStore.defaultDir();
  const cwd = input.cwd;
  const project = cwd && cwd !== "/" && cwd !== homedir() ? cwd : undefined;
  const store = new TaskStore({ dir, project, noOwner: true });
  const session = sessionKey(input.session_id);
  const title = cwd ? `Claude Code in ${basename(cwd) || cwd}` : "Claude Code session";

  // Claude can create several tasks at once, each with its own hook process: take turns.
  return withLock(join(dir, `.hook-${session}.lock`), () => {
    const current = (): Task | undefined => {
      const t = store.forSession(session);
      return t && store.view(t).status === "running" ? t : undefined;
    };
    const indexOf = (t: Task, ref: string) => t.steps.findIndex((s) => s.ref === ref);

    switch (event) {
      case "TaskCreated": {
        if (!input.task_id || !input.task_subject) return "ignored: no task";
        const step: PlannedStep = { title: input.task_subject, ref: `task:${input.task_id}` };
        const t = current();
        if (!t) return `started ${store.create(title, [step], undefined, HOOK_SOURCE, session).task.id}`;
        if (indexOf(t, `task:${input.task_id}`) >= 0) return "already tracked";
        store.addSteps(t.id, [step]);
        return `added to ${t.id}`;
      }
      case "TaskCompleted": {
        const t = current();
        if (!t || !input.task_id) return "ignored: nothing running";
        const i = indexOf(t, `task:${input.task_id}`);
        if (i < 0 || t.steps[i].status !== "pending") return "ignored: unknown or finished step";
        store.completeStep(t.id, { step: i + 1 });
        return `completed step ${i + 1}`;
      }
      case "PostToolUse": {
        // Older Claude Code versions (and sessions without the Task tools) keep a todo list instead.
        if (input.tool_name !== "TodoWrite") return "ignored: other tool";
        const todos = (input.tool_input?.todos ?? []).filter((x) => x?.content?.trim());
        if (!todos.length) return "ignored: empty list";
        const ref = (c: string) => `todo:${stepKey(c)}`;
        let t = current();
        if (!t && todos.every((x) => x.status === "completed")) return "ignored: list already done";
        const missing = todos.filter((x) => !t || indexOf(t, ref(x.content!)) < 0).map((x) => ({ title: x.content!, ref: ref(x.content!) }));
        if (!t) t = store.create(title, missing, undefined, HOOK_SOURCE, session).task;
        else if (missing.length) t = store.addSteps(t.id, missing);
        let n = 0;
        for (const x of todos) {
          if (x.status !== "completed") continue;
          const i = indexOf(t, ref(x.content!));
          if (i >= 0 && t.steps[i].status === "pending") {
            t = store.completeStep(t.id, { step: i + 1 });
            n++;
          }
        }
        return `synced ${t.id}: ${missing.length} added, ${n} completed`;
      }
      case "Stop": {
        // Claude finished its turn. Close the task only if every step is resolved;
        // otherwise it may be waiting for you, and the dashboard shows that as it goes quiet.
        const t = current();
        if (!t || t.steps.some((s) => s.status === "pending")) return "left running";
        store.finish(t.id, "done");
        return `finished ${t.id}`;
      }
      case "SessionEnd": {
        const t = current();
        if (!t) return "nothing running";
        const outcome = t.steps.some((s) => s.status === "pending") ? "cancelled" : "done";
        store.finish(t.id, outcome);
        return `${outcome} ${t.id}`;
      }
      default:
        return `ignored: ${event}`;
    }
  });
}

/** A simple cross-process lock (a file created exclusively), held for a few milliseconds. */
function withLock<T>(file: string, fn: () => T): T {
  const deadline = Date.now() + 3000;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(file, "wx");
    } catch {
      try {
        // A lock left behind by a killed process.
        if (Date.now() - statSync(file).mtimeMs > 5000) rmSync(file, { force: true });
      } catch {
        // It was just released.
      }
      if (Date.now() > deadline) break; // Better to risk a duplicate than to hold Claude Code up.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      rmSync(file, { force: true });
    }
  }
}
