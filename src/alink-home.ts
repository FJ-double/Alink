import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { generateOwnerToken, loadDevspaceFiles, writeDevspaceAuth, writeDevspaceConfig } from "./user-config.js";
import { resolveServerConfig, type ServerConfig } from "./config.js";
import { canonicalPathIdentity, expandHomePath } from "./roots.js";
import { FIRST_RUN_MARKER, FIRST_RUN_TOOLS, FIRST_RUN_VERSION } from "./alink-first-run.js";

const marker = "Alink data directory v1\n";
export function alinkHome(env: NodeJS.ProcessEnv = process.env) {
  return resolve(expandHomePath(env.ALINK_HOME ?? join(homedir(), ".alink")));
}
export function alinkEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = alinkHome(env);
  const isolated: NodeJS.ProcessEnv = { ...env, DEVSPACE_CONFIG_DIR: home, ALINK_HOME: home };
  delete isolated.DEVSPACE_OAUTH_OWNER_TOKEN;
  return isolated;
}
export function initAlink(env: NodeJS.ProcessEnv = process.env) {
  const isolated = alinkEnvironment(env);
  const home = alinkHome(isolated);
  const identity = join(home, ".alink-home");
  if (existsSync(identity)) {
    loadAlinkConfig(isolated);
    return home;
  }
  if (existsSync(home) && readdirSync(home).length) throw new Error("Alink requires an empty, dedicated data directory.");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const root = realpathSync(home);
  writeDevspaceConfig({
    configVersion: 1, server: { host: "127.0.0.1", port: 7686 },
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [], liteRootRules: [], worktreeRoot: join(root, "worktrees") },
    tools: { mode: "lite", liteAllowedTools: [...FIRST_RUN_TOOLS] }, ui: { enabled: true, liteAdminPort: 7687 },
    console: { enabled: false }, skills: { enabled: false },
    staticTokens: { enabled: true }, subagents: { enabled: false, instructions: "on-demand", providers: [] },
    oauth: { scopes: ["alink"] },
  }, isolated);
  writeDevspaceAuth({ ownerToken: generateOwnerToken() }, isolated);
  writeFileSync(join(home, FIRST_RUN_MARKER), FIRST_RUN_VERSION, { flag: "wx", mode: 0o600 });
  writeFileSync(identity, marker, { flag: "wx", mode: 0o600 });
  return home;
}
export function loadAlinkConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return loadAlinkConfigSnapshot(env).config;
}

export function loadAlinkConfigSnapshot(env: NodeJS.ProcessEnv = process.env, configSource?: string) {
  const isolated = alinkEnvironment(env);
  const home = alinkHome(isolated);
  if (!existsSync(join(home, ".alink-home")) || readFileSync(join(home, ".alink-home"), "utf8") !== marker) {
    throw new Error("Alink data directory not initialized. Run alink init.");
  }
  const root = realpathSync(home);
  const stored = loadDevspaceFiles(isolated, configSource);
  const same = (a: string, b: string) => canonicalPathIdentity(a) === canonicalPathIdentity(b);
  const own = (name: string, path: string) => {
    const expected = join(root, name);
    if (!same(resolve(path), expected) || (existsSync(expected) && !same(realpathSync(expected), expected))) {
      throw new Error("Alink state and worktree directories must remain inside its dedicated home.");
    }
  };
  if (stored.config.tools.mode !== "lite") throw new Error("Refusing to open non-Alink configuration.");
  own("state", stored.config.storage.stateDir);
  own("worktrees", stored.config.workspaces.worktreeRoot);
  const config = resolveServerConfig(stored, isolated);
  if (!config.uiEnabled) throw new Error("Alink requires its local management listener.");
  if (config.port === config.liteAdminPort) throw new Error("MCP and local management ports must differ.");
  return { config, stored: stored.config };
}
