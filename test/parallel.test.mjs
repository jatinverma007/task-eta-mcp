// Parallel steps, burst-aware learning, in-progress hooks, and dashboard handover (1.4.2).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request } from "node:http";
import { snapshot, TaskStore, TIMING } from "../dist/store.js";
import { handleHook } from "../dist/hooks.js";
import { compareVersions, handleDashboard, VERSION_HEADER } from "../dist/web.js";
import { VERSION } from "../dist/version.js";

const fresh = () => mkdtempSync(join(tmpdir(), "eta-par-"));
const MIN = 60_000;
const history = (dir) => JSON.parse(readFileSync(join(dir, ".history.json"), "utf8")).projects["*"];

test("steps running at once: count, estimate from the slowest, timers, and a patient stall rule", () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000_000 });
  try {
    const store = new TaskStore({ dir: fresh() });
    const plan = ["Plan", ...["Auth", "Home", "Pay"].map((t) => ({ title: t, size: "large" })), "Summary"];
    const { task } = store.create("Release review", plan);
    mock.timers.tick(MIN);
    store.completeStep(task.id, {}); // Plan: 1 min for 2 units → 30s per unit
    store.startSteps(task.id, [2, 3, 4]);
    let s = store.view(task);
    assert.equal(s.parallel, 3);
    assert.equal(s.currentStep, "Auth");
    assert.deepEqual(s.steps.map((x) => x.startedAt !== undefined), [false, true, true, true, false]);
    // The three large steps (2 min each) run together, then Summary (1 min): 3 min left, not 7.
    assert.equal(s.etaAt - Date.now(), 3 * MIN);

    // 20 minutes of silence while subagents work is not "stalled" yet; over 30 is.
    assert.equal(snapshot(task, Date.now() + 20 * MIN).stalled, false);
    assert.equal(snapshot(task, Date.now() + 31 * MIN).stalled, true);
    assert.ok(TIMING.parallelStallMs >= 30 * MIN);

    // Each returns on its own; the finished one is timed from its own start.
    mock.timers.tick(5 * MIN);
    store.completeStep(task.id, { step: 3 });
    s = store.view(task);
    assert.equal(s.parallel, 2);
    assert.equal(s.steps[2].durationMs, 5 * MIN);

    assert.throws(() => store.startSteps(task.id, [9]), /no step 9/);
    assert.throws(() => store.startSteps(task.id, [1]), /already done/);
  } finally {
    mock.timers.reset();
  }
});

test("steps ticked off in a burst are learned together, not as 10 minutes and 0s", () => {
  mock.timers.enable({ apis: ["Date"], now: 2_000_000_000 });
  try {
    const dir = fresh();
    const store = new TaskStore({ dir });
    const { task } = store.create("Burst", ["Read", "Module A", "Module B", "Module C"]);
    mock.timers.tick(MIN);
    store.completeStep(task.id, {}); // a normal 1-minute step
    mock.timers.tick(10 * MIN); // parallel work, nothing reported
    store.completeStep(task.id, {});
    mock.timers.tick(500);
    store.completeStep(task.id, {});
    mock.timers.tick(500);
    store.completeStep(task.id, {});
    store.finish(task.id, "done");

    const h = history(dir);
    assert.deepEqual(h.map((e) => [e.k, e.u]), [["read", 2], ["", 6]], "one titled entry, then one combined entry with no title");
    assert.equal(h[1].ms, 10 * MIN + 1000);
    // The combined entry feeds the per-unit rate but never a per-title time.
    assert.equal(store.history.stats().stepMs["module a"], undefined);
  } finally {
    mock.timers.reset();
  }
});

test("a step with its own start time is learned exactly", () => {
  mock.timers.enable({ apis: ["Date"], now: 3_000_000_000 });
  try {
    const dir = fresh();
    const store = new TaskStore({ dir });
    const { task } = store.create("Exact", ["Build", "Test"]);
    mock.timers.tick(5 * MIN); // the AI thinks for a while before starting
    store.startSteps(task.id, [1]);
    mock.timers.tick(2 * MIN);
    store.completeStep(task.id, {});
    assert.deepEqual(history(dir).map((e) => [e.k, e.ms]), [["build", 2 * MIN]]);
  } finally {
    mock.timers.reset();
  }
});

