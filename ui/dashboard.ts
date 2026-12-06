// Browser dashboard for clients that only show text (Codex CLI, Claude Code, Cursor…).
// Running tasks sit on top as live cards; finished ones collapse into rows below.
import type { Snapshot } from "../src/format.js";
import { STYLES, TaskView } from "./render.js";

const POLL_MS = 2000;
const style = document.createElement("style");
style.textContent =
  STYLES +
  `body { background: var(--surface); min-height: 100vh; }
   main { max-width: 680px; margin: 0 auto; padding: 28px 16px 56px; }
   .top { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 18px; }
   .top h1 { font-size: 17px; font-weight: 650; margin: 0; }
   .top .count { color: var(--muted); font-size: 13px; }
   .version-note { margin: 0 0 18px; border-color: var(--warn); }
   section.group + section.group { margin-top: 28px; }
   .group-head[hidden] { display: none; }
   .group-head { display: flex; align-items: center; justify-content: space-between; margin: 0 2px 10px; }
   .group-head h2 { font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; margin: 0; }
   .group-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
   .group-body.rows { gap: 0; background: var(--bg); border: 1px solid var(--line); border-radius: 14px; padding: 4px; }
   .group-body.rows .task { border: 0; background: transparent; }
   .group-body.rows .task + .task { border-top: 1px solid var(--line); border-radius: 0; }
   .note { color: var(--muted); font-size: 13px; padding: 14px 16px; border: 1px dashed var(--line); border-radius: 14px; }
   code { font: 12.5px ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--track); padding: 1px 5px; border-radius: 5px; }`;
document.head.append(style);

const single = location.pathname.match(/^\/t\/([A-Za-z0-9_-]+)/)?.[1];
const main = document.createElement("main");
main.innerHTML = `
  <div class="top"><h1>${single ? "Task progress" : "Task ETA"}</h1><span class="count" aria-live="polite"></span></div>
  <section class="group" id="running"><div class="group-head"><h2>Running</h2></div><div class="group-body"></div></section>
  <section class="group" id="earlier"><div class="group-head"><h2>Earlier</h2>${single ? "" : `<button class="linkish" id="clear" type="button">Clear finished</button>`}</div><div class="group-body rows"></div></section>`;
document.body.append(main);

const runningBody = main.querySelector("#running .group-body") as HTMLElement;
const runningHead = main.querySelector("#running .group-head") as HTMLElement;
const earlierBody = main.querySelector("#earlier .group-body") as HTMLElement;
const earlierSection = main.querySelector("#earlier") as HTMLElement;
const count = main.querySelector(".count") as HTMLElement;
const views = new Map<string, TaskView>();

function viewFor(s: Snapshot): TaskView {
  let v = views.get(s.id);
  // A task that just finished moves from a card to a row, so it gets a fresh element.
  if (v && v.status === "running" && s.status !== "running") v = undefined;
  if (v) v.update(s);
  else {
    v = new TaskView(s, { collapsible: true, onClose: single ? undefined : closeTask });
    views.set(s.id, v);
  }
  return v;
}

async function refresh() {
  try {
    const res = await fetch(single ? `/api/tasks/${single}` : "/api/tasks", { cache: "no-store" });
    checkServerVersion(res.headers.get("x-task-eta-version"));
    if (!res.ok) throw new Error(String(res.status));
    const data = (await res.json()) as Snapshot | Snapshot[];
    const snaps = Array.isArray(data) ? data : [data];
    const running = snaps.filter((s) => s.status === "running");
    const earlier = snaps.filter((s) => s.status !== "running").sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));

    for (const id of [...views.keys()]) if (!snaps.some((s) => s.id === id)) views.delete(id);
    runningHead.hidden = false;
    runningBody.replaceChildren(...running.map((s) => viewFor(s).el));
    earlierBody.replaceChildren(...earlier.map((s) => viewFor(s).el));

    if (!running.length) {
      runningBody.innerHTML = snaps.length
        ? `<div class="note">Nothing running right now.</div>`
        : `<div class="note">No tasks yet. Ask your AI to <code>use task-eta</code> on a task with a few steps, and it will appear here.</div>`;
    }
    earlierSection.hidden = earlier.length === 0;
    count.textContent = running.length ? `${running.length} running` : "";
    updateTabAndIcon(running[0]);
  } catch {
    runningHead.hidden = !!single;
    runningBody.innerHTML = `<div class="note">${single ? "Task not found. It may have been cleared, or it's more than a day old." : "Can't reach the task server. Is an AI session with task-eta open, or <code>npx task-eta-mcp dashboard</code> running?"}</div>`;
    earlierSection.hidden = true;
    updateTabAndIcon(undefined);
  }
}

// Tab title and favicon show the first running task, so progress is visible from any tab.
let lastIcon = "";
function updateTabAndIcon(s: Snapshot | undefined) {
  document.title = s ? s.statusLine.replace(/^⏱ /, "") : "Task ETA";
  const frac = s ? s.workDone : 0;
  const key = s ? `run:${frac.toFixed(3)}` : "idle";
  if (key === lastIcon) return;
  lastIcon = key;
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d")!;
  g.lineWidth = 9;
  g.lineCap = "round";
  g.strokeStyle = "#8a8f98";
  g.globalAlpha = 0.35;
  g.beginPath();
  g.arc(32, 32, 24, 0, Math.PI * 2);
  g.stroke();
  g.globalAlpha = 1;
  if (s) {
    g.strokeStyle = "#2f6fed";
    g.beginPath();
    g.arc(32, 32, 24, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(frac, 0.04));
    g.stroke();
  }
  let link = document.querySelector<HTMLLinkElement>("link[rel=icon]");
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.append(link);
  }
  link.href = c.toDataURL("image/png");
}

async function closeTask(id: string, outcome: "done" | "cancelled") {
  await fetch(`/api/tasks/${id}/close?outcome=${outcome}`, { method: "POST", headers: { "x-task-eta": "1" } }).catch(() => {});
  refresh();
}

main.querySelector("#clear")?.addEventListener("click", async () => {
  await fetch("/api/clear", { method: "POST", headers: { "x-task-eta": "1" } }).catch(() => {});
  refresh();
});

refresh();
setInterval(refresh, POLL_MS);
setInterval(() => views.forEach((v) => v.tick()), 1000);

// The page comes from the files on disk, but an older task-eta process may still be the one
// answering (it keeps the code it started with). Say so, with the fix.
declare const __VERSION__: string;
let versionNoted = false;
function checkServerVersion(server: string | null) {
  if (versionNoted || server === __VERSION__) return;
  versionNoted = true;
  const note = document.createElement("div");
  note.className = "note version-note";
  note.innerHTML = `This dashboard is answered by an older task-eta${server ? ` (${server})` : ""}, so some numbers may look out of date. To switch to ${__VERSION__}, stop it: run <code>lsof -nP -iTCP:${location.port || 80} -sTCP:LISTEN</code>, then <code>kill</code> the PID it shows.`;
  main.insertBefore(note, main.children[1] ?? null);
}
