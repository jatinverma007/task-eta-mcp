// Live measurement: command fingerprints, progress from output, the run wrapper, and the
// Claude Code Bash hooks that feed the estimate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { CommandHistory, fingerprint, lineFingerprint, ProgressParser, readLive, splitCommand, wrapCommand, writeLive } from "../dist/live.js";
import { handleHook, hooksConfig, sessionKey } from "../dist/hooks.js";
import { snapshot, TaskStore } from "../dist/store.js";
import { planRemaining, remainingText, stepLeft } from "../dist/format.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const fresh = () => mkdtempSync(join(tmpdir(), "eta-live-"));

test("the same command gets the same fingerprint, whatever is around it", () => {
  const a = lineFingerprint("cd ios && xcodebuild -workspace App.xcworkspace -scheme App -configuration Release archive | xcpretty");
  const b = lineFingerprint("xcodebuild -scheme App -workspace /Users/me/App.xcworkspace -configuration Release archive 2>&1 | tee log");
  assert.equal(a, "xcodebuild workspace=App.xcworkspace scheme=App configuration=Release archive");
  assert.equal(b, "xcodebuild scheme=App workspace=App.xcworkspace configuration=Release archive");
  assert.equal(lineFingerprint("npx jest --runInBand src/foo.test.ts"), "jest");
  assert.equal(lineFingerprint("FOO=1 npm run build"), "npm run build");
  assert.equal(fingerprint(["bundle", "exec", "fastlane", "beta"]), "fastlane beta");
});

test("only the slow part of a command line is wrapped, and tricky shell is left alone", () => {
  assert.equal(wrapCommand("cd ios && pod install && git status", "R run"), "cd ios && R run -- pod install && git status");
  assert.equal(wrapCommand("FOO=1 npm test", "R run"), "FOO=1 R run -- npm test");
  assert.equal(wrapCommand("git status", "R run"), null);
  assert.equal(wrapCommand("echo $(swift build)", "R run"), null);
  assert.equal(wrapCommand("npm test &", "R run"), null);
  assert.equal(wrapCommand("task-eta-mcp run -- npm test", "R run"), null, "already wrapped");
  assert.deepEqual(
    splitCommand(`echo "a && b" ; ls`).map((s) => s.text),
    [`echo "a && b"`, "ls"],
  );
});

test("progress is read from counters and percentages, but only once they move forward", () => {
  const p = new ProgressParser();
  p.feed("Compiling 2026/12 sources\n"); // a date, not progress
  assert.equal(p.fraction, null);
  p.feed("[3/40] Compiling a.swift\n");
  assert.equal(p.fraction, null, "one reading isn't trusted yet");
  p.feed("[4/40] Compiling b.swift\n");
  assert.equal(p.fraction, 0.1);
  p.feed("Downloading  20%\r");
  p.feed("Downloading  45%\r");
  assert.equal(p.fraction, 0.45, "the most recent moving reading wins");
});

test("command history keeps the usual time per command, per project first", () => {
  const h = new CommandHistory(join(fresh(), "c.json"));
  for (const ms of [100_000, 120_000, 110_000]) h.record({ fp: "xcodebuild archive", project: "/a", ms, at: 1 });
  h.record({ fp: "xcodebuild archive", project: "/b", ms: 900_000, at: 1 });
  h.record({ fp: "xcodebuild archive", project: "/a", ms: 500, at: 1 }); // too short to learn from
  assert.equal(h.stats("xcodebuild archive", "/a").medianMs, 110_000);
  assert.equal(h.stats("xcodebuild archive", "/b").medianMs, 900_000);
  assert.equal(h.stats("xcodebuild archive", "/c").n, 4, "unknown project: all runs");
});

test("overrun model: counts down, then keeps a positive, growing time left", () => {
  assert.equal(stepLeft(10_000, 60_000), 50_000);
  assert.equal(stepLeft(48_000, 60_000), 12_000); // the two parts meet at 80%
  assert.equal(stepLeft(60_000, 60_000), 15_000);
  assert.equal(stepLeft(120_000, 60_000), 30_000);
  const plan = { after: 20_000, running: [{ start: 0, expect: 60_000 }] };
  let last = -1;
  for (let t = 0; t <= 200_000; t += 1000) {
    const r = planRemaining(plan, t);
    assert.ok(r > 0);
    if (t > 48_000) assert.ok(r >= last, "after the expected time the estimate never shrinks to nothing");
    last = r;
  }
  assert.match(remainingText({ status: "running", remainingMs: null, basis: "none", left: 2, stalled: false, idleMs: 0 }), /measuring/);
});

test("a build measured live drives the estimate: its usual time, then its own progress", () => {
  const dir = fresh();
  const store = new TaskStore({ dir, project: "/repo/app" });
  const { task } = store.create("Ship", [{ title: "Measure repo", size: "small" }, { title: "Release build", size: "large" }]);
  store.completeStep(task.id, {});
  const t0 = Date.now();
  // No live data yet: two seconds of work say nothing about a release build.
  assert.equal(store.view(store.get(task.id), t0).remainingMs, null);

  // The build has run before in this project: about 4 minutes.
  for (const ms of [230_000, 240_000, 250_000]) store.commands.record({ fp: "xcodebuild archive", project: "/repo/app", ms, at: 1 });
  writeLive(dir, { key: "k1", fp: "xcodebuild archive", label: "xcodebuild archive", startedAt: t0, updatedAt: t0, cwd: "/repo/app/ios", project: "/repo/app/ios", fraction: null });
  let snap = store.view(store.get(task.id), t0 + 60_000);
  assert.equal(snap.basis, "live");
  assert.equal(snap.commands.length, 1);
  assert.ok(Math.abs(snap.remainingMs - 180_000) < 2000, `${snap.remainingMs}`);

  // Now its output says it's half done after 3 minutes: it's slower today, about 6 minutes in total.
  writeLive(dir, { key: "k1", fp: "xcodebuild archive", label: "xcodebuild archive", startedAt: t0, updatedAt: t0 + 180_000, cwd: "/repo/app/ios", fraction: 0.5 });
  snap = store.view(store.get(task.id), t0 + 180_000);
  assert.ok(snap.remainingMs > 60_000 && snap.remainingMs < 200_000, `${snap.remainingMs}`);
  assert.equal(snap.stalled, false);
});

