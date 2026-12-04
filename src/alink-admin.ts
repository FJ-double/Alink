import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import { stat, realpath } from "node:fs/promises";
import * as z from "zod/v4";
import type { ServerConfig } from "./config.js";
import { ALINK_TOOLS } from "./alink-tools.js";
import { loadDevspaceFiles, setDevspaceConfigValues } from "./user-config.js";
import { LOCAL_AGENT_PROVIDERS } from "./local-agent-profiles.js";
import { getLocalAgentProviderAvailabilitySnapshot } from "./local-agent-availability.js";
import { StaticTokenStore } from "./static-token-store.js";
import { ALINK_ADMIN_HTML, renderSyntheticDeviceBindingFixturePage } from "./alink-admin-page.js";
import Database from "better-sqlite3";
import { databasePath } from "./db/client.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import { liteRootRuleSchema } from "./alink-root-policy.js";
import { DEVSPACE_VERSION } from "./version.js";
import { canonicalPathIdentity, isPathInsideRoot } from "./roots.js";
import type { AlinkService } from "./alink-service.js";
import { AlinkServiceBusy } from "./alink-lifecycle-lock.js";
import type { Request } from "express";
import { directLocalUiOrigin, localUiPairing } from "./alink-local-ui.js";
import { firstRunAvailable, firstRunSelectedDirectory, saveFirstRun, SetupDirectoryError } from "./alink-first-run.js";
import { describeRootPolicyChange, type LiteRootsPolicy } from "./alink-active-roots.js";

class RootReviewRequired extends Error {
  constructor(readonly review: { id: string; paths: string[]; tokenNames: string[]; oauthClients: true }) {
    super("Confirm the new folder access for existing clients before applying.");
  }
}
const scopedFolderTools = new Set<string>(ALINK_TOOLS.filter(tool => tool !== "system_processes"));
const accessReviewSchema = z.string().regex(/^[a-f0-9]{64}$/).optional();
const hotRootEdits = z.object({ revision: z.string(), activeRootsRevision: z.string().nullable(),
  rules: z.array(liteRootRuleSchema.extend({ path: z.string().trim().min(1).max(4096) })).max(100),
  accessReview: accessReviewSchema,
}).strict();

const hash = (value: string) => createHash("sha256").update(value).digest();
const providerEdit = z.object({
  id: z.enum(LOCAL_AGENT_PROVIDERS),
  enabled: z.boolean(), model: z.string().max(256).optional(),
  effort: z.string().max(64).optional(),
  writeMode: z.enum(["read_only", "allowed", "full_access"]).optional(),
  command: z.string().max(1024).optional(),
  envSet: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(16384)).optional(),
  envRemove: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(100).optional(),
}).strict();
const edits = z.object({
  revision: z.string(), accessReview: accessReviewSchema,
  roots: z.array(z.string().min(1).max(4096)).max(100),
  rootRules: z.array(liteRootRuleSchema).max(100).optional(),
  allowedTools: z.array(z.enum(ALINK_TOOLS)),
  agentsEnabled: z.boolean(), providers: z.array(providerEdit).max(7),
  staticTokensEnabled: z.boolean(),
  publicBaseUrl: z.string().url().nullable(),
  maxConcurrentAgents: z.number().int().min(1).max(16),
}).strict();

interface BridgedRuntime {
  version: string;
  state: "running" | "stopped" | "changing";
  restartRequired: boolean;
  active: { mcpUrl: string; roots: string[]; allowedTools: readonly string[]; staticTokensEnabled: boolean };
  listener: { host: string; port: number } | null;
  uptimeSeconds: number | null;
}

// Private synthetic fixture seam; production callers never supply this adapter.
interface SyntheticDeviceBinding {
  bindSyntheticFixture(code: string): "bound" | "already-bound" | "rejected";
}

