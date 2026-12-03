#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { loadAlinkConfig } from "./alink-home.js";
import { createLocalAgentDrivers } from "./local-agent-adapters.js";
import { loadLocalAgentProfiles } from "./local-agent-profiles.js";
import { LocalAgentDaemon, writeLocalAgentDaemonLog } from "./local-agent-daemon.js";
import {
  LocalAgentDaemonAlreadyRunningError,
  localAgentDaemonPaths,
} from "./local-agent-daemon-lifecycle.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { localAgentProviderConfigRevision } from "./local-agent-config.js";
import { readActiveLiteRoots } from "./alink-active-roots.js";
import { LocalAgentActiveRoots } from "./local-agent-active-roots.js";

const isAlink = process.env.ALINK_RUNTIME === "1";
const macosAlink = isAlink && process.platform === "darwin";
const config = isAlink ? loadAlinkConfig() : loadConfig();
const activeRoots = isAlink && process.env.ALINK_ACTIVE_ROOTS === "1"
  ? new LocalAgentActiveRoots(() => readActiveLiteRoots(config.stateDir)) : undefined;
const DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS = 10_000;
const paths = localAgentDaemonPaths(config.stateDir);
const log = (
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
) => writeLocalAgentDaemonLog(paths, level, event, fields);
const drivers = await createLocalAgentDrivers({ subagents: config.subagents, ...(isAlink ? { alinkStateDir: config.stateDir } : {}) });
const store = new LocalAgentStore(paths.stateDir);
const manager = new LocalAgentManager({
  store,
  drivers,
  pool: new LocalAgentRuntimePool({ logger: log }),
  loadProfiles: (workspaceRoot) => loadLocalAgentProfiles(config, workspaceRoot, { includeDisabled: true }),
  agentDir: config.agentDir,
  allowedRoots: config.allowedRoots,
  ...(activeRoots && { authorizeWorkspacePath: (root, operation) => activeRoots.authorize(root, operation) }),
  logger: log,
  subagents: config.subagents,
  posixAgentRecovery: macosAlink,
  // Alink requires Job-contained Windows Provider execution. Preserve the
  // existing opt-in policy for the separate Taskquay Full product.
  isolatedProviderTurns: {
    enabled: process.platform === "win32" &&
      (isAlink || process.env.TASKQUAY_EXPERIMENTAL_PROVIDER_JOB_TURNS === "1"),
  },
});
const daemon = new LocalAgentDaemon({
  stateDir: paths.stateDir,
  manager,
  configRevision: localAgentProviderConfigRevision(config.subagents),
  activeRoots,
  useKernelLease: macosAlink,
  onLockAcquired: () => {
    const reconciled = manager.reconcileActiveRuns();
    if (reconciled.isErr()) throw reconciled.error;
  },
  onClosed: () => { if (!shuttingDown) process.exit(0); },
  idleShutdownMs: parseIdleShutdownMs(process.env.DEVSPACE_AGENTD_IDLE_TIMEOUT_MS),
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceTimer = setTimeout(() => {
    log("error", "daemon_forced_shutdown", {
      activeTurns: manager.activeTurnCount,
      runtimeCount: manager.runtimeCount,
    });
    // Active records intentionally remain durable. The next daemon startup
    // reconciles them to error while preserving provider continuation data.
    process.exit(1);
  }, parseShutdownTimeoutMs(process.env.DEVSPACE_AGENTD_SHUTDOWN_TIMEOUT_MS));
  forceTimer.unref();
  void daemon.close().finally(() => process.exit(0));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

try {
  await daemon.start();
} catch (error) {
  if (error instanceof LocalAgentDaemonAlreadyRunningError) {
    await manager.close();
    process.exit(0);
  }
  log("error", "daemon_start_failed", { error: error instanceof Error ? error.message : String(error) });
  await manager.close();
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

function parseIdleShutdownMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 30_000;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("DEVSPACE_AGENTD_IDLE_TIMEOUT_MS must be a non-negative duration.");
  }
  return parsed;
}

function parseShutdownTimeoutMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("DEVSPACE_AGENTD_SHUTDOWN_TIMEOUT_MS must be a non-negative duration.");
  }
  return parsed;
}
