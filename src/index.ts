#!/usr/bin/env node
import { createServer as createHttpServer, type Server } from "node:http";
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { hostHeaderValidation, localhostHostValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createServer, NAME, VERSION } from "./server.js";
import { accuracyReport, TaskStore } from "./store.js";
import { handleHook, hooksConfig, installHooks, SESSION_CONTEXT, uninstallHooks } from "./hooks.js";
import { runWrapped } from "./live.js";
import { join } from "node:path";
import { compareVersions, handleDashboard, VERSION_HEADER } from "./web.js";
import { request as httpRequest } from "node:http";

const HELP = `${NAME} ${VERSION} — an MCP server that shows how long an AI task will take.

Usage:
  task-eta-mcp dashboard       Only the live dashboard, kept open until you press Ctrl+C
  task-eta-mcp                 Local mode (stdio), for Codex, Claude Code, Claude Desktop, Cursor…
                               Also serves a live dashboard at http://127.0.0.1:4545
  task-eta-mcp --http          Remote mode (Streamable HTTP at /mcp), for ChatGPT and claude.ai
  task-eta-mcp stats           How accurate past estimates were
  task-eta-mcp run -- <cmd>    Run a command (a build, tests) and show its progress live on the task
                               it belongs to; output and exit code are passed through unchanged
                               (--task <id> to name the task)
  task-eta-mcp hooks-install   Track Claude Code's own task list and how long its commands take
                               (adds hooks to ~/.claude/settings.json; --project: ./.claude/settings.json;
                               --live: also run builds and tests through \`run\` for live progress)
  task-eta-mcp hooks-uninstall Remove those hooks
  task-eta-mcp hooks-config    Print the hook settings instead of installing them
  task-eta-mcp hook            Run by Claude Code for each hook event (reads the event from stdin)

Options:
  --port <n>         Local mode: dashboard port (default 4545, env TASK_ETA_PORT)
                     Remote mode: HTTP port (default 3000, env PORT)
  --host <addr>      Address to listen on (default 127.0.0.1; use 0.0.0.0 when deploying)
  --no-dashboard     Local mode: don't start the dashboard
  --public-url <u>   Remote mode: public base URL used in task links (env PUBLIC_URL)
  -h, --help         Show this help

Environment:
  TASK_ETA_DIR       Where tasks are saved (default ~/.task-eta/tasks)
  TASK_ETA_DASHBOARD Set to 0 for the same as --no-dashboard
  TASK_ETA_DEBUG     Set to 1 to log what each hook event changed (hook command)
  TASK_ETA_TASK      Task id for \`run\` (same as --task)
`;

// `run -- <command>`: everything after -- belongs to the command, so it's handled before option parsing.
if (process.argv[2] === "run") {
  const args = process.argv.slice(3);
  const dash = args.indexOf("--");
  const own = dash >= 0 ? args.slice(0, dash) : [];
  const cmd = dash >= 0 ? args.slice(dash + 1) : args;
  const opt = (name: string) => {
    const i = own.indexOf(name);
    return i >= 0 ? own[i + 1] : undefined;
  };
  runWrapped(cmd, { dir: TaskStore.defaultDir(), taskId: opt("--task"), session: opt("--session") }).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`task-eta-mcp run: ${(e as Error).message}\n`);
      process.exit(1);
    },
  );
}

const { values, positionals } = parseArgs({
  // `run` parsed its own arguments above.
  args: process.argv[2] === "run" ? ["run"] : process.argv.slice(2),
  allowPositionals: true,
  options: {
    http: { type: "boolean", default: false },
    port: { type: "string" },
    host: { type: "string", default: "127.0.0.1" },
    "no-dashboard": { type: "boolean", default: false },
    "public-url": { type: "string" },
    project: { type: "boolean", default: false },
    live: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});

const log = (msg: string) => process.stderr.write(`[${NAME}] ${msg}\n`);

/** The task-eta version serving the dashboard port: "" for versions before 1.4.2, null if it isn't task-eta. */
function holderVersion(host: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const req = httpRequest({ host, port, path: "/healthz", timeout: 1500 }, (res) => {
      res.resume();
      const v = res.headers[VERSION_HEADER];
      resolve(res.statusCode === 200 ? (typeof v === "string" ? v : "") : null);
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => req.destroy());
    req.end();
  });
}

function askHandover(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest({ host, port, path: "/api/handover", method: "POST", timeout: 1500, headers: { "x-task-eta": "1", [VERSION_HEADER]: VERSION } }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => req.destroy());
    req.end();
  });
}

