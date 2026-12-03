import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { matchError, Result, type Result as BetterResult } from "better-result";
import type { ServerConfig } from "./config.js";
import {
  AgentDaemonConfigChangedError,
  AgentDaemonInvalidResponseError,
  AgentDaemonProtocolMismatchError,
  AgentDaemonStartupError,
  AgentDaemonTimeoutError,
  AgentDaemonUnavailableError,
  agentErrorFromPayload,
  isAgentDaemonError,
  isProgrammerDefect,
  type AgentDaemonError,
  type LocalAgentError,
} from "./local-agent-errors.js";
import {
  decodeAgentRecord,
  decodeAgentRecordList,
  decodeAgentSummaryList,
  decodeAgentControlReceipt,
  decodeAgentWaitResults,
  decodeDaemonHello,
  decodeDaemonLogs,
  decodeDaemonStatus,
  decodeLocalAgentDaemonResponse,
  encodeLocalAgentDaemonRequest,
  readLocalAgentDaemonLine,
  LocalAgentDaemonProtocolError,
  type LocalAgentDaemonErrorPayload,
  type LocalAgentDaemonRequest,
  type LocalAgentDaemonResponse,
  type LocalAgentDaemonStatus,
} from "./local-agent-daemon-protocol.js";
import { localAgentProviderConfigRevision } from "./local-agent-config.js";
import {
  LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
  ensureLocalAgentDaemonSecret,
  isProcessAlive,
  localAgentDaemonPaths,
  readLocalAgentDaemonSecret,
  type LocalAgentDaemonPaths,
} from "./local-agent-daemon-lifecycle.js";
import type {
  AgentContinueError,
  LocalAgentControlInput,
  LocalAgentControlReceipt,
  AgentListError,
  AgentLookupError,
  AgentStartError,
  AgentWaitError,
  LocalAgentWaitResult,
  RunOverrides,
  StartLocalAgentInput,
} from "./local-agent-manager.js";
import type { LocalAgentRecord, LocalAgentSummary, LocalAgentWorkspaceScope } from "./local-agent-store.js";
import { devspaceConfigDir } from "./user-config.js";
import { activeRootsUnavailable } from "./local-agent-active-roots.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 8_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 40;

type RequestError<M extends LocalAgentDaemonRequest["method"]> =
  M extends "agent.start" ? AgentStartError | AgentDaemonError
    : M extends "agent.continue" | "agent.cancelQueued" | "agent.control" ? AgentContinueError | AgentDaemonError
      : M extends "agent.get" ? AgentLookupError | AgentDaemonError
        : M extends "agent.list" ? AgentListError | AgentDaemonError
          : M extends "agent.wait" ? AgentWaitError | AgentDaemonError
          : AgentDaemonError;

export interface LocalAgentClientOptions {
  stateDir: string;
  configRevision: string;
  rootPolicyRevision?: () => string;
  configDir?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  spawnDaemon?: () => void | Promise<void>;
  endpoint?: string;
}

export class LocalAgentClient {
  private readonly stateDir: string;
  private readonly paths: LocalAgentDaemonPaths;
  private readonly configRevision: string;
  private readonly rootPolicyRevision?: () => string;
  private readonly endpoint: string;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly spawnDaemon: NonNullable<LocalAgentClientOptions["spawnDaemon"]>;
  private startupPromise?: Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>>;

  constructor(options: LocalAgentClientOptions) {
    this.stateDir = options.stateDir;
    this.configRevision = options.configRevision;
    this.rootPolicyRevision = options.rootPolicyRevision;
    this.paths = localAgentDaemonPaths(options.stateDir);
    this.endpoint = options.endpoint ?? this.paths.endpoint;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.spawnDaemon = options.spawnDaemon ?? (() => spawnLocalAgentDaemon(
      options.configDir ?? devspaceConfigDir(),
    ));
  }

  async run(
    input: StartLocalAgentInput,
  ): Promise<BetterResult<LocalAgentRecord, AgentStartError | AgentDaemonError>> {
    return this.start(input);
  }

