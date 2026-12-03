import { once } from "node:events";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { ExecutionCoordinator, ExecutionConflictError, canonicalExecutionRoot, type ExecutionClaim, type ExecutionTicket } from "./execution-coordinator.js";
import { setTimeout as delay } from "node:timers/promises";
import { contextPrompt, validateContextShape, verifyHostContext, type HostPreparedContext } from "./workspace-context.js";
import { createHash, randomUUID } from "node:crypto";
import { WorkLedger } from "./work-ledger.js";
import { limitedReasoningEffort } from "./agent-reasoning-limit.js";
import { nativePosixBootIdentity } from "./posix-boot-identity.js";
import { recoverUndispatchedPosixAgentWork } from "./alink-posix-agent-recovery.js";
import { Result, type Result as BetterResult } from "better-result";
import {
  AgentConflictError,
  AgentScopeError,
  AgentStoreError,
  AgentTargetError,
  isLocalAgentError,
  isProgrammerDefect,
  type LocalAgentError,
} from "./local-agent-errors.js";
import {
  type LocalAgentProfile,
  type LocalAgentProvider,
  isLocalAgentProvider,
} from "./local-agent-profiles.js";
import {
  resolveLocalAgentTarget,
} from "./local-agent-targets.js";
import {
  type LocalAgentRecord,
  type LocalAgentSummary,
  type LocalAgentStore,
  type LocalAgentTurnState,
  type LocalAgentWorkspaceScope,
  type FinishLocalAgentTurnInput,
} from "./local-agent-store.js";
import {
  type LocalAgentDriver,
  type LocalAgentRunCallbacks,
  type LocalAgentRunInput,
  type LocalAgentRuntimeContext,
  type LocalAgentTurnControl,
  type LocalAgentWriteMode,
} from "./local-agent-runtime.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { isolatedProviderError, ManagedProviderDispatcher, type AtomicProviderAdmission, type ProviderManagedCompletion, type ProviderTurnStarter } from "./provider-managed-dispatch.js";
import { assertAllowedPath, expandHomePath } from "./roots.js";
import {
  isSubagentProviderEnabled,
  type SubagentsConfig,
} from "./local-agent-config.js";

const WRITE_MODE_RANK: Readonly<Record<LocalAgentWriteMode, number>> = { read_only: 0, allowed: 1, full_access: 2 };

export interface StartLocalAgentInput {
  target: string;
  prompt: string;
  workspaceRoot: string;
  workspaceId?: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  taskKey?: string;
  workItemId?: string;
  contextKey?: string;
  freshContext?: boolean;
  context?: HostPreparedContext;
  resources?: string[];
  workRunId?: string;
}

export interface RunOverrides {
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  requestKey?: string;
  context?: HostPreparedContext;
  resources?: string[];
  workRunId?: string;
}

export interface LocalAgentManagerLogger {
  (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>): void;
}

export interface LocalAgentManagerOptions {
  store: LocalAgentStore;
  drivers: readonly LocalAgentDriver[];
  pool: LocalAgentRuntimePool;
  loadProfiles: (workspaceRoot: string) => Promise<LocalAgentProfile[]>;
  agentDir?: string;
  allowedRoots?: readonly string[];
  authorizeWorkspacePath?: (workspaceRoot: string, operation: string) => string;
  logger?: LocalAgentManagerLogger;
  subagents: SubagentsConfig;
  /** Experimental only; disabled in regular production and test instances. */
  isolatedProviderTurns?: { enabled: boolean; starter?: ProviderTurnStarter };
  posixAgentRecovery?: boolean;
}

export type AgentStartError = AgentTargetError | AgentScopeError | AgentConflictError | AgentStoreError;
export type AgentContinueError = AgentStartError;
export type AgentLookupError = AgentTargetError | AgentScopeError | AgentStoreError;
export type AgentListError = AgentScopeError | AgentStoreError;
export type AgentWaitError = AgentLookupError;
export type AgentControlAction = "steer" | "interrupt" | "takeover" | "returnControl";
export interface LocalAgentControlInput {
  agentId: string;
  action: AgentControlAction;
  workRunId: string;
  requestKey: string;
  expectedTurnId?: string;
  prompt?: string;
  scope: LocalAgentWorkspaceScope;
}
export interface LocalAgentControlReceipt {
  agentId: string;
  action: AgentControlAction;
  accepted: true;
  providerThreadId: string;
  providerTurnId?: string;
  controlState: LocalAgentRecord["controlState"];
  controlRevision: number;
}

export type LocalAgentWaitResult =
  | { id: string; status: "running"; wait?: "timeout" }
  | { id: string; status: "completed"; response?: string }
  | { id: string; status: "failed"; error: { code: string; message: string; retryable: boolean } }
  | { id: string; status: "stopped"; error?: { code: string; message: string; retryable: boolean } };

type TurnSettlement = { claim: "ordinary" | "guarded" | "released" };

interface ActiveLocalAgentTurn {
  turnId: number;
  completion: Promise<void>;
  settled: AbortSignal;
  workRunId: string;
  control?: LocalAgentTurnControl;
}

/**
 * Owns one durable DevSpace agent's turn lifecycle. Provider runtimes remain
 * below this seam; this class only translates records into provider inputs and
 * persists the result.
 */
export class LocalAgentManager {
  private readonly store: LocalAgentStore;
  private readonly drivers = new Map<LocalAgentProvider, LocalAgentDriver>();
  private readonly pool: LocalAgentRuntimePool;
  private readonly loadProfiles: (workspaceRoot: string) => Promise<LocalAgentProfile[]>;
  private readonly agentDir?: string;
  private readonly allowedRoots?: readonly string[];
  private readonly authorizeWorkspacePath?: LocalAgentManagerOptions["authorizeWorkspacePath"];
  private readonly logger?: LocalAgentManagerLogger;
  private readonly subagents: SubagentsConfig;
  private readonly activeTurns = new Map<string, ActiveLocalAgentTurn>();
  private readonly queuedTurns = new Map<string, AbortController>();
  /** Managed tickets are distinct from already-promoted Turns. Never
   * cancel a promoted Job merely because an old AbortController remains. */
  private readonly managedQueuedTickets = new Map<string, string>();
  private readonly execution: ExecutionCoordinator;
  private readonly ledger: WorkLedger;
  private readonly isolatedProvider?: ManagedProviderDispatcher;
  private readonly posixAgentRecovery: boolean;
  private accepting = true;
  private closePromise?: Promise<void>;

  constructor(options: LocalAgentManagerOptions) {
    this.store = options.store;
    this.posixAgentRecovery = options.posixAgentRecovery === true;
    this.execution = new ExecutionCoordinator(options.store.stateDir);
    const database = this.execution.sharedDatabaseHandle;
    // The coordinator owns the Agent Store and Work Ledger connection.
    this.store.useSharedDatabase(database);
    this.ledger = new WorkLedger(options.store.stateDir, database);
    for (const driver of options.drivers) this.drivers.set(driver.provider, driver);
    this.pool = options.pool;
    this.loadProfiles = options.loadProfiles;
    this.agentDir = options.agentDir;
    this.allowedRoots = options.allowedRoots;
    this.authorizeWorkspacePath = options.authorizeWorkspacePath;
    this.logger = options.logger;
    this.subagents = options.subagents;
    if (options.isolatedProviderTurns?.enabled) {
      this.isolatedProvider = new ManagedProviderDispatcher(
        this.execution, options.store.stateDir, options.isolatedProviderTurns.starter,
      );
    }
  }

  reconcileActiveRuns(message?: string): BetterResult<number, AgentStoreError> {
    try {
      // Alink calls this at daemon startup while holding the exclusive lease.
      if (this.posixAgentRecovery) recoverUndispatchedPosixAgentWork(this.ledger.db);
      this.ledger.reconcileInterruptedExecutions();
    }
    catch (error) { return Result.err(new AgentStoreError("reconcile_work_ledger", error)); }
    return this.store.reconcileActiveRunsResult(message);
  }

