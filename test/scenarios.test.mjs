// Failure scenarios from the 1.1.0 audit: model switches, manual stops, closed apps,
// one server shared by several chats, duplicates and misuse.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { snapshot, TIMING } from "../dist/store.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const text = (r) => r.content.map((b) => b.text).join("\n");
async function connect(dir) {
  const c = new Client({ name: "claude-ai", version: "1" });
  const t = new StdioClientTransport({ command: process.execPath, args: [entry, "--no-dashboard"], env: { ...process.env, TASK_ETA_DIR: dir } });
  await c.connect(t);
  const call = (name, args = {}) => c.callTool({ name, arguments: args });
  return { c, t, call };
}
const onDisk = (dir, id) => JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8"));

test("one server, two chats: no id never ticks the wrong task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const { c, call } = await connect(dir);
  try {
    const a = await call("start_task", { title: "Chat A: refactor", steps: ["a1", "a2"] });
    const b = await call("start_task", { title: "Chat B: tests", steps: ["b1", "b2"] });
    const r = await call("complete_step", {});
    assert.ok(r.isError, "refuses to guess");
    assert.match(text(r), /2 tasks are running/);
    assert.match(text(r), new RegExp(a.structuredContent.id));
    assert.match(text(r), new RegExp(b.structuredContent.id));
    assert.equal(onDisk(dir, a.structuredContent.id).steps.filter((s) => s.status === "done").length, 0);
    assert.equal(onDisk(dir, b.structuredContent.id).steps.filter((s) => s.status === "done").length, 0);

    // A new model that lost the id can list what's running…
    const list = await call("get_progress", {});
    assert.ok(!list.isError);
    assert.match(text(list), /Chat A: refactor/);
    assert.match(text(list), /Chat B: tests/);
    // …and continue the right one by id.
    const ok = await call("complete_step", { task_id: a.structuredContent.id });
    assert.equal(ok.structuredContent.title, "Chat A: refactor");
  } finally {
    await c.close();
  }
});

test("a single running task still works without an id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const { c, call } = await connect(dir);
  try {
    await call("start_task", { title: "Solo", steps: ["x", "y"] });
    const r = await call("complete_step", {});
    assert.equal(r.structuredContent.done, 1);
  } finally {
    await c.close();
  }
});

test("repeating start_task with the same plan continues the same task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const { c, call } = await connect(dir);
  try {
    const first = await call("start_task", { title: "Audit", steps: ["x", "y"] });
    const again = await call("start_task", { title: "audit ", steps: ["X", "y"] });
    assert.equal(again.structuredContent.id, first.structuredContent.id);
    assert.match(text(again), /already started/);
    const other = await call("start_task", { title: "Audit", steps: ["x", "y", "z"] });
    assert.notEqual(other.structuredContent.id, first.structuredContent.id, "a different plan is a new task");
  } finally {
    await c.close();
  }
});

test("app closed mid-task: shown as interrupted, and the AI can still continue it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const first = await connect(dir);
  const s = await first.call("start_task", { title: "Stopped by user", steps: ["s1", "s2", "s3"] });
  await first.call("complete_step", { task_id: s.structuredContent.id });
  await first.c.close(); // the server process exits
  await new Promise((r) => setTimeout(r, 200));

  const stored = onDisk(dir, s.structuredContent.id);
  assert.equal(stored.status, "running", "nothing is overwritten");
  const shown = snapshot(stored);
  assert.equal(shown.status, "interrupted");
  assert.equal(shown.autoStatus, "app-closed");
  assert.deepEqual(shown.steps.map((x) => x.status), ["done", "unreached", "unreached"]);

  // After a restart (or in another session) the AI picks it up by id.
  const second = await connect(dir);
  try {
    const r = await second.call("complete_step", { task_id: s.structuredContent.id });
    assert.ok(!r.isError, text(r));
    assert.equal(r.structuredContent.status, "running");
    assert.equal(r.structuredContent.done, 2);
  } finally {
    await second.c.close();
  }
});

test("blank steps are rejected", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const { c, call } = await connect(dir);
  try {
    const r = await call("start_task", { title: "x", steps: ["   "] });
    assert.ok(r.isError);
    assert.match(text(r), /at least one step/);
  } finally {
    await c.close();
  }
});

