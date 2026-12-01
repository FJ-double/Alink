import { LOCAL_AGENT_PROVIDERS, type LocalAgentProvider } from "./local-agent-profiles.js";
import { localAgentProviderEnvironment, type SubagentsConfig } from "./local-agent-config.js";
import { discoverHostAgents } from "./host-agents.js";
import { resolveExecutableCommand } from "./local-agent-command.js";
export interface LocalAgentProviderAvailability { name: LocalAgentProvider; available: boolean; executable?: string; reason?: string; note?: string }
export function getLocalAgentProviderAvailabilitySnapshot(env: NodeJS.ProcessEnv = process.env, config?: SubagentsConfig, alink = env.ALINK_RUNTIME === "1"): LocalAgentProviderAvailability[] {
  const agents = discoverHostAgents(env, config);
  return LOCAL_AGENT_PROVIDERS.map(name => {
    if (alink && (name === "pi" || name === "opencode")) {
      const providerEnv = config ? localAgentProviderEnvironment(config, name, env) : env;
      const key = name === "pi" ? "PI_COMMAND" : "OPENCODE_COMMAND";
      const executable = resolveExecutableCommand(providerEnv[key] ?? name, providerEnv);
      return { name, available: !!executable, executable,
        ...(executable ? {note:name==="pi"?"Installed Pi CLI via local JSONL RPC":"Installed OpenCode CLI via local HTTP"} : {reason:"CLI not found; configure "+key+"."}) };
    }
    const agent = agents.find(agent => agent.id === name);
    const selected = config?.providers.find(provider => provider.id === name);
    const explicitCommand = (selected && "command" in selected ? selected.command : undefined)
      ?? env[name === "codex" ? "CODEX_COMMAND" : name === "claude" ? "CLAUDE_COMMAND" : ""];
    return { name, available: agent?.installed === true, executable: agent?.installed ? agent.command : undefined,
      ...(!agent?.installed ? { reason: explicitCommand ? `${explicitCommand} executable not found` : agent?.install ?? "Install the provider CLI." }
        : { note: name === "claude" ? "Installed Claude CLI via restricted print mode" : alink ? "Installed Codex CLI; app-server compatibility checked when invoked" : "Installed Codex CLI via MCP stdio" }) };
  });
}
export function assertLocalAgentProviderAvailable(provider: LocalAgentProvider, env = process.env, config?: SubagentsConfig): void {
  const entry = getLocalAgentProviderAvailabilitySnapshot(env, config).find(entry => entry.name === provider)!;
  if (!entry.available) throw new Error(entry.reason ?? `${provider} CLI unavailable.`);
}
