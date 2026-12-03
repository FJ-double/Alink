import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, chmodSync, closeSync, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import {
  AgentDaemonInternalError,
  AgentDaemonInvalidRequestError,
  AgentDaemonProtocolMismatchError,
  AgentDaemonTimeoutError,
  AgentDaemonUnauthorizedError,
  AgentDaemonUnavailableError,
  isLocalAgentError,
  toAgentErrorPayload,
} from "./local-agent-errors.js";
import {
  LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
  LocalAgentDaemonAlreadyRunningError,
  LocalAgentDaemonLock,
  ensureLocalAgentDaemonStateDir,
  ensureLocalAgentDaemonSecret,
  localAgentDaemonPaths,
  removeLocalAgentDaemonFiles,
  type LocalAgentDaemonPaths,
} from "./local-agent-daemon-lifecycle.js";
import {
  decodeLocalAgentDaemonRequest,
  encodeLocalAgentDaemonResponse,
  readLocalAgentDaemonLine,
  type LocalAgentDaemonRequest,
  type LocalAgentDaemonErrorPayload,
  type LocalAgentDaemonResponse,
  type LocalAgentDaemonStatus,
  LocalAgentDaemonProtocolError,
} from "./local-agent-daemon-protocol.js";
import { activeRootsUnavailable, type LocalAgentActiveRoots } from "./local-agent-active-roots.js";
import type { Result } from "better-result";
import type {
  AgentContinueError,
  AgentListError,
  AgentLookupError,
  LocalAgentControlInput,
  LocalAgentControlReceipt,
  AgentStartError,
  AgentWaitError,
  LocalAgentWaitResult,
  RunOverrides,
  StartLocalAgentInput,
} from "./local-agent-manager.js";
import type { LocalAgentRecord, LocalAgentSummary, LocalAgentWorkspaceScope } from "./local-agent-store.js";

const MAX_REQUEST_BYTES = 512 * 1024;
const LIST_RESPONSE_CHUNK_LENGTH = 64 * 1024;
const DEFAULT_DAEMON_IDLE_SHUTDOWN_MS = 30_000;
const DEFAULT_IDLE_CHECK_INTERVAL_MS = 1_000;
const DEFAULT_REQUEST_READ_TIMEOUT_MS = 5_000;
const DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS = 10_000;

export interface LocalAgentDaemonManager {
  start(input: StartLocalAgentInput): Promise<Result<LocalAgentRecord, AgentStartError>>;
  continue(agentId: string, prompt: string, overrides: RunOverrides | undefined, scope: LocalAgentWorkspaceScope): Promise<Result<LocalAgentRecord, AgentContinueError>>;
  get(agentId: string, scope: LocalAgentWorkspaceScope, omitResponse?: boolean): Result<LocalAgentRecord, AgentLookupError>;
  list(scope: LocalAgentWorkspaceScope): Result<LocalAgentRecord[], AgentListError>;
  listSummaries?(scope: LocalAgentWorkspaceScope, limit: number): Result<LocalAgentSummary[], AgentListError>;
  cancelQueued?(agentId: string, scope: LocalAgentWorkspaceScope): Result<LocalAgentRecord, AgentContinueError>;
  control?(input: LocalAgentControlInput): Promise<Result<LocalAgentControlReceipt, AgentContinueError>>;
  wait(
    agentIds: readonly string[],
    scope: LocalAgentWorkspaceScope,
    timeoutMs?: number,
    signal?: AbortSignal,
    omitResponse?: boolean,
  ): Promise<Result<LocalAgentWaitResult[], AgentWaitError>>;
  evictIdle(now?: number): Promise<void>;
  close(): Promise<void>;
  readonly activeTurnCount: number;
  readonly runtimeCount: number;
}

export interface LocalAgentDaemonOptions {
  stateDir: string;
  manager: LocalAgentDaemonManager;
  configRevision: string;
  activeRoots?: LocalAgentActiveRoots;
  idleShutdownMs?: number;
  idleCheckIntervalMs?: number;
  requestReadTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  now?: () => number;
  paths?: LocalAgentDaemonPaths;
  useKernelLease?: boolean;
  onLockAcquired?: () => void | Promise<void>;
  onClosed?: () => void;
}

