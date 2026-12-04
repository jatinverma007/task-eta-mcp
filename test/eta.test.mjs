// Unit tests for the estimate, with fixed timestamps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { snapshot } from "../dist/store.js";

const S = 1_000_000;
const task = (steps, extra = {}) => ({ id: "t", title: "T", status: "running", startedAt: S, updatedAt: S, steps, ...extra });

test("equal steps: average time × steps left (unchanged from 1.0)", () => {
  const t = task([
    { title: "a", status: "done", completedAt: S + 10_000 },
    { title: "b", status: "done", completedAt: S + 20_000 },
    { title: "c", status: "pending" },
    { title: "d", status: "pending" },
  ]);
  const snap = snapshot(t, S + 20_000);
  assert.equal(snap.remainingMs, 20_000);
  assert.equal(snap.workDone, 0.5);
});

test("a large step is expected to take 4× a small one", () => {
  const t = task([
    { title: "read", size: "small", status: "done", completedAt: S + 10_000 },
    { title: "build & test", size: "large", status: "pending" },
  ]);
  const snap = snapshot(t, S + 10_000);
  assert.equal(snap.remainingMs, 40_000);
  assert.equal(snap.workDone, 0.2);
});

test("old behaviour would have said 10s; sizes fix the underestimate", () => {
  const t = task([
    { title: "a", size: "small", status: "done", completedAt: S + 5_000 },
    { title: "b", size: "small", status: "done", completedAt: S + 10_000 },
    { title: "c", size: "large", status: "pending" },
    { title: "d", size: "small", status: "pending" },
  ]);
  // 5s per small unit; large (4) + small (1) = 25s.
  assert.equal(snapshot(t, S + 10_000).remainingMs, 25_000);
});

test("skipped steps don't count as remaining work", () => {
  const t = task([
    { title: "a", status: "done", completedAt: S + 10_000 },
    { title: "b", size: "large", status: "skipped", completedAt: S + 10_000 },
    { title: "c", status: "pending" },
  ]);
  assert.equal(snapshot(t, S + 10_000).remainingMs, 10_000);
});

test("the up-front guess is used first, then fades", () => {
  const steps = [
    { title: "a", status: "pending" },
    { title: "b", status: "pending" },
  ];
  const first = snapshot(task(steps, { guessMinutes: 2 }), S);
  assert.equal(first.basis, "guess");
  assert.equal(first.remainingMs, 120_000);
  const after = snapshot(task([{ title: "a", status: "done", completedAt: S + 10_000 }, steps[1]], { guessMinutes: 2 }), S + 10_000);
  assert.equal(after.basis, "measured");
  // Guess 60s/step and measured 10s/step, weighted equally: 35s.
  assert.equal(after.remainingMs, 35_000);
});
