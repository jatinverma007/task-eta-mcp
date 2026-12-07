import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from "node:fs";
import { join, sep } from "node:path";
import { CommandHistory, readLive, type LiveEntry } from "./live.js";
import { homedir } from "node:os";

import { VERSION } from "./version.js";
import { planRemaining, similarKey, SIZE_WEIGHT, statusLine, stepKey, stepKind, stepLeft, type StepKind, type HistoryStats, type LiveCommand, type LivePlan, type Prediction, type StepSize, type Snapshot, type Step, type StepStatus, type Task, type TaskStatus } from "./format.js";
export * from "./format.js";

/** A planned step: a plain title, or a title with a size. */
export type PlannedStep = string | { title: string; size?: StepSize; ref?: string };

function toStep(p: PlannedStep): Step {
  const title = clip(typeof p === "string" ? p : p.title);
  const size = typeof p === "string" ? undefined : p.size;
  const step: Step = size && size !== "medium" ? { title, status: "pending", size } : { title, status: "pending" };
  if (typeof p !== "string" && p.ref) step.ref = clip(p.ref);
  return step;
}

export const LIMITS = { maxTasks: 1000, maxSteps: 100, maxText: 200, ttlMs: 24 * 60 * 60 * 1000 };

/** How far off past estimates were at each point of a task: 20th and 80th percentile of the error. */
export type Calibration = ({ lo: number; hi: number; n: number } | undefined)[];

/** Accuracy-report buckets by share of work done: at the start, under 1/3, 1/3–2/3, over 2/3. */
export const bucketOf = (w: number) => (w === 0 ? 0 : w < 1 / 3 ? 1 : w < 2 / 3 ? 2 : 3);

export const TIMING = {
  /** Measured speed alone needs this much real work behind it before predicting heavier steps. */
  minEvidenceMs: 45_000,
  /** Finished tasks needed at a point of a task before the accuracy log sizes the range. */
  calibrationMin: 8,
  /** Steps finished within this long of each other were ticked off together, not timed one by one. */
  burstMs: 3000,
  /** Steps running in parallel (subagents) often report nothing for a long time. */
  parallelStallMs: 30 * 60 * 1000,
  /** All steps done but finish_task never called: show as done after this long. */
  autoFinishMs: 2 * 60 * 1000,
  /** No update at all for this long: show as interrupted. */
  idleCloseMs: 2 * 60 * 60 * 1000,
  /** Never call a task stalled sooner than this… */
  minStallMs: 15 * 60 * 1000,
  /** …or before this many times the current step's expected duration. */
  stallFactor: 3,
  /** Before any step has finished there is no expectation; wait this long. */
  firstStepStallMs: 30 * 60 * 1000,
  /** A repeated start_task with the same plan within this window continues the existing task. */
  duplicateWindowMs: 10 * 60 * 1000,
  /** A task with no progress this long, after the same app started a newer one, is shown as replaced. */
  replacedAfterMs: 10 * 60 * 1000,
};

/** History key for a project named by the AI ("My App" and "my-app" are the same project). */
export function projectKey(name?: string): string | undefined {
  const k = name ? stepKey(name).slice(0, 60) : "";
  return k ? `name:${k}` : undefined;
}

/**
 * How far off estimates usually are at each point of a task, until this computer has scored
 * enough tasks of its own: wide at the start, narrower near the end. From replays of real tasks.
 */
const DEFAULT_CALIBRATION: { lo: number; hi: number }[] = [
  { lo: -0.6, hi: 1.5 },
  { lo: -0.55, hi: 1.2 },
  { lo: -0.45, hi: 0.8 },
  { lo: -0.3, hi: 0.5 },
];

/** Estimates are scored per version of the estimator, so an old one's errors don't size the new one's range. */
export const ESTIMATOR = 2;

/** True unless the process is known to have exited. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Thrown when a call leaves out task_id and more than one task could be meant. */
export class AmbiguousTaskError extends Error {
  constructor(readonly candidates: Task[]) {
    super(
      `${candidates.length} tasks are running; pass task_id:\n` +
        candidates.map((t) => `${t.id}: ${t.title}`).join("\n"),
    );
  }
}

function percentile(sorted: number[], p: number): number {
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  return sorted[lo] + (sorted[Math.ceil(i)] - sorted[lo]) * (i - lo);
}

const clip = (s: string) => s.trim().slice(0, LIMITS.maxText);

/**
 * ETA = time of the last finished step + average step time × steps left.
 * If the agent gave an up-front guess, it counts as one extra "sample" so the
 * first few estimates don't swing wildly, and it fades out as real steps finish.
 */
