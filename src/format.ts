// Pure helpers shared by the server and the browser views (no Node imports).

/** "unreached" marks steps that were never started because the task was stopped early. */
export type StepStatus = "pending" | "done" | "skipped" | "unreached";
/** "interrupted" is shown, never stored: the AI stopped reporting or its app closed. */
export type TaskStatus = "running" | "done" | "cancelled" | "interrupted";

/** Relative effort of a step. A large step counts as 4 small ones in the estimate. */
export type StepSize = "small" | "medium" | "large";
export const SIZE_WEIGHT: Record<StepSize, number> = { small: 1, medium: 2, large: 4 };

export interface Step {
  title: string;
  status: StepStatus;
  /** Missing means medium, so plans without sizes behave as before (all steps equal). */
  size?: StepSize;
  completedAt?: number;
  note?: string;
  /** The app's own id for this step (e.g. a Claude Code task id), when tracked by hooks. */
  ref?: string;
  /** When the step was said to start (start_steps, or a hook). Steps can run at the same time. */
  startedAt?: number;
}

/** A finished step whose time hasn't been learned yet, held back to see whether it was part of a burst. */
export interface PendingRecord {
  /** Empty for a burst: only the combined rate is learned, not a time per step title. */
  title: string;
  /** For a burst: the kind its steps share, if they do. */
  kind?: StepKind;
  units: number;
  ms: number;
  /** When the latest step in it finished. */
  at: number;
}

/** What the estimate said at one moment, kept so finished tasks can be scored. */
export interface Prediction {
  at: number;
  /** Share of the work done then, 0–1. */
  w: number;
  etaAt: number;
  basis: "measured" | "history" | "guess" | "live" | "floor";
}

export interface Task {
  id: string;
  title: string;
  status: TaskStatus;
  startedAt: number;
  finishedAt?: number;
  updatedAt: number;
  /** Optional up-front guess from the agent, in minutes, for the whole task. */
  guessMinutes?: number;
  /** Name of the app that started the task, e.g. "claude-ai" or "codex-mcp-client". */
  source?: string;
  /** Folder the AI app was started in (local mode), or the project name the AI gave, so timings are learned per project. */
  project?: string;
  /** task-eta version that started the task. */
  v?: string;
  /** Process that owns the task (local mode), to notice when its app has closed. */
  ownerPid?: number;
  /** Hashed app session id, for tasks tracked by hooks rather than tool calls. */
  session?: string;
  /** Estimates made while the task ran (scored when it finishes). */
  predictions?: Prediction[];
  /** The last finished step's time, not yet learned (see PendingRecord). */
  pendingRecord?: PendingRecord;
  steps: Step[];
}

export interface StepView {
  title: string;
  status: StepStatus;
  size?: StepSize;
  note?: string;
  /** How long the step took, for finished steps. */
  durationMs?: number;
  /** When the current step began (the previous step's finish time). */
  startedAt?: number;
}

