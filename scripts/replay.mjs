#!/usr/bin/env node
// Replays saved tasks through the estimator, with the clock set to when each step was
// really reported, and scores every estimate against what actually happened. Use it to
// compare estimator changes on real data before shipping them:
//
//   npm run build && node scripts/replay.mjs ~/.task-eta/tasks [--projects map.json]
//
// Nothing in the given folder is changed; the replay runs in a temporary folder.
// map.json (optional) gives a project per task id, to test per-project learning for
// tasks that were recorded without one.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, formatDuration } from "../dist/store.js";

const args = process.argv.slice(2);
const src = args.find((a) => !a.startsWith("--"));
if (!src) {
  console.error("Usage: node scripts/replay.mjs <tasks folder> [--projects map.json]");
  process.exit(2);
}
const pi = args.indexOf("--projects");
const projects = pi >= 0 ? JSON.parse(readFileSync(args[pi + 1], "utf8")) : {};

const tasks = readdirSync(src)
  .filter((f) => f.endsWith(".json") && !f.startsWith("."))
  .map((f) => JSON.parse(readFileSync(join(src, f), "utf8")))
  .filter((t) => Array.isArray(t.steps) && t.startedAt)
  .sort((a, b) => a.startedAt - b.startedAt);
if (!tasks.length) {
  console.error("No task files found.");
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), "eta-replay-"));
// What had been learned before the first replayed task.
try {
  const h = JSON.parse(readFileSync(join(src, ".history.json"), "utf8"));
  for (const k of Object.keys(h.projects)) h.projects[k] = h.projects[k].filter((e) => e.at < tasks[0].startedAt);
  writeFileSync(join(dir, ".history.json"), JSON.stringify(h));
} catch {
  // No history: start from nothing.
}

let clock = 0;
const realNow = Date.now;
Date.now = () => clock;

const pct = (x) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)}%`;
const scored = [];
for (const saved of tasks) {
  clock = saved.startedAt;
  const store = new TaskStore({ dir, project: projects[saved.id] ?? saved.project });
  const plan = saved.steps.map((s) => ({ title: s.title, size: s.size }));
  const { task } = store.create(saved.title, plan, saved.guessMinutes, saved.source);
  const end = saved.finishedAt;
  const rows = [];
  const note = (label) => {
    const v = store.view(store.get(task.id), clock);
    rows.push({ at: clock, label, left: v.remainingMs, floor: !!v.atLeast?.length, basis: v.basis });
  };
  note("start");
  const order = saved.steps
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.completedAt && s.status !== "unreached")
    .sort((a, b) => a.s.completedAt - b.s.completedAt);
  for (const { s, i } of order) {
    // Steps that were given their own start time (parallel work) start then.
    saved.steps.forEach((x, n) => {
      const live = store.get(task.id).steps[n];
      if (x.startedAt && x.startedAt <= s.completedAt && live.status === "pending" && live.startedAt === undefined) {
        clock = x.startedAt;
        store.startSteps(task.id, [n + 1]);
      }
    });
    clock = s.completedAt;
    if (store.get(task.id).steps[i].status !== "pending") continue;
    store.completeStep(task.id, { step: i + 1, skip: s.status === "skipped" });
    note(`after ${i + 1}`);
  }
  console.log(`\n${saved.title}  [${saved.id}]${projects[saved.id] ? `  project=${projects[saved.id]}` : ""}`);
  if (end && saved.status === "done") {
    clock = end;
    store.finish(task.id, "done");
    console.log(`  took ${formatDuration(end - saved.startedAt)}`);
    for (const r of rows) {
      const actual = end - r.at;
      if (actual < 10_000) continue;
      const e = r.left === null ? null : (r.left - actual) / actual;
      console.log(`  ${r.label.padEnd(9)} said ${(r.left === null ? "no number" : (r.floor ? "≥" : "~") + formatDuration(r.left)).padEnd(11)} really ${formatDuration(actual).padEnd(8)} ${e === null ? "" : pct(e).padStart(6)}  ${r.basis}`);
      scored.push({ long: end - saved.startedAt >= 5 * 60_000, e, floor: r.floor, first: r.label === "start" });
    }
  } else {
    console.log(`  not finished (last update ${formatDuration(clock - saved.startedAt)} in)`);
    for (const r of rows.slice(-2)) console.log(`  ${r.label.padEnd(9)} said ${r.left === null ? "no number" : (r.floor ? "≥" : "~") + formatDuration(r.left)}  ${r.basis}`);
  }
}
Date.now = realNow;

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
const report = (label, rows) => {
  const withNumber = rows.filter((r) => r.e !== null);
  const exact = withNumber.filter((r) => !r.floor);
  const line = [`${label}: ${rows.length} estimates`];
  if (exact.length) {
    line.push(`typical error ±${Math.round(median(exact.map((r) => Math.abs(r.e))) * 100)}%`);
    line.push(`${exact.filter((r) => Math.abs(r.e) <= 0.5).length} of ${exact.length} within ±50%`);
    line.push(`${exact.filter((r) => r.e < -0.5).length} far too short`);
  }
  const floors = withNumber.filter((r) => r.floor);
  if (floors.length) line.push(`${floors.length} shown as "at least" (${floors.filter((r) => r.e <= 0).length} held)`);
  if (rows.length - withNumber.length) line.push(`${rows.length - withNumber.length} with no number`);
  console.log(line.join(" · "));
};
console.log("");
report("Tasks of 5 minutes or more", scored.filter((r) => r.long));
report("Shorter tasks", scored.filter((r) => !r.long));