export class LocalAgentDaemon {
  readonly paths: LocalAgentDaemonPaths;
  private readonly manager: LocalAgentDaemonManager;
  private readonly configRevision: string;
  private readonly activeRoots?: LocalAgentActiveRoots;
  private readonly lock: LocalAgentDaemonLock;
  private readonly idleShutdownMs: number;
  private readonly idleCheckIntervalMs: number;
  private readonly requestReadTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly now: () => number;
  private readonly onLockAcquired?: () => void | Promise<void>;
  private readonly onClosed?: () => void;
  private readonly sockets = new Set<Socket>();
  private server?: NetServer;
  private idleTimer?: NodeJS.Timeout;
  private idleSince?: number;
  private closePromise?: Promise<void>;
  private startedAt?: string;
  private accepting = false;
  private stopping = false;
  private activeTurnRequests = 0;
  private authToken?: string;
  private ownsLock = false;

  constructor(options: LocalAgentDaemonOptions) {
    this.paths = options.paths ?? localAgentDaemonPaths(options.stateDir);
    this.manager = options.manager;
    this.configRevision = options.configRevision;
    this.activeRoots = options.activeRoots;
    this.lock = new LocalAgentDaemonLock(this.paths, options.useKernelLease);
    this.idleShutdownMs = options.idleShutdownMs ?? DEFAULT_DAEMON_IDLE_SHUTDOWN_MS;
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? DEFAULT_IDLE_CHECK_INTERVAL_MS;
    this.requestReadTimeoutMs = options.requestReadTimeoutMs ?? DEFAULT_REQUEST_READ_TIMEOUT_MS;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_DAEMON_SHUTDOWN_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.onLockAcquired = options.onLockAcquired;
    this.onClosed = options.onClosed;
    if (!Number.isFinite(this.idleShutdownMs) || this.idleShutdownMs < 0) {
      throw new Error("Agent daemon idle shutdown must be a non-negative finite duration.");
    }
    if (!Number.isFinite(this.requestReadTimeoutMs) || this.requestReadTimeoutMs <= 0) {
      throw new Error("Agent daemon request read timeout must be a positive finite duration.");
    }
    if (!Number.isFinite(this.shutdownTimeoutMs) || this.shutdownTimeoutMs < 0) {
      throw new Error("Agent daemon shutdown timeout must be a non-negative finite duration.");
    }
  }

  async start(): Promise<LocalAgentDaemonStatus> {
    if (this.server) return this.status();
    ensureLocalAgentDaemonStateDir(this.paths.stateDir);
    let lockAcquired = false;
    try {
      this.lock.acquire();
      lockAcquired = true;
      this.ownsLock = true;
      this.authToken = ensureLocalAgentDaemonSecret(this.paths);
      await this.onLockAcquired?.();
      if (process.platform !== "win32") rmSync(this.paths.socketPath, { force: true });
      const server = createServer((socket) => this.handleConnection(socket));
      this.server = server;
      await listen(server, this.paths.endpoint);
      if (process.platform !== "win32") chmodSync(this.paths.socketPath, 0o600);
      this.startedAt = new Date(this.now()).toISOString();
      this.accepting = true;
      this.stopping = false;
      this.idleTimer = setInterval(() => {
        void this.maintainIdle().catch((error) => {
          writeLocalAgentDaemonLog(this.paths, "warn", "daemon_idle_check_failed", {
            error: errorMessage(error),
          });
        });
      }, this.idleCheckIntervalMs);
      this.idleTimer.unref();
      writeLocalAgentDaemonLog(this.paths, "info", "daemon_started", { pid: process.pid });
      return this.status();
    } catch (error) {
      this.server = undefined;
      this.authToken = undefined;
      if (lockAcquired) {
        this.ownsLock = false;
        try { removeLocalAgentDaemonFiles(this.paths); }
        finally { this.lock.release(); }
      }
      if (error instanceof LocalAgentDaemonAlreadyRunningError) throw error;
      throw error;
    }
  }

