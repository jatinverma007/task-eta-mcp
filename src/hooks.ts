// Claude Code hooks adapter: tracks progress from Claude Code's own task list, so the
// ETA keeps working even when the model never calls the task-eta tools.
//
// Claude Code runs `task-eta-mcp hook` on each event and pipes the event as JSON to stdin.
// Each run is a short-lived process; everything lives in the shared task folder.
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { stepKey, TaskStore, type PlannedStep, type Task } from "./store.js";
import { CommandHistory, isWrapped, lineFingerprint, readLive, removeLive, shellQuote, slowSegment, fingerprint, wrapCommand, writeLive } from "./live.js";

export const HOOK_SOURCE = "Claude Code (hooks)";

export interface HookInput {
  session_id?: string;
  cwd?: string;
  hook_event_name?: string;
  task_id?: string;
  task_subject?: string;
  tool_name?: string;
  tool_input?: {
    todos?: { content?: string; status?: string }[];
    taskId?: string;
    task_id?: string;
    status?: string;
    command?: string;
    description?: string;
    timeout?: number;
    run_in_background?: boolean;
  };
  tool_use_id?: string;
  /** PostToolUse: how long the tool ran. */
  duration_ms?: number;
  tool_response?: { interrupted?: boolean; stderr?: string; stdout?: string; exitCode?: number; is_error?: boolean } | string;
  reason?: string;
}

/** What a hook asks Claude Code to do (printed as JSON on stdout). */
export interface HookOutput {
  hookSpecificOutput: { hookEventName: "PreToolUse"; updatedInput: Record<string, unknown> };
}

/** The session id is hashed so raw Claude Code ids never land in the task folder. */
export const sessionKey = (id: string) => createHash("sha256").update(id).digest("base64url").slice(0, 16);

export const HOOK_COMMAND = "task-eta-mcp hook";

/**
 * Claude Code leaves its task tools out on newer models unless this is set, and without
 * them there are no task events for the hooks to follow.
 */
export const ENABLE_TASKS_ENV = "CLAUDE_CODE_ENABLE_TODO_TOOLS";

/** Added to Claude's context when a session starts, so it actually uses the task list. */
export const SESSION_CONTEXT =
  "Progress tracking (task-eta) is on. For work with 3 or more steps, first create one task per step with TaskCreate, then mark each completed with TaskUpdate as soon as it's done. Keep the list current if the plan changes.";

/**
 * Settings to add to ~/.claude/settings.json (or a project's .claude/settings.json).
 * With `live`, slow commands (builds, tests, installs) are run through `task-eta-mcp run`,
 * which reads their progress from their output. That changes the command Claude Code
 * checks permissions against, so it's opt-in.
 */
export function hooksConfig(command = HOOK_COMMAND, opts: { live?: boolean } = {}) {
  const run = [{ type: "command", command, timeout: 10 }];
  const pre = [{ type: "command", command: opts.live ? `${command} --live` : command, timeout: 10 }];
  return {
    env: { [ENABLE_TASKS_ENV]: "1" },
    hooks: {
      SessionStart: [{ hooks: run }],
      TaskCreated: [{ hooks: run }],
      TaskCompleted: [{ hooks: run }],
      PreToolUse: [{ matcher: "Bash", hooks: pre }],
      PostToolUse: [{ matcher: "TodoWrite|TaskUpdate|Bash", hooks: run }],
      Stop: [{ hooks: run }],
      SessionEnd: [{ hooks: run }],
    },
  };
}

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string }[] };
type Settings = { env?: Record<string, string>; hooks?: Record<string, HookGroup[]>; [k: string]: unknown };

const isOurs = (h: { command?: string }) => typeof h.command === "string" && /task-eta-mcp(@[\w.-]+)?\s+hook\b|dist\/index\.js\s+hook\b/.test(h.command);

/** Removes task-eta's hook entries from settings, leaving everything else as it was. Returns how many. */
function stripOurs(settings: Settings): number {
  let n = 0;
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept: HookGroup[] = [];
    for (const g of groups) {
      const before = g.hooks?.length ?? 0;
      const hooks = (g.hooks ?? []).filter((h) => !isOurs(h));
      n += before - hooks.length;
      if (hooks.length) kept.push({ ...g, hooks });
    }
    if (kept.length) settings.hooks![event] = kept;
    else delete settings.hooks![event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  return n;
}

function readSettings(file: string): Settings {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    // fall through
  }
  throw new Error(`${file} isn't valid JSON, so it was left unchanged. Fix it (or move it away) and try again.`);
}

