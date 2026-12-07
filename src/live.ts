// Live measurement of the work itself: which command is running, how long that command
// usually takes, and how far along it is (from its own output). This is what lets task-eta
// estimate a build or a test run it has never been told the length of.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";

// ---------------------------------------------------------------------------------------------
// Commands: split a shell line into simple commands, find the slow one, fingerprint it.
// ---------------------------------------------------------------------------------------------

export interface Segment {
  /** The simple command's text, exactly as written. */
  text: string;
  /** Where it starts in the original line. */
  start: number;
  /** Words after leading VAR=value assignments, quotes removed. */
  words: string[];
  /** Length of the leading VAR=value assignments in `text` (where the program name starts). */
  progOffset: number;
}

/**
 * Splits a shell command line on `&&`, `||`, `;`, `|` and newlines, respecting quotes.
 * Returns null when the line uses shell features we don't model (subshells, command
 * substitution, here-documents, redirections into a block), so callers can leave it alone.
 */
export function splitCommand(line: string): Segment[] | null {
  if (/\$\(|`|<<|\(\s*|\{\s/.test(line.replace(/'[^']*'/g, "''"))) return null;
  const segs: Segment[] = [];
  let start = 0;
  let quote: string | null = null;
  const push = (end: number) => {
    const text = line.slice(start, end);
    if (text.trim()) {
      const lead = text.length - text.trimStart().length;
      segs.push(analyse(text.trim(), start + lead));
    }
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    const two = line.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      push(i);
      i++;
      start = i + 1;
    } else if (c === ";" || c === "|" || c === "\n") {
      push(i);
      start = i + 1;
    } else if (c === "&") {
      // A lone & (background job) or redirection like 2>&1: keep 2>&1, give up on background jobs.
      if (line[i - 1] !== ">") return null;
    }
  }
  if (quote) return null;
  push(line.length);
  return segs;
}

function words(text: string): string[] {
  const out: string[] = [];
  const re = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function analyse(text: string, start: number): Segment {
  const all = words(text);
  let i = 0;
  while (i < all.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(all[i])) i++;
  // Where the program name starts in the raw text.
  let progOffset = 0;
  if (i > 0) {
    const re = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:\\.|[^"\\])*"|\S*)\s+)+/;
    progOffset = re.exec(text)?.[0].length ?? 0;
  }
  return { text, start, words: all.slice(i), progOffset };
}

const SUBCOMMAND_TOOLS = new Set(["npm", "yarn", "pnpm", "bun", "git", "docker", "cargo", "go", "swift", "pod", "fastlane", "make", "gradle", "gradlew", "mvn", "dotnet", "flutter", "kubectl", "terraform", "xcodebuild", "carthage", "bundle", "python", "python3", "uv", "deno"]);
const KEPT_FLAGS = new Set(["-scheme", "-configuration", "--configuration", "-target", "--target", "-workspace", "-project", "--filter", "-sdk", "-testPlan"]);

/** The program a segment really runs: `npx jest` is jest, `bundle exec fastlane` is fastlane. */
function program(ws: string[]): { prog: string; rest: string[] } | null {
  let w = ws.slice();
  if (!w.length) return null;
  const strip = (s: string) => basename(s).replace(/\.(sh|js|py)$/, "");
  for (let guard = 0; guard < 3; guard++) {
    const p = strip(w[0]);
    if (["npx", "bunx", "time", "nice", "caffeinate", "env", "sudo"].includes(p) || (p === "pnpm" && w[1] === "dlx") || (p === "bundle" && w[1] === "exec")) {
      w = w.slice(p === "pnpm" || p === "bundle" ? 2 : 1).filter((x, i) => !(i === 0 && x.startsWith("-")));
      if (!w.length) return null;
      continue;
    }
    break;
  }
  return { prog: strip(w[0]), rest: w.slice(1) };
}

/** A stable name for "the same command", so its runs can be compared. Null for no command. */
export function fingerprint(ws: string[]): string | null {
  const p = program(ws);
  if (!p) return null;
  const parts = [p.prog];
  let positional = 0;
  for (let i = 0; i < p.rest.length && parts.length < 8; i++) {
    const a = p.rest[i];
    if (KEPT_FLAGS.has(a) && p.rest[i + 1]) {
      parts.push(`${a.replace(/^-+/, "")}=${basename(p.rest[i + 1]).slice(0, 40)}`);
      i++;
    } else if (!a.startsWith("-") && positional < 2 && (SUBCOMMAND_TOOLS.has(p.prog) || ["xcodebuild"].includes(p.prog)) && !a.includes("/") && !/^\d/.test(a) && a.length <= 30) {
      parts.push(a);
      positional++;
    }
  }
  return parts.join(" ").slice(0, 120);
}

/** Commands that usually take long enough to be worth measuring live. */
export function isSlow(ws: string[]): boolean {
  const p = program(ws);
  if (!p) return false;
  const [a, b] = p.rest.filter((x) => !x.startsWith("-"));
  switch (p.prog) {
    case "xcodebuild": case "gradle": case "gradlew": case "mvn": case "make": case "cmake": case "ninja":
    case "fastlane": case "jest": case "vitest": case "playwright": case "tsc": case "pytest": case "tox": case "carthage":
      return true;
    case "npm": case "yarn": case "pnpm": case "bun":
      return ["install", "i", "ci", "test", "t", "run", "build", "add"].includes(a ?? "") || (p.prog === "yarn" && a === undefined);
    case "swift": return ["build", "test"].includes(a ?? "");
    case "pod": return ["install", "update"].includes(a ?? "");
    case "cargo": return ["build", "test", "check", "run"].includes(a ?? "");
    case "go": return ["build", "test"].includes(a ?? "");
    case "docker": return a === "build" || (a === "compose" && b === "build") || a === "buildx";
    case "dotnet": case "flutter": return ["build", "test", "publish"].includes(a ?? "");
    case "python": case "python3": case "uv": return p.rest.includes("pytest");
    default: return false;
  }
}

/** The slow simple command in a line (the one to measure), if any. */
export function slowSegment(line: string): Segment | null {
  const segs = splitCommand(line);
  if (!segs) return null;
  return segs.find((s) => isSlow(s.words)) ?? null;
}

/** Fingerprint for a whole command line: its slow part if any, otherwise its first real command. */
export function lineFingerprint(line: string): string | null {
  const segs = splitCommand(line) ?? [analyse(line.trim(), 0)];
  const pick = segs.find((s) => isSlow(s.words)) ?? segs.find((s) => !["cd", "export", "echo", "set", "source", "."].includes(s.words[0] ?? "")) ?? segs[0];
  return pick ? fingerprint(pick.words) : null;
}

const RUN_MARK = / run --( |$)/;
export const isWrapped = (line: string) => /task-eta(-mcp)?[^ ]* run --|dist\/index\.js'? run --/.test(line);

/**
 * Rewrites a command line so its slow part runs under `task-eta-mcp run --`, which passes
 * the output through unchanged and reports progress. `runner` is the command up to and
 * including `run` and its options. Returns null to leave the line alone.
 */
export function wrapCommand(line: string, runner: string): string | null {
  if (isWrapped(line) || RUN_MARK.test(line)) return null;
  const seg = slowSegment(line);
  if (!seg) return null;
  const at = seg.start + seg.progOffset;
  return `${line.slice(0, at)}${runner} -- ${line.slice(at)}`;
}

export const shellQuote = (s: string) => (/^[A-Za-z0-9_./:=@+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// ---------------------------------------------------------------------------------------------
// Progress from output: "[412/800]", "412 of 800", "51%". Trusted only when it behaves.
// ---------------------------------------------------------------------------------------------

export class ProgressParser {
  lines = 0;
  fraction: number | null = null;
  source: "output" | null = null;
  private partial = "";
  private counts = new Map<number, { n: number; seen: number; at: number }>();
  private pct: { v: number; seen: number; at: number } | null = null;
  private tick = 0;

  feed(chunk: string) {
    const text = this.partial + chunk;
    const parts = text.split(/\r\n|\n|\r/);
    this.partial = parts.pop() ?? "";
    for (const l of parts) this.line(l);
    // Progress bars often redraw one line with \r: look at the unfinished line too.
    if (this.partial.length < 400) this.scan(this.partial);
  }

  end() {
    if (this.partial) this.line(this.partial);
    this.partial = "";
  }

  private line(l: string) {
    this.lines++;
    this.scan(l);
  }

  private scan(l: string) {
    this.tick++;
    const plain = l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    const re = /(?:^|[\s[(])(\d{1,6})\s*(?:\/|\sof\s)\s*(\d{1,6})(?=[\s\])]|$)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(plain))) {
      const n = Number(m[1]);
      const total = Number(m[2]);
      if (total < 3 || n > total) continue;
      const c = this.counts.get(total);
      if (!c) this.counts.set(total, { n, seen: 1, at: this.tick });
      else if (n >= c.n) Object.assign(c, { n, seen: c.seen + 1, at: this.tick });
      else this.counts.set(total, { n, seen: 1, at: this.tick }); // went backwards: start over
    }
    const p = /(?:^|[\s[(])(\d{1,3}(?:\.\d+)?)\s?%/.exec(plain);
    if (p) {
      const v = Number(p[1]);
      if (v <= 100) {
        if (this.pct && v >= this.pct.v) this.pct = { v, seen: this.pct.seen + 1, at: this.tick };
        else this.pct = { v, seen: 1, at: this.tick };
      }
    }
    // The most recently updated reading that has moved forward at least twice.
    let best: { f: number; at: number } | null = null;
    for (const [total, c] of this.counts) if (c.seen >= 2 && (!best || c.at > best.at)) best = { f: c.n / total, at: c.at };
    if (this.pct && this.pct.seen >= 2 && (!best || this.pct.at > best.at)) best = { f: this.pct.v / 100, at: this.pct.at };
    if (best) {
      this.fraction = best.f;
      this.source = "output";
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Command history: how long each fingerprint took (and how much output it printed).
// ---------------------------------------------------------------------------------------------

export interface CommandRun {
  fp: string;
  project?: string;
  ms: number;
  lines?: number;
  at: number;
}

export interface CommandStats {
  medianMs: number;
  medianLines?: number;
  n: number;
}

export class CommandHistory {
  static readonly MAX = 600;
  private cache: { mtime: number; runs: CommandRun[] } | null = null;
  constructor(private file: string) {}

  load(): CommandRun[] {
    try {
      const mtime = statSync(this.file).mtimeMs;
      if (this.cache?.mtime === mtime) return this.cache.runs;
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      const runs: CommandRun[] = Array.isArray(data?.runs) ? data.runs : [];
      this.cache = { mtime, runs };
      return runs;
    } catch {
      return [];
    }
  }

  /** Records a finished run. Runs under 2 seconds or over 3 hours aren't worth learning. */
  record(run: CommandRun) {
    if (run.ms < 2000 || run.ms > 3 * 3600_000) return;
    const runs = [...this.load(), run].slice(-CommandHistory.MAX);
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, runs }));
      renameSync(tmp, this.file);
      this.cache = null;
    } catch {
      // Learning is a nice-to-have.
    }
  }

  /** Recent runs of this command, in this project when there are enough, else anywhere. */
  stats(fp: string, project?: string): CommandStats | null {
    const all = this.load().filter((r) => r.fp === fp);
    const mine = project ? all.filter((r) => r.project === project) : [];
    const use = (mine.length ? mine : all).slice(-15);
    if (!use.length) return null;
    const med = (xs: number[]) => {
      const s = [...xs].sort((a, b) => a - b);
      return s[Math.floor((s.length - 1) / 2)];
    };
    const lines = use.map((r) => r.lines).filter((x): x is number => typeof x === "number" && x > 0);
    return { medianMs: med(use.map((r) => r.ms)), medianLines: lines.length ? med(lines) : undefined, n: use.length };
  }
}

// ---------------------------------------------------------------------------------------------
// Live entries: one small file per command running right now, read by the dashboard.
// ---------------------------------------------------------------------------------------------

export interface LiveEntry {
  key: string;
  fp: string;
  /** What to show, e.g. "xcodebuild archive · scheme=App". */
  label: string;
  startedAt: number;
  updatedAt: number;
  cwd?: string;
  project?: string;
  /** Explicit link to a task (TASK_ETA_TASK or --task). */
  taskId?: string;
  /** Hashed Claude Code session, when the hooks started it. */
  session?: string;
  /** The wrapper's process; the entry is dropped if it's gone. */
  pid?: number;
  fraction?: number | null;
  lines?: number;
}

const liveDir = (dir: string) => join(dir, ".live");

export function writeLive(dir: string, e: LiveEntry) {
  try {
    mkdirSync(liveDir(dir), { recursive: true });
    const f = join(liveDir(dir), `${e.key}.json`);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(e));
    renameSync(tmp, f);
  } catch {
    // Display-only.
  }
}

export function removeLive(dir: string, key: string): LiveEntry | null {
  const f = join(liveDir(dir), `${key}.json`);
  try {
    const e = JSON.parse(readFileSync(f, "utf8")) as LiveEntry;
    rmSync(f, { force: true });
    return e;
  } catch {
    rmSync(f, { force: true });
    return null;
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Commands running now. Entries whose process is gone, or that are hours old, are cleaned up. */
export function readLive(dir: string, now = Date.now()): LiveEntry[] {
  const d = liveDir(dir);
  if (!existsSync(d)) return [];
  const out: LiveEntry[] = [];
  for (const name of readdirSync(d)) {
    if (!name.endsWith(".json")) continue;
    const f = join(d, name);
    try {
      const e = JSON.parse(readFileSync(f, "utf8")) as LiveEntry;
      const stale = e.pid ? !alive(e.pid) : now - e.updatedAt > 3 * 3600_000;
      if (stale) rmSync(f, { force: true });
      else out.push(e);
    } catch {
      // Being written right now, or broken: skip.
    }
  }
  return out;
}

export const projectOf = (cwd?: string) => (cwd && cwd !== "/" && cwd !== homedir() ? cwd : undefined);

// ---------------------------------------------------------------------------------------------
// `task-eta-mcp run -- <command>`: run it, pass its output through, measure it.
// ---------------------------------------------------------------------------------------------

export async function runWrapped(argv: string[], opts: { dir: string; taskId?: string; session?: string; cwd?: string }): Promise<number> {
  if (!argv.length) {
    process.stderr.write("Usage: task-eta-mcp run -- <command> [args...]\n");
    return 2;
  }
  const cwd = opts.cwd ?? process.cwd();
  const fp = fingerprint(argv) ?? basename(argv[0]);
  const history = new CommandHistory(join(opts.dir, ".commands.json"));
  const project = projectOf(cwd);
  const key = `run-${process.pid}-${Date.now().toString(36)}`;
  const startedAt = Date.now();
  const parser = new ProgressParser();
  const entry: LiveEntry = { key, fp, label: fp, startedAt, updatedAt: startedAt, cwd, project, taskId: opts.taskId ?? process.env.TASK_ETA_TASK, session: opts.session, pid: process.pid, fraction: null, lines: 0 };
  writeLive(opts.dir, entry);

  const child = spawn(argv[0], argv.slice(1), { stdio: ["inherit", "pipe", "pipe"], cwd });
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, forward(sig));

  // Written at most twice a second, whatever the output rate.
  let dirty = false;
  const update = () => (dirty = true);
  const flush = setInterval(() => {
    if (!dirty) return;
    dirty = false;
    writeLive(opts.dir, { ...entry, updatedAt: Date.now(), fraction: parser.fraction, lines: parser.lines });
  }, 500);
  flush.unref();
  const onData = (out: NodeJS.WriteStream) => (buf: Buffer) => {
    out.write(buf);
    parser.feed(buf.toString("utf8"));
    update();
  };
  child.stdout!.on("data", onData(process.stdout));
  child.stderr!.on("data", onData(process.stderr));

  const code: number = await new Promise((resolve) => {
    child.on("error", (e) => {
      process.stderr.write(`task-eta-mcp run: ${e.message}\n`);
      resolve(127);
    });
    child.on("close", (c, sig) => resolve(c ?? (sig ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1, SIGKILL: 9 } as Record<string, number>)[sig] ?? 1) : 1)));
  });
  clearInterval(flush);
  parser.end();
  removeLive(opts.dir, key);
  // Only successful runs teach how long the command takes.
  if (code === 0) history.record({ fp, project, ms: Date.now() - startedAt, lines: parser.lines, at: Date.now() });
  return code;
}
