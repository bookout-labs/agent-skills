// Loads the private agent-tools settings that keep personal names, IDs and paths out of this repo.
// Search order: $AGENT_TOOLS_CONFIG, then ~/.config/agent-tools.json, then the generic defaults below.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AgentToolsConfig {
  brandName: string;
  defaultRepo: string | null;
  appSlug: string;
  appConfigDir: string;
  /** Reverse-DNS prefix for LaunchAgent labels, e.g. com.example → com.example.board.<slug>. */
  launchdPrefix: string;
  privateRoot: string;
  privatePathPatterns: string[];
  productionBaseUrl: string;
  slack: { dotChannelId: string; dotMention: string };
  scorecard: { outDir: string; doctorRepos: string[] };
  prodCanary: { configPath: string };
  configPath: string | null;
}

export const DEFAULTS: Omit<AgentToolsConfig, "configPath"> = {
  brandName: "Review",
  defaultRepo: null,
  appSlug: "agent-bot",
  appConfigDir: "~/.config/agent-bot",
  launchdPrefix: "com.agent-skills",
  privateRoot: "~/private-work",
  privatePathPatterns: ["private-work"],
  productionBaseUrl: "https://app.example.com",
  slack: { dotChannelId: "", dotMention: "" },
  scorecard: { outDir: "~/private-work/factory-scorecard", doctorRepos: [] },
  prodCanary: { configPath: "~/private-work/prod-canary/canary.json" },
};

export function expandHome(p: string, home: string = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

export function configSearchPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  const paths: string[] = [];
  if (env.AGENT_TOOLS_CONFIG) paths.push(expandHome(env.AGENT_TOOLS_CONFIG, home));
  paths.push(join(home, ".config", "agent-tools.json"));
  return paths;
}

export function loadAgentToolsConfig(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): AgentToolsConfig {
  const explicit = env.AGENT_TOOLS_CONFIG ? expandHome(env.AGENT_TOOLS_CONFIG, home) : null;
  if (explicit && !existsSync(explicit)) throw new Error(`AGENT_TOOLS_CONFIG not found: ${explicit}`);
  const found = configSearchPath(env, home).find((p) => existsSync(p)) ?? null;
  const raw: Partial<AgentToolsConfig> = found ? JSON.parse(readFileSync(found, "utf8")) : {};
  const privateRoot = env.AGENT_PRIVATE_ROOT ?? raw.privateRoot ?? DEFAULTS.privateRoot;
  const launchdPrefix = raw.launchdPrefix ?? DEFAULTS.launchdPrefix;
  if (typeof launchdPrefix !== "string" || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(launchdPrefix)) {
    throw new Error(`launchdPrefix must be reverse-DNS like com.example, got ${JSON.stringify(launchdPrefix)}`);
  }
  return {
    ...DEFAULTS,
    ...raw,
    privateRoot,
    launchdPrefix,
    slack: { ...DEFAULTS.slack, ...raw.slack },
    scorecard: { ...DEFAULTS.scorecard, outDir: `${privateRoot}/factory-scorecard`, ...raw.scorecard },
    prodCanary: { ...DEFAULTS.prodCanary, configPath: `${privateRoot}/prod-canary/canary.json`, ...raw.prodCanary },
    configPath: found,
  };
}
