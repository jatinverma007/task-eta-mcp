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

1. Bump the version in `package.json`, `src/version.ts` and `server.json` (both `version` fields), and add a CHANGELOG entry. `npm test` fails if any of them disagree.
2. Push to `main` and wait for CI to pass.
3. `gh release create vX.Y.Z --title "X.Y.Z" --notes "See CHANGELOG.md."` The Release workflow publishes to npm with provenance (trusted publishing must be set up for this repo on npmjs.com).
4. If npm stages the version, approve it: npmjs.com → Packages → Staged Packages, or `npx -y npm@latest stage approve <id>`.

If the workflow can't publish, publish from a clean checkout of the tag with `npm ci && npm publish --access public` (`prepublishOnly` builds and tests first).

5. Once the version is on npm (it can take a few minutes), update the [MCP Registry](https://registry.modelcontextprotocol.io) listing from the repo folder: `mcp-publisher login github` (when the saved login has expired), then `mcp-publisher publish`.
