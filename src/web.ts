import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { snapshot, type TaskStore } from "./store.js";
import { VERSION } from "./version.js";

export const VERSION_HEADER = "x-task-eta-version";

/** Compares "1.4.2"-style versions: negative when a is older than b. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

export interface DashboardOptions {
  /** Called when a newer task-eta asks for the dashboard port; the caller stops serving. */
  onHandover?: () => void;
}

let dashboardHtml: string | undefined;
const page = () => (dashboardHtml ??= readFileSync(new URL("./dashboard.html", import.meta.url), "utf8"));

/**
 * Serves the live dashboard:
 *   GET /            every task (only when listAll is true)
 *   GET /t/<id>      one task
 *   GET /api/tasks   JSON for every task (only when listAll is true)
 *   GET /api/tasks/<id>
 * Returns false when the path is not a dashboard path.
 */
export function handleDashboard(req: IncomingMessage, res: ServerResponse, store: TaskStore, listAll: boolean, opts: DashboardOptions = {}): boolean {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  // Lets the page (and a newer task-eta) see which version is serving.
  res.setHeader(VERSION_HEADER, VERSION);
  if (req.method === "POST" && path === "/api/handover") {
    // A newer task-eta on this computer wants the port. Same protection as the other POSTs.
    const theirs = String(req.headers[VERSION_HEADER] ?? "");
    if (!listAll || req.headers["x-task-eta"] !== "1" || !opts.onHandover || compareVersions(theirs, VERSION) <= 0) {
      res.writeHead(409).end();
      return true;
    }
    res.writeHead(200).end();
    opts.onHandover();
    return true;
  }
  if (req.method === "POST" && path === "/api/clear") {
    // The custom header can't be sent cross-site without a CORS preflight, which we never allow.
    if (!listAll || req.headers["x-task-eta"] !== "1") {
      res.writeHead(403).end();
      return true;
    }
    const removed = store.clearFinished();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ removed }));
    return true;
  }
  const close = path.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)\/close$/);
  if (req.method === "POST" && close) {
    // Same protection as Clear finished: local dashboard only, custom header required.
    if (!listAll || req.headers["x-task-eta"] !== "1") {
      res.writeHead(403).end();
      return true;
    }
    const outcome = new URL(req.url ?? "/", "http://x").searchParams.get("outcome") === "cancelled" ? "cancelled" : "done";
    try {
      const t = store.finish(close[1], outcome);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(snapshot(t)));
    } catch {
      res.writeHead(404).end();
    }
    return true;
  }
  if (req.method !== "GET" && req.method !== "HEAD") return false;

  const send = (status: number, type: string, body: string) => {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
  const json = (status: number, body: unknown) => send(status, "application/json; charset=utf-8", JSON.stringify(body));

  if (path === "/healthz") return send(200, "text/plain", "ok"), true;

  if (path === "/" || /^\/t\/[A-Za-z0-9_-]+\/?$/.test(path)) {
    if (path === "/" && !listAll) return send(404, "text/plain; charset=utf-8", "Open the link for a specific task: /t/<task_id>"), true;
    return send(200, "text/html; charset=utf-8", page()), true;
  }

  if (path === "/api/tasks") {
    if (!listAll) return json(404, { error: "Listing is turned off on this server." }), true;
    const all = store.list();
    const now = Date.now();
    return json(200, all.map((t) => store.view(t, now, all))), true;
  }

  const one = path.match(/^\/api\/tasks\/([A-Za-z0-9_-]+)$/);
  if (one) {
    try {
      return json(200, store.view(store.get(one[1]))), true;
    } catch {
      return json(404, { error: "Task not found" }), true;
    }
  }
  return false;
}