export function snapshot(
  task: Task,
  now = Date.now(),
  alive: (pid: number) => boolean = processAlive,
  extra: { replaced?: boolean; history?: HistoryStats; commands?: LiveCommand[]; calibration?: Calibration } = {},
): Snapshot {
  const total = task.steps.length;
  const finishedSteps = task.steps.filter((s) => s.status !== "pending");
  const done = task.steps.filter((s) => s.status === "done").length;
  const resolved = finishedSteps.length;

  const lastAt = finishedSteps.reduce((t, s) => Math.max(t, s.completedAt ?? 0), task.startedAt);

  // Work is measured in size units (small 1, medium 2, large 4), so a large step
  // is expected to take about four times as long as a small one.
  const w = (st: Step) => SIZE_WEIGHT[st.size ?? "medium"];
  const totalUnits = task.steps.filter((s) => s.status !== "skipped" && s.status !== "unreached").reduce((a, s) => a + w(s), 0);
  const doneUnits = task.steps.filter((s) => s.status === "done").reduce((a, s) => a + w(s), 0);
  const leftUnits = task.steps.filter((s) => s.status === "pending").reduce((a, s) => a + w(s), 0);

  const guessPerUnit = task.guessMinutes && totalUnits > 0 ? (task.guessMinutes * 60000) / totalUnits : null;
  const doneMs = lastAt - task.startedAt;
  const measuredPerUnit = doneUnits > 0 ? doneMs / doneUnits : null;
  // The agent's guess counts as one typical step's worth of evidence and fades as real steps finish.
  const priorUnits = total > 0 ? totalUnits / Math.max(1, task.steps.filter((s) => s.status !== "skipped" && s.status !== "unreached").length) : 2;

  // A few seconds of quick steps say nothing about a build coming later. Measured speed is only
  // trusted on its own after enough real time, or when nothing heavier than what's done is left.
  const maxDoneW = Math.max(0, ...task.steps.filter((s) => s.status === "done").map(w));
  // A step whose command is being measured live doesn't need the measured speed.
  const measuredLive = (extra.commands ?? []).some((c) => c.expectMs !== null);
  const firstPending = task.steps.find((s) => s.status === "pending");
  const coveredLive = (s: Step) => measuredLive && (s.startedAt !== undefined || s === firstPending);
  const heavierAhead = task.steps.some((s) => s.status === "pending" && !coveredLive(s) && w(s) > maxDoneW);
  const enoughEvidence = doneUnits > 0 && (doneMs >= TIMING.minEvidenceMs || !heavierAhead);

  // Past runs in this project are a better starting point than a guess; both fade as real steps finish.
  const histPerUnit = extra.history?.perUnitMs ?? null;
  const priorPerUnit = histPerUnit ?? guessPerUnit;
  const priorWeight = histPerUnit !== null ? priorUnits * 2 : priorUnits;
  let perUnit: number | null = null;
  let basis: Snapshot["basis"] = "none";
  if (measuredPerUnit !== null && priorPerUnit !== null) {
    perUnit = (priorPerUnit * priorWeight + measuredPerUnit * doneUnits) / (priorWeight + doneUnits);
    basis = "measured";
  } else if (measuredPerUnit !== null && enoughEvidence) {
    perUnit = measuredPerUnit;
    basis = "measured";
  } else if (histPerUnit !== null) {
    perUnit = histPerUnit;
    basis = "history";
  } else if (guessPerUnit !== null) {
    perUnit = guessPerUnit;
    basis = "guess";
  }

  // A step done before in this project ("Build and run tests") uses its usual time, also under a
  // slightly different title.
  const stepMs = extra.history?.stepMs ?? {};
  const known = (st: Step): number | undefined => {
    const k = stepKey(st.title);
    if (stepMs[k] !== undefined) return stepMs[k];
    const near = similarKey(k, Object.keys(stepMs));
    return near ? stepMs[near] : undefined;
  };
  // A step's duration runs from the previous finish (or the task start) to its own finish.
  // A step with its own start time ran from then.
  const durations = new Map<Step, number>();
  let prev = task.startedAt;
  for (const st of [...finishedSteps].filter((x) => x.status !== "unreached").sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))) {
    const from = st.startedAt ?? prev;
    durations.set(st, Math.max(0, (st.completedAt ?? from) - from));
    prev = st.completedAt ?? prev;
  }

  // Builds and test runs go at their own speed, nothing like the AI's reading and editing. Each
  // kind of step is timed from steps of that kind: in this task, and in past runs.
  const unmeasured = new Set<Exclude<StepKind, "work">>();
  const guessed = new Set<StepKind>();
  const kindRates = new Map<StepKind, number | null>();
  const kindRate = (kind: StepKind): number | null => {
    if (kindRates.has(kind)) return kindRates.get(kind)!;
    const doneK = task.steps.filter((s) => s.status === "done" && stepKind(s.title) === kind);
    const unitsK = doneK.reduce((a, s) => a + w(s), 0);
    const msK = doneK.reduce((a, s) => a + (durations.get(s) ?? 0), 0);
    const heavier = task.steps.some((s) => s.status === "pending" && stepKind(s.title) === kind && !coveredLive(s) && w(s) > Math.max(0, ...doneK.map(w)));
    const measured = unitsK > 0 && (msK >= TIMING.minEvidenceMs || !heavier) ? msK / unitsK : null;
    const hist = extra.history?.kindMs?.[kind] ?? (kind === "work" ? histPerUnit : null);
    const prior = hist ?? guessPerUnit;
    let rate: number | null = null;
    if (measured !== null && prior !== null) {
      const pw = hist !== null ? priorUnits * 2 : priorUnits;
      rate = (prior * pw + measured * unitsK) / (pw + unitsK);
    } else rate = measured ?? prior;
    if (measured === null && hist === null && prior !== null) guessed.add(kind);
    kindRates.set(kind, rate);
    return rate;
  };
  let usedGuess = false;
  const expectOf = (st: Step, note = false): number | null => {
    const k = known(st);
    if (k !== undefined) return k;
    const kind = stepKind(st.title);
    const rate = kindRate(kind);
    if (rate !== null) {
      if (note && guessed.has(kind)) usedGuess = true;
      return rate * w(st);
    }
    // Nothing is known about this kind of step yet: the general speed is only a minimum for it.
    if (note && kind !== "work" && perUnit !== null) unmeasured.add(kind);
    return perUnit !== null ? perUnit * w(st) : null;
  };
  const avgStepMs = perUnit !== null ? perUnit * SIZE_WEIGHT.medium : null;

  const left = total - resolved;

  // What to show can differ from what's stored: tasks nobody finished shouldn't look live forever.
  // Nothing here is written back, so the AI can still continue the task by its id.
  const commands = task.status === "running" ? extra.commands ?? [] : [];
  const lastCommand = Math.max(0, ...commands.map((c) => c.startedAt));
  const lastActivity = Math.max(task.updatedAt, lastAt, lastCommand);
  const idleMs = Math.max(0, now - lastActivity);
  let status = task.status;
  let finishedAt = task.finishedAt;
  let autoStatus: Snapshot["autoStatus"];
  if (status === "running") {
    if (left === 0 && idleMs > TIMING.autoFinishMs) {
      [status, finishedAt, autoStatus] = ["done", lastActivity, "auto-finished"];
    } else if (idleMs > TIMING.idleCloseMs && !commands.length) {
      [status, finishedAt, autoStatus] = ["interrupted", lastActivity, "idle"];
    } else if (task.ownerPid && task.ownerPid !== process.pid && !alive(task.ownerPid)) {
      [status, finishedAt, autoStatus] = ["interrupted", lastActivity, "app-closed"];
    } else if (extra.replaced) {
      [status, finishedAt, autoStatus] = ["interrupted", lastActivity, "replaced"];
    }
  }

  // Steps running now: the ones started explicitly (several at once with subagents), or else
  // the first unfinished step, running since the last one finished.
  const runningSteps = task.steps.filter((s) => s.status === "pending" && s.startedAt !== undefined);
  const currentIdx = status === "running" && !runningSteps.length ? task.steps.findIndex((s) => s.status === "pending") : -1;
  const active = status === "running" ? (runningSteps.length ? runningSteps : currentIdx >= 0 ? [task.steps[currentIdx]] : []) : [];
  const startOf = (st: Step) => st.startedAt ?? lastAt;
  // A command measured live (its progress, or its usual time) says when the step running it ends.
  const cmdEnds = commands.filter((c) => c.expectMs !== null).map((c) => c.startedAt + c.expectMs!);
  const cmdEnd = cmdEnds.length ? Math.max(...cmdEnds) : null;
  const running = active.map((st) => {
    const viaCommand = cmdEnd !== null && commands.some((c) => c.startedAt >= startOf(st) - 1000) ? cmdEnd - startOf(st) : null;
    return { start: startOf(st), expect: viaCommand ?? expectOf(st, true), live: viaCommand !== null };
  });
  let after: number | null = 0;
  let usedHistory = false;
  for (const st of task.steps) {
    if (st.status !== "pending" || active.includes(st)) continue;
    const e = expectOf(st, true);
    if (known(st) !== undefined) usedHistory = true;
    if (e === null) {
      after = null;
      break;
    }
    after += e;
  }
  for (const st of active) if (known(st) !== undefined) usedHistory = true;
  const runningKnown = running.every((r) => r.expect !== null);
  const plan: LivePlan | null = status === "running" && left > 0 && runningKnown && after !== null ? { after: Math.round(after), running: running.map((r) => ({ start: r.start, expect: Math.round(r.expect!) })) } : null;
  const currentLeftMs = status === "running" && running.length && runningKnown ? Math.round(Math.max(...running.map((r) => stepLeft(now - r.start, r.expect!)))) : null;
  const overrun = running.some((r) => r.expect !== null && now - r.start > r.expect);
  const atLeast = plan && unmeasured.size ? [...unmeasured].sort() : undefined;
  if (running.some((r) => r.live)) basis = "live";
  // Part of the time left rests only on the AI's own up-front guess: say so.
  else if (usedGuess && plan) basis = "guess";
  else if (basis === "none" && usedHistory && plan) basis = "history";

  let etaAt: number | null = null;
  let remainingMs: number | null = null;
  if (status !== "running") {
    etaAt = finishedAt ?? now;
    remainingMs = 0;
  } else if (left === 0) {
    etaAt = lastAt;
    remainingMs = 0;
  } else if (plan) {
    remainingMs = planRemaining(plan, now);
    etaAt = now + remainingMs;
  }

  const elapsedMs = (finishedAt ?? now) - task.startedAt;
  const current = currentIdx >= 0 ? task.steps[currentIdx].title : status === "running" ? runningSteps[0]?.title : undefined;

  // A likely window around the estimate. Best: from how far off past estimates were at this point
  // of a task (the accuracy log). Otherwise, from how much this task's step speeds vary.
  let rangeLowAt: number | undefined;
  let rangeHighAt: number | undefined;
  const workDone = totalUnits > 0 ? doneUnits / totalUnits : 0;
  if (status === "running" && remainingMs !== null && remainingMs > 0 && !atLeast) {
    const own = extra.calibration?.[bucketOf(workDone)];
    // A command measured live is far more exact than the usual estimate; no range for it.
    const cal = own && own.n >= TIMING.calibrationMin ? own : basis === "live" ? undefined : DEFAULT_CALIBRATION[bucketOf(workDone)];
    let lo: number | undefined;
    let hi: number | undefined;
    if (cal) {
      // e = (estimated − actual) ÷ actual time left, so actual = estimate ÷ (1 + e).
      const clamp = (x: number) => Math.min(4, Math.max(-0.8, x));
      lo = remainingMs / (1 + clamp(cal.hi));
      hi = remainingMs / (1 + clamp(cal.lo));
    }
    if (lo !== undefined && hi !== undefined) {
      lo = Math.min(lo, remainingMs);
      hi = Math.max(hi, remainingMs);
      if (hi - lo >= 20_000 && hi >= 1.5 * Math.max(1000, lo)) [rangeLowAt, rangeHighAt] = [Math.round(now + lo), Math.round(now + hi)];
    }
  }

  // Stalled: running, but silent for far longer than the current step should take. A command
  // being measured live means the work is visibly going on, so it's never stalled.
  let stalled = false;
  if (status === "running" && left > 0 && !commands.length) {
    let limit: number;
    if (runningSteps.length > 1) {
      // Parallel work (subagents) can be silent for a long time; allow for its slowest step.
      const longest = Math.max(0, ...runningSteps.map((s) => expectOf(s) ?? 0));
      limit = Math.max(TIMING.parallelStallMs, TIMING.stallFactor * longest);
    } else {
      const cur = runningSteps[0] ?? task.steps[currentIdx];
      const expected = cur ? expectOf(cur) : null;
      // A build or test run of unknown length gets the longer wait: those are often silent for a while.
      const unknownSlow = !!cur && stepKind(cur.title) !== "work" && known(cur) === undefined && kindRate(stepKind(cur.title)) === null;
      limit = expected === null || unknownSlow ? Math.max(TIMING.firstStepStallMs, TIMING.stallFactor * (expected ?? 0)) : Math.max(TIMING.minStallMs, TIMING.stallFactor * expected);
    }
    stalled = idleMs > limit;
  }

  const shownSteps = task.steps.map((st) => (status === "interrupted" && st.status === "pending" ? { ...st, status: "unreached" as const } : st));

  const snap: Snapshot = {
    id: task.id,
    title: task.title,
    status,
    startedAt: task.startedAt,
    finishedAt,
    now,
    elapsedMs,
    done,
    total,
    left,
    parallel: status === "running" && runningSteps.length > 1 ? runningSteps.length : 0,
    skipped: task.steps.filter((s) => s.status === "skipped").length,
    currentStep: current,
    source: task.source,
    steps: shownSteps.map((st, i) => ({
      title: st.title,
      status: st.status,
      size: st.size,
      note: st.note,
      durationMs: durations.get(task.steps[i]),
      startedAt: status !== "running" || st.status !== "pending" ? undefined : st.startedAt ?? (i === currentIdx ? lastAt : undefined),
    })),
    avgStepMs,
    workDone,
    etaAt,
    remainingMs,
    plan,
    atLeast: status === "running" ? atLeast : undefined,
    overrun: status === "running" && overrun,
    currentLeftMs,
    commands,
    basis,
    stalled,
    idleMs,
    rangeLowAt,
    rangeHighAt,
    autoStatus,
    statusLine: "",
  };
  snap.statusLine = statusLine(snap);
  return snap;
}

