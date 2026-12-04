// End-to-end: drive the built server with the official MCP client over stdio and HTTP.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const call = async (c, name, args = {}) => c.callTool({ name, arguments: args });
const text = (r) => r.content.map((b) => b.text).join("\n");

async function exercise(client, { expectSource = true } = {}) {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["add_steps", "complete_step", "finish_task", "get_progress", "start_task"]);
  const start = tools.find((t) => t.name === "start_task");
  assert.equal(start._meta?.ui?.resourceUri, "ui://task-eta/progress-v1.html");

  const res = await client.readResource({ uri: "ui://task-eta/progress-v1.html" });
  assert.equal(res.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.match(res.contents[0].text, /<script>/);

  const s = await call(client, "start_task", { title: "Demo", steps: ["one", "two", "three", "four"], estimated_minutes: 2 });
  assert.ok(!s.isError, text(s));
  const id = s.structuredContent.id;
  assert.equal(s.structuredContent.basis, "guess");
  assert.match(text(s), /0\/4 steps · ~2m 00s left \(initial guess\)/);

  await sleep(300);
  const c1 = await call(client, "complete_step", { task_id: id, note: "ok" });
  assert.equal(c1.structuredContent.done, 1);
  assert.equal(c1.structuredContent.basis, "measured");
  assert.ok(c1.structuredContent.remainingMs > 0);

  const a = await call(client, "add_steps", { task_id: id, steps: ["five"] });
  assert.equal(a.structuredContent.total, 5);

  const sk = await call(client, "complete_step", { task_id: id, step: 3, skipped: true });
  assert.equal(sk.structuredContent.steps[2].status, "skipped");

  // Locally, a single running task may be addressed without an id; remote mode always needs one.
  const g = await call(client, "get_progress", expectSource ? {} : { task_id: id });
  assert.equal(g.structuredContent.id, id);
  assert.equal(g.structuredContent.currentStep, "two");

  const bad = await call(client, "complete_step", { task_id: id, step: 99 });
  assert.ok(bad.isError);

  // Durations are recorded for finished steps; the client's name is kept.
  assert.equal(typeof g.structuredContent.steps[0].durationMs, "number");
  if (expectSource) assert.ok(g.structuredContent.source, "records which app started the task");

  // Completing every step without finish_task reads "all steps done", not "over estimate".
  await call(client, "complete_step", { task_id: id });
  await call(client, "complete_step", { task_id: id });
  const all = await call(client, "complete_step", { task_id: id });
  assert.equal(all.structuredContent.left, 0);
  assert.match(text(all), /all steps done/);

  // Stopping early marks untouched steps "unreached", and the bar counts only done steps.
  const s2 = await call(client, "start_task", { title: "Stop me", steps: ["a", "b", "c"] });
  await call(client, "complete_step", { task_id: s2.structuredContent.id });
  const stopped = await call(client, "finish_task", { task_id: s2.structuredContent.id, outcome: "cancelled" });
  assert.deepEqual(stopped.structuredContent.steps.map((x) => x.status), ["done", "unreached", "unreached"]);
  assert.equal(stopped.structuredContent.done, 1);

  // Sized steps are accepted and kept.
  const sized = await call(client, "start_task", { title: "Sized", steps: [{ title: "Look", size: "small" }, { title: "Build", size: "large" }, "Report"] });
  assert.ok(!sized.isError, text(sized));
  assert.deepEqual(sized.structuredContent.steps.map((x) => x.size ?? "medium"), ["small", "large", "medium"]);
  await call(client, "add_steps", { task_id: sized.structuredContent.id, steps: [{ title: "Extra", size: "large" }] });
  await call(client, "finish_task", { task_id: sized.structuredContent.id, outcome: "cancelled" });

  const f = await call(client, "finish_task", { task_id: id });
  assert.equal(f.structuredContent.status, "done");
  assert.equal(f.structuredContent.remainingMs, 0);
  assert.match(text(f), /finished/);
  return { id, startText: text(s) };
}

test("stdio mode + local dashboard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const port = 45000 + Math.floor(Math.random() * 1000);
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...process.env, TASK_ETA_DIR: dir, TASK_ETA_PORT: String(port) }, stderr: "pipe" });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  try {
  const { id, startText } = await exercise(client);
  assert.match(startText, new RegExp(`Live countdown: http://127.0.0.1:${port}/t/${id}`));

  const list = await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).json();
  assert.ok(list.some((t) => t.id === id && t.status === "done"));
  const page = await fetch(`http://127.0.0.1:${port}/t/${id}`);
  assert.equal(page.status, 200);
  // fetch() won't let us spoof Host, so use a raw request.
  const evil = await new Promise((resolve, reject) =>
    request({ host: "127.0.0.1", port, path: "/api/tasks", headers: { host: "evil.example" } }, (r) => (r.resume(), resolve(r.statusCode))).on("error", reject).end(),
  );
  assert.equal(evil, 403, "rejects DNS-rebinding hosts");

  // Clear finished needs the custom header, so other websites can't trigger it.
  const noHeader = await fetch(`http://127.0.0.1:${port}/api/clear`, { method: "POST" });
  assert.equal(noHeader.status, 403);
  const cleared = await (await fetch(`http://127.0.0.1:${port}/api/clear`, { method: "POST", headers: { "x-task-eta": "1" } })).json();
  assert.ok(cleared.removed >= 2);
  const after = await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).json();
  assert.ok(after.every((t) => t.status === "running"));
  } finally {
    await client.close();
  }
});

test("http (remote) mode", async () => {
  const port = 46000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [entry, "--http", "--port", String(port)], { stdio: ["ignore", "ignore", "pipe"] });
  let ready = "";
  for (let i = 0; i < 50 && !ready.includes("remote mode"); i++) {
    await new Promise((r) => (proc.stderr.once("data", (d) => ((ready += d), r())), setTimeout(r, 100)));
  }
  try {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const { id } = await exercise(client, { expectSource: false });
    const one = await (await fetch(`http://127.0.0.1:${port}/api/tasks/${id}`)).json();
    assert.equal(one.status, "done");
    await client.close();
  } finally {
    proc.kill();
  }
});

test("standalone dashboard command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const port = 47000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [entry, "dashboard", "--port", String(port)], { env: { ...process.env, TASK_ETA_DIR: dir }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    let out = "";
    for (let i = 0; i < 50 && !out.includes("dashboard"); i++) await new Promise((r) => (proc.stdout.once("data", (d) => ((out += d), r())), setTimeout(r, 100)));
    assert.match(out, new RegExp(`http://127.0.0.1:${port}`));
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).json(), []);
  } finally {
    proc.kill();
  }
});