test("remote mode always needs a task_id", async () => {
  const port = 48000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [entry, "--http", "--port", String(port)], { stdio: ["ignore", "ignore", "pipe"] });
  let ready = "";
  for (let i = 0; i < 50 && !ready.includes("remote mode"); i++) await new Promise((r) => (proc.stderr.once("data", (d) => ((ready += d), r())), setTimeout(r, 100)));
  try {
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    await c.callTool({ name: "start_task", arguments: { title: "Mine", steps: ["a"] } });
    const r = await c.callTool({ name: "complete_step", arguments: {} });
    assert.ok(r.isError, "never touches someone else's task");
    await c.close();
  } finally {
    proc.kill();
  }
});

// The rest use fixed clocks.
const S = 1_000_000;
const task = (steps, extra = {}) => ({ id: "t", title: "T", status: "running", startedAt: S, updatedAt: S, steps, ...extra });

test("all steps done but never finished: shown as done after 2 minutes", () => {
  const t = task([{ title: "a", status: "done", completedAt: S + 10_000 }], { updatedAt: S + 10_000 });
  assert.equal(snapshot(t, S + 60_000).status, "running");
  const later = snapshot(t, S + 10_000 + TIMING.autoFinishMs + 1);
  assert.equal(later.status, "done");
  assert.equal(later.autoStatus, "auto-finished");
  assert.equal(later.elapsedMs, 10_000, "finish time is the last update, not now");
});

test("silent far longer than the step should take: stalled, then interrupted after 2h", () => {
  const t = task(
    [{ title: "a", status: "done", completedAt: S + 60_000 }, { title: "b", status: "pending" }, { title: "c", status: "pending" }],
    { updatedAt: S + 60_000 },
  );
  assert.equal(snapshot(t, S + 60_000 + 5 * 60_000).stalled, false, "5 min on a 1-min step is not yet stalled");
  const quiet = snapshot(t, S + 60_000 + 16 * 60_000);
  assert.equal(quiet.stalled, true);
  assert.match(quiet.statusLine, /no update for 16m/);
  const gone = snapshot(t, S + 60_000 + TIMING.idleCloseMs + 1);
  assert.equal(gone.status, "interrupted");
  assert.equal(gone.autoStatus, "idle");
});

test("a long first step isn't called stalled too early", () => {
  const t = task([{ title: "build", size: "large", status: "pending" }]);
  assert.equal(snapshot(t, S + 20 * 60_000).stalled, false);
  assert.equal(snapshot(t, S + 31 * 60_000).stalled, true);
});

test("uneven step times give a likely range; even ones don't", () => {
  const paused = task([
    { title: "1", status: "done", completedAt: S + 60_000 },
    { title: "2", status: "done", completedAt: S + 60_000 + 20 * 60_000 },
    { title: "3", status: "pending" },
    { title: "4", status: "pending" },
  ], { updatedAt: S + 21 * 60_000 });
  const p = snapshot(paused, S + 21 * 60_000);
  assert.ok(p.rangeLowAt !== undefined && p.rangeHighAt !== undefined);
  assert.equal(Math.round((p.rangeLowAt - p.now) / 60_000), 2, "low end: two 1-minute steps");
  assert.match(p.statusLine, /likely 2m 00s–40m 00s/);

  const even = task([
    { title: "1", status: "done", completedAt: S + 60_000 },
    { title: "2", status: "done", completedAt: S + 121_000 },
    { title: "3", status: "pending" },
  ], { updatedAt: S + 121_000 });
  assert.equal(snapshot(even, S + 121_000).rangeLowAt, undefined);
});

test("remote mode behind a tunnel accepts the public URL's host, nothing else", async () => {
  const port = 49000 + Math.floor(Math.random() * 900);
  const proc = spawn(process.execPath, [entry, "--http", "--port", String(port), "--public-url", "https://abc.trycloudflare.com"], { stdio: ["ignore", "ignore", "pipe"] });
  let ready = "";
  for (let i = 0; i < 50 && !ready.includes("remote mode"); i++) await new Promise((r) => (proc.stderr.once("data", (d) => ((ready += d), r())), setTimeout(r, 100)));
  const { request } = await import("node:http");
  const status = (host) =>
    new Promise((resolve, reject) => request({ host: "127.0.0.1", port, path: "/healthz", headers: { host } }, (r) => (r.resume(), resolve(r.statusCode))).on("error", reject).end());
  try {
    assert.equal(await status("abc.trycloudflare.com"), 200);
    assert.equal(await status("localhost"), 200);
    assert.equal(await status("evil.example"), 403);
    // Nobody can list every task through the tunnel, even when it looks local.
    const list = (host) =>
      new Promise((resolve, reject) => request({ host: "127.0.0.1", port, path: "/api/tasks", headers: { host } }, (r) => (r.resume(), resolve(r.statusCode))).on("error", reject).end());
    assert.equal(await list("abc.trycloudflare.com"), 404);
    assert.equal(await list("localhost"), 404);
  } finally {
    proc.kill();
  }
});