/**
 * In-memory store. With a directory, every change is also written to
 * <dir>/<id>.json so a dashboard served by another process (another Codex or
 * Claude session on the same computer) can show it too.
 */
interface HistoryEntry {
  /** stepKey of the title */
  k: string;
  /** size units (small 1, medium 2, large 4) */
  u: number;
  ms: number;
  at: number;
  /** Kind of step, for entries without a title (several steps of one kind ticked off together). */
  c?: StepKind;
}
type HistoryData = { v: 1; projects: Record<string, HistoryEntry[]> };

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};

/**
 * How long finished steps took, per project, kept on this computer only. Medians
 * keep one slow step (a long approval wait) from skewing the estimate.
 */
export class History {
  static readonly PER_PROJECT = 300;
  static readonly ALL = "*";
  private cache?: { mtime: number; data: HistoryData };

  constructor(private file: string) {}

  private load(): HistoryData {
    try {
      const mtime = statSync(this.file).mtimeMs;
      if (this.cache?.mtime === mtime) return this.cache.data;
      const data = JSON.parse(readFileSync(this.file, "utf8")) as HistoryData;
      if (data?.v !== 1 || typeof data.projects !== "object") throw new Error("bad history");
      this.cache = { mtime, data };
      return data;
    } catch {
      return { v: 1, projects: {} };
    }
  }