/** Everything a view needs to draw the task, including a live countdown. */
export interface Snapshot {
  id: string;
  title: string;
  status: TaskStatus;
  startedAt: number;
  finishedAt?: number;
  now: number;
  elapsedMs: number;
  done: number;
  total: number;
  /** Steps not yet resolved. */
  left: number;
  /** Steps marked as running at the same time (start_steps); 0 or 1 means one after another. */
  parallel: number;
  skipped: number;
  currentStep?: string;
  source?: string;
  steps: StepView[];
  /** Average time per finished step, or null when there is nothing to go on yet. */
  avgStepMs: number | null;
  /** Share of the planned work (by step size) that is finished, 0–1. */
  workDone: number;
  /** Projected finish time (epoch ms). Views count down to this between updates. */
  etaAt: number | null;
  /** etaAt - now. Never negative: a step that runs long pushes the finish time out. Null while measuring. */
  remainingMs: number | null;
  /** How to recompute the time left at any moment (the dashboard ticks with it). Null while measuring. */
  plan: LivePlan | null;
  /** A running step has taken longer than expected. */
  overrun: boolean;
  /**
   * The time left is a minimum: these kinds of step are still ahead and nothing is known yet
   * about how long they take here (no past runs, none finished in this task).
   */
  atLeast?: Exclude<StepKind, "work">[];
  /** Time left for the step(s) running now, when that's known but the rest isn't yet. */
  currentLeftMs: number | null;
  /** Commands running now for this task (builds, tests), measured live. */
  commands: LiveCommand[];
  /** "measured" once a step has finished, "guess" when only the agent's estimate exists. */
  basis: "measured" | "history" | "guess" | "live" | "none";
  /** Running, but no update for much longer than the current step should take. */
  stalled: boolean;
  /** Time since the AI last reported anything. */
  idleMs: number;
  /** Likely finish window when step times vary a lot (epoch ms); absent when steps are consistent. */
  rangeLowAt?: number;
  rangeHighAt?: number;
  /** Why the shown status differs from the stored one, if it does. */
  autoStatus?: "auto-finished" | "idle" | "app-closed" | "replaced";
  statusLine: string;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

/** Steps that count toward the total: skipped ones were dropped from the plan. */
export const planned = (s: Pick<Snapshot, "total" | "skipped">) => s.total - s.skipped;

/** "likely 1m–3m", or "up to 3m" once the early end of the window has passed. */
export function rangeText(lowMs: number, highMs: number): string {
  return lowMs < 1000 ? `up to ${formatRough(highMs)}` : `likely ${formatRough(lowMs)}–${formatRough(highMs)}`;
}

/** A duration without false precision, for the ends of a range: 45s, 7m, 25m, 1h 20m. */
export function formatRough(ms: number): string {
  const s = Math.max(0, ms / 1000);
  if (s < 55) return `${Math.max(5, Math.round(s / 5) * 5)}s`;
  if (s < 600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 3300) return `${Math.round(s / 300) * 5}m`;
  const m = Math.round(s / 600) * 10;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
}

/**
 * Kinds of step that run at very different speeds. Builds and test runs are the computer
 * working; everything else is mostly the AI reading and writing. A quick run of the second
 * kind says little about how long the first will take, so each is timed separately.
 */
export type StepKind = "build" | "test" | "work";
const KIND_WORDS: Record<string, Exclude<StepKind, "work">> = {};
for (const w of "build builds rebuild compile compiles archive bundle deploy install xcodebuild gradle docker".split(" ")) KIND_WORDS[w] = "build";
for (const w of "test tests testing simulator emulator verify verification e2e qa regression lint typecheck smoke benchmark".split(" ")) KIND_WORDS[w] = "test";

/** The kind of a step, from its title (the first telling word wins: "Build and run tests" is a build). */
export function stepKind(title: string): StepKind {
  for (const w of stepKey(title).split(" ")) if (KIND_WORDS[w]) return KIND_WORDS[w];
  return "work";
}

/** Steps running now (each with when it started and how long it should take), plus the work after them. */
export interface LivePlan {
  after: number;
  running: { start: number; expect: number }[];
}

/** A command running now, measured from its own output or its past runs. */
export interface LiveCommand {
  label: string;
  startedAt: number;
  /** Share done, from its output ("[412/800]", "51%") or from how much it printed last time. */
  fraction: number | null;
  /** Expected total duration of the command, when known. */
  expectMs: number | null;
}

/**
 * Time left for a step that has run `elapsed` ms and was expected to take `expect` ms.
 * Before the expected time it counts down; past it, slow work tends to keep going, so
 * the answer stays positive and grows with the time already spent (never "+37s over").
 * The two parts meet at 80% of the expected time, so the countdown never jumps.
 */
export const OVERRUN_FACTOR = 0.25;
export function stepLeft(elapsed: number, expect: number): number {
  return Math.max(expect - elapsed, OVERRUN_FACTOR * Math.max(0, elapsed));
}

/** Time left at `now` for a plan: the slowest running step, then the steps after it. */
export function planRemaining(p: LivePlan, now: number): number {
  const running = p.running.length ? Math.max(...p.running.map((r) => stepLeft(now - r.start, r.expect))) : 0;
  return Math.round(running + p.after);
}

/** "no timing yet for build and test steps" */
export function unmeasuredText(kinds: string[]): string {
  return `no timing yet for ${kinds.join(" and ")} steps`;
}

type RemainingInput = Pick<Snapshot, "status" | "remainingMs" | "basis" | "left" | "stalled" | "idleMs"> & Partial<Pick<Snapshot, "overrun" | "currentLeftMs" | "commands" | "atLeast">> & { rangeLowMs?: number | null; rangeHighMs?: number | null };

export function remainingText(s: RemainingInput): string {
  if (s.status === "done") return "finished";
  if (s.status === "cancelled") return "stopped";
  if (s.status === "interrupted") return "interrupted";
  if (s.stalled) return `no update for ${formatDuration(s.idleMs)}`;
  if (s.left === 0) return "all steps done";
  if (s.remainingMs === null) {
    if (s.currentLeftMs != null) return `this step ~${formatDuration(s.currentLeftMs)} left, the rest not estimated yet`;
    return "measuring, no estimate yet";
  }
  if (s.atLeast?.length) return `at least ${formatDuration(s.remainingMs)} left (${unmeasuredText(s.atLeast)})`;
  const range = s.rangeLowMs != null && s.rangeHighMs != null ? ` (${rangeText(s.rangeLowMs, s.rangeHighMs)})` : "";
  const why = s.overrun ? " (taking longer than expected)" : s.basis === "live" ? " (measured live)" : s.basis === "guess" ? " (initial guess)" : s.basis === "history" ? " (from past runs)" : "";
  return `~${formatDuration(s.remainingMs)} left${range}${why}`;
}

export function statusLine(s: Snapshot): string {
  const lowMs = s.rangeLowAt !== undefined ? Math.max(0, s.rangeLowAt - s.now) : null;
  const highMs = s.rangeHighAt !== undefined ? Math.max(0, s.rangeHighAt - s.now) : null;
  return `⏱ ${formatDuration(s.elapsedMs)} elapsed · ${s.done}/${planned(s)} steps · ${remainingText({ ...s, rangeLowMs: lowMs, rangeHighMs: highMs })}`;
}


/** Friendly name for the MCP client that started a task. */
export function sourceLabel(source?: string): string | undefined {
  if (!source) return undefined;
  const n = source.toLowerCase();
  if (n.includes("claude-code") || n.includes("claude code")) return n.includes("hooks") ? "Claude Code (hooks)" : "Claude Code";
  // Claude desktop's agent mode names itself "local-agent-mode-<server>".
  if (n.includes("claude") || n.startsWith("local-agent-mode")) return "Claude";
  if (n.includes("codex")) return "Codex";
  if (n.includes("chatgpt") || n.includes("openai")) return "ChatGPT";
  if (n.includes("cursor")) return "Cursor";
  if (n.includes("visual studio code") || n.includes("vscode")) return "VS Code";
  return source.slice(0, 40);
}

/** Key used to match a step with the same step in past runs. */
export function stepKey(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Finds a past step that's clearly the same kind of work under a slightly different title
 * ("Release build: with CocoaPods" and "Release build: after CocoaPods removal"): same first
 * word, and most of the words shared.
 */
export function similarKey(key: string, known: Iterable<string>): string | undefined {
  const words = new Set(key.split(" ").filter((w) => w.length > 2 || /\d/.test(w)));
  if (words.size < 2) return undefined;
  const first = key.split(" ")[0];
  let best: { k: string; score: number } | undefined;
  for (const k of known) {
    if (k.split(" ")[0] !== first) continue;
    const other = new Set(k.split(" ").filter((w) => w.length > 2 || /\d/.test(w)));
    let shared = 0;
    for (const w of words) if (other.has(w)) shared++;
    const score = shared / Math.max(words.size, other.size);
    if (score >= 0.5 && (!best || score > best.score)) best = { k, score };
  }
  return best?.k;
}

/** What past runs say about speed: per size unit (overall and per kind of step), and per step title, in ms. */
export interface HistoryStats {
  perUnitMs?: number;
  kindMs?: Partial<Record<StepKind, number>>;
  stepMs?: Record<string, number>;
}