test("hooks: a task marked in progress starts its step", () => {
  mock.timers.enable({ apis: ["Date"], now: 4_000_000_000 });
  try {
    const dir = fresh();
    const h = (e) => handleHook({ session_id: "s", cwd: "/r/app", ...e }, { dir });
    h({ hook_event_name: "TaskCreated", task_id: "1", task_subject: "Auth review" });
    h({ hook_event_name: "TaskCreated", task_id: "2", task_subject: "Pay review" });
    assert.equal(h({ hook_event_name: "PostToolUse", tool_name: "TaskUpdate", tool_input: { taskId: "1", status: "in_progress" } }), "started step 1");
    assert.equal(h({ hook_event_name: "PostToolUse", tool_name: "TaskUpdate", tool_input: { taskId: "2", status: "in_progress" } }), "started step 2");
    assert.equal(h({ hook_event_name: "PostToolUse", tool_name: "TaskUpdate", tool_input: { taskId: "2", status: "in_progress" } }), "already started");
    const store = new TaskStore({ dir });
    const [t] = store.list();
    assert.equal(store.view(t).parallel, 2);
    mock.timers.tick(3 * MIN);
    h({ hook_event_name: "TaskCompleted", task_id: "2" });
    assert.equal(store.view(new TaskStore({ dir }).list()[0]).steps[1].durationMs, 3 * MIN);

    // TodoWrite lists (older setups) start steps the same way.
    h({ session_id: "t", hook_event_name: "PostToolUse", tool_name: "TodoWrite", tool_input: { todos: [{ content: "One", status: "in_progress" }, { content: "Two", status: "pending" }] } });
    const todo = new TaskStore({ dir }).list().find((x) => x.steps[0].title === "One");
    assert.ok(todo.steps[0].startedAt !== undefined && todo.steps[1].startedAt === undefined);
  } finally {
    mock.timers.reset();
  }
});

test("dashboard: every response names its version, and only a newer task-eta can take the port", async () => {
  const store = new TaskStore({ dir: fresh() });
  let handedOver = 0;
  const server = createServer((req, res) => {
    if (!handleDashboard(req, res, store, true, { onHandover: () => handedOver++ })) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const call = (method, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res));
      });
      req.on("error", reject);
      req.end();
    });
  try {
    assert.equal((await call("GET", "/healthz")).headers[VERSION_HEADER], VERSION);
    assert.equal((await call("GET", "/api/tasks")).headers[VERSION_HEADER], VERSION);
    const newer = "99.0.0";
    assert.equal((await call("POST", "/api/handover", { [VERSION_HEADER]: newer })).statusCode, 409, "custom header required");
    assert.equal((await call("POST", "/api/handover", { "x-task-eta": "1", [VERSION_HEADER]: VERSION })).statusCode, 409, "same version keeps it");
    assert.equal((await call("POST", "/api/handover", { "x-task-eta": "1", [VERSION_HEADER]: "1.0.0" })).statusCode, 409, "older version keeps it");
    assert.equal(handedOver, 0);
    assert.equal((await call("POST", "/api/handover", { "x-task-eta": "1", [VERSION_HEADER]: newer })).statusCode, 200);
    assert.equal(handedOver, 1);
  } finally {
    server.close();
  }
  assert.ok(compareVersions("1.4.2", "1.4.10") < 0 && compareVersions("2.0.0", "1.9.9") > 0 && compareVersions("1.4.2", "1.4.2") === 0);
});

test("the dashboard page knows its version and warns about an older server", () => {
  const html = readFileSync(new URL("../dist/dashboard.html", import.meta.url), "utf8");
  assert.ok(html.includes(JSON.stringify(VERSION)), "version baked into the page");
  assert.match(html, /answered by an older task-eta/);
});

test("MCP: complete_step with start launches parallel steps; a bad number changes nothing", async () => {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const entry = new URL("../dist/index.js", import.meta.url).pathname;
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "--no-dashboard"], env: { ...process.env, TASK_ETA_DIR: fresh() } }));
  try {
    const s = await c.callTool({ name: "start_task", arguments: { title: "Reviews", steps: ["Plan and launch", "Auth", "Home", "Pay", "Summary"] } });
    const id = s._meta["task-eta/snapshot"].id;
    const bad = await c.callTool({ name: "complete_step", arguments: { task_id: id, start: [2, 9] } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /no step 9/);
    const after = await c.callTool({ name: "get_progress", arguments: { task_id: id } });
    assert.equal(after._meta["task-eta/snapshot"].done, 0, "nothing was completed by the failed call");

    const ok = await c.callTool({ name: "complete_step", arguments: { task_id: id, start: [2, 3, 4] } });
    assert.match(ok.content[0].text, /1\/5 steps .* 3 steps running at once/);
    assert.equal(ok._meta["task-eta/snapshot"].parallel, 3);
    const one = await c.callTool({ name: "complete_step", arguments: { task_id: id, step: 3 } });
    assert.match(one.content[0].text, /2 steps running at once/);
  } finally {
    await c.close();
  }
});