  /** An empty title records only the rate per size unit (used for steps ticked off together). */
  record(project: string | undefined, title: string, units: number, ms: number, kind?: StepKind) {
    // Ignore blips and anything that looks like the computer was left alone.
    if (units <= 0 || ms < 1000 || ms > 3 * 60 * 60 * 1000) return;
    const data = this.load();
    const entry: HistoryEntry = { k: title ? stepKey(title) : "", u: units, ms: Math.round(ms), at: Date.now() };
    if (!title && kind) entry.c = kind;
    for (const key of project ? [project, History.ALL] : [History.ALL]) {
      const list = (data.projects[key] ??= []);
      list.push(entry);
      if (list.length > History.PER_PROJECT) list.splice(0, list.length - History.PER_PROJECT);
    }
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(data));
      renameSync(tmp, this.file);
      this.cache = undefined;
    } catch {
      // History is a nice-to-have; never fail a tool call over it.
    }
  }

  stats(project?: string): HistoryStats {
    const data = this.load();
    const mine = project ? data.projects[project] ?? [] : [];
    const all = data.projects[History.ALL] ?? [];
    // Time per unit over a set of steps: total time ÷ total units. Step times vary a lot, and a
    // task's length is the sum of its steps, so the few long ones must count (a median of
    // step speeds says every task is quick).
    const rate = (xs: HistoryEntry[]) => xs.reduce((a, e) => a + e.ms, 0) / xs.reduce((a, e) => a + e.u, 0);
    const pool = mine.length >= 3 ? mine.slice(-60) : all.length >= 5 ? all.slice(-100) : [];
    const perUnitMs = pool.length ? rate(pool) : undefined;
    const kindOf = (e: HistoryEntry): StepKind | undefined => e.c ?? (e.k ? stepKind(e.k) : undefined);
    const kindMs: Partial<Record<StepKind, number>> = {};
    for (const kind of ["build", "test", "work"] as const) {
      const own = mine.slice(-100).filter((e) => kindOf(e) === kind);
      const any = all.slice(-200).filter((e) => kindOf(e) === kind);
      let use: HistoryEntry[];
      // The AI's own work goes at a similar pace everywhere, so other projects' steps count until
      // this one has enough. A build or test run takes seconds in one repo and ten minutes in
      // another: only this project's own runs say anything (one is already worth using).
      if (kind === "work") use = own.length >= 5 ? own : any.length >= 3 ? any : [];
      else use = project ? own : any.length >= 3 ? any : [];
      if (use.length) kindMs[kind] = rate(use);
    }
    // Per-step times only from this project: "Build and run tests" differs a lot between repos.
    const byKey = new Map<string, number[]>();
    for (const e of (project ? mine : all).slice(-200)) if (e.k) byKey.set(e.k, [...(byKey.get(e.k) ?? []), e.ms]);
    const stepMs: Record<string, number> = {};
    for (const [k, ms] of byKey) if (ms.length >= 2) stepMs[k] = Math.round(median(ms.slice(-10)));
    return { perUnitMs, kindMs, stepMs };
  }
}