  status(): LocalAgentDaemonStatus {
    if (!this.startedAt) throw new Error("Local agent daemon is not started.");
    return {
      state: this.stopping ? "stopping" : "ready",
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      pid: process.pid,
      endpoint: this.paths.endpoint,
      startedAt: this.startedAt,
      activeTurns: this.manager.activeTurnCount,
      ...(this.activeRoots && { activeAdmissions: this.activeTurnRequests }),
      runtimeCount: this.manager.runtimeCount,
      clientConnections: this.sockets.size,
    };
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (!this.ownsLock && !this.server) return;
    this.accepting = false;
    this.stopping = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.closePromise = (async () => {
      writeLocalAgentDaemonLog(this.paths, "info", "daemon_stopping", {
        activeTurns: this.manager.activeTurnCount,
        runtimeCount: this.manager.runtimeCount,
      });
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      const [serverResult, managerResult] = await Promise.allSettled([
        withTimeout(closeServer(this.server), this.shutdownTimeoutMs, "daemon socket shutdown"),
        withTimeout(this.manager.close(), this.shutdownTimeoutMs, "daemon manager shutdown"),
      ]);
      if (serverResult.status === "rejected") {
        writeLocalAgentDaemonLog(this.paths, "warn", "daemon_socket_close_failed", {
          error: errorMessage(serverResult.reason),
        });
      }
      if (managerResult.status === "rejected") {
        writeLocalAgentDaemonLog(this.paths, "warn", "daemon_manager_close_failed", {
          error: errorMessage(managerResult.reason),
        });
      }
      removeLocalAgentDaemonFiles(this.paths);
      this.lock.release();
      writeLocalAgentDaemonLog(this.paths, "info", "daemon_stopped", {});
      this.server = undefined;
      this.authToken = undefined;
      this.onClosed?.();
    })();
    return this.closePromise;
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    const disconnected = new AbortController();
    socket.setEncoding("utf8");
    const fragments: string[] = [];
    let receivedBytes = 0;
    let handled = false;
    const requestTimer = setTimeout(() => {
      if (handled) return;
      handled = true;
      this.writeError(socket, "", toAgentErrorPayload(new AgentDaemonTimeoutError({
        code: "DAEMON_TIMEOUT",
        message: "Timed out waiting for a complete daemon request.",
        retryable: true,
        operation: "request",
      })));
    }, this.requestReadTimeoutMs);
    requestTimer.unref();
    socket.on("data", (chunk: string) => {
      if (handled) return;
      receivedBytes += Buffer.byteLength(chunk, "utf8");
      if (receivedBytes > MAX_REQUEST_BYTES) {
        handled = true;
        clearTimeout(requestTimer);
        fragments.length = 0;
        this.writeError(socket, "", toAgentErrorPayload(new AgentDaemonInvalidRequestError({
          code: "DAEMON_INVALID_REQUEST",
          message: "Daemon request is too large.",
          retryable: false,
          operation: "request",
        })));
        return;
      }
      const line = readLocalAgentDaemonLine(fragments, chunk);
      if (line === undefined) return;
      handled = true;
      clearTimeout(requestTimer);
      void this.handleLine(socket, line, disconnected.signal);
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearTimeout(requestTimer);
      fragments.length = 0;
      disconnected.abort();
      this.sockets.delete(socket);
    });
  }

