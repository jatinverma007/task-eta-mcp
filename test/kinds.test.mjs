// Builds and test runs are timed separately from the AI's own reading and editing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accuracy, accuracyReport, ESTIMATOR, History, projectKey, snapshot, stepKind, TaskStore } from "../dist/store.js";

const S = 1_000_000;
const task = (steps, extra = {}) => ({ id: "t", title: "T", status: "running", startedAt: S, updatedAt: S, steps, ...extra });
const fresh = () => mkdtempSync(join(tmpdir(), "eta-kinds-"));

test("step titles tell builds and test runs from other work", () => {
  assert.equal(stepKind("Release build: with CocoaPods"), "build");
  assert.equal(stepKind("Build and run tests"), "build", "the first telling word wins");
  assert.equal(stepKind("Simulator: QR payment flow"), "test");
  assert.equal(stepKind("Verify: no markers, parse-check"), "test");
  assert.equal(stepKind("Check git status"), "work");
  assert.equal(stepKind("Implement payment screen changes"), "work");
});

test("fast reading and editing doesn't set the pace for the test runs still ahead", () => {
  // Seven steps of code work at ~45s a unit, then simulator runs. Past test steps here took ~2 min a unit.
  const done = (title, size, at) => ({ title, size, status: "done", completedAt: S + at });
  const t = task([
    done("Read the design", "medium", 90_000),
    done("Implement the screens", "large", 270_000),
    { title: "Simulator: payment flow", size: "large", status: "pending" },
    { title: "Simulator: transfer flow", size: "large", status: "pending" },
  ]);
  const history = { perUnitMs: 45_000, kindMs: { work: 45_000, test: 120_000 } };
  const snap = snapshot(t, S + 270_000, undefined, { history });
  assert.equal(snap.remainingMs, 8 * 120_000, "test steps use the usual pace of test steps");
  assert.equal(snap.atLeast, undefined);
});

test("with nothing known about a kind of step, the time left is shown as a minimum", () => {
  const t = task([
    { title: "Read the design", status: "done", completedAt: S + 60_000 },
    { title: "Implement", status: "done", completedAt: S + 120_000 },
    { title: "Build the app", size: "large", status: "pending" },
    { title: "Write the report", status: "pending" },
  ]);
  const snap = snapshot(t, S + 120_000);
  assert.deepEqual(snap.atLeast, ["build"]);
  assert.match(snap.statusLine, /at least 3m 00s left \(no timing yet for build steps\)/);
  assert.equal(snap.rangeLowAt, undefined, "a minimum has no range");
  // A build of unknown length isn't called stalled at 15 minutes.
  assert.equal(snapshot(t, S + 120_000 + 20 * 60_000).stalled, false);
  assert.equal(snapshot(t, S + 120_000 + 31 * 60_000).stalled, true);
  // Once a build has finished in this task, the next one has a pace to go by.
  t.steps[2] = { title: "Build the app", size: "large", status: "done", completedAt: S + 720_000 };
  t.steps.push({ title: "Build the extension", size: "large", status: "pending" });
  const later = snapshot(t, S + 720_000);
  assert.equal(later.atLeast, undefined);
  assert.equal(later.remainingMs, 60_000 + 600_000);
});

test("history: speed is total time over total work, per kind and per project", () => {
  const h = new History(join(fresh(), "h.json"));
  for (const ms of [4_000, 6_000, 8_000, 10_000]) h.record("name:app", "Read files", 2, ms);
  h.record("name:app", "Refactor the module", 2, 600_000); // the rare long one must count
  h.record("name:app", "Build the app", 4, 580_000);
  h.record("name:app", "", 8, 640_000, "build"); // two builds ticked off together
  h.record("name:tool", "Build", 4, 20_000);
  h.record("name:tool", "Build", 4, 24_000);
  const app = h.stats("name:app");
  assert.equal(Math.round(app.kindMs.work), Math.round(628_000 / 10));
  assert.equal(Math.round(app.kindMs.build), Math.round(1_220_000 / 12), "this project's builds only");
  assert.equal(Math.round(h.stats("name:tool").kindMs.build), 5_500);
});

test("apps without a project folder learn per project from the name the AI gives", () => {
  assert.equal(projectKey("My-App"), projectKey("my app"));
  assert.equal(projectKey("  "), undefined);
  const dir = fresh();
  const store = new TaskStore({ dir });
  const { task: t } = store.create("Ship", ["a", "b"], undefined, "claude", undefined, "My App");
  assert.equal(t.project, "name:my app");
  assert.ok(t.v, "the version that started the task is saved");
  // A real folder wins over a name.
  const inRepo = new TaskStore({ dir, project: "/repo/app" });
  assert.equal(inRepo.create("Other", ["a", "b"], undefined, "claude", undefined, "My App").task.project, "/repo/app");
});

test("accuracy: only this estimator's scores count, and minimums aren't scored as estimates", () => {
  const point = (e, b = "measured") => ({ w: 0.5, b, e });
  const old = { at: 1, ms: 60_000, steps: 3, points: [point(-0.9)] };
  const cur = { at: 2, ms: 60_000, steps: 3, m: ESTIMATOR, points: [point(0.1, "floor"), point(0.2)] };
  assert.match(accuracyReport([old]), /No tasks scored with this version's estimator yet. 1 earlier task was scored with an older estimator/);
  const report = accuracyReport([old, cur]);
  assert.match(report, /1 finished task\n/);
  assert.match(report, /1\/3 to 2\/3 done\s+1\s+±20%/);
  const dir = fresh();
  const acc = new Accuracy(join(dir, ".accuracy.json"));
  assert.deepEqual(acc.calibration(), []);
});

test("end to end: project name is accepted, and a build step gets the live-run tip once it's next", async () => {
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const entry = new URL("../dist/index.js", import.meta.url).pathname;
  const dir = fresh();
  const c = new Client({ name: "claude-ai", version: "1" });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [entry, "--no-dashboard"], cwd: "/", env: { ...process.env, TASK_ETA_DIR: dir } }));
  const s = await c.callTool({ name: "start_task", arguments: { title: "Ship", project: "My App", steps: ["Read the code", { title: "Build the app", size: "large" }, "Report"] } });
  const snap = s._meta["task-eta/snapshot"];
  assert.doesNotMatch(s.content[0].text, /tip:/, "no tip while the next step isn't a build or test");
  const r = await c.callTool({ name: "complete_step", arguments: { task_id: snap.id } });
  assert.match(r.content[0].text, new RegExp(`next: Build the app · tip: prefix its long shell command with "npx -y task-eta-mcp run --task ${snap.id} --"`));
  const r2 = await c.callTool({ name: "complete_step", arguments: { task_id: snap.id } });
  assert.doesNotMatch(r2.content[0].text, /tip:/);
  await c.close();
  assert.equal(new TaskStore({ dir }).list()[0].project, "name:my app");
});