/** One finished task, scored: how far each estimate was off. */
export interface AccuracyEntry {
  at: number;
  project?: string;
  /** Total time the task took. */
  ms: number;
  steps: number;
  /** Version of the estimator that made the estimates (absent: the first one). */
  m?: number;
  /** w: share of work done when the estimate was made; e: (estimated − actual finish) ÷ time that was left. */
  points: { w: number; b: Prediction["basis"]; e: number }[];
}

/**
 * Keeps a score of past estimates so you can see how good they are, on this computer only.
 * A positive error means the estimate was too long (the task finished early).
 */
export class Accuracy {
  static readonly MAX = 500;
  private cal: { mtime: number; value: Calibration } | null = null;
  constructor(private file: string) {}

  /**
   * How far off past estimates were at each point of a task (20th and 80th percentile of
   * the error), so the range shown reflects how this estimator actually does for this user.
   */
  calibration(): Calibration {
    let mtime = 0;
    try {
      mtime = statSync(this.file).mtimeMs;
    } catch {
      return [];
    }
    if (this.cal?.mtime === mtime) return this.cal.value;
    const entries = this.load().filter((en) => en.m === ESTIMATOR).slice(-200);
    const value: Calibration = [0, 1, 2, 3].map((b) => {
      const errs = entries
        .map((en) => en.points.find((p) => bucketOf(p.w) === b && p.b !== "guess" && p.b !== "floor")?.e)
        .filter((e): e is number => typeof e === "number")
        .sort((a, z) => a - z);
      return errs.length ? { lo: percentile(errs, 0.2), hi: percentile(errs, 0.8), n: errs.length } : undefined;
    });
    this.cal = { mtime, value };
    return value;
  }

  load(): AccuracyEntry[] {
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(data?.entries) ? data.entries : [];
    } catch {
      return [];
    }
  }

  record(task: Task) {
    const end = task.finishedAt;
    if (!end || !task.predictions?.length) return;
    const points = task.predictions
      .map((p) => ({ p, left: end - p.at }))
      // Estimates made in the last few seconds say little; skip them.
      .filter(({ left }) => left >= 10_000)
      .map(({ p, left }) => ({ w: p.w, b: p.basis, e: Math.round(((p.etaAt - end) / left) * 1000) / 1000 }));
    if (!points.length) return;
    const entries = this.load();
    entries.push({ at: end, project: task.project, ms: end - task.startedAt, steps: task.steps.length, m: ESTIMATOR, points });
    if (entries.length > Accuracy.MAX) entries.splice(0, entries.length - Accuracy.MAX);
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, entries }));
      renameSync(tmp, this.file);
    } catch {
      // Scoring is a nice-to-have; never fail a tool call over it.
    }
  }
}

