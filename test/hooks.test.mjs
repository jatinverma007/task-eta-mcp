// Claude Code hooks adapter and accuracy scoring.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { handleHook, sessionKey, HOOK_SOURCE, hooksConfig, installHooks, uninstallHooks, SESSION_CONTEXT, ENABLE_TASKS_ENV } from "../dist/hooks.js";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { planned, rangeText, sourceLabel, statusLine } from "../dist/format.js";
import { Accuracy, accuracyReport, TaskStore } from "../dist/store.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const fresh = () => mkdtempSync(join(tmpdir(), "eta-hooks-"));
const ev = (session, hook_event_name, extra = {}) => ({ session_id: session, cwd: "/repo/app", hook_event_name, ...extra });
const tasksIn = (dir) => new TaskStore({ dir }).list();

test("Claude Code tasks become steps, and the task closes when Claude stops with all done", () => {
  const dir = fresh();
  const h = (e) => handleHook(e, { dir });
  assert.match(h(ev("s1", "TaskCreated", { task_id: "1", task_subject: "Read the code" })), /^started /);
  h(ev("s1", "TaskCreated", { task_id: "2", task_subject: "Fix the bug" }));
  h(ev("s1", "TaskCreated", { task_id: "3", task_subject: "Run the tests" }));
  assert.equal(h(ev("s1", "TaskCreated", { task_id: "3", task_subject: "Run the tests" })), "already tracked");

  let [t] = tasksIn(dir);
  assert.equal(t.title, "Claude Code in app");
  assert.equal(t.source, HOOK_SOURCE);
  assert.equal(t.ownerPid, undefined, "hook processes are short-lived; they must not own the task");
  assert.equal(t.session, sessionKey("s1"));
  assert.deepEqual(t.steps.map((s) => s.title), ["Read the code", "Fix the bug", "Run the tests"]);

  assert.equal(h(ev("s1", "TaskCompleted", { task_id: "2", task_subject: "Fix the bug" })), "completed step 2");
  assert.equal(h(ev("s1", "Stop")), "left running", "steps still pending: Claude may be waiting for you");
  h(ev("s1", "TaskCompleted", { task_id: "1" }));
  h(ev("s1", "TaskCompleted", { task_id: "3" }));
  assert.match(h(ev("s1", "Stop")), /^finished /);
  [t] = tasksIn(dir);
  assert.equal(t.status, "done");

  // The next batch of work in the same session is a new task.
  h(ev("s1", "TaskCreated", { task_id: "4", task_subject: "Write docs" }));
  assert.equal(tasksIn(dir).length, 2);
});

test("sessions are tracked separately, and ending a session stops its task", () => {
  const dir = fresh();
  const h = (e) => handleHook(e, { dir });
  h(ev("a", "TaskCreated", { task_id: "1", task_subject: "A1" }));
  h(ev("b", "TaskCreated", { task_id: "1", task_subject: "B1" }));
  h(ev("b", "TaskCompleted", { task_id: "1" }));
  const byTitle = () => Object.fromEntries(tasksIn(dir).map((t) => [t.steps[0].title, t]));
  assert.equal(byTitle().A1.steps[0].status, "pending", "completing B's task 1 must not touch A's task 1");
  assert.equal(byTitle().B1.steps[0].status, "done");
  assert.match(h(ev("a", "SessionEnd", { reason: "prompt_input_exit" })), /^cancelled /);
  assert.equal(byTitle().A1.status, "cancelled");
});

test("TodoWrite lists (older Claude Code) are mirrored", () => {
  const dir = fresh();
  const h = (e) => handleHook(e, { dir });
  const todos = (...st) => ({ tool_name: "TodoWrite", tool_input: { todos: ["Plan", "Build", "Test"].map((content, i) => ({ content, status: st[i] })) } });
  assert.match(h(ev("s", "PostToolUse", todos("in_progress", "pending", "pending"))), /3 added, 0 completed/);
  assert.match(h(ev("s", "PostToolUse", todos("completed", "completed", "in_progress"))), /0 added, 2 completed/);
  const [t] = tasksIn(dir);
  assert.deepEqual(t.steps.map((s) => s.status), ["done", "done", "pending"]);
  assert.equal(h(ev("s", "PostToolUse", { tool_name: "Read", tool_input: {} })), "ignored: other tool");
});

