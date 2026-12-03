import { resolve } from "node:path";
import type { ToolMode } from "./config-schema.js";
import { expandHomePath } from "./roots.js";
import type { LoggingConfig } from "./logger.js";
import type { OAuthConfig } from "./oauth-provider.js";
import { devspaceAgentsDir, devspaceSkillsDir, loadDevspaceFiles, type DevspaceFiles } from "./user-config.js";
import type { SubagentsConfig } from "./local-agent-config.js";
import type { LiteRootRule } from "./alink-root-policy.js";
import type { ActiveLiteRoots } from "./alink-active-roots.js";

export type { ToolMode } from "./config-schema.js";

export interface WindowsMcpConfig {
  enabled: boolean;
  command: string;
  args: string[];
  allowedTools: string[];
}

export interface BlenderMcpConfig {
  enabled: boolean;
  command: string;
  args: string[];
  allowedTools: string[];
}

export interface ServerConfig {
  configDir: string;
  host: string;
  port: number;
  oauth: OAuthConfig;
  staticTokens?: { enabled: boolean };
  allowedRoots: string[];
  allowedHosts: string[];
  publicBaseUrl: string;
  toolMode: ToolMode;
  liteAllowedTools?: string[];
  liteRootRules?: LiteRootRule[];
  /** Private Node-host runtime accessor; not part of persisted config. */
  liteRootPolicy?: () => ActiveLiteRoots;
  /** Runtime-only admission guard supplied by the Alink service controller. */
  liteAgentAdmission?: () => void;
  liteAdminPort?: number;
  dangerouslySkipCommandReview: boolean;
  uiEnabled: boolean;
  stateDir: string;
  worktreeRoot: string;
  artifactsEnabled: boolean;
  artifactMaxFileBytes: number;
  skillsEnabled: boolean;
  skillPaths: string[];
  devspaceSkillsDir: string;
  devspaceAgentsDir: string;
  subagents: SubagentsConfig;
  agentDir: string;
  windowsMcp?: WindowsMcpConfig;
  blenderMcp?: BlenderMcpConfig;
  logging: LoggingConfig;
  console?: { enabled: boolean; allowRemote: boolean; sessionTtlSeconds: number };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return resolveServerConfig(loadDevspaceFiles(env), env);
}

export function resolveServerConfig(files: DevspaceFiles, env: NodeJS.ProcessEnv): ServerConfig {
  const stored = files.config;
  const host = stored.server.host;
  const port = stored.server.port;
  const publicBaseUrl = parsePublicBaseUrl(
    stored.server.publicBaseUrl ?? localPublicBaseUrl(host, port),
  );
  const derivedAllowedHosts = [
    "localhost",
    "127.0.0.1",
    "::1",
    host,
    new URL(publicBaseUrl).hostname,
    ...stored.server.allowedHosts,
  ];

  return {
    configDir: files.dir,
    staticTokens: stored.staticTokens,
    host,
    port,
    oauth: {
      resourceAliases: stored.oauth.resourceAliases,
      ownerToken: parseRequiredSecret(
        env.DEVSPACE_OAUTH_OWNER_TOKEN ?? files.auth.ownerToken,
      ),
      accessTokenTtlSeconds: stored.oauth.accessTokenTtlSeconds,
      refreshTokenTtlSeconds: stored.oauth.refreshTokenTtlSeconds,
      scopes: stored.oauth.scopes,
      allowedResourceUrls: stored.oauth.allowedResourceUrls,
      allowedRedirectHosts: stored.oauth.allowedRedirectHosts,
    },
    allowedRoots: normalizePaths(stored.workspaces.allowedRoots, stored.tools.mode === "lite" ? [] : [process.cwd()]),
    allowedHosts: normalizeAllowedHosts(derivedAllowedHosts),
    publicBaseUrl,
    toolMode: stored.tools.mode,
    liteAllowedTools: stored.tools.liteAllowedTools,
    liteRootRules: stored.workspaces.liteRootRules?.map(rule => ({ ...rule, path: normalizePath(rule.path) })),
    liteAdminPort: stored.ui.liteAdminPort,
    dangerouslySkipCommandReview: stored.tools.dangerouslySkipCommandReview,
    uiEnabled: stored.ui.enabled,
    console: stored.console,
    stateDir: normalizePath(stored.storage.stateDir),
    worktreeRoot: normalizePath(stored.workspaces.worktreeRoot),
    artifactsEnabled: stored.artifacts.enabled,
    artifactMaxFileBytes: stored.artifacts.maxFileBytes,
    skillsEnabled: stored.skills.enabled,
    skillPaths: stored.skills.paths,
    devspaceSkillsDir: devspaceSkillsDir(env),
    devspaceAgentsDir: devspaceAgentsDir(env),
    subagents: stored.subagents,
    agentDir: normalizePath(stored.skills.agentDir),
    windowsMcp: {
      enabled: stored.windowsMcp.enabled,
      command: stored.windowsMcp.command,
      args: stored.windowsMcp.args,
      allowedTools: stored.windowsMcp.allowedTools,
    },
    blenderMcp: {
      enabled: stored.blenderMcp.enabled,
      command: stored.blenderMcp.command,
      args: stored.blenderMcp.args,
      allowedTools: stored.blenderMcp.allowedTools,
    },
    logging: {
      ...stored.logging,
      trustProxy: stored.server.trustProxy,
    },
  };
}

function normalizePaths(paths: string[], fallback: string[] = []): string[] {
  return (paths.length > 0 ? paths : fallback).map(normalizePath);
}

function normalizePath(path: string): string {
  return resolve(expandHomePath(path));
}

function normalizeAllowedHosts(hosts: string[]): string[] {
  if (hosts.includes("*")) return ["*"];
  // Host-header validation compares URL hostnames, which bracket IPv6
  // literals ("[::1]"); a bare "::1" would never match.
  return Array.from(new Set(hosts.map((host) => host.trim()).filter(Boolean)
    .map((host) => host.includes(":") && !host.startsWith("[") ? `[${host}]` : host)));
}

function parseRequiredSecret(value: string | undefined): string {
  const secret = value?.trim();
  if (!secret) {
    throw new Error("OAuth owner token is required. Run: devspace init");
  }
  if (secret.length < 16) {
    throw new Error("OAuth owner token must be at least 16 characters long.");
  }
  return secret;
}

function parsePublicBaseUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function localPublicBaseUrl(host: string, port: number): string {
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const formattedHost = publicHost.includes(":") && !publicHost.startsWith("[")
    ? `[${publicHost}]`
    : publicHost;
  return `http://${formattedHost}:${port}`;
}
