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

## Releasing (maintainers)

1. Bump `version` in `package.json` and `VERSION` in `src/server.ts`, and add a CHANGELOG entry.
2. Push to `main` and wait for CI to pass.
3. `gh release create vX.Y.Z --title "X.Y.Z" --notes "See CHANGELOG.md."` The Release workflow publishes to npm with provenance (trusted publishing must be set up for this repo on npmjs.com).
4. If npm stages the version, approve it: npmjs.com → Packages → Staged Packages, or `npx -y npm@latest stage approve <id>`.

If the workflow can't publish, publish from a clean checkout of the tag with `npm ci && npm run build && npm publish --access public`.