test("tasks created in parallel land in one task", async () => {
  const dir = fresh();
  const run = (input) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [entry, "hook"], { env: { ...process.env, TASK_ETA_DIR: dir } });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("exit", (code) => resolve({ code, out }));
      p.stdin.end(JSON.stringify(input));
    });
  const results = await Promise.all([1, 2, 3, 4, 5].map((i) => run(ev("p", "TaskCreated", { task_id: String(i), task_subject: `Step ${i}` }))));
  for (const r of results) {
    assert.equal(r.code, 0);
    assert.equal(r.out, "", "hooks print nothing, so Claude Code reads no decision");
  }
  const all = tasksIn(dir);
  assert.equal(all.length, 1);
  assert.equal(all[0].steps.length, 5);
  assert.ok(!readdirSync(dir).some((f) => f.endsWith(".lock")), "lock released");

  // Bad input never fails the hook.
  const bad = await new Promise((resolve) => {
    const p = spawn(process.execPath, [entry, "hook"], { env: { ...process.env, TASK_ETA_DIR: dir } });
    p.on("exit", resolve);
    p.stdin.end("not json");
  });
  assert.equal(bad, 0);
});

test("hooks-config lists every event the adapter handles, and turns the task list on", () => {
  const cfg = hooksConfig();
  assert.deepEqual(Object.keys(cfg.hooks).sort(), ["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "TaskCompleted", "TaskCreated"]);
  assert.equal(cfg.hooks.PostToolUse[0].matcher, "TodoWrite|TaskUpdate|Bash");
  assert.equal(cfg.hooks.PreToolUse[0].matcher, "Bash");
  assert.equal(cfg.env[ENABLE_TASKS_ENV], "1");
});

test("a deleted Claude Code task is skipped, so the task can still finish", () => {
  const dir = fresh();
  const h = (e) => handleHook(e, { dir });
  h(ev("d", "TaskCreated", { task_id: "1", task_subject: "Keep" }));
  h(ev("d", "TaskCreated", { task_id: "2", task_subject: "Drop" }));
  assert.equal(h(ev("d", "PostToolUse", { tool_name: "TaskUpdate", tool_input: { taskId: "2", status: "completed" } })), "ignored: no status change we track");
  assert.equal(h(ev("d", "PostToolUse", { tool_name: "TaskUpdate", tool_input: { taskId: "2", status: "deleted" } })), "skipped step 2");
  h(ev("d", "TaskCompleted", { task_id: "1" }));
  assert.match(h(ev("d", "Stop")), /^finished /);
  const [t] = tasksIn(dir);
  assert.deepEqual(t.steps.map((s) => [s.status, s.note]), [["done", undefined], ["skipped", "deleted"]]);
});

test("SessionStart gives Claude the tracking instruction on stdout", async () => {
  const dir = fresh();
  const out = await new Promise((resolve) => {
    const p = spawn(process.execPath, [entry, "hook"], { env: { ...process.env, TASK_ETA_DIR: dir } });
    let o = "";
    p.stdout.on("data", (d) => (o += d));
    p.on("exit", () => resolve(o));
    p.stdin.end(JSON.stringify(ev("s", "SessionStart", { source: "startup" })));
  });
  assert.equal(out.trim(), SESSION_CONTEXT);
  assert.match(SESSION_CONTEXT, /TaskCreate/);
  assert.ok(SESSION_CONTEXT.length < 300, "keep the per-session context small");
});

test("hooks-install merges into existing settings, upgrades old entries, and uninstalls cleanly", () => {
  const dir = fresh();
  const file = join(dir, ".claude", "settings.json");
  // No file yet.
  assert.match(installHooks(file)[0], /^Added/);
  // Existing settings: a user hook, an unrelated env var, and a 1.4.0-style task-eta entry.
  writeFileSync(file, JSON.stringify({
    model: "opus",
    env: { FOO: "bar" },
    hooks: {
      PostToolUse: [
        { matcher: "Edit|Write", hooks: [{ type: "command", command: "npx prettier --write" }] },
        { matcher: "TodoWrite", hooks: [{ type: "command", command: "task-eta-mcp hook", timeout: 10 }] },
      ],
      Stop: [{ hooks: [{ type: "command", command: "task-eta-mcp hook" }] }],
    },
  }));
  const msgs = installHooks(file);
  assert.match(msgs[0], /^Updated/);
  const once = readFileSync(file, "utf8");
  installHooks(file);
  assert.equal(readFileSync(file, "utf8"), once, "running it twice changes nothing");
  const s = JSON.parse(once);
  assert.equal(s.model, "opus");
  assert.equal(s.env.FOO, "bar");
  assert.equal(s.env[ENABLE_TASKS_ENV], "1");
  assert.deepEqual(s.hooks.PostToolUse.map((g) => g.matcher), ["Edit|Write", "TodoWrite|TaskUpdate|Bash"], "old matcher replaced, user hook kept");
  assert.equal(s.hooks.Stop.length, 1);
  assert.ok(existsSync(file + ".bak"));

  // A user's own choice for the switch is respected, with a warning.
  writeFileSync(file, JSON.stringify({ env: { [ENABLE_TASKS_ENV]: "0" } }));
  assert.match(installHooks(file).join(" "), /set to "0"/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).env[ENABLE_TASKS_ENV], "0");

  writeFileSync(file, once);
  assert.match(uninstallHooks(file)[0], /^Removed 7 task-eta hooks/);
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(after.hooks, { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "npx prettier --write" }] }] });
  assert.deepEqual(after.env, { FOO: "bar" });
  assert.match(uninstallHooks(file)[0], /^No task-eta hooks/);

  // Broken JSON is never overwritten.
  writeFileSync(file, "{ not json");
  assert.throws(() => installHooks(file), /isn't valid JSON/);
  assert.equal(readFileSync(file, "utf8"), "{ not json");
});

