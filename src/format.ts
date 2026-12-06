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
  basis: "measured" | "history" | "guess";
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
  /** Folder the AI app was started in (local mode), so timings are learned per project. */
  project?: string;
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
  /** etaAt - now. Negative means the current step is running over the estimate. */
  remainingMs: number | null;
  /** "measured" once a step has finished, "guess" when only the agent's estimate exists. */
  basis: "measured" | "history" | "guess" | "none";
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
  return lowMs < 1000 ? `up to ${formatDuration(highMs)}` : `likely ${formatDuration(lowMs)}–${formatDuration(highMs)}`;
}

type RemainingInput = Pick<Snapshot, "status" | "remainingMs" | "basis" | "left" | "stalled" | "idleMs"> & { rangeLowMs?: number | null; rangeHighMs?: number | null };

export function remainingText(s: RemainingInput): string {
  if (s.status === "done") return "finished";
  if (s.status === "cancelled") return "stopped";
  if (s.status === "interrupted") return "interrupted";
  if (s.stalled) return `no update for ${formatDuration(s.idleMs)}`;
  if (s.left === 0) return "all steps done";
  if (s.remainingMs === null) return "estimating after the first step";
  if (s.remainingMs < 0) return `running ${formatDuration(-s.remainingMs)} over estimate`;
  const range = s.rangeLowMs != null && s.rangeHighMs != null ? ` (${rangeText(s.rangeLowMs, s.rangeHighMs)})` : "";
  const why = s.basis === "guess" ? " (initial guess)" : s.basis === "history" ? " (from past runs)" : "";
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

/** What past runs say about speed: per size unit, and per step title (both medians, in ms). */
export interface HistoryStats {
  perUnitMs?: number;
  stepMs?: Record<string, number>;
}