  async start(
    input: StartLocalAgentInput,
  ): Promise<BetterResult<LocalAgentRecord, AgentStartError | AgentDaemonError>> {
    const result = await this.request("agent.start", input);
    return decodeRequestResult(result, "agent.start", decodeAgentRecord);
  }

  async continue(
    agentId: string,
    prompt: string,
    overrides: RunOverrides = {},
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentContinueError | AgentDaemonError>> {
    const result = await this.request("agent.continue", {
      id: agentId,
      prompt,
      scope,
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    });
    return decodeRequestResult(result, "agent.continue", decodeAgentRecord);
  }

  async control(input: LocalAgentControlInput): Promise<BetterResult<LocalAgentControlReceipt, AgentContinueError | AgentDaemonError>> {
    const result = await this.request("agent.control", input);
    return decodeRequestResult(result, "agent.control", decodeAgentControlReceipt);
  }

  async get(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
    signal?: AbortSignal,
    omitResponse = false,
  ): Promise<BetterResult<LocalAgentRecord, AgentLookupError | AgentDaemonError>> {
    const result = await this.request("agent.get", { id: agentId, scope, ...(omitResponse ? { omitResponse } : {}) }, undefined, signal);
    return decodeRequestResult(result, "agent.get", value => {
      const record = decodeAgentRecord(value);
      if (omitResponse) delete record.latestResponse;
      return record;
    });
  }

  async cancelQueued(agentId: string, scope: LocalAgentWorkspaceScope): Promise<BetterResult<LocalAgentRecord, AgentContinueError | AgentDaemonError>> {
    const result = await this.request("agent.cancelQueued", { id: agentId, scope });
    return decodeRequestResult(result, "agent.cancelQueued", decodeAgentRecord);
  }

  list(scope: LocalAgentWorkspaceScope): Promise<BetterResult<LocalAgentRecord[], AgentListError | AgentDaemonError>>;
  list(scope: LocalAgentWorkspaceScope, summaryLimit: number): Promise<BetterResult<LocalAgentSummary[], AgentListError | AgentDaemonError>>;
  async list(scope: LocalAgentWorkspaceScope, summaryLimit?: number) {
    const result = await this.request("agent.list", { ...scope, summaryLimit });
    return summaryLimit === undefined ? decodeRequestResult(result, "agent.list", decodeAgentRecordList)
      : decodeRequestResult(result, "agent.list", value => decodeAgentSummaryList(value, summaryLimit));
  }

  async wait(
    agentIds: readonly string[],
    scope: LocalAgentWorkspaceScope,
    timeoutMs?: number,
    options: { signal?: AbortSignal; omitResponse?: boolean } = {},
  ): Promise<BetterResult<LocalAgentWaitResult[], AgentWaitError | AgentDaemonError>> {
    const transportTimeoutMs = timeoutMs === undefined
      ? null
      : Math.min(2_147_483_647, timeoutMs + this.requestTimeoutMs);
    const result = await this.request("agent.wait", {
      ids: [...agentIds],
      scope,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(options.omitResponse ? { omitResponse: true } : {}),
    }, transportTimeoutMs, options.signal);
    return decodeRequestResult(result, "agent.wait", decodeAgentWaitResults);
  }

  async status(): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const result = await this.requestExisting("daemon.status", {});
    return decodeRequestResult(result, "daemon.status", decodeDaemonStatus);
  }

