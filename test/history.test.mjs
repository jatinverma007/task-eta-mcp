// Learning from past runs, per project.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { History, snapshot } from "../dist/store.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const S = 1_000_000;
const task = (steps, extra = {}) => ({ id: "t", title: "T", status: "running", startedAt: S, updatedAt: S, steps, ...extra });

test("median speed per project, per-step times once a step has been seen twice", () => {
  const h = new History(join(mkdtempSync(join(tmpdir(), "eta-")), ".history.json"));
  for (const ms of [10_000, 12_000, 11_000]) h.record("/repo/app", "Read the code", 1, ms);
  h.record("/repo/app", "Build and run tests", 4, 180_000);
  h.record("/repo/app", "Build and run tests", 4, 200_000);
  h.record("/repo/app", "Quick check", 1, 500); // too short to count
  const st = h.stats("/repo/app");
  assert.equal(st.stepMs["read the code"], 11_000);
  assert.equal(st.stepMs["build and run tests"], 190_000);
  assert.equal(st.stepMs["quick check"], undefined);
  assert.ok(st.perUnitMs > 0);
  assert.deepEqual(h.stats("/repo/other").stepMs, {}, "per-step times stay per project");
});

test("a known step uses its usual time before anything has run", () => {
  const t = task([{ title: "Read the code", size: "small", status: "pending" }, { title: "Build and run tests", size: "large", status: "pending" }]);
  const snap = snapshot(t, S, undefined, { history: { perUnitMs: 10_000, stepMs: { "build and run tests": 190_000 } } });
  assert.equal(snap.basis, "history");
  assert.equal(snap.remainingMs, 10_000 + 190_000);
  assert.match(snap.statusLine, /from past runs/);
});

test("history fades as real steps finish", () => {
  const t = task([{ title: "a", status: "done", completedAt: S + 40_000 }, { title: "b", status: "pending" }], { updatedAt: S + 40_000 });
  const snap = snapshot(t, S + 40_000, undefined, { history: { perUnitMs: 5_000 } });
  // History says 10s per medium step, this run says 40s: blended, closer to this run as it goes.
  assert.equal(snap.basis, "measured");
  assert.ok(snap.remainingMs > 10_000 && snap.remainingMs < 40_000);
});

test("end to end: the second run in the same project starts with an estimate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eta-"));
  const project = join(dir, "my-app");
  mkdirSync(project);
  const run = async () => {
    const c = new Client({ name: "claude-code", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "--no-dashboard"], cwd: project, env: { ...process.env, TASK_ETA_DIR: join(dir, "tasks") } }));
    const s = await c.callTool({ name: "start_task", arguments: { title: "Lint", steps: ["Run the linter", "Fix warnings"] } });
    const id = s._meta["task-eta/snapshot"].id;
    for (let i = 0; i < 2; i++) {
      await new Promise((r) => setTimeout(r, 1100));
      await c.callTool({ name: "complete_step", arguments: { task_id: id } });
    }
    await c.callTool({ name: "finish_task", arguments: { task_id: id } });
    await c.close();
    return s.content[0].text;
  };
  const first = await run();
  assert.match(first, /estimating after the first step/);
  await run();
  const third = await run();
  assert.match(third, /left \(from past runs\)/, third);
});