function writeSettings(file: string, settings: Settings) {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) copyFileSync(file, `${file}.bak`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  renameSync(tmp, file);
}

/**
 * Adds (or updates) task-eta's hooks in a Claude Code settings file. Other settings and
 * hooks are kept, the old file is saved as .bak, and running it again changes nothing.
 */
export function installHooks(file: string, command = HOOK_COMMAND, opts: { live?: boolean } = {}): string[] {
  const settings = readSettings(file);
  const replaced = stripOurs(settings);
  const cfg = hooksConfig(command, opts);
  settings.hooks ??= {};
  for (const [event, groups] of Object.entries(cfg.hooks)) settings.hooks[event] = [...(settings.hooks[event] ?? []), ...groups];
  const notes: string[] = [];
  settings.env ??= {};
  if (settings.env[ENABLE_TASKS_ENV] === undefined) {
    settings.env[ENABLE_TASKS_ENV] = "1";
    notes.push(`Turned on Claude Code's task list (${ENABLE_TASKS_ENV}=1); newer models leave it off by default.`);
  } else if (settings.env[ENABLE_TASKS_ENV] !== "1") {
    notes.push(`${ENABLE_TASKS_ENV} is set to "${settings.env[ENABLE_TASKS_ENV]}" here, so on newer models Claude has no task list to track. Set it to "1" to use the hooks.`);
  }
  if (opts.live)
    notes.push(
      "Live progress is on: builds, tests and installs run through `task-eta-mcp run`, which passes their output through unchanged.",
      "Claude Code checks permissions against the changed command, so you may be asked to approve some commands you had allowed before.",
    );
  writeSettings(file, settings);
  return [`${replaced ? "Updated" : "Added"} task-eta hooks in ${file}`, ...notes];
}

/** Removes task-eta's hooks (and the task-list switch it added) from a settings file. */
export function uninstallHooks(file: string): string[] {
  const settings = readSettings(file);
  const n = stripOurs(settings);
  let envRemoved = false;
  if (n && settings.env?.[ENABLE_TASKS_ENV] === "1") {
    delete settings.env[ENABLE_TASKS_ENV];
    if (!Object.keys(settings.env).length) delete settings.env;
    envRemoved = true;
  }
  if (!n) return [`No task-eta hooks found in ${file}`];
  writeSettings(file, settings);
  return [`Removed ${n} task-eta hook${n === 1 ? "" : "s"} from ${file}`, ...(envRemoved ? [`Also removed ${ENABLE_TASKS_ENV}.`] : [])];
}

/**
 * Handles one hook event. Returns a short description of what changed (for tests and
 * debugging); never throws for bad input, because a failing hook must not get in the
 * way of Claude Code.
 */
