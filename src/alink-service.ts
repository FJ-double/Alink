import type { Server } from "node:http";
import { existsSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { resolveServerConfig, type ServerConfig } from "./config.js";
import type { loadAlinkConfigSnapshot } from "./alink-home.js";
import { createAlinkServer as createServer } from "./alink-server.js";
import { createLocalAgentClient } from "./local-agent-client.js";
import { LocalAgentDaemonLock, localAgentDaemonPaths, removeLocalAgentDaemonFiles } from "./local-agent-daemon-lifecycle.js";
import { loadDevspaceFiles } from "./user-config.js";
import { createHash } from "node:crypto";
import { ServerDiagnostics } from "./server-diagnostics.js";
import { databasePath, openDatabase } from "./db/client.js";
import { recoverUndispatchedPosixAgentWork } from "./alink-posix-agent-recovery.js";
import { AlinkServiceBusy } from "./alink-lifecycle-lock.js";
import { devspaceConfigSchema, type DevspaceConfig } from "./config-schema.js";
import { createActiveLiteRoots, describeRootPolicyChange, writeActiveLiteRoots, type ActiveLiteRoots, type LiteRootsPolicy } from "./alink-active-roots.js";
import { canonicalPathIdentity } from "./roots.js";

export const alinkConfigRevision = (stored: unknown) => createHash("sha256").update(JSON.stringify(stored)).digest("hex");
type Runtime = { app: ReturnType<typeof createServer>; listener: Server; revision: string; diagnostics: ServerDiagnostics; startedAt: number;
  stored: DevspaceConfig; roots: { active: ActiveLiteRoots } };
export type AlinkServiceAction = "start" | "stop" | "restart";
export { AlinkServiceBusy };

function loadServiceConfig(env: NodeJS.ProcessEnv): ReturnType<typeof loadAlinkConfigSnapshot> {
  const files = loadDevspaceFiles(env);
  return { config: resolveServerConfig(files, env), stored: files.config };
}

// Keep the local administration listener alive while replacing the MCP runtime.
// Never kill a process to apply settings; refuse if idle cannot be established.
export class AlinkService {
  private runtime?: Runtime;
  private changing = false;
  constructor(private readonly initial: ServerConfig,
    private readonly env: NodeJS.ProcessEnv = { ...process.env, DEVSPACE_CONFIG_DIR: initial.configDir },
    private readonly configLoader: (env: NodeJS.ProcessEnv) => ReturnType<typeof loadAlinkConfigSnapshot> = loadServiceConfig) {}
  status() {
    const listening = this.runtime?.listener.address();
    return { state: this.changing ? "changing" : this.runtime ? "running" : "stopped",
      config: this.runtime?.app.config, revision: this.runtime?.revision, rootPolicy: this.runtime?.roots.active,
      listener: listening && typeof listening !== "string" ? { host: listening.address, port: listening.port } : null,
      uptimeSeconds: this.runtime ? Math.floor((performance.now() - this.runtime.startedAt) / 1000) : null };
  }
  stageSettings<T>(save: () => T): T {
    if (this.changing) throw new AlinkServiceBusy("Another service change is in progress.");
    const app = this.runtime?.app;
    if (app && !app.pauseIfIdle()) throw new AlinkServiceBusy("Wait for active tasks before saving settings.");
    try { return save(); }
    finally { app?.resumeAdmission(); }
  }
  async applyRootPolicy(policy: LiteRootsPolicy, expectedRevision: string,
    prepare: (active: ActiveLiteRoots, next: ActiveLiteRoots) => () => DevspaceConfig) {
    const runtime = this.runtime;
    if (this.changing || !runtime) throw new AlinkServiceBusy("Start the local MCP service or wait for the ongoing settings change.");
    const before = runtime.roots.active;
    if (before.revision !== expectedRevision) throw new AlinkServiceBusy("Active folder policy changed; reload first.");
    const next = createActiveLiteRoots(policy, before.generation);
    const change = describeRootPolicyChange(before, next);
    // A legacy alias or a relocated root can't safely be classified as a disjoint addition.
    const stableRoot = (path: string) => {
      try { return canonicalPathIdentity(path) === canonicalPathIdentity(realpathSync(path)); } catch { return false; }
    };
    let paused = false;
    this.changing = true;
    try {
      // Prepare can request explicit token-access review before we touch anything.
      let persist = prepare(before, next);
      if (next.revision !== before.revision && (!change.disjointAdditions || !before.allowedRoots.every(stableRoot))) {
        if (!runtime.app.pauseIfIdle()) throw new AlinkServiceBusy("Wait for active or queued work before changing overlapping or existing folder permissions.");
        paused = true;
        if (runtime.app.config.subagents.enabled) await this.requireIdleAgentForRootChange(runtime.app.config);
        persist = prepare(before, next); // Recheck stored config/token scope after the async idle proof.
      }
      const activeStored = devspaceConfigSchema.parse({ ...runtime.stored, workspaces: { ...runtime.stored.workspaces,
        allowedRoots: [...next.allowedRoots], liteRootRules: next.liteRootRules } });
      const activeRevision = alinkConfigRevision(activeStored);
      const stateDir = runtime.app.config.stateDir;
      // Publish the verified daemon sidecar first. Until commit, host requests still carry the old
      // revision and the daemon responds with retry rather than using a mismatched policy.
      writeActiveLiteRoots(stateDir, next);
      let stored: DevspaceConfig;
      try { stored = persist(); }
      catch (error) {
        try { writeActiveLiteRoots(stateDir, before); } catch { /* daemon revision mismatch stays fail-closed */ }
        throw error;
      }
      runtime.roots.active = next;
      runtime.stored = activeStored;
      runtime.revision = activeRevision;
      const revision = alinkConfigRevision(stored);
      return { applied: true, activeRootsRevision: next.revision, revision, restartRequired: revision !== activeRevision };
    } finally {
      if (paused) runtime.app.resumeAdmission();
      this.changing = false;
    }
  }
  private async requireIdleAgentForRootChange(config: ServerConfig) {
    const status = await createLocalAgentClient(config).status();
    if (status.isOk() && status.value.activeTurns === 0 &&
      (!("activeAdmissions" in status.value) || (status.value.activeAdmissions ?? 0) === 0)) return;
    const { lockPath } = localAgentDaemonPaths(config.stateDir);
    if (status.isErr() && status.error.code === "DAEMON_UNAVAILABLE" && !existsSync(lockPath)) return;
    throw new AlinkServiceBusy("Wait for Agent work to finish before changing overlapping or existing folder permissions.");
  }
  private nextConfig() {
    const { config, stored } = this.configLoader(this.env);
    if (config.toolMode !== "lite" || config.stateDir !== this.initial.stateDir ||
      config.configDir !== this.initial.configDir || config.oauth.ownerToken !== this.initial.oauth.ownerToken ||
      config.liteAdminPort !== this.initial.liteAdminPort) {
      throw new Error("Changing service identity requires a manual restart.");
    }
    return { config, stored };
  }
  private async startRuntime(config: ServerConfig, stored: DevspaceConfig) {
    const revision = alinkConfigRevision(stored);
    const roots = { active: createActiveLiteRoots(config) };
    config.liteRootPolicy = () => roots.active;
    config.liteAgentAdmission = () => {
      if (alinkConfigRevision(loadDevspaceFiles(this.env).config) !== (this.runtime?.revision ?? revision)) {
        throw new Error("Alink settings are pending; apply them with a safe service restart before starting or continuing Agent work.");
      }
    };
    const diagnostics = new ServerDiagnostics(config);
    let app: ReturnType<typeof createServer> | undefined;
    try {
      app = diagnostics.start(() => createServer(config, { diagnostics }));
      writeActiveLiteRoots(config.stateDir, roots.active);
      const listener = app.app.listen(config.port, config.host);
      diagnostics.attach(listener);
      await new Promise<void>((resolve, reject) => {
        listener.once("listening", resolve);
        listener.once("error", reject);
      });
      this.runtime = { app, listener, revision, stored, roots, diagnostics, startedAt: performance.now() };
    } catch (error) {
      try { await app?.close(); } finally { diagnostics.dispose(); }
      throw error;
    }
  }
  private async stopIdleDaemon(config: ServerConfig) {
    const paths = localAgentDaemonPaths(config.stateDir);
    const agent = createLocalAgentClient(config);
    const status = await agent.status();
    if (status.isErr()) {
      if (status.error.code === "DAEMON_UNAVAILABLE") {
        if (process.platform === "darwin") {
          const lock = new LocalAgentDaemonLock(paths, true);
          try {
            lock.acquire();
            if (existsSync(databasePath(config.stateDir))) {
              const state = openDatabase(config.stateDir);
              try { recoverUndispatchedPosixAgentWork(state.sqlite); }
              finally { state.close(); }
            }
            removeLocalAgentDaemonFiles(paths);
            return;
          } catch (cause) {
            throw new AlinkServiceBusy("Agent daemon state could not be verified.", { cause });
          } finally { lock.release(); }
        }
        if (!existsSync(paths.lockPath)) return;
      }
      throw new AlinkServiceBusy("Agent daemon state could not be verified.");
    }
    if (status.value.activeTurns > 0) throw new AlinkServiceBusy("Agent tasks are active.");
    const stopped = await agent.stop(true);
    if (stopped.isErr()) throw new AlinkServiceBusy("Agent daemon refused idle shutdown.");
    const deadline = Date.now() + 12000;
    while (existsSync(paths.lockPath) && Date.now() < deadline) await delay(100);
    if (existsSync(paths.lockPath)) throw new AlinkServiceBusy("Agent daemon shutdown not confirmed.");
  }
  private async stopRuntime() {
    const current = this.runtime;
    if (!current) return;
    if (!current.app.pauseIfIdle()) throw new AlinkServiceBusy("Tasks, claims or pending operations are active.");
    try {
      await this.stopIdleDaemon(current.app.config);
    } catch (error) {
      current.app.resumeAdmission();
      throw error;
    }
    const closed = new Promise<void>((resolve, reject) =>
      current.listener.close(error => error ? reject(error) : resolve()));
    // The admission gate is closed and all accepted work is idle. Drop old
    // transport connections (including incomplete HTTP requests), not jobs.
    current.listener.closeAllConnections();
    await closed;
    this.runtime = undefined;
    try { await current.app.close(); } finally { current.diagnostics.dispose(); }
  }
  async change(action: AlinkServiceAction) {
    if (this.changing) throw new AlinkServiceBusy("Another service change is in progress.");
    this.changing = true;
    try {
      if (action === "start" && this.runtime) return;
      const next = action === "stop" ? undefined : this.nextConfig();
      if (this.runtime) await this.stopRuntime();
      if (next) {
        // A daemon can outlive an earlier MCP process. Do not reuse its stale configuration.
        await this.stopIdleDaemon(next.config);
        await this.startRuntime(next.config, next.stored);
      }
    } finally { this.changing = false; }
  }
}
