import { localAgentProviderEnvironment, type SubagentsConfig } from "./local-agent-config.js";
import type { LocalAgentDriver } from "./local-agent-runtime.js";
import { McpLocalAgentDriver } from "./local-agent-mcp.js";
import { CodexLocalAgentDriver } from "./local-agent-codex.js";
import { ClaudeCliDriver } from "./local-agent-claude-cli.js";
import { PiCliDriver } from "./local-agent-pi-cli.js";
import { OpencodeCliDriver } from "./local-agent-opencode-cli.js";
export type LocalAgentAdapter = LocalAgentDriver;
export interface LocalAgentDriverOptions { env?: NodeJS.ProcessEnv; subagents?: SubagentsConfig; alinkStateDir?: string }
export function createLocalAgentDrivers(options: LocalAgentDriverOptions = {}): LocalAgentDriver[] {
  const env = options.env ?? process.env;
  return [
    options.alinkStateDir
      ? new CodexLocalAgentDriver(options.subagents ? localAgentProviderEnvironment(options.subagents, "codex", env) : env)
      : new McpLocalAgentDriver("codex", options.subagents ? localAgentProviderEnvironment(options.subagents, "codex", env) : env),
    new ClaudeCliDriver(options.subagents ? localAgentProviderEnvironment(options.subagents, "claude", env) : env),
    ...(options.alinkStateDir ? [
      new PiCliDriver(options.subagents ? localAgentProviderEnvironment(options.subagents,"pi",env):env, options.alinkStateDir),
      new OpencodeCliDriver(options.subagents ? localAgentProviderEnvironment(options.subagents,"opencode",env):env, options.alinkStateDir),
    ] : []),
  ];
}