export function handleHook(input: HookInput, opts: { dir?: string; live?: boolean; runner?: string; emit?: (out: HookOutput) => void } = {}): string {
  const event = input.hook_event_name;
  if (!input.session_id || !event) return "ignored: no session or event";
  const dir = opts.dir ?? TaskStore.defaultDir();
  const cwd = input.cwd;
  const project = cwd && cwd !== "/" && cwd !== homedir() ? cwd : undefined;
  // Shell commands: no task list involved, so no store or lock needed.
  if (input.tool_name === "Bash" && (event === "PreToolUse" || event === "PostToolUse")) return handleBash(input, event, dir, project, opts);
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
      case "SessionStart":
        // The command prints SESSION_CONTEXT; Claude Code adds it to Claude's context.
        return "context added";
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
        if (input.tool_name === "TaskUpdate") {
          const id = input.tool_input?.taskId ?? input.tool_input?.task_id;
          const status = input.tool_input?.status;
          if (!id || (status !== "deleted" && status !== "in_progress")) return "ignored: no status change we track";
          const t = current();
          const i = t ? indexOf(t, `task:${id}`) : -1;
          if (!t || i < 0 || t.steps[i].status !== "pending") return "ignored: unknown or finished step";
          if (status === "in_progress") {
            // Its real start: exact step times, and subagents working at once show as running together.
            if (t.steps[i].startedAt !== undefined) return "already started";
            store.startSteps(t.id, [i + 1]);
            return `started step ${i + 1}`;
          }
          // A deleted task is dropped from the plan, so it shouldn't keep the task open.
          store.completeStep(t.id, { step: i + 1, skip: true, note: "deleted" });
          return `skipped step ${i + 1}`;
        }
        // Sessions with CLAUDE_CODE_ENABLE_TASKS=0 (and older versions) keep a todo list instead.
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
          if (x.status === "in_progress") {
            const i = indexOf(t, ref(x.content!));
            if (i >= 0 && t.steps[i].status === "pending" && t.steps[i].startedAt === undefined) t = store.startSteps(t.id, [i + 1]);
            continue;
          }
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
        clearSessionCommands(dir, session);
        // Claude finished its turn. Close the task only if every step is resolved;
        // otherwise it may be waiting for you, and the dashboard shows that as it goes quiet.
        const t = current();
        if (!t || t.steps.some((s) => s.status === "pending")) return "left running";
        store.finish(t.id, "done");
        return `finished ${t.id}`;
      }
      case "SessionEnd": {
        clearSessionCommands(dir, session);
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

const liveKey = (toolUseId: string) => `hook-${createHash("sha256").update(toolUseId).digest("base64url").slice(0, 16)}`;

/** Drops the session's command entries (a turn ended, so none of its foreground commands are running). */
function clearSessionCommands(dir: string, session: string) {
  for (const e of readLive(dir)) if (e.session === session && e.key.startsWith("hook-")) removeLive(dir, e.key);
}

/** The command that runs this very program, for wrapping slow commands. */
export function selfRunner(): string {
  let script = process.argv[1] ?? "task-eta-mcp";
  try {
    script = realpathSync(script);
  } catch {
    // Keep it as given.
  }
  return `${shellQuote(process.execPath)} ${shellQuote(script)}`;
}

/**
 * Shell commands Claude runs. Before: note what's running (and, in live mode, run a slow
 * command through `task-eta-mcp run` to read its progress). After: learn how long it took.
 */
function handleBash(input: HookInput, event: "PreToolUse" | "PostToolUse", dir: string, project: string | undefined, opts: { live?: boolean; runner?: string; emit?: (out: HookOutput) => void }): string {
  const command = input.tool_input?.command;
  if (!command?.trim()) return "ignored: no command";
  const session = sessionKey(input.session_id!);
  const key = input.tool_use_id ? liveKey(input.tool_use_id) : undefined;

  if (event === "PreToolUse") {
    if (input.tool_input?.run_in_background) return "ignored: background command";
    if (opts.live && !isWrapped(command)) {
      const wrapped = wrapCommand(command, `${opts.runner ?? selfRunner()} run --session ${session}`);
      if (wrapped) {
        // The wrapper reports this command itself, with its progress. No permission decision is
        // returned: Claude Code checks the changed command as usual.
        opts.emit?.({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input.tool_input, command: wrapped } } });
        return "wrapped";
      }
    }
    if (isWrapped(command) || !key) return "ignored: reported by the wrapper";
    const seg = slowSegment(command);
    const fp = seg ? fingerprint(seg.words) : lineFingerprint(command);
    if (!fp) return "ignored: no command";
    const now = Date.now();
    writeLive(dir, { key, fp, label: fp, startedAt: now, updatedAt: now, cwd: input.cwd, project, session });
    return `running ${fp}`;
  }

  // PostToolUse
  const entry = key ? removeLive(dir, key) : null;
  if (isWrapped(command)) return "learned by the wrapper";
  const res = input.tool_response;
  const failed = typeof res === "object" && res !== null && (res.interrupted || res.is_error || (typeof res.exitCode === "number" && res.exitCode !== 0));
  const ms = input.duration_ms ?? (entry ? Date.now() - entry.startedAt : undefined);
  const fp = entry?.fp ?? lineFingerprint(command);
  if (failed || !fp || ms === undefined) return "not learned";
  new CommandHistory(join(dir, ".commands.json")).record({ fp, project, ms, at: Date.now() });
  return `learned ${fp}: ${ms}ms`;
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
