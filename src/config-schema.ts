import * as z from "zod/v4";
import { subagentsConfigSchema } from "./local-agent-config.js";
import { ALINK_TOOLS } from "./alink-tools.js";
import { liteRootRuleSchema } from "./alink-root-policy.js";

export const DEVSPACE_CONFIG_VERSION = 1 as const;
export const DEVSPACE_CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/Waishnav/devspace/main/schema/v1/devspace.schema.json";

const serverConfigSchema = z.object({
  host: z.string().trim().min(1).default("127.0.0.1"),
  port: z.number().int().min(1).max(65_535).default(7676),
  publicBaseUrl: z.string().url().nullable().default(null),
  allowedHosts: z.array(z.string().trim().min(1)).default([]),
  trustProxy: z.boolean().default(false),
}).strict().prefault({});

const workspacesConfigSchema = z.object({
  allowedRoots: z.array(z.string().trim().min(1)).default([]),
  liteRootRules: z.array(liteRootRuleSchema).max(100).optional(),
  worktreeRoot: z.string().trim().min(1).default("~/.devspace/worktrees"),
}).strict().prefault({});

const storageConfigSchema = z.object({
  stateDir: z.string().trim().min(1).default("~/.local/share/devspace"),
}).strict().prefault({});

const toolsConfigSchema = z.object({
  mode: z.enum(["claude", "codex", "lite"]).default("codex"),
  liteAllowedTools: z.array(z.enum(ALINK_TOOLS)).optional(),
  dangerouslySkipCommandReview: z.boolean().default(false).describe(
    "Owner opt-in to advertise MCP shell tools as not requiring destructive-command review. Commands still run with the local user's authority, and remote hosts may enforce independent confirmation.",
  ),
}).strict().prefault({});

const uiConfigSchema = z.object({
  enabled: z.boolean().default(true),
  liteAdminPort: z.number().int().min(1).max(65535).default(7677),
}).strict().prefault({});

const artifactsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxFileBytes: z.number().int().positive().default(100 * 1024 * 1024),
}).strict().prefault({});

const skillsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  paths: z.array(z.string().trim().min(1)).default([]),
  agentDir: z.string().trim().min(1).default("~/.codex"),
}).strict().prefault({});

const windowsMcpConfigSchema = z.object({
  enabled: z.boolean().default(false),
  command: z.string().trim().default(""),
  args: z.array(z.string()).default([
    "stdio",
    "--toolsets",
    "screen,interaction,apps,system",
    "--exclude-tools",
    "Kill,Process,Notification,Recording",
  ]),
  allowedTools: z.array(z.string().trim().min(1)).default([
    "App",
    "Click",
    "Clipboard",
    "DisplayInventory",
    "GetText",
    "GuardrailStatus",
    "Invoke",
    "Move",
    "MultiEdit",
    "MultiSelect",
    "Screenshot",
    "Scroll",
    "Shortcut",
    "Snapshot",
    "Type",
    "Wait",
    "WaitFor",
  ]),
}).strict().prefault({});

const blenderMcpConfigSchema = z.object({
  enabled: z.boolean().default(false),
  command: z.string().trim().default(""),
  args: z.array(z.string()).default(["--python", "3.11", "mcp-for-blender"]),
  allowedTools: z.array(z.string().trim().min(1)).default(["*"]),
}).strict().prefault({});

const loggingConfigSchema = z.object({
  level: z.enum(["silent", "error", "warn", "info", "debug"]).default("info"),
  format: z.enum(["json", "pretty"]).default("json"),
  requests: z.boolean().default(true),
  assets: z.boolean().default(false),
  toolCalls: z.boolean().default(true),
  shellCommands: z.boolean().default(false),
}).strict().prefault({});

const oauthConfigSchema = z.object({
  resourceAliases: z.array(z.string().url()).default([]).describe("Exact additional OAuth resource URLs representing this MCP server, such as a user-owned tunnel endpoint."),
  accessTokenTtlSeconds: z.number().int().positive().default(60 * 60),
  refreshTokenTtlSeconds: z.number().int().positive().default(30 * 24 * 60 * 60),
  scopes: z.array(z.string().trim().min(1)).min(1).default(["devspace"]),
  allowedResourceUrls: z.array(z.string().trim().url().refine((value) => {
    const url = URL.parse(value);
    return url !== null && (url.protocol === "https:"
      || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  }, "Resource URLs must use HTTPS, or HTTP on localhost, 127.0.0.1, or [::1]")
    .describe("Exact resource URL: HTTPS, or HTTP on localhost, 127.0.0.1, or [::1]."))
    .default([]),
  allowedRedirectHosts: z.array(z.string().trim().min(1)).min(1).default([
    "chatgpt.com",
    "localhost",
    "127.0.0.1",
  ]),
}).strict().prefault({});

export const devspaceConfigSchema = z.object({
  $schema: z.string().url().default(DEVSPACE_CONFIG_SCHEMA_URL),
  configVersion: z.literal(DEVSPACE_CONFIG_VERSION),
  server: serverConfigSchema,
  workspaces: workspacesConfigSchema,
  storage: storageConfigSchema,
  tools: toolsConfigSchema,
  ui: uiConfigSchema,
  console: z.object({
    enabled: z.boolean().default(true),
    allowRemote: z.boolean().default(false),
    sessionTtlSeconds: z.number().int().min(300).max(86400).default(3600),
  }).strict().prefault({}),
  artifacts: artifactsConfigSchema,
  skills: skillsConfigSchema,
  windowsMcp: windowsMcpConfigSchema,
  blenderMcp: blenderMcpConfigSchema,
  subagents: subagentsConfigSchema.default({
    enabled: false,
    instructions: "on-demand",
    providers: [],
  }),
  logging: loggingConfigSchema,
  oauth: oauthConfigSchema,
  staticTokens: z.object({
    enabled: z.boolean().default(false).describe("Accept owner-created static Bearer tokens on /mcp. OAuth remains available."),
  }).strict().prefault({}),
}).strict();

export type DevspaceConfig = z.output<typeof devspaceConfigSchema>;
export type DevspaceConfigInput = z.input<typeof devspaceConfigSchema>;
export type ToolMode = DevspaceConfig["tools"]["mode"];

export function defaultDevspaceConfig(): DevspaceConfig {
  return devspaceConfigSchema.parse({ configVersion: DEVSPACE_CONFIG_VERSION });
}

export function devspaceConfigJsonSchema(): object {
  return {
    $id: DEVSPACE_CONFIG_SCHEMA_URL,
    title: "DevSpace configuration",
    description: "Versioned configuration for a local DevSpace MCP server.",
    ...z.toJSONSchema(devspaceConfigSchema, {
      target: "draft-2020-12",
      io: "input",
    }),
  };
}
