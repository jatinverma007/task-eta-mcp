// Release metadata must agree, or the MCP Registry rejects the publish (or lists an old version).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERSION } from "../dist/version.js";

const read = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));

test("package.json, server.json and the code agree on name and version", () => {
  const pkg = read("package.json");
  const server = read("server.json");
  assert.equal(server.name, pkg.mcpName, "server.json name must match package.json mcpName");
  assert.match(pkg.mcpName, /^io\.github\.jatinverma007\//, "GitHub login must own the namespace");
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].version, pkg.version);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(VERSION, pkg.version);
  assert.ok(server.description.length <= 100, "registry limit: 100 characters");
  assert.match(server.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
});

test("the changelog has an entry for this version", () => {
  const log = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  assert.match(log, new RegExp(`^## ${read("package.json").version.replace(/\./g, "\\.")}$`, "m"));
});
