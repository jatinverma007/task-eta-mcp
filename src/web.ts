import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { snapshot, type TaskStore } from "./store.js";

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
export function handleDashboard(req: IncomingMessage, res: ServerResponse, store: TaskStore, listAll: boolean): boolean {
  const path = new URL(req.url ?? "/", "http://x").pathname;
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