/** A distinct listener, never mounted on the public MCP Express application. */
export function createAlinkAdmin(config: ServerConfig, service?: AlinkService, onShutdown?: () => void,
  bridgedRuntime?: (req: Request) => BridgedRuntime, sampleParent?: string, syntheticDeviceBinding?: SyntheticDeviceBinding) {
  const app = express();
  let shuttingDown = false;
  app.disable("x-powered-by");
  const env = { DEVSPACE_CONFIG_DIR: config.configDir };
  const owner = hash(config.oauth.ownerToken);
  const pairing = bridgedRuntime ? undefined : localUiPairing(config.oauth.ownerToken);
  const store = new StaticTokenStore(config.stateDir);
  const read = () => loadDevspaceFiles(env).config;
  const revision = (stored: ReturnType<typeof read>) => hash(JSON.stringify(stored)).toString("hex");
  const startupRevision = revision(read());
  const durablePolicy = (stored: ReturnType<typeof read>): LiteRootsPolicy => ({
    allowedRoots: stored.workspaces.allowedRoots, liteRootRules: stored.workspaces.liteRootRules,
  });
  const reviewFolderAccess = (approval: string | undefined, binding: unknown, paths: string[], synthetic = false) => {
    if (!paths.length) return;
    if (!synthetic) {
      const privateHome = realpathSync(config.configDir);
      if (paths.some(path => isPathInsideRoot(path, privateHome) || isPathInsideRoot(privateHome, path))) {
        throw new SetupDirectoryError("Folder changes cannot grant access to Alink's private data directory.");
      }
    }
    // Cover all currently issued file-tool tokens, even if the token feature/tool is
    // staged or disabled for now. OAuth clients are covered as a category, not enumerated.
    const tokens = store.list().filter(token => !token.revokedAt && token.allowedTools.some(tool => scopedFolderTools.has(tool)));
    const id = hash(JSON.stringify({ binding, paths, tokens })).toString("hex");
    if (approval !== id) throw new RootReviewRequired({ id, paths, tokenNames: tokens.map(token => token.name), oauthClients: true });
  };
  const folderError = (error: unknown, res: express.Response) => {
    if (error instanceof RootReviewRequired) { res.status(409).json({ code: "ROOT_ACCESS_REVIEW_REQUIRED", error: error.message, review: error.review }); return true; }
    if (error instanceof SetupDirectoryError || error instanceof AlinkServiceBusy) {
      res.status(error instanceof AlinkServiceBusy ? 409 : 400).json({ error: error.message }); return true;
    }
    return false;
  };
  const visibleProviders = (stored: ReturnType<typeof read>) => LOCAL_AGENT_PROVIDERS.map(id => {
    const p = stored.subagents.providers.find(p => p.id === id);
    return { id, enabled: p?.enabled ?? false, model: p?.model, effort: p?.effort,
      writeMode: p?.writeMode, command: p && "command" in p ? p.command : undefined,
      envKeys: Object.keys(p?.env ?? {}).sort() };
  });
  const publicSettings = (stored: ReturnType<typeof read>) => ({
    roots: stored.workspaces.allowedRoots, allowedTools: stored.tools.liteAllowedTools ?? [...ALINK_TOOLS],
    rootRules: stored.workspaces.liteRootRules ?? stored.workspaces.allowedRoots.map(path => ({
      path, read: true, write: true, delete: true, shell: true, agent: true,
    })),
    agentsEnabled: stored.subagents.enabled, providers: visibleProviders(stored),
    staticTokensEnabled: stored.staticTokens.enabled, publicBaseUrl: stored.server.publicBaseUrl,
    maxConcurrentAgents: stored.subagents.maxConcurrentAgents ?? 2,
  });
  const system = (req: Request, bridged?: BridgedRuntime) => {
    const status = service?.status();
    const address = req.socket.localAddress, port = bridged ? config.liteAdminPort : req.socket.localPort;
    return {
      version: bridged?.version ?? DEVSPACE_VERSION, platform: process.platform, arch: process.arch,
      uptimeSeconds: bridged?.uptimeSeconds ?? status?.uptimeSeconds ?? null,
      mcpListener: bridged?.listener ?? status?.listener ?? null,
      adminListener: address && port ? { host: address, port } : null,
    };
  };
  app.use((req, res, next) => {
    const host = req.headers.host ?? "";
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
      !["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(req.socket.remoteAddress ?? "")) {
      res.sendStatus(403); return;
    }
    if (req.headers.origin && req.headers.origin !== "http://" + host) { res.sendStatus(403); return; }
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" });
    next();
  });
  app.get("/", (_req, res) => res.type("html").send(syntheticDeviceBinding && !bridgedRuntime ? renderSyntheticDeviceBindingFixturePage() : ALINK_ADMIN_HTML));
  app.post("/api/local-ui/:action", express.json({ limit: "1kb" }), (req, res, next) => {
    if (req.params.action === "logout") { next(); return; }
    const origin = directLocalUiOrigin(req);
    const fromBrowser = req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined;
    if (!pairing || !origin || shuttingDown) { res.sendStatus(403); return; }
    const input = req.body || {};
    let result: object | undefined;
    if (req.params.action === "challenge" && !fromBrowser) result = pairing.challenge(origin, input.nonce);
    else if (req.params.action === "offer" && !fromBrowser) result = pairing.offer(origin, input.challenge, input.proof);
    else if (req.params.action === "exchange" && req.headers.origin === origin && req.headers["x-alink-local-ui"] === "1") {
      result = pairing.exchange(input.grant);
    }
    if (!result) { res.status(401).json({ error: "Local pairing is invalid or expired. Reopen Alink to try again." }); return; }
    res.json(result);
  });
  app.use("/api", (req, res, next) => {
    const authorization = req.headers.authorization ?? "";
    const secret = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const origin = directLocalUiOrigin(req);
    const matchesOwner = secret !== "" && timingSafeEqual(owner, hash(secret));
    const session = origin && req.headers["x-alink-local-ui"] === "1" &&
      (req.method === "GET" || req.headers.origin === origin) && pairing?.session(secret);
    if (!matchesOwner && !session) {
      res.status(401).json({ error: "Owner authentication required." }); return;
    }
    if (shuttingDown) { res.status(409).json({ error: "Alink is shutting down." }); return; }
    if (session) res.locals.pairedSession = secret;
    next();
  });
  app.post("/api/local-ui/logout", (_req, res) => {
    if (res.locals.pairedSession) pairing?.logout(res.locals.pairedSession);
    res.sendStatus(204);
  });
  if (syntheticDeviceBinding && !bridgedRuntime) {
    const parseFixtureBody = express.raw({ type: "application/json", inflate: false, limit: 256 });
    app.post("/api/experiments/synthetic-device-binding", (req, res) => {
      const paired = () => {
        const origin = directLocalUiOrigin(req);
        return !!origin && req.headers.origin === origin && req.headers["x-alink-local-ui"] === "1"
          && typeof res.locals.pairedSession === "string" && pairing?.session(res.locals.pairedSession) === true;
      };
      const failure = (status: number, state: "not-paired" | "invalid-request" | "unavailable") => {
        res.status(status).json({ state });
      };
      if (!paired()) { failure(403, "not-paired"); return; }
      if (!/^application\/json(?:[ \t]*;[ \t]*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "") ||
          ![undefined, "identity"].includes(req.headers["content-encoding"])) {
        failure(415, "invalid-request"); return;
      }
      parseFixtureBody(req, res, error => {
        if (!paired()) { failure(403, "not-paired"); return; }
        if (shuttingDown) { failure(409, "unavailable"); return; }
        if (error) {
          const kind = typeof error === "object" && "type" in error ? error.type : null;
          failure(kind === "entity.too.large" ? 413 : 400, "invalid-request");
          return;
        }
        // The local fixture UI would send this exact single-key JSON shape.
        // Reject duplicate keys, extra keys, string escapes, and non-ASCII.
        const body = Buffer.isBuffer(req.body) ? req.body.toString("latin1") : "";
        const match = /^[\t\n\r ]*\{[\t\n\r ]*"fixtureCode"[\t\n\r ]*:[\t\n\r ]*"(ALINK-TEST-[A-Z0-9]{16})"[\t\n\r ]*\}[\t\n\r ]*$/.exec(body);
        if (!match || Buffer.byteLength(body, "latin1") > 256) { failure(400, "invalid-request"); return; }
        try {
          const result = syntheticDeviceBinding.bindSyntheticFixture(match[1]!);
          if (result === "bound" || result === "already-bound") { res.json({ state: "synthetic-bound" }); return; }
          if (result === "rejected") { res.status(409).json({ state: "synthetic-rejected" }); return; }
          failure(503, "unavailable");
        } catch {
          failure(503, "unavailable");
        }
      });
    });
  }
  app.use(express.json({ limit: "256kb" }));
  app.get("/api/settings", (req, res) => {
    const stored = read();
    if (stored.tools.mode !== "lite") { res.status(409).json({ error: "Configuration is not Alink Lite." }); return; }
    const status = service?.status();
    const bridged = bridgedRuntime?.(req);
    const active = status?.config ?? config;
    res.json({ revision: revision(stored), restartRequired: bridged?.restartRequired ?? revision(stored) !== (status ? status.revision : startupRevision),
      service: { controllable: Boolean(service || bridged), state: bridged?.state ?? status?.state ?? "running" },
      ...publicSettings(stored), tools: ALINK_TOOLS,
      hotRootsSupported: !!(service && directLocalUiOrigin(req)), activeRootsRevision: status?.rootPolicy?.revision ?? null,
      setupAvailable: !!(service && directLocalUiOrigin(req) && firstRunAvailable(config, stored)),
      active: bridged?.active ?? { mcpUrl: new URL("/mcp", active.publicBaseUrl).toString(), roots: status && !status.config ? [] : status?.rootPolicy?.allowedRoots ?? active.allowedRoots,
        allowedTools: status && !status.config ? [] : active.liteAllowedTools ?? ALINK_TOOLS,
        staticTokensEnabled: active.staticTokens?.enabled ?? false },
      system: system(req, bridged),
      availability: getLocalAgentProviderAvailabilitySnapshot(process.env, stored.subagents, true)
        .map(({ name, available, executable }) => ({ name, available, executable })),
      tokens: store.list() });
  });
  app.put("/api/roots", async (req, res) => {
    if (!service || !directLocalUiOrigin(req)) { res.status(403).json({ error: "Local folder updates are unavailable." }); return; }
    const input = hotRootEdits.parse(req.body);
    try {
      const canonicalize = (path: string) => {
        if (!isAbsolute(path)) throw new SetupDirectoryError("Use absolute folder paths.");
        try {
          const canonical = realpathSync(path);
          if (!statSync(canonical).isDirectory()) throw new Error();
          return canonical;
        } catch { throw new SetupDirectoryError("Each authorized folder must be an existing directory."); }
      };
      const rules = input.rules.map(rule => ({ ...rule, path: canonicalize(rule.path) }));
      const roots = rules.map(rule => rule.path), identities = roots.map(canonicalPathIdentity);
      if (new Set(identities).size !== roots.length) throw new SetupDirectoryError("Each authorized folder must be unique, including aliases.");
      const policy = { allowedRoots: roots, liteRootRules: rules };
      const checked = () => {
        const stored = read();
        if (stored.tools.mode !== "lite" || revision(stored) !== input.revision) throw new AlinkServiceBusy("Settings changed; reload first.");
        if (input.rules.some((rule, i) => canonicalPathIdentity(canonicalize(rule.path)) !== identities[i])) {
          throw new AlinkServiceBusy("Folder identity changed; reload and review the selection.");
        }
        return stored;
      };
      const persist = () => {
        setDevspaceConfigValues([{ path: ["workspaces", "allowedRoots"], value: roots },
          { path: ["workspaces", "liteRootRules"], value: rules }], env);
        return read();
      };
      if (input.activeRootsRevision === null) {
        if (service.status().state !== "stopped") throw new AlinkServiceBusy("The local service changed; reload first.");
        const staged = service.stageSettings(() => {
          const stored = checked();
          reviewFolderAccess(input.accessReview, { route: "stopped-folders", settings: input.revision, policy },
            describeRootPolicyChange(durablePolicy(stored), policy).potentialExpansion);
          return persist();
        });
        res.json({ applied: false, activeRootsRevision: null, revision: revision(staged), restartRequired: true, roots, rules });
        return;
      }
      const result = await service.applyRootPolicy(policy, input.activeRootsRevision, (active, next) => {
        checked();
        reviewFolderAccess(input.accessReview, { route: "live-folders", settings: input.revision, active: active.revision, next: next.revision },
          describeRootPolicyChange(active, next).potentialExpansion);
        return persist;
      });
      res.json({ ...result, roots, rules });
    } catch (error) { if (!folderError(error, res)) throw error; }
  });
  app.post("/api/setup", (req, res) => {
    if (!service || !directLocalUiOrigin(req)) { res.status(403).json({ error: "Local application setup is unavailable." }); return; }
    const input = z.object({ revision: z.string(), directory: z.string().trim().min(1).max(4096).optional(), accessReview: accessReviewSchema }).strict().parse(req.body);
    try {
      const setup = service.stageSettings(() => {
        const current = read();
        if (revision(current) !== input.revision || !firstRunAvailable(config, current)) {
          throw new AlinkServiceBusy("Setup is no longer available; reload settings without overwriting the current configuration.");
        }
        const directory = input.directory === undefined ? undefined : firstRunSelectedDirectory(input.directory, config);
        reviewFolderAccess(input.accessReview, { route: "first-run", settings: input.revision,
          active: service.status().rootPolicy?.revision, directory: directory ?? null },
          [directory ?? "Alink-generated read-only sample folder (no personal data)"], directory === undefined);
        return saveFirstRun(config, directory, sampleParent);
      });
      res.json({ ...setup, restartRequired: true });
    } catch (error) { if (!folderError(error, res)) throw error; }
  });
  app.post("/api/service", async (req, res) => {
    if (!service) { res.status(409).json({ error: "Service control is unavailable." }); return; }
    const { action } = z.object({ action: z.enum(["start", "stop", "restart"]) }).strict().parse(req.body);
    try {
      await service.change(action);
      res.json({ state: service.status().state });
    } catch (error) {
      res.status(error instanceof AlinkServiceBusy ? 409 : 503).json({
        error: error instanceof AlinkServiceBusy ? error.message : "Service change failed; inspect local logs and settings.",
        state: service.status().state,
      });
    }
  });
  app.post("/api/shutdown", async (_req, res) => {
    if (!service || !onShutdown || res.locals.pairedSession) { res.status(409).json({ error: "Host shutdown unavailable." }); return; }
    shuttingDown = true;
    try {
      await service.change("stop");
      res.once("finish", onShutdown);
      res.json({ stopped: true });
    } catch (error) {
      shuttingDown = false;
      res.status(error instanceof AlinkServiceBusy ? 409 : 503).json({
        error: error instanceof AlinkServiceBusy ? error.message : "Safe shutdown failed.",
      });
    }
  });
  app.put("/api/settings", async (req, res) => {
    const input = edits.parse(req.body);
    const stored = read();
    if (stored.tools.mode !== "lite" || revision(stored) !== input.revision) {
      res.status(409).json({ error: "Settings changed; reload first." }); return;
    }
    if (input.publicBaseUrl) {
      const url = new URL(input.publicBaseUrl);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        res.status(400).json({ error: "Use an HTTP(S) URL without credentials, query or fragment." }); return;
      }
    }
    const roots: string[] = [];
    for (const root of input.roots) {
      if (!isAbsolute(root)) { res.status(400).json({ error: "Use absolute directory paths." }); return; }
      const canonical = await realpath(root);
      if (!(await stat(canonical)).isDirectory()) { res.status(400).json({ error: "Each root must be a directory." }); return; }
      if (!roots.includes(canonical)) roots.push(canonical);
    }
    const rootRules = input.rootRules === undefined
      ? stored.workspaces.liteRootRules
      : await Promise.all(input.rootRules.map(async rule => {
        if (!isAbsolute(rule.path)) throw new Error("Absolute directory required.");
        return { ...rule, path: await realpath(rule.path) };
      }));
    if (rootRules) {
      const ids = rootRules.map(rule => canonicalPathIdentity(rule.path));
      const rootIds = roots.map(canonicalPathIdentity);
      if (new Set(ids).size !== ids.length || ids.length !== rootIds.length || ids.some(id => !rootIds.includes(id))) {
        res.status(400).json({ error: "Directory rules must match the authorized directories exactly." }); return;
      }
    }
    const providers = input.providers.map(p => {
      const previous = stored.subagents.providers.find(old => old.id === p.id);
      // Preserve existing owner-only environment and advanced adapter settings.
      const { envSet, envRemove, ...fields } = p;
      const envEntries = new Map(Object.entries(previous?.env ?? {}));
      for (const name of envRemove ?? []) envEntries.delete(name);
      for (const [name, value] of Object.entries(envSet ?? {})) envEntries.set(name, value);
      const next = { ...previous, ...fields, env: Object.fromEntries(envEntries) };
      if (["opencode", "pi"].includes(p.id)) delete next.command;
      else if (!p.command) delete next.command;
      if (!p.model) delete next.model;
      if (!p.effort) delete next.effort;
      if (!p.writeMode) delete next.writeMode;
      return next;
    });
    if (revision(read()) !== input.revision) { res.status(409).json({ error: "Settings changed; reload first." }); return; }
    const save = () => {
      const current = read();
      if (revision(current) !== input.revision) throw new AlinkServiceBusy("Settings changed; reload first.");
      const policy = { allowedRoots: roots, liteRootRules: rootRules };
      reviewFolderAccess(input.accessReview, { route: "staged-settings", settings: input.revision, policy },
        describeRootPolicyChange(durablePolicy(current), policy).potentialExpansion);
      return setDevspaceConfigValues([
      { path: ["workspaces", "allowedRoots"], value: roots },
      ...(rootRules ? [{ path: ["workspaces", "liteRootRules"], value: rootRules }] : []),
      { path: ["tools", "liteAllowedTools"], value: [...new Set(input.allowedTools)] },
      { path: ["subagents"], value: { ...stored.subagents, enabled: input.agentsEnabled, providers, maxConcurrentAgents: input.maxConcurrentAgents } },
      { path: ["staticTokens", "enabled"], value: input.staticTokensEnabled },
      { path: ["server", "publicBaseUrl"], value: input.publicBaseUrl },
      ], env);
    };
    try {
      if (service) service.stageSettings(save); else save();
    } catch (error) { if (folderError(error, res)) return; throw error; }
    res.json({ saved: true, restartRequired: true, revision: revision(read()) });
  });
  app.get("/api/runtime", (req, res) => {
    const path = databasePath(config.stateDir);
    const runtimeSystem = system(req, bridgedRuntime?.(req));
    if (!existsSync(path)) { res.json({ available: false, system: runtimeSystem }); return; }
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const count = (table: "execution_claims" | "execution_waiters") =>
        (db.prepare("select count(*) as n from " + table).get() as { n: number }).n;
      const agents = db.prepare(`select s.id, s.provider, s.model, s.status, s.updated_at,
        (select max(u.total_tokens) from agent_usage_snapshots u where u.agent_id=s.id and u.thread_id=s.provider_session_id) as observed_thread_tokens
        from local_agent_sessions s where substr(s.workspace_id,1,5)='lite_' order by s.updated_at desc limit 30`).all();
      const operations = db.prepare(`select kind,status,created_at,finished_at from console_operations
        order by created_at desc limit 30`).all();
      res.json({ available: true, system: runtimeSystem, claims: count("execution_claims"), waiting: count("execution_waiters"),
        agents, operations, usageNote: "Observed cumulative tokens in current provider thread; null means unknown. Do not sum cumulative observations." });
    } finally { db.close(); }
  });
  app.post("/api/tokens", (req, res) => {
    const input = z.object({ name: z.string().trim().min(1).max(128), allowedTools: z.array(z.enum(ALINK_TOOLS)).min(1) }).strict().parse(req.body);
    const allowed = read().tools.liteAllowedTools ?? ALINK_TOOLS;
    if (input.allowedTools.some(tool => !allowed.includes(tool))) { res.status(400).json({ error: "Token cannot grant disabled tools." }); return; }
    res.status(201).json(store.create(input));
  });
  app.delete("/api/tokens/:id", (req, res) => {
    res.json({ revoked: store.revoke(req.params.id) });
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: error instanceof z.ZodError ? "Invalid configuration fields." : "Operation failed; check local configuration and paths." });
  });
  return { app, close: () => store.close() };
}

export async function startAlinkAdmin(config: ServerConfig, service?: AlinkService) {
  const admin = createAlinkAdmin(config, service, () => { setImmediate(() => { void close().catch(console.error); }); });
  const port = config.liteAdminPort ?? 7677;
  const listener = admin.app.listen(port, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("listening", resolve); listener.once("error", reject);
    });
  } catch (error) { admin.close(); throw error; }
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const closed = new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    listener.closeAllConnections();
    try { await closed; } finally { admin.close(); }
  })();
  const address = listener.address();
  return { url: "http://127.0.0.1:" + (address && typeof address !== "string" ? address.port : port), close };
}