  async start(input: StartLocalAgentInput): Promise<BetterResult<LocalAgentRecord, AgentStartError>> {
    const manager = this;
    return Result.gen(async function* () {
      yield* manager.acceptingResult("start");
      const workspaceRoot = yield* manager.authorizeWorkspace(
        input.workspaceRoot,
        "start",
      );
      const profiles = yield* Result.await(manager.loadProfilesResult(workspaceRoot, input.target));
      const target = resolveLocalAgentTarget(
        input.target,
        profiles,
        input.model,
        input.effort,
        manager.subagents.providers,
      );
      if (!target) {
        return Result.err(new AgentTargetError({
          code: "UNKNOWN_TARGET",
          target: input.target,
          retryable: false,
          message: `Unknown subagent profile or provider: ${input.target}.`,
        }));
      }
      if (target.kind === "profile" && target.profile.disabled) {
        return Result.err(new AgentTargetError({
          code: "PROVIDER_DISABLED",
          target: target.name,
          provider: target.provider,
          retryable: false,
          message: `Subagent profile is disabled: ${target.name}.`,
        }));
      }
      yield* manager.providerEnabledResult(target.provider, target.name, "start");
      yield* manager.driverResult(target.provider, "start");
      try {
        validateContextShape(input.context);
        for (const key of [input.workItemId, input.contextKey]) {
          if (key !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(key)) throw new Error("Invalid context/work item key.");
        }
        if (input.contextKey && !input.workItemId) throw new Error("Context affinity requires a workItemId.");
      } catch (error) {
        return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
          retryable: false, message: error instanceof Error ? error.message : "Invalid host context." }));
      }
      if (input.taskKey !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.taskKey)) {
        return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
          retryable: false, message: "Invalid task key." }));
      }
      const task = input.taskKey ? { key: input.taskKey, canonicalRoot: canonicalExecutionRoot(workspaceRoot),
        hash: createHash("sha256").update(JSON.stringify([input.prompt, input.target, input.writeMode, input.model, input.effort,
          input.context, input.contextKey, input.workItemId, input.freshContext, input.resources, input.workRunId])).digest("hex") } : undefined;
      const provider = manager.subagents.providers.find((entry) => entry.id === target.provider);
      const mode = yield* manager.writeModeResult(target.provider, target.name, input.writeMode, "start");
      const readDefaults = mode === "read_only" ? provider?.readOnlyDefaults : undefined;
      let effectiveEffort: string | undefined;
      try { effectiveEffort = limitedReasoningEffort(provider, input.model ?? readDefaults?.model ?? target.model,
        input.effort ?? readDefaults?.effort ?? target.effort); }
      catch (error) { return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
        retryable: false, message: error instanceof Error ? error.message : "Reasoning policy rejected the request." })); }
      const signature = createHash("sha256").update(JSON.stringify([target.provider,
        input.model ?? readDefaults?.model ?? target.model, effectiveEffort,
        mode, target.kind === "profile" ? target.profile.body : "", "host-first-v1"])).digest("hex");
      const created = yield* manager.store.createTaskResult({
        workspaceId: input.workspaceId,
        workspaceRoot,
        profileName: target.name,
        provider: target.provider,
        model: target.model,
        effort: target.effort,
        contextKey: input.contextKey,
        contextSignature: signature,
        workItemId: input.workItemId,
      }, task, !input.freshContext, manager.subagents.maxNewSessionsPerWorkItem ?? 3);
      const record = created.record;
      if (created.reused) {
        yield* manager.agentWorkspaceResult(record, { workspaceId: input.workspaceId, workspaceRoot }, "start");
        return Result.ok(record);
      }
      const started = manager.begin(record, input.prompt, {
        model: input.model,
        effort: input.effort,
        writeMode: input.writeMode,
        context: input.context,
        resources: input.resources,
        workRunId: input.workRunId,
      }, input.workspaceId, target);
      if (started.isErr()) manager.store.updateResult(record.id, {
        status: "stopped", error: started.error.message,
        errorCode: started.error.code, errorRetryable: started.error.retryable,
      });
      return started;
    });
  }

  async continue(
    agentId: string,
    prompt: string,
    overrides: RunOverrides = {},
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentContinueError>> {
    const manager = this;
    return Result.gen(async function* () {
      yield* manager.acceptingResult("continue", agentId);
      const record = yield* manager.store.getByIdResult(agentId, true);
      if (!record) return Result.err(agentNotFound(agentId));
      yield* manager.agentWorkspaceResult(record, scope, "continue");
      if (record.controlState === "desktop_owned" || record.controlState === "reconcile_required") {
        return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id, operation: "control_owner",
          retryable: false, message: record.controlState === "desktop_owned"
            ? "Codex Desktop owns this thread. Return control from the local project console before continuing."
            : "Thread control requires reconciliation before another provider request." }));
      }
      const profiles = yield* Result.await(manager.loadProfilesResult(record.workspaceRoot, record.profileName));
      yield* manager.profileForRecordResult(record, profiles);
      yield* manager.providerEnabledResult(record.provider, record.profileName, "continue");
      yield* manager.driverResult(record.provider, "continue", agentId);
      // Reject an over-ceiling write mode before reserving the request key.
      yield* manager.writeModeResult(record.provider, record.profileName, overrides.writeMode, "continue");
      const target = resolveLocalAgentTarget(
        record.profileName, profiles, undefined, undefined, manager.subagents.providers,
      );
      try { validateContextShape(overrides.context); } catch {
        return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
          retryable: false, message: "Invalid host-prepared continuation context." }));
      }
      {
        // Even a legacy CLI continuation needs a cross-process reservation.
        // Without a caller key it is not replayable, but it still cannot race a thread.
        const key = overrides.requestKey ?? `legacy-${randomUUID()}`;
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key)) return Result.err(new AgentTargetError({
          code: "TARGET_RESOLUTION_FAILED", target: record.profileName, retryable: false, message: "Invalid continuation request key." }));
        const hash = createHash("sha256").update(JSON.stringify([prompt, overrides])).digest("hex");
        const replay = yield* manager.store.reserveContinueResult(agentId, key, hash);
        if (replay) return manager.store.getByIdResult(agentId).map((value) => value!);
      }
      const begun = manager.begin(record, prompt, overrides, scope.workspaceId, target);
      if (begun.isErr()) manager.store.updateResult(agentId, { status: "stopped", error: begun.error.message,
        errorCode: begun.error.code, errorRetryable: begun.error.retryable });
      return begun;
    });
  }

  get(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
    omitResponse = false,
  ): BetterResult<LocalAgentRecord, AgentLookupError> {
    const lookup = this.store.getByIdResult(agentId, omitResponse);
    if (lookup.isErr()) return lookup;
    const record = lookup.value;
    if (!record) return Result.err(agentNotFound(agentId));
    const scoped = this.agentWorkspaceResult(record, scope, "get");
    if (scoped.isErr()) return scoped;
    return Result.ok(record);
  }

  list(scope: LocalAgentWorkspaceScope): BetterResult<LocalAgentRecord[], AgentListError> {
    return this.authorizeWorkspace(scope.workspaceRoot, "list").andThen((workspaceRoot) => (
      this.store.listResult({
        workspaceId: scope.workspaceId,
        workspaceRoot,
      })
    ));
  }

  listSummaries(scope: LocalAgentWorkspaceScope, limit: number): BetterResult<LocalAgentSummary[], AgentListError> {
    return this.authorizeWorkspace(scope.workspaceRoot, "list").andThen(workspaceRoot =>
      this.store.listSummaries({ workspaceId: scope.workspaceId, workspaceRoot }, limit));
  }

  async wait(
    agentIds: readonly string[],
    scope: LocalAgentWorkspaceScope,
    timeoutMs?: number,
    signal?: AbortSignal,
    omitResponse = false,
  ): Promise<BetterResult<LocalAgentWaitResult[], AgentWaitError>> {
    const captures: Array<{ agent: LocalAgentRecord; turn?: LocalAgentTurnState }> = [];
    for (const agentId of unique(agentIds)) {
      const agent = this.get(agentId, scope, omitResponse);
      if (agent.isErr()) return agent;
      const turn = this.store.getLatestTurnResult(agentId, true);
      if (turn.isErr()) return turn;
      captures.push({ agent: agent.value, turn: turn.value });
    }

    const pending: AbortSignal[] = [];
    for (const capture of captures) {
      const queued = capture.agent.status === "queued";
      if (!queued && capture.turn?.status !== "running") continue;
      const active = this.activeTurns.get(capture.agent.id);
      if (!active || (!queued && active.turnId !== capture.turn?.id)) {
        return Result.err(new AgentStoreError(
          "wait",
          new Error(`Turn ${capture.turn?.id ?? "queued"} is not active.`),
          `Running turn state is unavailable for subagent ${capture.agent.id}.`,
        ));
      }
      pending.push(active.settled);
    }

    const timedOut = pending.length > 0
      ? await waitForTurns(pending, timeoutMs, signal)
      : false;
    const results: LocalAgentWaitResult[] = [];
    for (const capture of captures) {
      if (capture.agent.status === "queued") {
        if (timedOut) {
          results.push({ id: capture.agent.id, status: "running", wait: "timeout" });
          continue;
        }
        const currentAgent = this.store.getById(capture.agent.id, omitResponse);
        const promotedTurn = this.store.getLatestTurn(capture.agent.id, omitResponse);
        results.push(promotedTurn
          ? waitResultFromTurn(promotedTurn, false)
          : waitResultFromAgent(currentAgent ?? capture.agent, false));
        continue;
      }
      if (!capture.turn) {
        results.push(waitResultFromAgent(capture.agent, timedOut));
        continue;
      }
      if (omitResponse && pending.length === 0) {
        results.push(waitResultFromTurn(capture.turn, false));
        continue;
      }
      const turn = this.store.getTurnByIdResult(capture.turn.id, omitResponse);
      if (turn.isErr()) return turn;
      results.push(turn.value
        ? waitResultFromTurn(turn.value, timedOut)
        : waitResultFromAgent(capture.agent, timedOut));
    }
    return Result.ok(results);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.accepting = false;
    for (const controller of this.queuedTurns.values()) controller.abort();
    const turns = Array.from(this.activeTurns.values(), (turn) => turn.completion);
    this.closePromise = (async () => {
      // Closing pooled runtimes is what interrupts provider turns. Waiting for
      // those turns first can strand a provider process indefinitely.
      await this.isolatedProvider?.stopAll();
      await this.pool.close();
      const turnResults = await Promise.allSettled(turns);
      for (const result of turnResults) {
        if (result.status === "rejected") {
          this.log("warn", "local_agent_close_failed", { error: errorMessage(result.reason) });
        }
      }
      this.execution.close();
      this.ledger.close();
      this.store.close();
    })();
    return this.closePromise;
  }

  get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  get runtimeCount(): number {
    return this.pool.size;
  }

  async evictIdle(now?: number): Promise<void> {
    await this.pool.evictIdle(now);
  }

  cancelQueued(agentId: string, scope: LocalAgentWorkspaceScope): BetterResult<LocalAgentRecord, AgentLookupError | AgentConflictError> {
    const found = this.get(agentId, scope);
    if (found.isErr()) return found;
    const controller = this.queuedTurns.get(agentId);
    if (!controller) return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
      operation: "cancel_queued", retryable: false, message: "Only a queued, not-yet-started turn may be cancelled here." }));
    const active = this.activeTurns.get(agentId);
    if (!active) return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
      operation: "cancel_queued", retryable: true, message: "Queued turn ownership is unavailable." }));
    const managedTicketId = this.managedQueuedTickets.get(agentId);
    if (this.isolatedProvider && managedTicketId) {
      try {
        // Exact waiting ticket deletion and Agent status change are atomic.
        // If promotion committed first, the ticket is gone and cancellation
        // MUST NOT write to the already-created Provider Turn.
        const stopped = this.execution.withManagedState((sqlite) => {
          const ticket = sqlite.prepare(`select id from execution_waiters
            where id=? and agent_id=? and owner_id=? and owner_generation is not null`)
            .get(managedTicketId, agentId, this.execution.managedOwnerId);
          const current = this.store.getById(agentId, true);
          if (!ticket || current?.status !== "queued" || active.turnId !== 0) {
            throw new Error("MANAGED_TICKET_ALREADY_PROMOTED_OR_CHANGED");
          }
          const removed = sqlite.prepare(`delete from execution_waiters
            where id=? and agent_id=? and owner_id=?`)
            .run(managedTicketId, agentId, this.execution.managedOwnerId);
          if (removed.changes !== 1) throw new Error("MANAGED_TICKET_CANCEL_RACE");
          const result = this.store.updateResult(agentId, {
            status: "stopped",
            error: "Queued task cancelled before provider invocation.",
            errorCode: "PROVIDER_CANCELLED", errorRetryable: false,
          });
          if (result.isErr()) throw result.error;
          return result.value;
        });
        controller.abort();
        this.managedQueuedTickets.delete(agentId);
        return Result.ok(stopped);
      } catch {
        return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT",
          agentId, operation: "cancel_queued", retryable: true,
          message: "Managed queue ticket changed or was already promoted; use the active Turn controls instead." }));
      }
    }
    if (this.isolatedProvider && active.turnId === 0) {
      return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT",
        agentId, operation: "cancel_queued", retryable: true,
        message: "Managed waiting ticket ownership cannot be verified." }));
    }
    controller.abort();
    return this.store.finishTurnResult(agentId, active.turnId, { status: "stopped",
      error: "Queued task cancelled before provider invocation.", errorCode: "PROVIDER_CANCELLED", errorRetryable: false });
  }

  async control(input: LocalAgentControlInput): Promise<BetterResult<LocalAgentControlReceipt, AgentContinueError>> {
    const found = this.get(input.agentId, input.scope, true);
    if (found.isErr()) return found;
    const record = found.value;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.requestKey)) return Result.err(new AgentTargetError({
      code: "TARGET_RESOLUTION_FAILED", target: record.profileName, retryable: false, message: "Invalid control request key.",
    }));
    try { this.ledger.requireScope(input.workRunId, record.workspaceRoot, input.scope.workspaceId); }
    catch (cause) { return Result.err(new AgentScopeError({ code: "WORKSPACE_MISMATCH", agentId: record.id,
      workspaceId: input.scope.workspaceId, operation: "control", retryable: false, cause,
      message: "Control request belongs to a different work run or workspace." })); }
    const requestHash = createHash("sha256").update(JSON.stringify([input.action, input.workRunId,
      input.expectedTurnId, input.prompt])).digest("hex");
    let replay: unknown;
    try { replay = this.store.reserveControlRequest(record.id, input.requestKey, requestHash, input.action); }
    catch (error) { return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("control_identity", error)); }
    if (replay) return Result.ok(replay as LocalAgentControlReceipt);

    if (input.action === "returnControl") {
      if (record.controlState !== "desktop_owned" || this.activeTurns.has(record.id) || !record.providerSessionId) {
        return this.failControl(input, record, "Desktop ownership cannot be returned while provider identity or active-turn state is unconfirmed.");
      }
      const updated = this.store.setControlState(record.id, "terminal", null, "control_returned", true);
      const receipt = controlReceipt(updated, input.action);
      this.store.completeControlRequest(record.id, input.requestKey, receipt);
      return Result.ok(receipt);
    }

    const active = this.activeTurns.get(record.id);
    const control = active?.control;
    if (!active || active.workRunId !== input.workRunId || !control || !control.isAlive()
      || control.providerThreadId !== record.providerSessionId || control.providerTurnId !== input.expectedTurnId
      || record.controlState === "desktop_owned" || record.controlState === "reconcile_required") {
      return this.failControl(input, record, "The requested provider turn is not the exact active DevSpace-owned turn. Refresh before controlling it.");
    }
    if (input.action === "steer" && !input.prompt?.trim()) {
      return this.failControl(input, record, "Steering requires a non-empty new direction.");
    }
    try {
      if (input.action === "steer") {
        const accepted = await control.steer(input.prompt!);
        if (accepted.turnId !== control.providerTurnId) throw new Error("Provider returned a different turn identity.");
        const updated = this.store.setControlState(record.id, "devspace_active", control.providerTurnId, "steer_accepted", true);
        const receipt = controlReceipt(updated, input.action, control.providerTurnId);
        this.store.completeControlRequest(record.id, input.requestKey, receipt);
        return Result.ok(receipt);
      }
      this.store.setControlState(record.id, input.action === "takeover" ? "desktop_pending" : "interrupting",
        control.providerTurnId, input.action === "takeover" ? "takeover_requested" : "interrupt_requested", true);
      await control.interrupt();
      const timedOut = await waitForTurns([active.settled], 30_000, undefined);
      if (timedOut) throw new Error("Provider acknowledged interruption but did not confirm turn completion in time.");
      const current = this.store.getById(record.id, true);
      if (!current) throw new Error("Agent disappeared after interruption.");
      if (this.posixAgentRecovery && current.controlState === "reconcile_required") {
        throw new Error("The Agent process termination remains unverified.");
      }
      const updated = this.store.setControlState(record.id, input.action === "takeover" ? "desktop_owned" : "terminal",
        null, input.action === "takeover" ? "desktop_ownership_granted" : "interrupt_completed", true);
      const receipt = controlReceipt(updated, input.action, control.providerTurnId);
      this.store.completeControlRequest(record.id, input.requestKey, receipt);
      return Result.ok(receipt);
    } catch (error) {
      void error;
      const current = this.store.setControlState(record.id, "reconcile_required", control.providerTurnId, "control_result_unknown", true);
      const receipt = { ...controlReceipt(current, input.action, control.providerTurnId), accepted: false, message: "Control result is unconfirmed; do not replay it automatically." };
      this.store.completeControlRequest(record.id, input.requestKey, receipt, "reconcile_required");
      return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id, operation: "control_reconciliation",
        retryable: false, message: "Control result is unconfirmed. Reconcile the exact provider turn before further writes." }));
    }
  }

  private failControl(input: LocalAgentControlInput, record: LocalAgentRecord, message: string): BetterResult<never, AgentConflictError> {
    this.store.completeControlRequest(record.id, input.requestKey, { accepted: false, action: input.action, message }, "rejected");
    return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id,
      operation: "control", retryable: false, message }));
  }

  private begin(
    record: LocalAgentRecord,
    prompt: string,
    overrides: RunOverrides,
    workspaceId?: string,
    defaults?: { model?: string; effort?: string },
  ): BetterResult<LocalAgentRecord, AgentConflictError | AgentStoreError | AgentTargetError> {
    if (record.controlState === "desktop_owned" || record.controlState === "reconcile_required") {
      return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id, operation: "control_owner",
        retryable: false, message: record.controlState === "desktop_owned"
          ? "Codex Desktop owns this thread. Return control from the local project console before continuing."
          : "Thread control requires reconciliation before another provider request." }));
    }
    if (this.activeTurns.has(record.id)) {
      return Result.err(new AgentConflictError({
        code: "AGENT_CONFLICT",
        agentId: record.id,
        operation: "continue",
        retryable: true,
        message: `Agent ${record.id} already has a running turn.`,
      }));
    }

    const providerConfig = this.subagents.providers.find((provider) => provider.id === record.provider);
    const writeMode = this.writeModeResult(record.provider, record.profileName, overrides.writeMode, "run");
    if (writeMode.isErr()) return writeMode;
    const effectiveMode = writeMode.value;
    const readOnlyDefaults = effectiveMode === "read_only" ? providerConfig?.readOnlyDefaults : undefined;
    const resolvedModel = overrides.model ?? readOnlyDefaults?.model ?? defaults?.model;
    const model = resolvedModel ?? record.model;
    const resolvedEffort = overrides.effort ?? readOnlyDefaults?.effort ?? defaults?.effort;
    const requestedEffort = resolvedEffort ?? record.effort;
    let effort: string | undefined;
    try { effort = limitedReasoningEffort(providerConfig, model, requestedEffort); }
    catch (error) { return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
      retryable: false, message: error instanceof Error ? error.message : "Reasoning policy rejected the request." })); }
    this.log("info", "agent_reasoning_resolved", { agentId: record.id, provider: record.provider, model,
      requestedEffort, effectiveEffort: effort, capped: effort !== requestedEffort,
      source: overrides.effort !== undefined ? "caller" : readOnlyDefaults?.effort !== undefined ? "read_only_default" : "target_or_session_default" });
    overrides = { ...overrides, model: resolvedModel, effort: effort === requestedEffort ? resolvedEffort : effort,
      writeMode: effectiveMode };
    // The managed path resolves resources BEFORE touching WorkLedger. Its
    // claim, work execution and managed execution commit together.
    const analysisOnly = effectiveMode === "read_only" && this.drivers.get(record.provider as LocalAgentProvider)?.readOnlyConcurrency === true;
    const requirement = { workspaceRoot: record.workspaceRoot, kind: "agent" as const, agentId: record.id,
      threadKey: record.providerSessionId ? `${record.provider}:${record.providerSessionId}` : undefined,
      access: analysisOnly ? "read" as const : "write" as const,
      resources: [...new Set([...(analysisOnly ? [] : this.subagents.sharedResources ?? []), ...overrides.resources ?? []])],
      // Opt-in managed Agent mode targets four independent Jobs by default.
      // A user's explicit lower limit still wins; legacy mode stays at two.
      maxConcurrentAgents: this.subagents.maxConcurrentAgents ?? (this.isolatedProvider ? 4 : 2),
      maxConcurrentReaders: this.subagents.maxConcurrentReaders ?? 2 };
    const settlement: TurnSettlement = { claim: "ordinary" };
    let claim: ExecutionClaim | undefined;
    let ticket: ExecutionTicket | undefined;
    let executionId: string | undefined;
    let workRunId = "";
    let managedAdmission: AtomicProviderAdmission | undefined;
    let managedTicket: ReturnType<ManagedProviderDispatcher["enqueue"]> | undefined;
    const turnInput = { prompt, model: overrides.model ?? record.model, effort: overrides.effort ?? record.effort };
    let begun: ReturnType<LocalAgentStore["beginTurnResult"]> | undefined;
    const beginManagedTurn = () => {
      begun = this.store.beginTurnResult(record.id, turnInput);
      if (begun.isErr()) throw begun.error;
    };
    const waitMs = this.subagents.queueWaitMs ?? 300_000;
    const boot = this.posixAgentRecovery ? nativePosixBootIdentity() : undefined;
    const acquireWithProof = (acquire: () => ExecutionClaim | undefined) => {
      if (!boot) return acquire();
      return this.execution.withManagedState(sqlite => {
        const acquired = acquire();
        if (acquired) {
          sqlite.prepare(`insert into alink_posix_agent_claims (claim_id,agent_execution_id,machine_id,boot_id)
            values(?,?,?,?)`).run(acquired.id, executionId, boot.machine, boot.boot);
        }
        return acquired;
      });
    };
    try {
      if (this.posixAgentRecovery && !boot) throw new Error("macOS Agent admission requires a native boot identity.");
      if (this.isolatedProvider) {
        const managedInput = {
          requirement, agentId: record.id, provider: record.provider,
          workspaceId: workspaceId ?? record.workspaceId ?? "agent-workspace",
          workRunId: overrides.workRunId, workItemId: record.workItemId,
          requestKey: overrides.requestKey,
          model: overrides.model ?? defaults?.model, effort: overrides.effort ?? defaults?.effort,
          prompt, providerSessionId: record.providerSessionId,
        };
        try {
          managedAdmission = this.isolatedProvider.admit(managedInput, beginManagedTurn);
        } catch (error) {
          if (!(error instanceof ExecutionConflictError) || waitMs === 0) throw error;
          // Both the ticket and local Agent.status=queued MUST commit on
          // the borrowed connection. A crash between these writes must
          // never create an unowned queue intent or an untracked Agent.
          managedTicket = this.isolatedProvider.withTurnTransaction(() => {
            const created = this.isolatedProvider!.enqueue(managedInput, waitMs);
            const updated = this.store.updateResult(record.id, { status: "queued" }, true);
            if (updated.isErr()) throw updated.error;
            return created;
          });
        }
        if (managedAdmission) {
          claim = managedAdmission.claim;
          executionId = managedAdmission.agentExecutionId;
          workRunId = managedAdmission.workRunId;
          settlement.claim = "guarded";
        }
      } else {
        workRunId = this.ledger.agentWorkRun({ agentId: record.id, root: record.workspaceRoot, workspaceId,
          workRunId: overrides.workRunId, workItemId: record.workItemId }).id;
        executionId = this.ledger.beginExecution({ runId: workRunId, agentId: record.id, provider: record.provider,
          model: overrides.model ?? defaults?.model, effort: overrides.effort ?? defaults?.effort });
        try { claim = acquireWithProof(() => this.execution.acquire(requirement)); }
        catch (error) {
          if (!(error instanceof ExecutionConflictError) || waitMs === 0) throw error;
          ticket = this.execution.enqueue(requirement, waitMs);
        }
      }
    } catch (error) {
      this.store.updateResult(record.id, { status: "error", errorCode: "AGENT_CONFLICT", errorRetryable: true,
        error: "Local admission failed before provider invocation; previous successful results remain recoverable." });
      if (executionId) {
        this.ledger.providerNotRequested(executionId);
        this.ledger.endExecution(executionId, "failed");
      }
      if (error instanceof ExecutionConflictError) return Result.err(new AgentConflictError({
        code: "AGENT_CONFLICT", agentId: error.agentId, operation: "admission", retryable: true, message: error.message,
      }));
      return Result.err(new AgentStoreError("admission", error,
        "Unable to establish an execution claim; provider was not invoked."));
    }

    const abandon = (reason: string) => {
      if (managedAdmission && this.isolatedProvider) {
        this.isolatedProvider.abandonUndispatched(managedAdmission, reason);
      } else if (!managedTicket) {
        claim?.release(); ticket?.cancel(); this.ledger.endExecution(executionId!, "failed");
      }
    };
    if (!managedTicket) begun ??= this.store.beginTurnResult(record.id, turnInput);
    if (begun?.isErr()) {
      abandon("agent_store_begin_turn_failed");
      return begun;
    }
    const admittedTurn = begun?.isOk() ? begun.value : undefined;
    const updated = managedTicket
      ? this.store.getByIdResult(record.id).map((value) => {
        if (!value || value.status !== "queued") throw new Error("MANAGED_FIFO_ATOMIC_QUEUE_STATE_LOST");
        return value;
      })
      : ticket
      ? this.store.updateResult(record.id, { status: "queued" })
      : Result.ok(admittedTurn!.agent);
    if (updated.isErr()) {
      if (admittedTurn) this.store.finishTurnResult(record.id, admittedTurn.turn.id, { status: "failed",
        error: updated.error.message, errorCode: updated.error.code, errorRetryable: updated.error.retryable });
      managedTicket?.cancel();
      abandon("agent_store_update_failed");
      return updated;
    }
    const controller = new AbortController();
    let providerTurnEntered = false;
    const acceptedTurnId = () => {
      if (!begun || begun.isErr()) throw new Error("MANAGED_TICKET_TURN_NOT_COMMITTED");
      return begun.value.turn.id;
    };
    if (ticket || managedTicket) this.queuedTurns.set(record.id, controller);
    if (managedTicket) this.managedQueuedTickets.set(record.id, managedTicket.id);
    // Defer invocation until after the tracking entry is visible. This keeps
    // cleanup correct even if runTurn later gains a synchronous completion path.
    const turn = Promise.resolve().then(async () => {
      try {
        while (!claim && (ticket || managedTicket)) {
          if (controller.signal.aborted || !this.accepting) throw new Error("Queue cancelled before provider invocation.");
          if (managedTicket && this.isolatedProvider) {
            managedAdmission = managedTicket.tryAdmit(beginManagedTurn);
            if (managedAdmission) {
              this.managedQueuedTickets.delete(record.id);
              claim = managedAdmission.claim;
              executionId = managedAdmission.agentExecutionId;
              workRunId = managedAdmission.workRunId;
              settlement.claim = "guarded";
              const active = this.activeTurns.get(record.id);
              if (active) {
                active.turnId = acceptedTurnId();
                active.workRunId = workRunId;
              }
            }
          } else if (ticket) {
            const pending = ticket;
            claim = acquireWithProof(() => pending.tryAcquire());
          }
          if (!claim) await delay(100, undefined, { signal: controller.signal });
        }
        this.queuedTurns.delete(record.id);
        this.managedQueuedTickets.delete(record.id);
        if (controller.signal.aborted || !this.accepting) throw new Error("Queue cancelled before provider invocation.");
        const running = this.store.updateResult(record.id, { status: "running" }, true);
        if (running.isErr()) throw running.error;
        const turnId = acceptedTurnId();
        if (!claim || !executionId || !workRunId || (this.isolatedProvider && !managedAdmission)) {
          throw new Error("Agent dispatch requires an admitted claim and work execution.");
        }
        const authorized = this.authorizeWorkspace(running.value.workspaceRoot, "run");
        if (authorized.isErr()) {
          this.persistRunError(running.value, turnId, authorized.error, Date.now());
          if (managedAdmission && this.isolatedProvider) {
            // Still before the Windows worker or POSIX dispatch proof. Use
            // the existing atomic never-dispatched release, not a force-kill.
            this.isolatedProvider.abandonUndispatched(managedAdmission, "directory_policy_denied_before_dispatch");
            settlement.claim = "released";
          }
          return;
        }
        if (boot) {
          const armed = this.execution.sharedDatabaseHandle.sqlite.prepare(`update alink_posix_agent_claims set turn_id=?
            where claim_id=? and agent_execution_id=? and turn_id is null`)
            .run(turnId, claim.id, executionId);
          if (armed.changes !== 1) throw new Error("POSIX_AGENT_DISPATCH_IDENTITY_CHANGED");
        }
        providerTurnEntered = true;
        await this.runTurn(running.value, authorized.value, turnId, prompt, overrides, workspaceId,
          analysisOnly, { claim, executionId, workRunId, settlement, managedExecutionId: managedAdmission?.executionId });
      } catch (error) {
        const existing = this.store.getById(record.id, true);
        if (managedTicket && !managedAdmission && existing?.status === "queued") {
          this.store.updateResult(record.id, {
            status: controller.signal.aborted || !this.accepting ? "stopped" : "error",
            error: controller.signal.aborted || !this.accepting
              ? "Queued task cancelled before Provider dispatch."
              : error instanceof Error ? error.message : "Managed FIFO admission failed.",
            errorCode: controller.signal.aborted || !this.accepting ? "PROVIDER_CANCELLED" : "AGENT_CONFLICT",
            errorRetryable: false,
          });
        }
        if (!providerTurnEntered && managedTicket && managedAdmission && settlement.claim === "guarded") {
          // After ticket promotion, a failure before runTurn means no Worker
          // was invoked. Release only via durable never-dispatched evidence.
          const state = this.execution.sharedDatabaseHandle.sqlite.prepare(
            "select phase,runner_pid,armed_evidence from managed_executions where id=?",
          ).get(managedAdmission.executionId) as
            { phase: string; runner_pid: number | null; armed_evidence: string | null } | undefined;
          if (state?.phase === "starting" && state.runner_pid === null && !state.armed_evidence) {
            this.isolatedProvider!.abandonUndispatched(managedAdmission,
              "managed_ticket_promoted_but_worker_not_dispatched");
            settlement.claim = "released";
          }
        }
        // runTurn already persisted its own error; don't relabel it a queue failure.
        const activeTurn = begun?.isOk() ? this.store.getTurnById(begun.value.turn.id, true) : undefined;
        if (existing && activeTurn?.status === "running") this.store.finishTurnResult(record.id, activeTurn.id, {
          status: controller.signal.aborted ? "stopped" : "failed",
          error: controller.signal.aborted ? "Queued turn cancelled before provider invocation." : "Execution could not leave the local queue; inspect its claim.",
          errorCode: controller.signal.aborted ? "PROVIDER_CANCELLED" : "AGENT_CONFLICT", errorRetryable: true,
        });
        if (!ticket && !managedTicket) throw error;
      }
    }).finally(() => {
      const posixClaim = boot && providerTurnEntered ? claim : undefined;
      if (posixClaim) settlement.claim = "guarded";
      try {
        if (executionId && settlement.claim !== "released") {
          const terminal = this.store.getById(record.id, true)?.status;
          const outcome = terminal === "idle" ? "completed" : terminal === "stopped" ? "cancelled" : "failed";
          let quarantine = settlement.claim === "guarded";
          if (posixClaim) {
            const receipt = this.ledger.execution(executionId);
            const dispatched = receipt.requested || receipt.boundary_reason === "provider_dispatch_unconfirmed";
            quarantine = terminal !== "idle" && !!dispatched && !receipt.provider_finished;
            if (quarantine) this.store.setControlState(record.id, "reconcile_required", null, "posix_agent_termination_unverified", true);
          }
          this.ledger.endExecution(executionId, quarantine ? "reconciliation_required" : outcome);
          if (!quarantine) settlement.claim = "ordinary";
          else if (posixClaim) this.log("warn", "posix_agent_claim_quarantined", { claimId: posixClaim.id, executionId });
        }
      } finally {
        this.queuedTurns.delete(record.id);
        this.managedQueuedTickets.delete(record.id);
        const current = this.store.getById(record.id, true);
        if (current && ["devspace_active", "interrupting", "desktop_pending"].includes(current.controlState)) {
          this.store.setControlState(record.id, "terminal", null, "turn_finished", true);
        }
        ticket?.cancel();
        managedTicket?.cancel();
        if (settlement.claim === "ordinary") claim?.release();
        this.activeTurns.delete(record.id);
      }
    });
    const settled = new AbortController();
    this.activeTurns.set(record.id, { turnId: admittedTurn?.turn.id ?? 0, completion: turn, settled: settled.signal, workRunId });
    const notifySettled = () => settled.abort();
    void turn.then(notifySettled, notifySettled);
    return Result.ok(updated.value);
  }

  private async runTurn(
    record: LocalAgentRecord,
    workspaceRoot: string,
    turnId: number,
    prompt: string,
    overrides: RunOverrides,
    workspaceId: string | undefined,
    analysisOnly: boolean,
    { claim, executionId, workRunId, managedExecutionId, settlement }: {
      claim: ExecutionClaim; executionId: string; workRunId: string; managedExecutionId?: string; settlement: TurnSettlement;
    },
  ): Promise<void> {
    const startedAt = Date.now();
    this.log("info", "agent_run_started", {
      provider: record.provider,
      agentId: record.id,
      providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
    });
    try {
      this.ledger.assertAgentUsable(record.id);
      try { verifyHostContext(workspaceRoot, overrides.context); }
      catch (error) {
        this.persistRunError(record, turnId, new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
          retryable: false, message: error instanceof Error ? error.message : "Host context is no longer valid." }), startedAt);
        return;
      }
      const authorizedRecord = workspaceRoot === record.workspaceRoot
        ? record
        : { ...record, workspaceRoot };
      const profiles = await this.loadProfilesResult(workspaceRoot, record.profileName);
      if (profiles.isErr()) {
        this.persistRunError(record, turnId, profiles.error, startedAt);
        return;
      }
      const profile = this.profileForRecordResult(record, profiles.value);
      if (profile.isErr()) {
        this.persistRunError(record, turnId, profile.error, startedAt);
        return;
      }
      const input = this.buildRunInputResult(authorizedRecord, profile.value, prompt, overrides);
      if (input.isErr()) {
        this.persistRunError(record, turnId, input.error, startedAt);
        return;
      }
      const driver = this.driverResult(record.provider, "run", record.id);
      if (driver.isErr()) {
        this.persistRunError(record, turnId, driver.error, startedAt);
        return;
      }
      input.value.analysisOnly = analysisOnly;
      this.ledger.requestedConfiguration(executionId, input.value.model, input.value.effort);
      input.value.sessionLabel = this.ledger.sessionTitle(workRunId, record.id);
      const context: LocalAgentRuntimeContext = {
        agentId: record.id,
        provider: driver.value.provider,
        workspaceRoot,
        providerSessionId: record.providerSessionId,
        writeMode: input.value.writeMode,
        model: input.value.model,
        effort: input.value.effort,
        agentDir: this.agentDir,
      };
      const callbacks: LocalAgentRunCallbacks = {
        onNotRequested: () => this.ledger.providerNotRequested(executionId),
        onActivity: (activity) => {
          const saved = this.store.recordActivityResult(record.id, activity);
          if (saved.isErr()) this.log("warn", "agent_progress_persistence_failed", { agentId: record.id, errorCode: saved.error.code });
        },
        onThreadInfo: (observation) => { this.ledger.attachThread(executionId, observation); },
        onNameResult: (success) => this.ledger.nameResult(executionId, success),
        onRequest: () => this.ledger.requestStarted(executionId),
        onTurnStarted: (turnId) => this.ledger.turnStarted(executionId, turnId),
        onControlReady: (control) => {
          const active = this.activeTurns.get(record.id);
          if (!active || active.turnId !== turnId || active.workRunId !== workRunId) {
            throw new Error("Active turn ownership changed before provider control became ready.");
          }
          active.control = control;
          this.store.setControlState(record.id, "devspace_active", control.providerTurnId, "turn_control_ready", true);
        },
        onProviderFinished: () => this.ledger.providerFinished(executionId),
        onUsage: (usage) => {
          const saved = this.store.recordUsageResult(record.id, usage);
          if (saved.isErr()) this.log("warn", "agent_usage_persistence_failed", { agentId: record.id, errorCode: saved.error.code });
          this.ledger.usage(executionId, usage);
        },
        onSessionId: (providerSessionId) => {
          claim.bindThread(`${record.provider}:${providerSessionId}`);
          const current = this.store.getByIdResult(record.id, true);
          if (current.isErr()) throw current.error;
          const providerSessionWriteMode = record.provider === "claude" ? input.value.writeMode : undefined;
          if (!current.value || (current.value.providerSessionId === providerSessionId &&
            current.value.providerSessionWriteMode === providerSessionWriteMode)) return;
          const updated = this.store.updateResult(record.id, {
            providerSessionId,
            providerSessionWriteMode,
          }, true);
          if (updated.isErr()) throw updated.error;
        },
        onHistoryHandoff: (handoff) => {
          claim.bindThread(`${record.provider}:${handoff.threadId}`);
          const updated = this.store.updateResult(record.id, {
            providerSessionId: handoff.threadId,
            recoveryType: handoff.type,
            parentProviderSessionId: handoff.parentThreadId,
          }, true);
          if (updated.isErr()) throw updated.error;
        },
      };
      // An older/uninstrumented Codex adapter must never turn unknown paid work into zero.
      if (record.provider === "codex" || this.posixAgentRecovery) this.ledger.providerDispatchStarted(executionId);
      if (record.provider === "codex" && !driver.value.reportsWorkLifecycle) this.ledger.requestStarted(executionId);
      let managed: ProviderManagedCompletion | undefined;
      const result = this.isolatedProvider
        ? await (async () => {
          const isolated = await this.isolatedProvider!.run({
            claim,
            managedExecutionId: managedExecutionId!,
            agentExecutionId: executionId,
            workRunId,
            workspaceId: workspaceId ?? record.workspaceId ?? "agent-workspace",
            context, input: input.value, callbacks,
            subagents: this.subagents,
          });
          managed = isolated;
          if (!isolated.completion.ok || !isolated.completion.result) {
            return Result.err(isolatedProviderError(context, isolated.completion.ok ? undefined : isolated.completion.error));
          }
          return Result.ok(isolated.completion.result);
        })()
        : await this.pool.run(driver.value, context, input.value, callbacks);
      const settle = (status: "completed" | "failed" | "cancelled", persist: () => LocalAgentRecord) => {
        if (!managed || !this.isolatedProvider) return this.execution.withManagedState(persist);
        const updated = this.isolatedProvider.finalize(managed, status, persist);
        settlement.claim = "released";
        return updated;
      };
      if (result.isErr()) {
        if (managed) {
          const failure = failedTurn(result.error);
          settle(failure.status === "stopped" ? "cancelled" : "failed", () => {
            const persisted = this.store.finishTurnResult(record.id, turnId, failure);
            if (persisted.isErr()) throw persisted.error;
            return persisted.value;
          });
        } else {
          this.persistRunError(record, turnId, result.error, startedAt);
        }
        return;
      }
      const runResult = result.value;
      if (analysisOnly) {
        try { verifyHostContext(workspaceRoot, overrides.context); }
        catch {
          this.persistRunError(record, turnId, new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
            retryable: false, message: "Input changed during analysis; this conclusion is not a verified result for the current source. Refresh the host context." }), startedAt);
          return;
        }
      }
      const current = this.store.getByIdResult(record.id, true);
      if (current.isErr()) throw current.error;
      if (!current.value) return;
      const updatedRecord = settle("completed", () => {
        this.ledger.saveResponse(executionId, runResult.finalResponse);
        const saved = this.store.finishTurnResult(record.id, turnId, {
          providerSessionId: runResult.providerSessionId ?? undefined,
          contextSignature: createHash("sha256").update(JSON.stringify([record.provider, input.value.model, input.value.effort,
            input.value.writeMode, profile.value?.body ?? "", "host-first-v1"])).digest("hex"),
          status: "completed",
          response: runResult.finalResponse,
        });
        if (saved.isErr()) throw saved.error;
        return saved.value;
      });
      this.log("info", "agent_run_completed", {
        provider: updatedRecord.provider,
        agentId: updatedRecord.id,
        providerSessionIdPrefix: updatedRecord.providerSessionId?.slice(0, 8),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } catch (error) {
      if (this.isolatedProvider && managedExecutionId &&
          settlement.claim === "guarded") {
        // A Job may already have run; after any uncertain finalization, mark
        // the owning session fenced. A separate recovery process must verify
        // the exact execution before a subsequent write is admitted.
        try {
          this.store.setControlState(record.id, "reconcile_required", null,
            "managed_turn_finalization_unverified", true);
        } catch (stateError) {
          this.log("error", "managed_turn_fencing_failed", {
            agentId: record.id, errorType: stateError instanceof Error ? stateError.name : typeof stateError,
          });
        }
      }
      if (isLocalAgentError(error)) {
        this.persistRunError(record, turnId, error, startedAt);
        return;
      }
      const persisted = this.store.finishTurnResult(record.id, turnId, {
        status: "failed",
        error: "Unexpected internal subagent failure.",
        errorCode: "AGENT_INTERNAL_ERROR",
        errorRetryable: false,
      });
      this.log("error", "agent_run_failed", {
        provider: record.provider,
        agentId: record.id,
        providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
        durationMs: Math.max(0, Date.now() - startedAt),
        error: "Unexpected internal subagent failure.",
        errorType: error instanceof Error ? error.name : typeof error,
        persistenceFailed: persisted.isErr(),
      });
      throw error;
    }
  }

  private persistRunError(
    record: LocalAgentRecord,
    turnId: number,
    error: LocalAgentError,
    startedAt: number,
  ): void {
    const failure = failedTurn(error);
    const cancelled = failure.status === "stopped";
    const persisted = this.store.finishTurnResult(record.id, turnId, failure);
    this.log(cancelled ? "info" : "error", cancelled ? "agent_run_cancelled" : "agent_run_failed", {
      provider: record.provider,
      agentId: record.id,
      providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
      durationMs: Math.max(0, Date.now() - startedAt),
      errorCode: error.code,
      error: error.message,
      causeType: safeCauseType("cause" in error ? error.cause : undefined),
      persistenceFailed: persisted.isErr(),
    });
  }

  private buildRunInputResult(
    record: LocalAgentRecord,
    profile: LocalAgentProfile | undefined,
    prompt: string,
    overrides: RunOverrides,
  ): BetterResult<LocalAgentRunInput, AgentTargetError> {
    const isRawProvider = record.profileName === record.provider;
    if (!profile && !isRawProvider) {
      return Result.err(new AgentTargetError({
        code: "UNKNOWN_TARGET",
        target: record.profileName,
        provider: isLocalAgentProvider(record.provider) ? record.provider : undefined,
        retryable: false,
        message: `Subagent profile not found: ${record.profileName}.`,
      }));
    }
    const writeMode = this.writeModeResult(record.provider, record.profileName, overrides.writeMode, "run");
    if (writeMode.isErr()) return writeMode;
    const body = profile?.body.trim();
    const stableSlot = this.drivers.get(record.provider as LocalAgentProvider)?.persistentProfileInstructions === true;
    const taskPrompt = contextPrompt(prompt, overrides.context);
    const fullPrompt = body && !stableSlot ? `${body}\n\nTask:\n${taskPrompt}` : taskPrompt;
    return Result.ok({
      prompt: fullPrompt,
      profileInstructions: stableSlot ? body : undefined,
      workspaceRoot: record.workspaceRoot,
      providerSessionId: record.providerSessionId,
      providerSessionWriteMode: record.providerSessionWriteMode,
      writeMode: writeMode.value,
      model: record.model ?? profile?.model,
      effort: record.effort ?? profile?.effort,
      modelOverrideRequested: overrides.model !== undefined,
      effortOverrideRequested: overrides.effort !== undefined,
      requestKey: overrides.requestKey,
      historyHandoff: this.subagents.providers.find((provider) => provider.id === record.provider)?.historyHandoff,
    });
  }

  private profileForRecordResult(
    record: LocalAgentRecord,
    profiles: readonly LocalAgentProfile[],
  ): BetterResult<LocalAgentProfile | undefined, AgentTargetError> {
    if (record.profileName === record.provider) return Result.ok(undefined);
    const profile = profiles.find((candidate) => candidate.name === record.profileName);
    if (!profile) {
      return Result.err(new AgentTargetError({
        code: "UNKNOWN_TARGET",
        target: record.profileName,
        provider: isLocalAgentProvider(record.provider) ? record.provider : undefined,
        retryable: false,
        message: `Subagent profile not found: ${record.profileName}.`,
      }));
    }
    if (profile.disabled) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_DISABLED",
        target: profile.name,
        provider: profile.provider,
        retryable: false,
        message: `Subagent profile is disabled: ${profile.name}.`,
      }));
    }
    return Result.ok(profile);
  }

  private driverResult(
    provider: string,
    operation: string,
    agentId?: string,
  ): BetterResult<LocalAgentDriver, AgentTargetError> {
    if (!isLocalAgentProvider(provider)) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_NOT_CONFIGURED",
        target: provider,
        operation,
        retryable: false,
        message: `No local agent driver is configured for provider: ${provider}.`,
      }));
    }
    const driver = this.drivers.get(provider);
    if (!driver) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_NOT_CONFIGURED",
        target: agentId ?? provider,
        provider,
        operation,
        retryable: false,
        message: `No local agent driver is configured for provider: ${provider}.`,
      }));
    }
    return Result.ok(driver);
  }

  private providerEnabledResult(
    provider: string,
    target: string,
    operation: string,
  ): BetterResult<void, AgentTargetError> {
    if (!isLocalAgentProvider(provider)) return Result.ok(undefined);
    if (isSubagentProviderEnabled(this.subagents, provider)) return Result.ok(undefined);
    return Result.err(new AgentTargetError({
      code: "PROVIDER_DISABLED",
      target,
      provider,
      operation,
      retryable: false,
      message: `Subagent provider is disabled: ${provider}.`,
    }));
  }

  /**
   * The configured provider writeMode (default "allowed") is a ceiling: a
   * caller may narrow it, never widen it. Every path that hands a writeMode to
   * a provider resolves it here so start, continue and run cannot diverge.
   */
  private writeModeResult(
    provider: string,
    target: string,
    requested: LocalAgentWriteMode | undefined,
    operation: string,
  ): BetterResult<LocalAgentWriteMode, AgentTargetError> {
    const ceiling = this.subagents.providers.find((entry) => entry.id === provider)?.writeMode ?? "allowed";
    if (requested === undefined) return Result.ok(ceiling);
    if (Object.hasOwn(WRITE_MODE_RANK, requested) && WRITE_MODE_RANK[requested] <= WRITE_MODE_RANK[ceiling]) {
      return Result.ok(requested);
    }
    return Result.err(new AgentTargetError({
      code: "TARGET_RESOLUTION_FAILED",
      target,
      provider: isLocalAgentProvider(provider) ? provider : undefined,
      operation,
      retryable: false,
      message: `Requested writeMode ${String(requested)} exceeds the configured ${provider} provider writeMode ${ceiling}.`,
    }));
  }

  private acceptingResult(
    operation: string,
    agentId?: string,
  ): BetterResult<void, AgentConflictError> {
    if (this.accepting) return Result.ok(undefined);
    return Result.err(new AgentConflictError({
      code: "AGENT_CONFLICT",
      agentId,
      operation,
      retryable: false,
      message: "Local agent manager is closed.",
    }));
  }

  private authorizeWorkspace(
    workspaceRoot: string,
    operation: string,
  ): BetterResult<string, AgentScopeError> {
    if (this.authorizeWorkspacePath) {
      try { return Result.ok(this.authorizeWorkspacePath(workspaceRoot, operation)); }
      catch (cause) {
        return Result.err(new AgentScopeError({
          code: "WORKSPACE_NOT_ALLOWED", operation, retryable: false, cause,
          message: "Workspace is not authorized by the applied Agent directory policy.",
        }));
      }
    }
    const normalized = resolve(workspaceRoot);
    // Allowed roots bound every caller, including CLI scopes without a workspaceId.
    if (!this.allowedRoots) return Result.ok(normalized);
    try {
      return Result.ok(assertAllowedPath(normalized, [...this.allowedRoots]));
    } catch (cause) {
      // CLI scopes arrive realpath-canonicalized; accept the canonical form of
      // an allowed root (e.g. macOS /tmp -> /private/tmp) without widening it.
      const canonicalRoots = this.allowedRoots.flatMap((root) => {
        try { return [realpathSync.native(resolve(expandHomePath(root)))]; } catch { return []; }
      });
      try { return Result.ok(assertAllowedPath(normalized, canonicalRoots)); } catch { /* report the original denial */ }
      return Result.err(new AgentScopeError({
        code: "WORKSPACE_NOT_ALLOWED",
        operation,
        retryable: false,
        cause,
        message: "Workspace root is outside configured allowed roots.",
      }));
    }
  }

  private agentWorkspaceResult(
    record: LocalAgentRecord,
    scope: LocalAgentWorkspaceScope,
    operation: string,
  ): BetterResult<void, AgentScopeError> {
    const workspaceRoot = this.authorizeWorkspace(scope.workspaceRoot, operation);
    if (workspaceRoot.isErr()) return workspaceRoot;
    const idMismatch = scope.workspaceId !== undefined && record.workspaceId !== scope.workspaceId;
    if (workspaceRoot.value !== record.workspaceRoot || idMismatch) {
      return Result.err(new AgentScopeError({
        code: "WORKSPACE_MISMATCH",
        agentId: record.id,
        workspaceId: scope.workspaceId,
        operation,
        retryable: false,
        message: `Subagent ${record.id} belongs to a different workspace.`,
      }));
    }
    return Result.ok(undefined);
  }

  private async loadProfilesResult(
    workspaceRoot: string,
    target: string,
  ): Promise<BetterResult<LocalAgentProfile[], AgentTargetError>> {
    try {
      return Result.ok(await this.loadProfiles(workspaceRoot));
    } catch (cause) {
      if (isProgrammerDefect(cause)) throw cause;
      return Result.err(new AgentTargetError({
        code: "TARGET_RESOLUTION_FAILED",
        target,
        retryable: false,
        cause,
        message: "Unable to load subagent profiles.",
      }));
    }
  }

  private log(
    level: "info" | "warn" | "error",
    event: string,
    fields: Record<string, unknown>,
  ): void {
    this.logger?.(level, event, fields);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeCauseType(cause: unknown): string | undefined {
  if (cause instanceof Error) return cause.name;
  if (cause && typeof cause === "object" && "error" in cause) {
    const nested = (cause as { error?: unknown }).error;
    if (nested instanceof Error) return nested.name;
  }
  return cause === undefined ? undefined : typeof cause;
}

function failedTurn(error: LocalAgentError): FinishLocalAgentTurnInput {
  return { status: error.code === "PROVIDER_CANCELLED" ? "stopped" : "failed", error: error.message,
    errorCode: error.code, errorRetryable: error.retryable };
}

function agentNotFound(agentId: string): AgentTargetError {
  return new AgentTargetError({
    code: "AGENT_NOT_FOUND",
    target: agentId,
    retryable: false,
    message: `Unknown subagent id: ${agentId}.`,
  });
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

async function waitForTurns(
  turns: readonly AbortSignal[],
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const deadline = new AbortController();
  const timeout = Symbol("agent wait timeout");
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(timeout), timeoutMs);
  const stopped = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    await Promise.all(turns.filter(turn => !turn.aborted).map(turn => once(turn, "abort", { signal: stopped })));
    return false;
  } catch (error) {
    if (!stopped.aborted) throw error;
    return stopped.reason === timeout;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function waitResultFromTurn(turn: LocalAgentTurnState, timedOut: boolean): LocalAgentWaitResult {
  switch (turn.status) {
    case "running":
      return { id: turn.agentId, status: "running", ...(timedOut ? { wait: "timeout" } : {}) };
    case "completed":
      return {
        id: turn.agentId,
        status: "completed",
        ...(turn.response === undefined ? {} : { response: turn.response }),
      };
    case "failed":
      return { id: turn.agentId, status: "failed", error: turnFailure(turn) };
    case "stopped":
      return {
        id: turn.agentId,
        status: "stopped",
        ...(hasTurnFailure(turn) ? { error: turnFailure(turn) } : {}),
      };
  }
}

function waitResultFromAgent(agent: LocalAgentRecord, timedOut: boolean): LocalAgentWaitResult {
  switch (agent.status) {
    case "starting":
    case "queued":
    case "running":
      return { id: agent.id, status: "running", ...(timedOut ? { wait: "timeout" } : {}) };
    case "idle":
      return {
        id: agent.id,
        status: "completed",
        ...(agent.latestResponse === undefined ? {} : { response: agent.latestResponse }),
      };
    case "error":
      return {
        id: agent.id,
        status: "failed",
        error: {
          code: agent.errorCode ?? "AGENT_FAILED",
          message: agent.error ?? "Subagent failed without an error message.",
          retryable: agent.errorRetryable ?? false,
        },
      };
    case "stopped":
      return {
        id: agent.id,
        status: "stopped",
        ...(agent.error || agent.errorCode || agent.errorRetryable !== undefined
          ? { error: {
              code: agent.errorCode ?? "AGENT_STOPPED",
              message: agent.error ?? "Subagent stopped.",
              retryable: agent.errorRetryable ?? false,
            } }
          : {}),
      };
  }
}

function hasTurnFailure(turn: LocalAgentTurnState): boolean {
  return turn.error !== undefined || turn.errorCode !== undefined || turn.errorRetryable !== undefined;
}

function turnFailure(turn: LocalAgentTurnState): { code: string; message: string; retryable: boolean } {
  return {
    code: turn.errorCode ?? "AGENT_FAILED",
    message: turn.error ?? "Subagent failed without an error message.",
    retryable: turn.errorRetryable ?? false,
  };
}

function controlReceipt(record: LocalAgentRecord, action: AgentControlAction, providerTurnId = record.providerTurnId): LocalAgentControlReceipt {
  if (!record.providerSessionId) throw new Error("Managed provider thread identity is unavailable.");
  return { agentId: record.id, action, accepted: true, providerThreadId: record.providerSessionId,
    ...(providerTurnId ? { providerTurnId } : {}),
    controlState: record.controlState, controlRevision: record.controlRevision };
}