  private async handleLine(socket: Socket, line: string, signal: AbortSignal): Promise<void> {
    let requestId = "";
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (cause) {
        throw new LocalAgentDaemonProtocolError("INVALID_REQUEST", "Daemon request is not valid JSON.", { cause });
      }
      requestId = readRequestId(parsed);
      const request = decodeLocalAgentDaemonRequest(parsed);
      const response = await this.dispatch(request, signal);
      const header = { requestId, protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION, ok: true as const };
      if (request.method === "agent.list" && request.params.summaryLimit === undefined && Array.isArray(response) && response.length > 1) {
        await writeListResponse(socket, header, response, signal);
      } else {
        socket.end(encodeLocalAgentDaemonResponse({ ...header, result: response }));
      }
      if (request.method === "daemon.stop") setImmediate(() => { void this.close(); });
    } catch (error) {
      if (socket.destroyed) return;
      if (socket.bytesWritten > 0) socket.destroy();
      else this.writeError(socket, requestId, daemonErrorPayload(error));
    }
  }

  private async dispatch(request: LocalAgentDaemonRequest, signal: AbortSignal): Promise<unknown> {
    if (request.protocolVersion !== LOCAL_AGENT_DAEMON_PROTOCOL_VERSION) {
      throw new LocalAgentDaemonProtocolError(
        "PROTOCOL_MISMATCH",
        `Unsupported daemon protocol version ${request.protocolVersion}; expected ${LOCAL_AGENT_DAEMON_PROTOCOL_VERSION}.`,
      );
    }
    this.assertAuthenticated(request.authToken);
    if (request.method === "hello" && !request.configRevision) {
      throw new LocalAgentDaemonProtocolError(
        "INVALID_REQUEST",
        "Daemon hello requires a provider configuration revision.",
      );
    }
    if (!this.accepting && request.method !== "hello" && request.method !== "daemon.status") {
      throw new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation: request.method,
        retryable: true,
        message: "Local agent daemon is stopping.",
      });
    }

    if (request.method.startsWith("agent.")) {
      if (this.activeRoots) return this.activeRoots.withSnapshot(request.rootPolicyRevision, request.method,
        () => this.dispatchRequest(request, signal));
      if (request.rootPolicyRevision !== undefined) throw activeRootsUnavailable(request.method);
    }
    return this.dispatchRequest(request, signal);
  }

  private async dispatchRequest(request: LocalAgentDaemonRequest, signal: AbortSignal): Promise<unknown> {
    switch (request.method) {
      case "hello":
        return {
          status: this.status(),
          configMatches: request.configRevision === this.configRevision,
          ...(this.activeRoots ? { activeRoots: true } : {}),
        };
      case "agent.start":
        return this.runTurnRequest(() => this.manager.start(request.params));
      case "agent.continue":
        return this.runTurnRequest(() => this.manager.continue(
          request.params.id,
          request.params.prompt,
          request.params.overrides,
          request.params.scope,
        ));
      case "agent.control":
        if (!this.manager.control) throw new LocalAgentDaemonProtocolError("INVALID_REQUEST", "Active-turn control is unavailable.");
        return unwrapManagerResult(await this.manager.control(request.params));
      case "agent.get":
        return unwrapManagerResult(this.manager.get(request.params.id, request.params.scope, request.params.omitResponse));
      case "agent.cancelQueued":
        if (!this.manager.cancelQueued) throw new LocalAgentDaemonProtocolError("INVALID_REQUEST", "Queued cancellation is unavailable.");
        return unwrapManagerResult(this.manager.cancelQueued(request.params.id, request.params.scope));
      case "agent.list":
        if (request.params.summaryLimit !== undefined && this.manager.listSummaries) {
          return unwrapManagerResult(this.manager.listSummaries(request.params, request.params.summaryLimit));
        }
        return unwrapManagerResult(this.manager.list(request.params));
      case "agent.wait":
        return unwrapManagerResult(await this.manager.wait(
          request.params.ids,
          request.params.scope,
          request.params.timeoutMs,
          signal,
          request.params.omitResponse,
        ));
      case "daemon.status":
        return this.status();
      case "daemon.stop":
        if (request.params.ifIdle) {
          this.accepting = false;
          if (this.activeTurnRequests > 0 || this.manager.activeTurnCount > 0) {
            this.accepting = true;
            throw new AgentDaemonUnavailableError({
              code: "DAEMON_UNAVAILABLE",
              operation: "daemon.stop",
              retryable: true,
              message: "Local agent daemon became busy before it could be replaced.",
            });
          }
        }
        this.stopping = true;
        this.accepting = false;
        return this.status();
      case "daemon.logs":
        return readLocalAgentDaemonLogs(this.paths, request.params.lines);
    }
  }

  private async runTurnRequest<T>(
    operation: () => Promise<Result<T, unknown>>,
  ): Promise<T> {
    this.activeTurnRequests += 1;
    try {
      return unwrapManagerResult(await operation());
    } finally {
      this.activeTurnRequests -= 1;
    }
  }

  private writeError(socket: Socket, requestId: string, error: LocalAgentDaemonErrorPayload): void {
    socket.end(encodeLocalAgentDaemonResponse({
      requestId,
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      ok: false,
      error,
    }), () => socket.destroy());
  }

  private assertAuthenticated(authToken: string): void {
    const expected = this.authToken;
    if (!expected || !safeEqual(authToken, expected)) {
      throw new LocalAgentDaemonProtocolError("UNAUTHORIZED", "Invalid local agent daemon credentials.");
    }
  }

  private async maintainIdle(): Promise<void> {
    await this.manager.evictIdle(this.now());
    if (this.stopping || this.manager.activeTurnCount > 0 || this.manager.runtimeCount > 0 || this.sockets.size > 0) {
      this.idleSince = undefined;
      return;
    }
    const now = this.now();
    this.idleSince ??= now;
    if (now - this.idleSince >= this.idleShutdownMs) await this.close();
  }
}