  async stop(ifIdle = false): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const result = await this.requestExisting("daemon.stop", ifIdle ? { ifIdle: true } : {});
    return decodeRequestResult(result, "daemon.stop", decodeDaemonStatus);
  }

  async logs(lines = 200): Promise<BetterResult<string, AgentDaemonError>> {
    const result = await this.requestExisting("daemon.logs", { lines });
    return decodeRequestResult(result, "daemon.logs", decodeDaemonLogs);
  }

  async ensureReady(): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    if (this.startupPromise) return this.startupPromise;
    this.startupPromise = this.ensureReadyInternal().finally(() => {
      this.startupPromise = undefined;
    });
    return this.startupPromise;
  }

  private async ensureReadyForObservation(signal?: AbortSignal): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const existing = await this.tryHello(true, signal);
    signal?.throwIfAborted();
    if (existing.isErr()) return existing;
    if (existing.value) return Result.ok(existing.value);
    return this.ensureReady();
  }

  private async ensureReadyInternal(): Promise<BetterResult<LocalAgentDaemonStatus, AgentDaemonError>> {
    const existing = await this.tryHello();
    if (existing.isErr()) return existing;
    if (existing.value) return Result.ok(existing.value);

    const deadline = Date.now() + this.startupTimeoutMs;
    try {
      const started = this.spawnDaemon();
      if (started) {
        // The in-process import resolves when the daemon has opened its listener.
        const timeout = new AbortController();
        const ready = await Promise.race([
          started.then(() => true),
          delay(this.startupTimeoutMs, false, { signal: timeout.signal, ref: false }),
        ]).finally(() => timeout.abort());
        if (ready) {
          const hello = await this.tryHello();
          if (hello.isErr()) return hello;
          if (hello.value) return Result.ok(hello.value);
        }
      }
    } catch (cause) {
      return Result.err(new AgentDaemonStartupError({
        code: "DAEMON_STARTUP_FAILURE",
        operation: "startup",
        retryable: true,
        cause,
        message: `Unable to start the local agent daemon in ${this.stateDir}.`,
      }));
    }
    let lastError: AgentDaemonError | undefined;
    while (Date.now() < deadline) {
      await delay(RETRY_DELAY_MS);
      const ready = await this.tryHello();
      if (ready.isErr()) {
        lastError = ready.error;
        if (
          ready.error.code === "DAEMON_PROTOCOL_MISMATCH"
          || ready.error.code === "DAEMON_INVALID_RESPONSE"
        ) return ready;
        continue;
      }
      if (ready.value) return Result.ok(ready.value);
    }
    return Result.err(new AgentDaemonStartupError({
      code: "DAEMON_STARTUP_FAILURE",
      operation: "startup",
      retryable: true,
      cause: lastError,
      message: `Unable to start the local agent daemon in ${this.stateDir}.`,
    }));
  }

  private async tryHello(
    allowStaleBusyConfig = false,
    signal?: AbortSignal,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const authToken = this.authTokenResult("hello");
    if (authToken.isErr()) return authToken;
    const response = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      authToken: authToken.value,
      method: "hello",
      params: {},
      configRevision: this.configRevision,
    }, this.requestTimeoutMs, signal);
    if (response.isErr()) {
      if (
        response.error.code === "DAEMON_UNAVAILABLE"
        || response.error.code === "DAEMON_TIMEOUT"
      ) return Result.ok(undefined);
      return response;
    }
    if (!response.value.ok) {
      const error = decodeRemoteError(response.value.error, "hello");
      if (!isAgentDaemonError(error)) {
        return Result.err(new AgentDaemonInvalidResponseError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: "hello",
          retryable: false,
          cause: response.value.error,
          message: "Local agent daemon returned an invalid hello error.",
        }));
      }
      if (
        error.code === "DAEMON_PROTOCOL_MISMATCH"
        && response.value.protocolVersion < LOCAL_AGENT_DAEMON_PROTOCOL_VERSION
      ) {
        return this.replaceIdleOlderDaemon(authToken.value, response.value.protocolVersion, error);
      }
      return error.code === "DAEMON_UNAVAILABLE" ? Result.ok(undefined) : Result.err(error);
    }
    const decoded = decodeValue(response.value.result, "hello", decodeDaemonHello);
    if (decoded.isErr()) return decoded;
    if (this.rootPolicyRevision && !decoded.value.activeRoots) {
      return Result.err(activeRootsUnavailable("hello"));
    }
    if (!decoded.value.configMatches) {
      if (allowStaleBusyConfig && decoded.value.status.activeTurns > 0) {
        return Result.ok(decoded.value.status);
      }
      return this.replaceIdleChangedDaemon(authToken.value, decoded.value.status);
    }
    return Result.ok(decoded.value.status.state === "ready" ? decoded.value.status : undefined);
  }

  private async replaceIdleChangedDaemon(
    authToken: string,
    status: LocalAgentDaemonStatus,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const changed = new AgentDaemonConfigChangedError({
      code: "DAEMON_CONFIG_CHANGED",
      operation: "startup",
      retryable: true,
      message: status.activeTurns > 0
        ? "The local agent daemon is running active turns with an older provider configuration. Retry after they finish."
        : "The local agent daemon is using an older provider configuration.",
    });
    if (status.activeTurns > 0) return Result.err(changed);
    return this.stopIdleDaemon(authToken, LOCAL_AGENT_DAEMON_PROTOCOL_VERSION, status, changed);
  }

  private async replaceIdleOlderDaemon(
    authToken: string,
    protocolVersion: number,
    mismatch: AgentDaemonProtocolMismatchError,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const statusResponse = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion,
      authToken,
      method: "hello",
      params: {},
      configRevision: this.configRevision,
    }, this.requestTimeoutMs);
    if (statusResponse.isErr() || !statusResponse.value.ok) return Result.err(mismatch);
    const status = decodeValue(statusResponse.value.result, "hello", decodeDaemonStatus);
    if (status.isErr()) return status;
    if (status.value.activeTurns > 0) {
      return Result.err(new AgentDaemonProtocolMismatchError({
        code: "DAEMON_PROTOCOL_MISMATCH",
        operation: "startup",
        retryable: true,
        cause: mismatch,
        message: "An older local agent daemon is still running active turns. Retry after they finish.",
      }));
    }

    return this.stopIdleDaemon(authToken, protocolVersion, status.value, mismatch);
  }

  private async stopIdleDaemon(
    authToken: string,
    protocolVersion: number,
    status: LocalAgentDaemonStatus,
    cause: AgentDaemonProtocolMismatchError | AgentDaemonConfigChangedError,
  ): Promise<BetterResult<LocalAgentDaemonStatus | undefined, AgentDaemonError>> {
    const stopResponse = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion,
      authToken,
      method: "daemon.stop",
      // Older daemons do not support atomic idle replacement. Their existing
      // best-effort upgrade path remains available through the legacy shape.
      params: protocolVersion === LOCAL_AGENT_DAEMON_PROTOCOL_VERSION
        ? { ifIdle: true }
        : {},
    }, this.requestTimeoutMs);
    if (stopResponse.isErr() || !stopResponse.value.ok) return Result.err(cause);

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      await delay(RETRY_DELAY_MS);
      const probe = await sendRequest(this.endpoint, {
        requestId: randomUUID(),
        protocolVersion,
        authToken,
        method: "hello",
        params: {},
        configRevision: this.configRevision,
      }, Math.min(this.requestTimeoutMs, 250));
      if (probe.isErr() && probe.error.code === "DAEMON_UNAVAILABLE") {
        if (!existsSync(this.paths.lockPath) || !isProcessAlive(status.pid)) {
          return Result.ok(undefined);
        }
        continue;
      }
      if (probe.isOk() && probe.value.protocolVersion > protocolVersion) {
        // Another client completed the replacement while this client was
        // waiting for the old endpoint to disappear.
        return this.tryHello();
      }
      if (probe.isOk() && probe.value.ok && protocolVersion === LOCAL_AGENT_DAEMON_PROTOCOL_VERSION) {
        const hello = decodeValue(probe.value.result, "hello", decodeDaemonHello);
        if (hello.isErr()) return hello;
        if (hello.value.configMatches && hello.value.status.state === "ready" &&
          (!this.rootPolicyRevision || hello.value.activeRoots)) {
          return Result.ok(hello.value.status);
        }
      }
    }
    return Result.err(new AgentDaemonStartupError({
      code: "DAEMON_STARTUP_FAILURE",
      operation: "startup",
      retryable: true,
      cause,
      message: "The local agent daemon did not stop in time for replacement.",
    }));
  }

  private async request<M extends LocalAgentDaemonRequest["method"]>(
    method: M,
    params: Extract<LocalAgentDaemonRequest, { method: M }>['params'],
    timeoutMs: number | null = this.requestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<BetterResult<unknown, RequestError<M>>> {
    signal?.throwIfAborted();
    let rootPolicyRevision: string | undefined;
    if (method.startsWith("agent.") && this.rootPolicyRevision) {
      try {
        rootPolicyRevision = this.rootPolicyRevision();
        if (!/^[a-f0-9]{64}$/.test(rootPolicyRevision)) throw new Error("Invalid applied revision.");
      } catch (cause) {
        return Result.err(activeRootsUnavailable(method, cause)) as BetterResult<unknown, RequestError<M>>;
      }
    }
    const ready = await (isObservationRequest(method)
      ? this.ensureReadyForObservation(signal)
      : this.ensureReady());
    signal?.throwIfAborted();
    if (ready.isErr()) return ready as BetterResult<unknown, RequestError<M>>;
    const authToken = this.authTokenResult(method);
    if (authToken.isErr()) return authToken as BetterResult<unknown, RequestError<M>>;
    const response = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      authToken: authToken.value,
      ...(rootPolicyRevision === undefined ? {} : { rootPolicyRevision }),
      method,
      params,
    } as LocalAgentDaemonRequest, timeoutMs ?? undefined, signal);
    if (response.isErr()) return response as BetterResult<unknown, RequestError<M>>;
    if (!response.value.ok) {
      const error = decodeRemoteError(response.value.error, method);
      if (!isRequestError(method, error)) {
        return Result.err(new AgentDaemonInvalidResponseError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: method,
          retryable: false,
          cause: response.value.error,
          message: "Local agent daemon returned an error that is invalid for this request.",
        })) as BetterResult<unknown, RequestError<M>>;
      }
      return Result.err(error) as BetterResult<unknown, RequestError<M>>;
    }
    return Result.ok(response.value.result);
  }

  private async requestExisting<M extends LocalAgentDaemonRequest["method"]>(
    method: M,
    params: Extract<LocalAgentDaemonRequest, { method: M }>['params'],
  ): Promise<BetterResult<unknown, AgentDaemonError>> {
    const authToken = this.existingAuthTokenResult(method);
    if (authToken.isErr()) return authToken;
    if (!authToken.value) {
      return Result.err(new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation: method,
        retryable: true,
        message: "Local agent daemon is not running.",
      }));
    }
    const response = await sendRequest(this.endpoint, {
      requestId: randomUUID(),
      protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      authToken: authToken.value,
      method,
      params,
    } as LocalAgentDaemonRequest, this.requestTimeoutMs);
    if (response.isErr()) return response;
    if (!response.value.ok) {
      const error = decodeRemoteError(response.value.error, method);
      if (isAgentDaemonError(error)) return Result.err(error);
      return Result.err(new AgentDaemonInvalidResponseError({
        code: "DAEMON_INVALID_RESPONSE",
        operation: method,
        retryable: false,
        cause: response.value.error,
        message: "Local agent daemon returned an invalid daemon-control error.",
      }));
    }
    return Result.ok(response.value.result);
  }

  private authTokenResult(
    operation: string,
  ): BetterResult<string, AgentDaemonUnavailableError> {
    try {
      return Result.ok(ensureLocalAgentDaemonSecret(this.paths));
    } catch (cause) {
      if (isProgrammerDefect(cause)) throw cause;
      return Result.err(new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation,
        retryable: false,
        cause,
        message: "Local agent daemon credentials are unavailable.",
      }));
    }
  }

  private existingAuthTokenResult(
    operation: string,
  ): BetterResult<string | undefined, AgentDaemonUnavailableError> {
    try {
      return Result.ok(readLocalAgentDaemonSecret(this.paths));
    } catch (cause) {
      if (isProgrammerDefect(cause)) throw cause;
      return Result.err(new AgentDaemonUnavailableError({
        code: "DAEMON_UNAVAILABLE",
        operation,
        retryable: false,
        cause,
        message: "Local agent daemon credentials are unavailable.",
      }));
    }
  }
}

