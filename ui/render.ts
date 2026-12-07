import { formatDuration, planned, planRemaining, rangeText, remainingText, unmeasuredText, SIZE_WEIGHT, sourceLabel, stepLeft, type Snapshot, type StepView } from "../src/format.js";

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const ICONS = {
  done: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M4.8 8.3l2.1 2.1 4.3-4.6" fill="none" stroke="var(--bg)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  skipped: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.2 8h5.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  unreached: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.4 2.2"/></svg>`,
  pending: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`,
  current: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/><circle class="pulse" cx="8" cy="8" r="3.4" fill="currentColor"/></svg>`,
  stopped: `<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor"/><rect x="5.3" y="5.3" width="5.4" height="5.4" rx="1" fill="var(--bg)"/></svg>`,
};

const STEP_LABEL: Record<string, string> = {
  done: "Done",
  skipped: "Skipped",
  unreached: "Not reached",
  pending: "Not started",
  current: "In progress",
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * One task. Running tasks draw as a full card with a live countdown; finished
 * ones draw as a compact summary (a collapsible row on the dashboard).
 * Call update() with each new snapshot and tick() once a second.
 */
export class TaskView {
  readonly el: HTMLElement;
  private snap!: Snapshot;
  private skew = 0; // server clock minus browser clock
  private renderedKey = "";
  private announced = "";

  constructor(
    snap: Snapshot,
    private opts: { collapsible: boolean; onClose?: (id: string, outcome: "done" | "cancelled") => void },
  ) {
    this.el = document.createElement(opts.collapsible && snap.status !== "running" ? "details" : "section");
    this.update(snap);
  }

  get id() {
    return this.snap.id;
  }
  get status() {
    return this.snap.status;
  }

  update(snap: Snapshot) {
    this.snap = snap;
    this.skew = snap.now - Date.now();
    // Only rebuild the markup when something visible changed, so expanded rows stay open.
    const cmds = (snap.commands ?? []).map((c) => [c.label, c.startedAt, c.fraction === null ? null : Math.round(c.fraction * 50), c.expectMs === null ? null : Math.round(c.expectMs / 5000)]);
    const key = JSON.stringify([snap.status, snap.steps, snap.title, snap.plan, snap.basis, snap.stalled, snap.rangeLowAt, snap.rangeHighAt, snap.atLeast, cmds]);
    if (key !== this.renderedKey) {
      this.renderedKey = key;
      this.render();
    }
    this.tick();
  }

  private now() {
    return Date.now() + this.skew;
  }

  tick() {
    const s = this.snap;
    if (s.status !== "running") return;
    const now = this.now();
    // Recomputed every second from the plan, the same way the server does: a step running long
    // moves the finish time later, so the time left never goes negative.
    const remaining = s.left === 0 ? 0 : s.plan ? planRemaining(s.plan, now) : null;
    const overrun = !!s.plan?.running.some((r) => now - r.start > r.expect);
    const etaAt = remaining !== null ? now + remaining : null;
    const set = (sel: string, text: string) => {
      const n = this.el.querySelector(sel);
      if (n && n.textContent !== text) n.textContent = text;
    };
    const big = this.el.querySelector(".remaining");
    const idle = now - (s.now - s.idleMs);
    if (s.stalled) {
      if (big) {
        big.textContent = `No update for ${formatDuration(idle)}`;
        big.classList.add("soft", "over");
      }
      set(".remaining-label", s.parallel ? `waiting on ${s.parallel} steps running at once; the AI may have stopped` : "the AI may have stopped, or is waiting for you");
      set(".elapsed", formatDuration(now - s.startedAt));
      set(".eta", "—");
      return;
    }
    if (big) {
      if (s.left === 0) big.textContent = "Wrapping up";
      else if (remaining === null) big.textContent = "Measuring…";
      else big.textContent = s.atLeast?.length ? `${formatDuration(remaining)}+` : `~${formatDuration(remaining)}`;
      big.classList.toggle("over", false);
      big.classList.toggle("soft", s.left === 0 || remaining === null);
    }
    let label = "left";
    const cur = s.currentLeftMs !== null && s.currentLeftMs !== undefined && s.plan === null ? s.currentLeftMs - (now - s.now) : null;
    if (s.left === 0) label = "all steps done";
    else if (remaining === null) label = cur !== null && cur > 0 ? `this step ~${formatDuration(cur)} left; the rest once its pace is known` : "no estimate until there's enough to measure";
    else {
      // "left · likely 3m–15m · from past runs"
      const parts = ["left"];
      if (s.atLeast?.length) parts[0] = `at least · ${unmeasuredText(s.atLeast)}`;
      else if (s.rangeLowAt !== undefined && s.rangeHighAt !== undefined && s.rangeHighAt > now) parts.push(rangeText(s.rangeLowAt - now, s.rangeHighAt - now));
      if (overrun) parts.push("taking longer than expected");
      else if (s.basis === "live") parts.push("measured live");
      else if (s.basis === "guess") parts.push("initial guess");
      else if (s.basis === "history") parts.push("from past runs");
      if (s.parallel) parts.push(`${s.parallel} running at once`);
      label = parts.join(" · ");
    }
    set(".remaining-label", label);
    set(".elapsed", formatDuration(now - s.startedAt));
    const floor = !!s.atLeast?.length && remaining !== null && s.left > 0;
    set(".eta-label", floor ? "Not before" : "Finish at");
    set(".eta", s.left > 0 && etaAt !== null ? `${floor ? "" : "~"}${clock(etaAt - this.skew)}` : "—");
    // Commands measured live: their own progress, or their time against their usual time.
    this.el.querySelectorAll<HTMLElement>(".cmd[data-started]").forEach((row) => {
      const started = Number(row.dataset.started);
      const expect = row.dataset.expect ? Number(row.dataset.expect) : null;
      const frac = row.dataset.fraction ? Number(row.dataset.fraction) : null;
      const ran = now - started;
      const parts = [frac !== null ? `${Math.round(frac * 100)}%` : null, `${formatDuration(ran)}`];
      if (expect !== null) parts.push(ran > expect ? `usually ${formatDuration(expect)}` : `~${formatDuration(stepLeft(ran, expect))} left`);
      const text = parts.filter(Boolean).join(" · ");
      const d = row.querySelector(".cmd-time");
      if (d && d.textContent !== text) d.textContent = text;
      const fill = row.querySelector<HTMLElement>(".cmd-fill");
      const shown = frac ?? (expect ? Math.min(0.97, ran / (ran + stepLeft(ran, expect))) : null);
      if (fill && shown !== null) fill.style.width = `${Math.round(shown * 100)}%`;
    });
    // Every running step gets its own timer (several run at once with subagents).
    this.el.querySelectorAll<HTMLElement>(".step.current[data-started]").forEach((li) => {
      const d = li.querySelector(".dur");
      const text = `${formatDuration(now - Number(li.dataset.started))} so far`;
      if (d && d.textContent !== text) d.textContent = text;
    });
  }

  private commandsHtml(): string {
    const cmds = this.snap.commands ?? [];
    if (!cmds.length) return "";
    const rows = cmds
      .map((c) => {
        const attrs = [`data-started="${c.startedAt}"`, c.expectMs !== null ? `data-expect="${c.expectMs}"` : "", c.fraction !== null ? `data-fraction="${c.fraction}"` : ""].join(" ");
        return `<li class="cmd" ${attrs}><span class="cmd-name" title="${esc(c.label)}">${esc(c.label)}</span><span class="cmd-time"></span><span class="cmd-bar"><span class="cmd-fill"></span></span></li>`;
      })
      .join("");
    return `<ul class="cmds" aria-label="Running now">${rows}</ul>`;
  }

  private render() {
    const s = this.snap;
    const running = s.status === "running";
    if (this.opts.collapsible && !running && this.el.tagName !== "DETAILS") return; // dashboard swaps the element
    this.el.className = running ? "task card" : this.opts.collapsible ? "task row" : "task card compact";
    this.el.dataset.status = s.status;
    this.el.toggleAttribute("data-stalled", s.stalled);
    const src = sourceLabel(s.source);
    const when = running
      ? `started ${clock(s.startedAt)}`
      : `${clock(s.startedAt)}–${clock(s.finishedAt ?? s.startedAt)}`;
    const meta = [src, when].filter(Boolean).join(" · ");
    const why =
      s.autoStatus === "app-closed"
        ? " (the app closed)"
        : s.autoStatus === "idle"
          ? " (no updates for 2h)"
          : s.autoStatus === "auto-finished"
            ? " (all steps done)"
            : s.autoStatus === "replaced"
              ? " (replaced by a newer task)"
              : "";
    const summary =
      s.status === "done"
        ? `Finished in ${formatDuration(s.elapsedMs)}${why}`
        : s.status === "cancelled"
          ? `Stopped after ${formatDuration(s.elapsedMs)}`
          : s.status === "interrupted"
            ? `Interrupted after ${formatDuration(s.elapsedMs)}${why}`
            : "";
    const stepsText = `${s.done} of ${planned(s)} steps${s.skipped ? ` · ${s.skipped} skipped` : ""}`;

    // The bar fills by work, not step count, so a large step moves it further.
    const unit = (st: StepView) => SIZE_WEIGHT[st.size ?? "medium"];
    const allUnits = s.steps.reduce((a, st) => a + unit(st), 0) || 1;
    const pctDone = (s.steps.filter((x) => x.status === "done").reduce((a, st) => a + unit(st), 0) / allUnits) * 100;
    const pctSkipped = (s.steps.filter((x) => x.status === "skipped").reduce((a, st) => a + unit(st), 0) / allUnits) * 100;
    const bar = `<div class="bar" role="progressbar" aria-label="Steps done" aria-valuemin="0" aria-valuemax="${planned(s)}" aria-valuenow="${s.done}" aria-valuetext="${s.done} of ${planned(s)} steps done">
        <span class="seg done" style="width:${pctDone}%"></span><span class="seg skipped" style="width:${pctSkipped}%"></span></div>`;

    const statusIcon = s.status === "done" ? ICONS.done : s.status === "running" ? ICONS.current : ICONS.stopped;
    const badge = running ? (s.stalled ? "No updates" : "In progress") : s.status === "done" ? "Done" : s.status === "interrupted" ? "Interrupted" : "Stopped";

    const steps = `<ol class="steps">${s.steps.map((st) => this.stepHtml(st)).join("")}</ol>`;

    if (running) {
      const actions = this.opts.onClose
        ? `<span class="actions"><button type="button" class="linkish" data-close="done" title="Mark this task as done">Mark done</button><button type="button" class="linkish" data-close="cancelled" title="Mark this task as stopped">Stop</button></span>`
        : "";
      this.el.innerHTML = `
        <header>
          <div class="heading"><h2 class="title">${esc(s.title)}</h2><div class="meta">${esc(meta)}</div></div>
          <span class="head-right">${actions}<span class="badge">${badge}</span></span>
        </header>
        <div class="hero">
          <div><div class="remaining" aria-hidden="true"></div><div class="remaining-label" aria-hidden="true"></div></div>
          <dl class="stats">
            <div><dt>Elapsed</dt><dd class="elapsed"></dd></div>
            <div><dt>Steps</dt><dd>${s.done} of ${planned(s)}</dd></div>
            <div><dt class="eta-label">Finish at</dt><dd class="eta"></dd></div>
          </dl>
        </div>
        ${bar}${this.commandsHtml()}${steps}
        <p class="sr-only" aria-live="polite"></p>`;
    } else if (this.opts.collapsible) {
      this.el.innerHTML = `
        <summary>
          <span class="status-icon">${statusIcon}</span>
          <span class="row-title">${esc(s.title)}</span>
          <span class="row-meta">${esc(stepsText.replace(" steps", ""))} · ${formatDuration(s.elapsedMs)} · ${clock(s.finishedAt ?? s.startedAt)}</span>
          <svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </summary>
        <div class="row-body">
          <div class="meta">${esc([summary, meta].filter(Boolean).join(" · "))}</div>
          ${bar}${steps}
        </div>`;
    } else {
      this.el.innerHTML = `
        <header>
          <div class="heading"><h2 class="title">${esc(s.title)}</h2><div class="meta">${esc(meta)}</div></div>
          <span class="badge">${badge}</span>
        </header>
        <p class="summary">${summary} · ${stepsText}</p>
        ${bar}${steps}`;
    }

    this.el.querySelectorAll<HTMLButtonElement>("[data-close]").forEach((b) =>
      b.addEventListener("click", () => {
        b.disabled = true;
        this.opts.onClose?.(s.id, b.dataset.close === "cancelled" ? "cancelled" : "done");
      }),
    );

    // Announce step changes to screen readers (not every second).
    const live = this.el.querySelector("[aria-live]");
    const msg = `${s.title}: ${s.done} of ${planned(s)} steps done. ${remainingText(s)}.`;
    if (live && msg !== this.announced) {
      this.announced = msg;
      live.textContent = msg;
    }
  }

  private stepHtml(st: StepView): string {
    const isCurrent = st.startedAt !== undefined;
    const kind = isCurrent ? "current" : st.status;
    const icon = ICONS[kind as keyof typeof ICONS] ?? ICONS.pending;
    const dur = isCurrent ? "" : st.durationMs !== undefined && st.status === "done" ? formatDuration(st.durationMs) : st.status === "skipped" ? "skipped" : st.status === "unreached" ? "not reached" : "";
    return `<li class="step ${kind}"${isCurrent ? ` data-started="${st.startedAt}"` : ""}>
        <span class="icon" role="img" aria-label="${STEP_LABEL[kind]}">${icon}</span>
        <span class="text"><span class="step-title">${esc(st.title)}</span>${st.size && st.size !== "medium" ? `<span class="size ${st.size}">${st.size}</span>` : ""}${st.note ? `<small>${esc(st.note)}</small>` : ""}</span>
        <span class="dur">${dur}</span>
      </li>`;
  }
}

export const STYLES = `
:root { color-scheme: light dark; --bg: #ffffff; --surface: #f4f5f7; --fg: #1d1d1f; --muted: #6b6b72; --line: #e3e4e8; --accent: #2f6fed; --ok: #18884a; --warn: #c2410c; --track: #e9ebf0; --faint: #c9ccd4; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #1c1c1e; --surface: #141415; --fg: #f2f2f7; --muted: #a1a1a6; --line: #323236; --accent: #6b97ff; --ok: #3ccf82; --warn: #fb923c; --track: #2c2c2f; --faint: #4a4a50; } }
:root[data-theme="dark"] { color-scheme: dark; --bg: #1c1c1e; --surface: #141415; --fg: #f2f2f7; --muted: #a1a1a6; --line: #323236; --accent: #6b97ff; --ok: #3ccf82; --warn: #fb923c; --track: #2c2c2f; --faint: #4a4a50; }
:root[data-theme="light"] { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: transparent; -webkit-font-smoothing: antialiased; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.task { min-width: 0; background: var(--bg); border: 1px solid var(--line); border-radius: 14px; }
.card { padding: 18px 20px; }
header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.heading { min-width: 0; }
.title { font-size: 15px; font-weight: 600; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta { color: var(--muted); font-size: 12.5px; margin-top: 2px; }
.head-right { display: flex; align-items: center; gap: 6px; flex: none; }
.actions { display: flex; gap: 2px; opacity: 0; transition: opacity .15s ease; }
.card:hover .actions, .card:focus-within .actions, [data-stalled] .actions { opacity: 1; }
.linkish { background: none; border: 0; color: var(--muted); font: inherit; font-size: 12.5px; cursor: pointer; padding: 2px 6px; border-radius: 6px; }
.linkish:hover { color: var(--fg); background: var(--track); }
.linkish:focus-visible { outline: 2px solid var(--accent); opacity: 1; }
.linkish:disabled { opacity: .5; cursor: default; }
.badge { flex: none; font-size: 12px; font-weight: 500; padding: 2px 9px; border-radius: 999px; background: var(--track); color: var(--muted); }
[data-status="running"] .badge { color: var(--accent); }
[data-status="done"] .badge { color: var(--ok); }
[data-stalled] .badge { color: var(--warn); }
[data-stalled] .bar .done { background: var(--faint); }
[data-status="interrupted"] .status-icon { color: var(--warn); }
.hero { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin: 16px 0 14px; flex-wrap: wrap; }
.remaining { font-size: 36px; font-weight: 650; letter-spacing: -0.6px; font-variant-numeric: tabular-nums; line-height: 1.05; }
.remaining.over { color: var(--warn); }
.remaining.soft { font-size: 24px; color: var(--muted); font-weight: 600; letter-spacing: 0; }
.remaining-label { color: var(--muted); font-size: 13px; margin-top: 2px; }
.cmds { list-style: none; margin: 10px 0 2px; padding: 0; display: grid; gap: 6px; }
.cmd { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 10px; font-size: 12.5px; }
.cmd-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cmd-name::before { content: "▸ "; color: var(--accent, currentColor); }
.cmd-time { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cmd-bar { grid-column: 1 / -1; height: 3px; border-radius: 2px; background: color-mix(in srgb, currentColor 12%, transparent); overflow: hidden; }
.cmd-fill { display: block; height: 100%; width: 0; background: var(--accent, currentColor); transition: width .6s ease; }
.stats { display: flex; gap: 22px; margin: 0; }
.stats dt { color: var(--muted); font-size: 12px; }
.stats dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
.summary { margin: 10px 0 12px; color: var(--muted); }
.bar { display: flex; height: 6px; background: var(--track); border-radius: 999px; overflow: hidden; }
.bar .seg { height: 100%; transition: width .4s ease; }
.bar .done { background: var(--accent); }
[data-status="done"] .bar .done { background: var(--ok); }
.bar .skipped { background: var(--faint); }
.steps { list-style: none; margin: 12px 0 0; padding: 0; }
.step { display: grid; grid-template-columns: 18px 1fr auto; gap: 10px; align-items: start; padding: 5px 0; color: var(--muted); }
.step .icon { width: 16px; height: 16px; margin-top: 2px; display: inline-flex; }
.step .icon svg { width: 16px; height: 16px; }
.step .text { min-width: 0; }
.size { display: inline-block; margin-left: 7px; font-size: 11px; font-weight: 500; line-height: 16px; padding: 0 6px; border-radius: 5px; background: var(--track); color: var(--muted); vertical-align: 1px; text-transform: lowercase; }
.size.large { color: var(--warn); }
.step small { display: block; color: var(--muted); font-size: 12.5px; }
.step .dur { font-size: 12.5px; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--muted); padding-top: 1px; }
.step.done { color: var(--fg); }
.step.done .icon { color: var(--ok); }
.step.current { color: var(--fg); font-weight: 600; }
.step.current .icon { color: var(--accent); }
.step.current .dur { color: var(--accent); font-weight: 500; }
.step.skipped .step-title { text-decoration: line-through; }
.step.unreached { opacity: .7; }
.step.pending .icon, .step.skipped .icon, .step.unreached .icon { color: var(--faint); }
.pulse { animation: pulse 1.4s ease-in-out infinite; transform-origin: center; }
@keyframes pulse { 50% { opacity: .3; } }
@media (prefers-reduced-motion: reduce) { .pulse { animation: none; } .bar .seg { transition: none; } }
details.row > summary { list-style: none; display: grid; grid-template-columns: 18px 1fr auto 14px; gap: 10px; align-items: center; padding: 11px 14px; cursor: pointer; border-radius: 14px; }
details.row > summary::-webkit-details-marker { display: none; }
details.row > summary:hover { background: var(--track); }
details.row > summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.status-icon { display: inline-flex; width: 16px; height: 16px; }
.status-icon svg { width: 16px; height: 16px; }
[data-status="done"] .status-icon { color: var(--ok); }
[data-status="cancelled"] .status-icon { color: var(--muted); }
.row-title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-meta { color: var(--muted); font-size: 12.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.chev { width: 14px; height: 14px; color: var(--muted); transition: transform .15s ease; }
details[open] .chev { transform: rotate(90deg); }
.row-body { padding: 0 14px 14px 42px; }
.row-body .meta { margin: 0 0 10px; }
.empty { color: var(--muted); padding: 24px; text-align: center; }
`;