async function writeListResponse(
  socket: Socket,
  header: Omit<Extract<LocalAgentDaemonResponse, { ok: true }>, "result">,
  records: readonly LocalAgentRecord[],
  signal: AbortSignal,
): Promise<void> {
  // Keep the original single JSON frame while avoiding a second whole-list copy.
  let chunk = JSON.stringify(header).slice(0, -1) + ',"result":[';
  for (let index = 0; index < records.length; index++) {
    chunk += (index === 0 ? "" : ",") + JSON.stringify(records[index]);
    if (chunk.length < LIST_RESPONSE_CHUNK_LENGTH) continue;
    if (!socket.write(chunk)) await once(socket, "drain", { signal });
    chunk = "";
  }
  socket.end(chunk + "]}\n");
}

async function listen(server: NetServer, endpoint: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
}

async function closeServer(server: NetServer | undefined): Promise<void> {
  if (!server) return;
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  if (timeoutMs === 0) {
    throw new Error(`${operation} timed out.`);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${operation} timed out.`)), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeEqual(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function readRequestId(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const requestId = (value as Record<string, unknown>).requestId;
  return typeof requestId === "string" ? requestId : "";
}

export function writeLocalAgentDaemonLog(
  paths: LocalAgentDaemonPaths,
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  try {
    ensureLocalAgentDaemonStateDir(paths.stateDir);
    appendFileSync(paths.logPath, `${JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })}\n`, { mode: 0o600 });
    chmodSync(paths.logPath, 0o600);
  } catch {
    // Diagnostics must never break agent execution or shutdown.
  }
}

export function readLocalAgentDaemonLogs(paths: LocalAgentDaemonPaths, lines = 200): string {
  const limit = Math.floor(Math.max(1, lines)) || Infinity;
  try {
    const fd = openSync(paths.logPath, "r");
    try {
      let position = fstatSync(fd).size;
      const records: string[] = [];
      const fragments: Buffer[] = [];
      let followedByNewline = false;
      const collect = (first?: Buffer) => {
        if (first?.length) fragments.push(first);
        if (!fragments.length) return;
        const line = (fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments.reverse())).toString("utf8");
        fragments.length = 0;
        const text = followedByNewline && line.endsWith("\r") ? line.slice(0, -1) : line;
        if (text) records.push(text);
      };
      while (position > 0 && records.length < limit) {
        const bytes = Buffer.allocUnsafe(Math.min(position, 64 * 1024));
        position -= bytes.length;
        for (let read = 0; read < bytes.length;) {
          const count = readSync(fd, bytes, read, bytes.length - read, position + read);
          if (!count) return ""; // The file shrank after the size snapshot.
          read += count;
        }
        let end = bytes.length;
        while (end > 0 && records.length < limit) {
          const newline = bytes.lastIndexOf(0x0a, end - 1);
          if (newline === -1) {
            fragments.push(bytes.subarray(0, end));
            break;
          }
          collect(bytes.subarray(newline + 1, end));
          followedByNewline = true;
          end = newline;
        }
      }
      if (records.length < limit) collect();
      return records.reverse().join("\n");
    } finally { closeSync(fd); }
  } catch {
    return "";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function daemonErrorPayload(error: unknown): LocalAgentDaemonErrorPayload {
  if (isLocalAgentError(error)) return toAgentErrorPayload(error);
  if (error instanceof LocalAgentDaemonProtocolError) {
    if (error.code === "PROTOCOL_MISMATCH") {
      return toAgentErrorPayload(new AgentDaemonProtocolMismatchError({
        code: "DAEMON_PROTOCOL_MISMATCH",
        operation: "request",
        retryable: false,
        cause: error,
        message: error.message,
      }));
    }
    if (error.code === "UNAUTHORIZED") {
      return toAgentErrorPayload(new AgentDaemonUnauthorizedError({
        code: "DAEMON_UNAUTHORIZED",
        operation: "request",
        retryable: false,
        cause: error,
        message: error.message,
      }));
    }
    return toAgentErrorPayload(new AgentDaemonInvalidRequestError({
      code: "DAEMON_INVALID_REQUEST",
      operation: "request",
      retryable: false,
      cause: error,
      message: error.message,
    }));
  }
  return toAgentErrorPayload(new AgentDaemonInternalError({
    code: "DAEMON_INTERNAL_ERROR",
    operation: "request",
    retryable: false,
    cause: error,
    message: "Local agent daemon encountered an unexpected internal failure.",
  }));
}

function unwrapManagerResult<T, E>(result: Result<T, E>): T {
  if (result.isErr()) throw result.error;
  return result.value;
}