function isObservationRequest(
  method: LocalAgentDaemonRequest["method"],
): method is "agent.get" | "agent.list" | "agent.wait" | "agent.control" {
  return method === "agent.get" || method === "agent.list" || method === "agent.wait" || method === "agent.control";
}

export function createLocalAgentClient(
  config: Pick<ServerConfig, "configDir" | "stateDir" | "subagents">,
  rootPolicyRevision?: () => string,
): LocalAgentClient {
  return new LocalAgentClient({
    configDir: config.configDir,
    stateDir: config.stateDir,
    configRevision: localAgentProviderConfigRevision(config.subagents),
    rootPolicyRevision,
    ...(rootPolicyRevision && { spawnDaemon: () => spawnLocalAgentDaemon(config.configDir, {
      ...process.env, ALINK_RUNTIME: "1", ALINK_HOME: config.configDir, ALINK_ACTIVE_ROOTS: "1",
    }) }),
  });
}

export function spawnLocalAgentDaemon(
  configDir: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const entrypoint = resolveDaemonEntrypoint();
  const child = spawn(process.execPath, [...daemonExecArgv(process.execArgv), entrypoint], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: localAgentDaemonEnvironment(configDir, env),
  });
  child.unref();
}

export function localAgentDaemonEnvironment(
  configDir: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return { ...env, DEVSPACE_CONFIG_DIR: configDir };
}