/** A plain-text table of how accurate past estimates were, by how far along the task was. */
export function accuracyReport(everything: AccuracyEntry[]): string {
  const entries = everything.filter((en) => en.m === ESTIMATOR);
  const older = everything.length - entries.length;
  const olderNote = older ? `${older} earlier task${older === 1 ? " was" : "s were"} scored with an older estimator and ${older === 1 ? "isn't" : "aren't"} counted.\n` : "";
  if (!entries.length && older) return `No tasks scored with this version's estimator yet. ${olderNote}`;
  if (!entries.length) return "No finished tasks scored yet. Accuracy is recorded when a task is finished with finish_task (or by the hooks).\n";
  const buckets: [string, (w: number) => boolean][] = [
    ["At the start", (w) => w === 0],
    ["Under 1/3 done", (w) => w > 0 && w < 1 / 3],
    ["1/3 to 2/3 done", (w) => w >= 1 / 3 && w < 2 / 3],
    ["Over 2/3 done", (w) => w >= 2 / 3],
  ];
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const rows = buckets.map(([label, inB]) => {
    // One estimate per task per row (the first one), so long tasks don't count many times.
    const errs = entries.map((en) => en.points.find((p) => inB(p.w) && p.b !== "floor")?.e).filter((e): e is number => e !== undefined);
    if (!errs.length) return [label, "0", "–", "–", "–"];
    const typical = median(errs.map(Math.abs));
    const bias = median(errs);
    const within = errs.filter((e) => Math.abs(e) <= 0.25).length;
    const tendency = bias > 0.05 ? "too long" : bias < -0.05 ? "too short" : "about right";
    return [label, String(errs.length), `±${pct(typical)}`, `${within} of ${errs.length}`, tendency];
  });
  const head = ["", "tasks", "typical error", "within ±25%", "estimates ran"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("   ").trimEnd();
  return [
    `task-eta accuracy · ${entries.length} finished task${entries.length === 1 ? "" : "s"}`,
    "",
    line(head),
    ...rows.map(line),
    "",
    "Error: how far off the finish time was, as a share of the time that was still left.",
    ...(olderNote ? [olderNote.trim()] : []),
    "",
  ].join("\n");
}

export interface StoreOptions {
  /** Also save tasks here so one dashboard can show every session on this computer. */
  dir?: string;
  /** Never guess which task a call means (remote mode, where many people share one server). */
  requireId?: boolean;
  /** Folder the AI app runs in; step times are learned per project. */
  project?: string;
  /** Don't tie tasks to this process (hooks run as short-lived processes; the session ending finishes the task). */
  noOwner?: boolean;
}

export class TaskStore {
  /** Tasks this process started or has continued. */
  private tasks = new Map<string, Task>();
  private lastId: string | null = null;
  private dir?: string;
  private requireId: boolean;
  private project?: string;
  private noOwner: boolean;
  readonly history?: History;
  readonly accuracy?: Accuracy;
  readonly commands?: CommandHistory;

  constructor(opts: StoreOptions = {}) {
    this.dir = opts.dir;
    this.requireId = !!opts.requireId;
    this.project = opts.project;
    this.noOwner = !!opts.noOwner;
    if (this.dir) {
      mkdirSync(this.dir, { recursive: true });
      this.history = new History(join(this.dir, ".history.json"));
      this.accuracy = new Accuracy(join(this.dir, ".accuracy.json"));
      this.commands = new CommandHistory(join(this.dir, ".commands.json"));
    }
  }

  /** Commands running now that belong to this task, with what's known about how long they take. */
  private liveCommands(t: Task, now: number, all: Task[]): LiveCommand[] {
    if (!this.dir || t.status !== "running") return [];
    const entries = readLive(this.dir, now);
    if (!entries.length) return [];
    const running = all.filter((u) => u.status === "running");
    const under = (cwd: string | undefined, project: string | undefined) => !!cwd && !!project && (cwd === project || cwd.startsWith(project + sep));
    const mine = (e: LiveEntry) => {
      if (e.taskId) return e.taskId === t.id;
      if (e.session) return e.session === t.session;
      // Unlinked: the running task in that folder, or the only running task.
      const inFolder = running.filter((u) => under(e.cwd, u.project));
      if (inFolder.length) return inFolder.sort((a, z) => z.updatedAt - a.updatedAt)[0].id === t.id;
      return running.length === 1 && running[0].id === t.id;
    };
    return entries
      .filter((e) => mine(e) && e.startedAt >= t.startedAt - 5000)
      .map((e) => {
        const elapsed = Math.max(0, now - e.startedAt);
        const past = this.commands?.stats(e.fp, e.project ?? t.project);
        let fraction = e.fraction ?? null;
        if (fraction === null && past?.medianLines && e.lines) fraction = Math.min(0.95, e.lines / past.medianLines);
        let expectMs: number | null = past?.medianMs ?? null;
        // Progress the command reports itself beats its past runs once it has moved a bit.
        if (e.fraction != null && e.fraction >= 0.05 && elapsed >= 3000) {
          const fromProgress = elapsed / e.fraction;
          expectMs = expectMs === null ? fromProgress : e.fraction * fromProgress + (1 - e.fraction) * expectMs;
        }
        return { label: e.label, startedAt: e.startedAt, fraction, expectMs: expectMs === null ? null : Math.round(expectMs) };
      });
  }

  /** Saves to this computer (local mode), so commands run through `task-eta-mcp run` can be seen. */
  get local(): boolean {
    return !!this.dir;
  }

  private isLive(t: Task, now = Date.now(), all?: Task[]) {
    return t.status === "running" && this.view(t, now, all).status === "running";
  }

  /**
   * What a task looks like right now, including whether it was replaced: no progress for
   * a while, and the same app has since started a newer task (the AI changed its plan and
   * started over instead of updating this one).
   */
  view(t: Task, now = Date.now(), all: Task[] = this.list()): Snapshot {
    let replaced = false;
    const resolved = t.steps.some((s) => s.status !== "pending");
    if (t.status === "running" && !resolved && now - t.updatedAt > TIMING.replacedAfterMs) {
      replaced = all.some((u) => u.id !== t.id && u.source === t.source && u.ownerPid === t.ownerPid && u.session === t.session && u.startedAt > t.updatedAt);
    }
    return snapshot(t, now, processAlive, {
      replaced,
      history: this.history?.stats(t.project),
      commands: this.liveCommands(t, now, all),
      calibration: this.accuracy?.calibration(),
    });
  }

  /**
   * Picks up changes made by another process (the dashboard's Close button, or Clear
   * finished) so this process never writes back a stale copy.
   */
  private sync() {
    if (!this.dir) return;
    for (const [id, mine] of this.tasks) {
      const onDisk = this.readFile(id);
      if (!onDisk) this.tasks.delete(id);
      else if (onDisk.updatedAt > mine.updatedAt) this.tasks.set(id, onDisk);
    }
  }

  static defaultDir(): string {
    return process.env.TASK_ETA_DIR || join(homedir(), ".task-eta", "tasks");
  }

  /**
   * Starts a task. If the same plan was started in the last few minutes and is still
   * running (a retry, or a new model picking the work back up), that task is returned
   * instead, with reused = true.
   */
  create(title: string, steps: PlannedStep[], guessMinutes?: number, source?: string, session?: string, projectName?: string): { task: Task; reused: boolean } {
    this.prune();
    this.sync();
    const now = Date.now();
    const planned = steps.slice(0, LIMITS.maxSteps).map(toStep).filter((s) => s.title);
    if (!planned.length) throw new Error("Give at least one step with a title.");
    const norm = (x: string) => x.trim().toLowerCase();
    const sig = JSON.stringify([norm(clip(title) || "Task"), planned.map((p) => norm(p.title))]);
    const all = this.list();
    for (const t of this.tasks.values()) {
      if (now - t.startedAt > TIMING.duplicateWindowMs || !this.isLive(t, now, all)) continue;
      if (JSON.stringify([norm(t.title), t.steps.map((p) => norm(p.title))]) === sig) {
        this.lastId = t.id;
        return { task: t, reused: true };
      }
    }
    const task: Task = {
      id: randomBytes(6).toString("base64url"),
      title: clip(title) || "Task",
      status: "running",
      startedAt: now,
      updatedAt: now,
      guessMinutes: guessMinutes && guessMinutes > 0 ? guessMinutes : undefined,
      source: source ? clip(source) : undefined,
      // The folder the app runs in when there is one; otherwise the name the AI gave (apps
      // like Claude Desktop don't run in a project folder).
      project: this.project ?? projectKey(projectName),
      v: VERSION,
      ownerPid: this.dir && !this.noOwner ? process.pid : undefined,
      session,
      steps: planned,
    };
    this.tasks.set(task.id, task);
    this.lastId = task.id;
    // Saved first: scoring re-reads the task folder and would drop a task not yet on disk.
    this.persist(task);
    if (this.predict(task)) this.persist(task);
    return { task, reused: false };
  }

  /**
   * Looks up a task. Without an id it only picks one when that's unambiguous:
   * the single task this process has running. With several running (one server
   * shared by many chats, as in Claude Desktop) it refuses rather than guess.
   */
  get(id?: string): Task {
    this.sync();
    if (id) {
      // Tasks owned by another process are re-read each time so they stay current.
      const task = this.tasks.get(id) ?? this.readFile(id);
      if (!task) throw new Error(`No task with id "${id}". Call start_task first.`);
      return task;
    }
    if (this.requireId) throw new Error("Pass the task_id that start_task returned.");
    const all = this.list();
    const live = [...this.tasks.values()].filter((t) => this.isLive(t, Date.now(), all)).sort((a, b) => b.startedAt - a.startedAt);
    if (live.length > 1) throw new AmbiguousTaskError(live);
    const task = live[0] ?? (this.lastId ? this.tasks.get(this.lastId) : undefined);
    if (!task) throw new Error("No task is running. Call start_task first.");
    return task;
  }

  /** Running tasks this process knows about, newest first. */
  running(): Task[] {
    this.sync();
    const all = this.list();
    return [...this.tasks.values()].filter((t) => this.isLive(t, Date.now(), all)).sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Takes over a task (e.g. after a restart) so changes are saved under this process. */
  private adopt(task: Task): Task {
    if (this.dir && !this.noOwner) task.ownerPid = process.pid;
    this.tasks.set(task.id, task);
    this.lastId = task.id;
    return task;
  }

  completeStep(id: string | undefined, opts: { step?: number; note?: string; skip?: boolean }): Task {
    const task = this.adopt(this.get(id));
    if (task.status !== "running") throw new Error(`Task "${task.title}" is already ${task.status}.`);
    const idx = opts.step !== undefined ? opts.step - 1 : task.steps.findIndex((s) => s.status === "pending");
    const step = task.steps[idx];
    if (!step) throw new Error(opts.step !== undefined ? `There is no step ${opts.step}; the task has ${task.steps.length} steps.` : "Every step is already finished. Call add_steps or finish_task.");
    if (step.status !== "pending") throw new Error(`Step ${idx + 1} ("${step.title}") is already ${step.status}.`);
    const prev = task.steps.reduce((t, s) => (s !== step && s.status !== "pending" && s.completedAt ? Math.max(t, s.completedAt) : t), task.startedAt);
    step.status = opts.skip ? "skipped" : "done";
    step.completedAt = Date.now();
    if (!opts.skip) this.learn(task, step, prev);
    if (opts.note) step.note = clip(opts.note);
    this.predict(task);
    this.touch(task);
    return task;
  }

  /** Throws if any of these steps can't be started (no such step, or already finished). */
  checkStartable(id: string | undefined, steps: number[], task = this.get(id)) {
    if (task.status !== "running") throw new Error(`Task "${task.title}" is already ${task.status}.`);
    for (const n of steps) {
      const st = task.steps[n - 1];
      if (!st) throw new Error(`There is no step ${n}; the task has ${task.steps.length} steps.`);
      if (st.status !== "pending") throw new Error(`Step ${n} ("${st.title}") is already ${st.status}.`);
    }
  }

  /** Marks steps as started now; several can run at the same time (subagents, parallel jobs). */
  startSteps(id: string | undefined, steps: number[]): Task {
    const task = this.adopt(this.get(id));
    this.checkStartable(id, steps, task);
    const now = Date.now();
    for (const n of steps) task.steps[n - 1].startedAt ??= now;
    this.predict(task);
    this.touch(task);
    return task;
  }

  /**
   * Learns a finished step's time. A step with its own start time is timed exactly. Otherwise
   * its time runs from the previous finish, which is only right if steps are reported as they
   * finish: steps ticked off within a few seconds of each other (after parallel work, or at the
   * end of a turn) are learned together, as a rate per size unit, not as 18 minutes and 0s.
   * So the latest such step is held back until the next one shows whether it was a burst.
   */
  private learn(task: Task, step: Step, prevFinish: number) {
    if (!this.history) return;
    const units = SIZE_WEIGHT[step.size ?? "medium"];
    const now = step.completedAt!;
    if (step.startedAt !== undefined) {
      this.history.record(task.project, step.title, units, now - step.startedAt);
      return;
    }
    const kind = stepKind(step.title);
    const held = task.pendingRecord;
    // A burst: a near-instant tick right after a much longer one (a 1s step after a 1s step is just quick).
    const gap = held ? now - held.at : Infinity;
    if (held && gap < TIMING.burstMs && gap * 5 < held.ms) {
      const heldKind = held.title ? stepKind(held.title) : held.kind;
      task.pendingRecord = { title: "", units: held.units + units, ms: held.ms + (now - held.at), at: now };
      if (heldKind === kind) task.pendingRecord.kind = kind;
      return;
    }
    this.flushLearning(task);
    task.pendingRecord = { title: step.title, units, ms: now - prevFinish, at: now };
  }

  private flushLearning(task: Task) {
    const held = task.pendingRecord;
    if (!held) return;
    task.pendingRecord = undefined;
    this.history?.record(task.project, held.title, held.units, held.ms, held.kind);
  }

  addSteps(id: string | undefined, steps: PlannedStep[]): Task {
    const task = this.adopt(this.get(id));
    if (task.status !== "running") throw new Error(`Task "${task.title}" is already ${task.status}.`);
    const room = LIMITS.maxSteps - task.steps.length;
    for (const st of steps.slice(0, Math.max(0, room)).map(toStep)) if (st.title) task.steps.push(st);
    this.predict(task);
    this.touch(task);
    return task;
  }

  finish(id: string | undefined, outcome: "done" | "cancelled"): Task {
    const task = this.adopt(this.get(id));
    if (task.status !== "running") return task;
    const now = Date.now();
    for (const s of task.steps) {
      if (s.status === "pending") {
        s.status = outcome === "done" ? "done" : "unreached";
        s.completedAt = now;
      }
    }
    this.flushLearning(task);
    task.status = outcome;
    task.finishedAt = now;
    this.touch(task);
    if (outcome === "done") this.accuracy?.record(task);
    return task;
  }

  /** The newest task tracked for an app session (hooks), if any. */
  forSession(session: string): Task | undefined {
    const t = this.list().find((x) => x.session === session);
    if (t) this.tasks.set(t.id, t);
    return t;
  }

  /** Notes what the estimate says now, so the task can be scored when it finishes. */
  private predict(task: Task): boolean {
    if (!this.accuracy) return false;
    const snap = this.view(task);
    if (snap.status !== "running" || snap.left === 0 || snap.etaAt === null || snap.basis === "none") return false;
    const list = (task.predictions ??= []);
    list.push({ at: Date.now(), w: Math.round(snap.workDone * 1000) / 1000, etaAt: snap.etaAt, basis: snap.atLeast ? "floor" : snap.basis });
    // Keep the first estimate and the most recent ones.
    if (list.length > 60) list.splice(1, list.length - 60);
    return true;
  }

  /** Removes finished and stopped tasks, from every session when the folder is shared. Returns how many. */
  clearFinished(): number {
    let n = 0;
    const now = Date.now();
    const all = this.list();
    for (const t of all) {
      if (this.view(t, now, all).status === "running") continue;
      this.tasks.delete(t.id);
      if (this.dir) rmSync(join(this.dir, `${t.id}.json`), { force: true });
      n++;
    }
    return n;
  }

  /** All tasks: this process's, plus any other process's when a directory is shared. */
  list(): Task[] {
    this.sync();
    const all = new Map(this.tasks);
    if (this.dir) {
      for (const f of safeReaddir(this.dir)) {
        if (!f.endsWith(".json")) continue;
        const t = this.readFile(f.slice(0, -5));
        if (t && !all.has(t.id)) all.set(t.id, t);
      }
    }
    return [...all.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  private touch(task: Task) {
    task.updatedAt = Date.now();
    this.persist(task);
  }

  private persist(task: Task) {
    if (!this.dir) return;
    const file = join(this.dir, `${task.id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(task));
    renameSync(tmp, file);
  }

  private readFile(id: string): Task | undefined {
    if (!this.dir || !/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.dir, `${id}.json`), "utf8")) as Task;
    } catch {
      return undefined;
    }
  }

  /** Drops tasks older than a day and caps how many are kept. */
  private prune() {
    const cutoff = Date.now() - LIMITS.ttlMs;
    const sorted = [...this.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    sorted.forEach((t, i) => {
      if (t.updatedAt < cutoff || i >= LIMITS.maxTasks) this.tasks.delete(t.id);
    });
    if (this.dir) {
      for (const f of safeReaddir(this.dir)) {
        if (!f.endsWith(".json")) continue;
        const t = this.readFile(f.slice(0, -5));
        if (t && t.updatedAt < cutoff) rmSync(join(this.dir, f), { force: true });
      }
    }
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