test("Claude Code Bash hooks: note the running command, learn its time, clear on Stop", () => {
  const dir = fresh();
  const base = { session_id: "s1", cwd: "/repo/app", tool_name: "Bash", tool_use_id: "tu1", tool_input: { command: "cd ios && xcodebuild -scheme App build" } };
  assert.match(handleHook({ ...base, hook_event_name: "PreToolUse" }, { dir }), /running xcodebuild scheme=App build/);
  assert.equal(readLive(dir).length, 1);
  assert.equal(readLive(dir)[0].session, sessionKey("s1"));
  assert.match(handleHook({ ...base, hook_event_name: "PostToolUse", duration_ms: 95_000, tool_response: { stdout: "", stderr: "", interrupted: false } }, { dir }), /learned/);
  assert.equal(readLive(dir).length, 0);
  assert.equal(new CommandHistory(join(dir, ".commands.json")).stats("xcodebuild scheme=App build", "/repo/app").medianMs, 95_000);
  // Interrupted runs teach nothing.
  handleHook({ ...base, hook_event_name: "PreToolUse", tool_use_id: "tu2" }, { dir });
  assert.match(handleHook({ ...base, tool_use_id: "tu2", hook_event_name: "PostToolUse", duration_ms: 5000, tool_response: { interrupted: true } }, { dir }), /not learned/);
  // A command left running when Claude stops (killed, say) doesn't linger.
  handleHook({ ...base, hook_event_name: "PreToolUse", tool_use_id: "tu3" }, { dir });
  handleHook({ session_id: "s1", cwd: "/repo/app", hook_event_name: "Stop" }, { dir });
  assert.equal(readLive(dir).length, 0);
});

test("live mode rewrites only slow commands, and never answers the permission question", () => {
  const dir = fresh();
  const out = [];
  const h = (command) => handleHook({ session_id: "s1", cwd: "/r", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: command, tool_input: { command, description: "x" } }, { dir, live: true, runner: "NODE ETA", emit: (o) => out.push(o) });
  assert.equal(h("npm test"), "wrapped");
  assert.equal(out.length, 1);
  const o = out[0].hookSpecificOutput;
  assert.equal(o.hookEventName, "PreToolUse");
  assert.equal(o.updatedInput.command, `NODE ETA run --session ${sessionKey("s1")} -- npm test`);
  assert.equal(o.updatedInput.description, "x", "the rest of the input is kept");
  assert.equal("permissionDecision" in o, false);
  h("git status");
  assert.equal(out.length, 1, "quick commands are left alone");
  const cfg = hooksConfig("task-eta-mcp hook", { live: true });
  assert.equal(cfg.hooks.PreToolUse[0].hooks[0].command, "task-eta-mcp hook --live");
  assert.equal(hooksConfig().hooks.PreToolUse[0].hooks[0].command, "task-eta-mcp hook");
});

test("run wrapper passes output and exit code through, and reports progress while it runs", async () => {
  const dir = fresh();
  const script = `for i in 1 2 3 4; do echo "[$i/4] step"; sleep 0.4; done; echo err >&2; exit 7`;
  const child = spawn(process.execPath, [entry, "run", "--task", "abc", "--", "bash", "-c", script], { env: { ...process.env, TASK_ETA_DIR: dir } });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  await new Promise((r) => setTimeout(r, 1300));
  const live = readLive(dir);
  assert.equal(live.length, 1);
  assert.equal(live[0].taskId, "abc");
  assert.ok(live[0].fraction >= 0.5, JSON.stringify(live[0]));
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 7);
  assert.equal(out, "[1/4] step\n[2/4] step\n[3/4] step\n[4/4] step\n");
  assert.equal(err, "err\n");
  assert.equal(readLive(dir).length, 0, "the entry is removed when it ends");
  assert.equal(new CommandHistory(join(dir, ".commands.json")).load().length, 0, "failed runs aren't learned");
});

test("the range comes from how far off past estimates were, once there are enough", () => {
  const S = 1_000_000;
  const t = { id: "t", title: "T", status: "running", startedAt: S, updatedAt: S, steps: [
    { title: "a", status: "done", completedAt: S + 60_000 },
    { title: "b", status: "pending" },
    { title: "c", status: "pending" },
  ] };
  // Past estimates at this point ran 20% short to 50% long of the truth.
  const calibration = [undefined, undefined, { lo: -0.2, hi: 0.5, n: 20 }, undefined]; // a third done
  const snap = snapshot(t, S + 60_000, () => true, { calibration });
  assert.equal(snap.remainingMs, 120_000);
  assert.equal(snap.rangeLowAt - snap.now, 80_000);
  assert.equal(snap.rangeHighAt - snap.now, 150_000);
});

void readFileSync;
void writeFileSync;

test("a step with a slightly different name uses the same step's history", async () => {
  const { similarKey, stepKey } = await import("../dist/format.js");
  const known = [stepKey("Release build: with CocoaPods"), stepKey("Run unit tests")];
  assert.equal(similarKey(stepKey("Release build: after CocoaPods removal"), known), known[0]);
  assert.equal(similarKey(stepKey("Release notes draft"), known), undefined);
  assert.equal(similarKey(stepKey("Build"), known), undefined);
});