export function daemonExecArgv(execArgv: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const argument = execArgv[index]!;
    if (/^--inspect(?:-brk|-wait)?(?:=.*)?$/.test(argument)) continue;
    if (argument === "--inspect-port") {
      index += 1;
      continue;
    }
    if (argument.startsWith("--inspect-port=")) continue;
    // A diagnostic/embedded caller may run Node with -e/-p or --input-type.
    // Forwarding those entry-mode arguments executes the caller again instead
    // of agentd (potentially recursively spawning more diagnostic clients).
    // Keep loaders/runtime flags, but never inherit a different entry point.
    if (["-e", "--eval", "-p", "--print", "--input-type"].includes(argument)) {
      index += 1;
      continue;
    }
    if (/^--(?:eval|print|input-type)=/.test(argument) || /^-[ep].+/.test(argument)) continue;
    if (argument === "--check" || argument === "-c" || argument === "--test") continue;
    result.push(argument);
  }
  return result;
}

export function resolveDaemonEntrypoint(): string {
  const compiled = fileURLToPath(new URL("./local-agent-daemon-main.js", import.meta.url));
  if (existsSync(compiled)) return compiled;
  return fileURLToPath(new URL("./local-agent-daemon-main.ts", import.meta.url));
}

async function sendRequest(
  endpoint: string,
  request: LocalAgentDaemonRequest,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<BetterResult<LocalAgentDaemonResponse, AgentDaemonError>> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    const fragments: string[] = [];
    let settled = false;
    const timer = timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          finish(Result.err(new AgentDaemonTimeoutError({
            code: "DAEMON_TIMEOUT",
            operation: request.method,
            retryable: true,
            message: "Timed out waiting for the local agent daemon.",
          })), true);
        }, timeoutMs);

    const finish = (
      result: BetterResult<LocalAgentDaemonResponse, AgentDaemonError> | undefined,
      destroy = false,
    ) => {
      if (settled) return;
      settled = true;
      fragments.length = 0;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (destroy) socket.destroy();
      if (result) resolve(result);
      else reject(signal?.reason);
    };
    const onAbort = () => finish(undefined, true);
    signal?.addEventListener("abort", onAbort, { once: true });

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (settled) return;
      const line = readLocalAgentDaemonLine(fragments, chunk);
      if (line === undefined) return;
      try {
        const response = decodeLocalAgentDaemonResponse(JSON.parse(line) as unknown);
        if (response.requestId !== request.requestId) {
          throw new LocalAgentDaemonProtocolError("INVALID_RESPONSE", "Daemon response request id did not match.");
        }
        finish(Result.ok(response));
        socket.end();
      } catch (cause) {
        finish(Result.err(new AgentDaemonInvalidResponseError({
          code: "DAEMON_INVALID_RESPONSE",
          operation: request.method,
          retryable: false,
          cause,
          message: "Local agent daemon returned an invalid response.",
        })), true);
      }
    });
    socket.once("error", (cause) => finish(Result.err(new AgentDaemonUnavailableError({
      code: "DAEMON_UNAVAILABLE",
      operation: request.method,
      retryable: true,
      cause,
      message: "Local agent daemon is unavailable.",
    }))));
    socket.once("close", () => {
      if (!settled) {
        finish(Result.err(new AgentDaemonUnavailableError({
          code: "DAEMON_UNAVAILABLE",
          operation: request.method,
          retryable: true,
          message: "Local agent daemon closed the connection.",
        })));
      }
    });
    socket.once("connect", () => socket.write(encodeLocalAgentDaemonRequest(request)));
  });
}

