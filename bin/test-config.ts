// node --test bin/test-config.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEFAULTS, expandHome, loadAgentToolsConfig } from "./config.ts";

const home = mkdtempSync(join(tmpdir(), "agent-tools-config-"));
after(() => rmSync(home, { recursive: true, force: true }));

test("no config file -> generic defaults", () => {
  const empty = mkdtempSync(join(home, "empty-"));
  const c = loadAgentToolsConfig({}, empty);
  assert.equal(c.configPath, null);
  assert.equal(c.brandName, "Review");
  assert.equal(c.defaultRepo, null);
  assert.equal(c.appSlug, "agent-bot");
  assert.equal(c.appConfigDir, "~/.config/agent-bot");
  assert.equal(c.privateRoot, "~/private-work");
  assert.deepEqual(c.privatePathPatterns, ["private-work"]);
  assert.equal(c.productionBaseUrl, "https://app.example.com");
  assert.deepEqual(c.slack, { dotChannelId: "", dotMention: "" });
  assert.equal(c.prodCanary.configPath, DEFAULTS.prodCanary.configPath);
  assert.equal(c.launchdPrefix, "com.agent-skills");
});

test("launchdPrefix comes from the file and must be reverse-DNS", () => {
  const h = mkdtempSync(join(home, "launchd-"));
  writeFileSync(join(h, "ok.json"), JSON.stringify({ launchdPrefix: "com.example" }));
  assert.equal(loadAgentToolsConfig({ AGENT_TOOLS_CONFIG: join(h, "ok.json") }, h).launchdPrefix, "com.example");
  writeFileSync(join(h, "bad.json"), JSON.stringify({ launchdPrefix: "com example" }));
  assert.throws(() => loadAgentToolsConfig({ AGENT_TOOLS_CONFIG: join(h, "bad.json") }, h), /launchdPrefix/);
});

test("~/.config/agent-tools.json is read and merged over defaults", () => {
  const h = mkdtempSync(join(home, "dotconfig-"));
  mkdirSync(join(h, ".config"));
  writeFileSync(join(h, ".config", "agent-tools.json"), JSON.stringify({ brandName: "Acme", slack: { dotChannelId: "C1" } }));
  const c = loadAgentToolsConfig({}, h);
  assert.equal(c.brandName, "Acme");
  assert.equal(c.slack.dotChannelId, "C1");
  assert.equal(c.slack.dotMention, "");
  assert.equal(c.appSlug, "agent-bot");
});

test("AGENT_TOOLS_CONFIG overrides the default location and expands ~", () => {
  const h = mkdtempSync(join(home, "override-"));
  mkdirSync(join(h, ".config"));
  writeFileSync(join(h, ".config", "agent-tools.json"), JSON.stringify({ brandName: "Wrong" }));
  writeFileSync(join(h, "mine.json"), JSON.stringify({ brandName: "Right", defaultRepo: "example-org/example-repo", privateRoot: "~/vault" }));
  const c = loadAgentToolsConfig({ AGENT_TOOLS_CONFIG: "~/mine.json" }, h);
  assert.equal(c.configPath, join(h, "mine.json"));
  assert.equal(c.brandName, "Right");
  assert.equal(c.defaultRepo, "example-org/example-repo");
  assert.equal(c.prodCanary.configPath, "~/vault/prod-canary/canary.json");
});

test("a missing AGENT_TOOLS_CONFIG is an error, not a silent default", () => {
  assert.throws(() => loadAgentToolsConfig({ AGENT_TOOLS_CONFIG: join(home, "nope.json") }, home), /not found/);
});

test("AGENT_PRIVATE_ROOT wins over the file", () => {
  const h = mkdtempSync(join(home, "envroot-"));
  writeFileSync(join(h, "c.json"), JSON.stringify({ privateRoot: "~/file-root" }));
  const c = loadAgentToolsConfig({ AGENT_TOOLS_CONFIG: join(h, "c.json"), AGENT_PRIVATE_ROOT: "/srv/env-root" }, h);
  assert.equal(c.privateRoot, "/srv/env-root");
});

test("expandHome", () => {
  assert.equal(expandHome("~", "/h"), "/h");
  assert.equal(expandHome("~/a/b", "/h"), "/h/a/b");
  assert.equal(expandHome("/abs/~x", "/h"), "/abs/~x");
  assert.equal(expandHome("rel", "/h"), "rel");
});