const oldHolderHelp = (port: number) =>
  `\nIt's an older task-eta (before 1.4.2). To switch to this version, stop it:\n  lsof -nP -iTCP:${port} -sTCP:LISTEN   # note the PID\n  kill <PID>\n`;
const isLoopback = (h: string) => ["127.0.0.1", "localhost", "::1"].includes(h);

if (values.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

if (positionals[0] === "run") {
  // Handled above; keeps running until the command exits.
} else if (positionals[0] === "hook") {
  // Must never block or slow Claude Code: always exit 0, print nothing on stdout.
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    try {
      const input = JSON.parse(raw || "{}");
      const result = handleHook(input, { live: values.live, emit: (out) => process.stdout.write(JSON.stringify(out) + "\n") });
      // SessionStart is the one event whose plain stdout Claude Code adds to Claude's context.
      if (input.hook_event_name === "SessionStart") process.stdout.write(SESSION_CONTEXT + "\n");
      if (process.env.TASK_ETA_DEBUG) log(result);
    } catch (e) {
      log(`hook: ${(e as Error).message}`);
    }
    process.exit(0);
  });
} else if (positionals[0] === "hooks-install" || positionals[0] === "hooks-uninstall") {
  const file = values.project ? join(process.cwd(), ".claude", "settings.json") : join(homedir(), ".claude", "settings.json");
  try {
    const lines = positionals[0] === "hooks-install" ? installHooks(file, undefined, { live: values.live }) : uninstallHooks(file);
    process.stdout.write(lines.join("\n") + "\n");
    if (positionals[0] === "hooks-install")
      process.stdout.write(
        "\nNext: restart Claude Code, and keep the dashboard open with `task-eta-mcp dashboard`.\n" +
          "If task-eta is also added to Claude Code as an MCP server, remove it so tasks aren't shown twice:\n" +
          "  claude mcp remove task-eta --scope user\n",
      );
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  }
} else if (positionals[0] === "hooks-config") {
  process.stdout.write(JSON.stringify(hooksConfig(undefined, { live: values.live }), null, 2) + "\n");
} else if (positionals[0] === "stats") {
  const store = new TaskStore({ dir: TaskStore.defaultDir() });
  process.stdout.write(accuracyReport(store.accuracy!.load()));
} else if (positionals[0] === "dashboard") {
  // Standalone dashboard: shows tasks from every Claude, Codex or Cursor session on this computer.
  const store = new TaskStore({ dir: TaskStore.defaultDir() });
  const port = Number(values.port ?? process.env.TASK_ETA_PORT ?? 4545);
  const host = values.host!;
  const validateHost = isLoopback(host) ? localhostHostValidation() : null;
  const server = createHttpServer((req, res) => {
    if (validateHost && !validateHost(req, res)) return;
    const onHandover = () => {
      process.stdout.write("A newer task-eta took over the dashboard. Stopping this one.\n");
      server.close();
      server.closeAllConnections();
      setTimeout(() => process.exit(0), 100);
    };
    if (!handleDashboard(req, res, store, true, { onHandover })) res.writeHead(404).end("Not found");
  });
  let triedHandover = false;
  server.on("error", async (e: NodeJS.ErrnoException) => {
    if (e.code === "EADDRINUSE") {
      const holder = await holderVersion(host, port);
      if (!triedHandover && holder !== null && compareVersions(holder, VERSION) < 0 && (await askHandover(host, port))) {
        triedHandover = true;
        setTimeout(() => server.listen(port, host), 500);
        return;
      }
      process.stdout.write(`The dashboard is already running: http://${host}:${port}\n`);
      if (holder === "") process.stdout.write(oldHolderHelp(port));
      process.exit(0);
    }
    process.stderr.write(`Could not start the dashboard: ${e.message}\n`);
    process.exit(1);
  });
  server.listen(port, host, () => process.stdout.write(`Task ETA dashboard: http://${host}:${port}\nPress Ctrl+C to stop.\n`));
} else if (positionals.length) {
  process.stderr.write(`Unknown command "${positionals[0]}".\n\n${HELP}`);
  process.exit(1);
} else if (values.http) {
  // Remote mode: one HTTP server answers MCP at /mcp and the dashboard pages.
  // Task ids are random and listing is off, so users only see tasks they hold an id for.
  const port = Number(values.port ?? process.env.PORT ?? 3000);
  const host = values.host!;
  const publicUrl = (values["public-url"] ?? process.env.PUBLIC_URL ?? (isLoopback(host) ? `http://${host}:${port}` : "")).replace(/\/$/, "");
  const store = new TaskStore({ requireId: true });
  // Remote mode serves other people (often through a tunnel that makes every request look
  // local), so never list all tasks or allow clearing them; each task is reachable by its link only.
  const listAll = false;
  const mcp = toNodeHandler(createMcpHandler(() => createServer({ store, dashboardUrl: () => publicUrl || undefined })));
  // Bound to localhost (e.g. behind a tunnel): accept localhost, plus the public URL's
  // hostname so tunnels like cloudflared or ngrok work without rewriting the Host header.
  let publicHost: string | undefined;
  try {
    publicHost = publicUrl ? new URL(publicUrl).hostname : undefined;
  } catch {
    log(`ignoring invalid --public-url: ${publicUrl}`);
  }
  const validateHost = isLoopback(host)
    ? hostHeaderValidation(["localhost", "127.0.0.1", "[::1]", ...(publicHost && !isLoopback(publicHost) ? [publicHost] : [])])
    : null;

  createHttpServer(async (req, res) => {
    if (validateHost && !validateHost(req, res)) return;
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/mcp" || path === "/mcp/") {
      try {
        await mcp(req, res);
      } catch (e) {
        log(`request failed: ${(e as Error).message}`);
        if (!res.headersSent) res.writeHead(500).end();
      }
      return;
    }
    if (!handleDashboard(req, res, store, listAll)) res.writeHead(404).end("Not found");
  }).listen(port, host, () => log(`remote mode: MCP endpoint http://${host}:${port}/mcp${publicUrl ? ` (public: ${publicUrl}/mcp)` : ""}`));
} else {
  // Local mode: the client launches us and talks over stdin/stdout.
  // Tasks are also written to ~/.task-eta/tasks so one dashboard shows every session on this computer.
  // The app starts us in its working folder (Claude Code, Codex): that's the project.
  const cwd = process.cwd();
  const project = cwd === "/" || cwd === homedir() ? undefined : cwd;
  const store = new TaskStore({ dir: TaskStore.defaultDir(), project });
  const port = Number(values.port ?? process.env.TASK_ETA_PORT ?? 4545);
  const host = values.host!;
  const dashboardEnabled = !values["no-dashboard"] && process.env.TASK_ETA_DASHBOARD !== "0";
  const dashboardUrl = dashboardEnabled ? `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}` : undefined;

  serveStdio(() => createServer({ store, dashboardUrl: () => dashboardUrl }), {
    onerror: (e) => log(`error: ${e.message}`),
  });

  if (dashboardEnabled) startDashboard(store, port, host);
}