test("display helpers: skipped steps leave the total, ranges, app names", () => {
  assert.equal(planned({ total: 5, skipped: 1 }), 4);
  assert.equal(rangeText(0, 29_000), "up to 30s");
  assert.equal(rangeText(5_000, 29_000), "likely 5s–30s");
  assert.equal(rangeText(170_000, 16 * 60_000), "likely 3m–15m", "range ends are rounded: no false precision");
  assert.equal(rangeText(40 * 60_000, 95 * 60_000), "likely 40m–1h 40m");
  assert.equal(sourceLabel("local-agent-mode-task-eta"), "Claude");
  assert.equal(sourceLabel(HOOK_SOURCE), "Claude Code (hooks)");
  assert.equal(sourceLabel("claude-code"), "Claude Code");
  const line = statusLine({ elapsedMs: 9000, done: 2, total: 5, skipped: 1, status: "running", left: 2, remainingMs: 4000, basis: "measured", stalled: false, idleMs: 0, now: 0 });
  assert.match(line, /2\/4 steps/);
});

test("estimates are recorded and scored when a task finishes", () => {
  const dir = fresh();
  const store = new TaskStore({ dir });
  const { task } = store.create("T", ["a", "b"], 5);
  assert.equal(task.predictions.length, 1);
  assert.equal(task.predictions[0].basis, "guess");
  assert.equal(task.predictions[0].w, 0);

  // Scoring: the first estimate said 80s, the task took 100s (too short by 20% of the time left).
  const acc = new Accuracy(join(dir, ".accuracy.json"));
  acc.record({
    id: "x", title: "X", status: "done", startedAt: 0, updatedAt: 100_000, finishedAt: 100_000, steps: [],
    predictions: [
      { at: 0, w: 0, etaAt: 80_000, basis: "guess" },
      { at: 50_000, w: 0.5, etaAt: 100_000, basis: "measured" },
      { at: 95_000, w: 0.9, etaAt: 99_000, basis: "measured" }, // under 10s before the end: skipped
    ],
  });
  const [e] = acc.load();
  assert.deepEqual(e.points.map((p) => p.e), [-0.2, 0]);
  const report = accuracyReport(acc.load());
  assert.match(report, /At the start\s+1\s+±20%\s+1 of 1\s+too short/);
  assert.match(report, /1\/3 to 2\/3 done\s+1\s+±0%\s+1 of 1\s+about right/);
  assert.match(accuracyReport([]), /No finished tasks/);
});
