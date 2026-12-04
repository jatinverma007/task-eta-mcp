// In-chat view for hosts that support MCP Apps (Claude, ChatGPT, VS Code, Goose).
// It draws the task from the tool result, counts down every second, and asks the
// server for fresh numbers every few seconds while the task is running.
import { App } from "@modelcontextprotocol/ext-apps";
import type { Snapshot } from "../src/format.js";
import { STYLES, TaskView } from "./render.js";

const POLL_MS = 4000;
const STALLED_POLL_MS = 30000;

const style = document.createElement("style");
style.textContent = STYLES + `body { padding: 2px; }`;
document.head.append(style);

const root = document.createElement("main");
root.innerHTML = `<div class="empty">Waiting for the task…</div>`;
document.body.append(root);

let card: TaskView | null = null;
let polling = false;

function show(snap: Snapshot) {
  if (!card || card.id !== snap.id) {
    card = new TaskView(snap, { collapsible: false });
    root.replaceChildren(card.el);
  } else {
    card.update(snap);
  }
}

// The server puts the full snapshot in _meta (shown to apps, not to the model).
function snapshotFrom(result: { structuredContent?: unknown; _meta?: Record<string, unknown> } | undefined): Snapshot | null {
  const sc = (result?._meta?.["task-eta/snapshot"] ?? result?.structuredContent) as Partial<Snapshot> | undefined;
  return sc && typeof sc.id === "string" && Array.isArray(sc.steps) ? (sc as Snapshot) : null;
}

const app = new App({ name: "task-eta-progress", version: "1.0.0" }, {}, { autoResize: true });

function applyTheme(theme?: string) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
}

app.ontoolresult = (params) => {
  const snap = snapshotFrom(params);
  if (snap) {
    show(snap);
    if (snap.status === "running") startPolling();
  }
};

app.onhostcontextchanged = (ctx) => applyTheme(ctx.theme);

async function startPolling() {
  if (polling) return;
  polling = true;
  let wait = POLL_MS;
  while (card) {
    await new Promise((r) => setTimeout(r, wait));
    try {
      const res = await app.callServerTool({ name: "get_progress", arguments: { task_id: card.id } });
      const snap = snapshotFrom(res);
      if (snap) show(snap);
      if (!snap || snap.status !== "running") break;
      // A task that has gone quiet is checked less often.
      wait = snap.stalled ? STALLED_POLL_MS : POLL_MS;
    } catch {
      // The host may not allow calls from the view; the local countdown keeps running.
      break;
    }
  }
  polling = false;
}

setInterval(() => card?.tick(), 1000);

app.connect().then(() => applyTheme(app.getHostContext()?.theme)).catch(() => {});