function decodeRequestResult<T, E extends LocalAgentError>(
  result: BetterResult<unknown, E>,
  operation: string,
  decode: (value: unknown) => T,
): BetterResult<T, E | AgentDaemonInvalidResponseError> {
  return result.andThen((value) => decodeValue(value, operation, decode));
}

function decodeValue<T>(
  value: unknown,
  operation: string,
  decode: (value: unknown) => T,
): BetterResult<T, AgentDaemonInvalidResponseError> {
  try {
    return Result.ok(decode(value));
  } catch (cause) {
    return Result.err(new AgentDaemonInvalidResponseError({
      code: "DAEMON_INVALID_RESPONSE",
      operation,
      retryable: false,
      cause,
      message: "Local agent daemon returned an invalid response.",
    }));
  }
}

function decodeRemoteError(
  payload: LocalAgentDaemonErrorPayload,
  operation: string,
): LocalAgentError {
  const decoded = agentErrorFromPayload(payload);
  return decoded ?? new AgentDaemonInvalidResponseError({
    code: "DAEMON_INVALID_RESPONSE",
    operation,
    retryable: false,
    cause: payload,
    message: "Local agent daemon returned an unknown error code.",
  });
}

function isRequestError(
  method: LocalAgentDaemonRequest["method"],
  error: LocalAgentError,
): boolean {
  const category = matchError(error, {
    AgentTargetError: () => "target" as const,
    AgentConflictError: () => "conflict" as const,
    AgentScopeError: () => "scope" as const,
    AgentProviderUnavailableError: () => "provider" as const,
    AgentProviderCancelledError: () => "provider" as const,
    AgentProviderProtocolError: () => "provider" as const,
    AgentProviderExecutionError: () => "provider" as const,
    AgentDaemonUnavailableError: () => "daemon" as const,
    AgentDaemonStartupError: () => "daemon" as const,
    AgentDaemonTimeoutError: () => "daemon" as const,
    AgentDaemonProtocolMismatchError: () => "daemon" as const,
    AgentDaemonConfigChangedError: () => "daemon" as const,
    AgentDaemonUnauthorizedError: () => "daemon" as const,
    AgentDaemonInvalidRequestError: () => "daemon" as const,
    AgentDaemonInvalidResponseError: () => "daemon" as const,
    AgentDaemonInternalError: () => "daemon" as const,
    AgentStoreError: () => "store" as const,
  });
  if (category === "daemon") return true;
  switch (method) {
    case "agent.start":
    case "agent.continue":
    case "agent.cancelQueued":
    case "agent.control":
      return category === "target"
        || category === "scope"
        || category === "conflict"
        || category === "store";
    case "agent.get":
    case "agent.wait":
      return category === "target" || category === "scope" || category === "store";
    case "agent.list":
      return category === "scope" || category === "store";
    case "hello":
    case "daemon.status":
    case "daemon.stop":
    case "daemon.logs":
      return false;
  }
}
