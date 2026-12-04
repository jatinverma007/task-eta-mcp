# Contributing

Issues and pull requests are welcome.

```bash
npm install
npm run build
npm test
```

- `src/` is the MCP server: `store.ts` holds the estimate and task states, `server.ts` the tools.
- `ui/` is the dashboard and the in-chat card; both are bundled into single HTML files at build time.
- Add a test in `test/` for any behaviour change. `test/scenarios.test.mjs` covers failure cases (model switches, stopped tasks, shared servers).

To try your build in Claude Code: `claude mcp add task-eta-dev -- node /path/to/task-eta-mcp/dist/index.js`