// ---- 1.2.3 ----
import { TaskStore } from "../dist/store.js";
import { writeFileSync } from "node:fs";

async function startDashboard(dir) {
  const port = 49500 + Math.floor(Math.random() * 400);
  const proc = spawn(process.execPath, [entry, "dashboard", "--port", String(port)], { env: { ...process.env, TASK_ETA_DIR: dir }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  for (let i = 0; i < 50 && !out.includes("dashboard"); i++) await new Promise((r) => (proc.stdout.once("data", (d) => ((out += d), r())), setTimeout(r, 100)));
  return { port, proc };
}

test("closing a task on the dashboard sticks, even though the AI's server has its own copy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const ai = await connect(dir);
  const dash = await startDashboard(dir);
  try {
    const s = await ai.call("start_task", { title: "Leftover", steps: ["a", "b"] });
    const id = s.structuredContent.id;

    const blocked = await fetch(`http://127.0.0.1:${dash.port}/api/tasks/${id}/close?outcome=done`, { method: "POST" });
    assert.equal(blocked.status, 403, "needs the dashboard's header, so other sites can't trigger it");

    const ok = await fetch(`http://127.0.0.1:${dash.port}/api/tasks/${id}/close?outcome=cancelled`, { method: "POST", headers: { "x-task-eta": "1" } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).status, "cancelled");

    // The AI's server sees it too and can't revive it with a stale copy.
    const g = await ai.call("get_progress", { task_id: id });
    assert.equal(g.structuredContent.status, "cancelled");
    const late = await ai.call("complete_step", { task_id: id });
    assert.ok(late.isError);
    assert.equal(onDisk(dir, id).status, "cancelled");

    // Clear finished removes it everywhere, including the AI server's memory.
    await fetch(`http://127.0.0.1:${dash.port}/api/clear`, { method: "POST", headers: { "x-task-eta": "1" } });
    const gone = await ai.call("get_progress", { task_id: id });
    assert.ok(gone.isError);
  } finally {
    dash.proc.kill();
    await ai.c.close();
  }
});

test("a task with no progress is shown as replaced once the same app starts a newer one", () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const now = Date.now();
  const m = 60_000;
  const put = (t) => writeFileSync(join(dir, `${t.id}.json`), JSON.stringify(t));
  const base = { status: "running", source: "claude-ai", ownerPid: process.pid };
  put({ ...base, id: "old", title: "Plan A", startedAt: now - 15 * m, updatedAt: now - 15 * m, steps: [{ title: "a", status: "pending" }] });
  put({ ...base, id: "new", title: "Plan B", startedAt: now - 12 * m, updatedAt: now - m, steps: [{ title: "x", status: "done", completedAt: now - m }, { title: "y", status: "pending" }] });
  put({ ...base, id: "busy", title: "Has progress", startedAt: now - 20 * m, updatedAt: now - 14 * m, steps: [{ title: "a", status: "done", completedAt: now - 14 * m }, { title: "b", status: "pending" }] });
  put({ ...base, id: "other", source: "codex-mcp-client", title: "Other app", startedAt: now - 15 * m, updatedAt: now - 15 * m, steps: [{ title: "a", status: "pending" }] });
  put({ ...base, id: "fresh", title: "Just started", startedAt: now - 5 * m, updatedAt: now - 5 * m, steps: [{ title: "a", status: "pending" }] });

  const store = new TaskStore({ dir });
  const all = store.list();
  const view = (id) => store.view(all.find((t) => t.id === id), now, all);
  assert.equal(view("old").status, "interrupted");
  assert.equal(view("old").autoStatus, "replaced");
  assert.equal(view("new").status, "running");
  assert.equal(view("busy").status, "running", "a task that made progress is never called replaced");
  assert.equal(view("other").status, "running", "only a newer task from the same app counts");
  assert.equal(view("fresh").status, "running", "too recent to call");
});
