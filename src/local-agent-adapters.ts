import { localAgentProviderEnvironment, type SubagentsConfig } from "./local-agent-config.js";
import type { LocalAgentProvider } from "./local-agent-profiles.js";
import type { LocalAgentDriver } from "./local-agent-runtime.js";

export interface LocalAgentDriverOptions { env?: NodeJS.ProcessEnv; subagents?: SubagentsConfig; alinkStateDir?: string }

export async function createLocalAgentDrivers(options: LocalAgentDriverOptions = {}): Promise<LocalAgentDriver[]> {
  const providers: LocalAgentProvider[] = ["codex", "claude", "pi", "opencode"];
  const drivers = await Promise.all(providers.map(provider => createLocalAgentDriver(provider, options)));
  return drivers.filter(driver => driver !== undefined);
}

export async function createLocalAgentDriver(provider: LocalAgentProvider, options: LocalAgentDriverOptions): Promise<LocalAgentDriver | undefined> {
  const { env: baseEnv = process.env, subagents, alinkStateDir } = options;
  const env = subagents ? localAgentProviderEnvironment(subagents, provider, baseEnv) : baseEnv;
  switch (provider) {
    case "codex": {
      if (alinkStateDir) {
        const { CodexLocalAgentDriver } = await import("./local-agent-codex.js");
        return new CodexLocalAgentDriver(env);
      }
      const { McpLocalAgentDriver } = await import("./local-agent-mcp.js");
      return new McpLocalAgentDriver("codex", env);
    }
    case "claude": {
      const { ClaudeCliDriver } = await import("./local-agent-claude-cli.js");
      return new ClaudeCliDriver(env);
    }
    case "pi": {
      if (!alinkStateDir) return;
      const { PiCliDriver } = await import("./local-agent-pi-cli.js");
      return new PiCliDriver(env, alinkStateDir);
    }
    case "opencode": {
      if (!alinkStateDir) return;
      const { OpencodeCliDriver } = await import("./local-agent-opencode-cli.js");
      return new OpencodeCliDriver(env, alinkStateDir);
    }
  }
}