/**
 * Starts the dashboard. If another session already serves it on this port, that
 * one shows our tasks too (they share the task folder), so we just retry later
 * in case it goes away.
 */
function startDashboard(store: TaskStore, port: number, host: string) {
  const validateHost = isLoopback(host) ? localhostHostValidation() : null;
  let server: Server | null = null;
  let warned = false;
  const retry = (ms: number) => setTimeout(attempt, ms).unref();
  // A newer task-eta asked for the port: stop serving, and keep checking in case it goes away.
  const handOver = () => {
    const s = server;
    server = null;
    s?.close();
    s?.closeAllConnections?.();
    log("dashboard handed over to a newer task-eta");
    retry(15000);
  };
  const attempt = () => {
    server = createHttpServer((req, res) => {
      if (validateHost && !validateHost(req, res)) return;
      if (!handleDashboard(req, res, store, true, { onHandover: handOver })) res.writeHead(404).end("Not found");
    });
    server.once("error", async (e: NodeJS.ErrnoException) => {
      server = null;
      if (e.code !== "EADDRINUSE") return log(`dashboard unavailable: ${e.message}`);
      // Another session serves the dashboard. If it runs an older task-eta, ask it to hand over.
      const holder = await holderVersion(host, port);
      if (holder !== null && holder !== "" && compareVersions(holder, VERSION) < 0 && (await askHandover(host, port))) return retry(500);
      if (holder === "" && !warned) {
        warned = true;
        log(`the dashboard on port ${port} is served by a task-eta older than 1.4.2, which can't hand it over.${oldHolderHelp(port).replace(/\n/g, " ")}`);
      }
      retry(15000);
    });
    server.listen(port, host, () => log(`live dashboard: http://${host}:${port}`));
    server.unref();
  };
  attempt();
}
