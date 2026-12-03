import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { buildDocumentTextIndex, documentTextOffset, sliceDocumentText, type DocumentTextIndex } from "./native-document-text.js";
import { executionContract, type ExecutionContract, MAX_PROCESS_YIELD_MS, resolveShellCommand, terminateProcessTree } from "./process-platform.js";
import { canonicalExecutionRoot, ExecutionCoordinator, type ExecutionClaim } from "./execution-coordinator.js";
import { WorkLedger } from "./work-ledger.js";
import { nativePosixBootIdentity, posixGroupAbsent } from "./posix-boot-identity.js";
import { randomUUID, randomBytes, randomInt, createHash, type Hash } from "node:crypto";
import { diagnosticError } from "./server-diagnostics.js";
import { WindowsCommandRunner, WindowsCommandStartError, type BeforeGoEvidence, type JobExitEvidence } from "./execution-runner.js";
import { prepareWindowsCommand } from "./windows-command-line.js";
import { ExecutionStateStore, type ExecutionOwnerIdentity } from "./execution-state-store.js";
import { windowsJobObjectsSupported, windowsProcessCreatedAt, WindowsJobObject } from "./windows-job-object.js";
import { windowsBootIdentity } from "./windows-boot-identity.js";
import { ManagedOwnerLease } from "./managed-owner-lease.js";
import { sweepManagedRecovery } from "./windows-recovery-sweep.js";
import { recoverCommandClaims } from "./command-claim-recovery.js";
import { recoverPriorBootAgentClaims } from "./alink-posix-agent-recovery.js";
import { commandAwaitingArm, commandFailedBeforeArm } from "./windows-recovery-observer.js";

const DEFAULT_EXEC_YIELD_MS = 10_000;
const DEFAULT_INTERACTIVE_YIELD_MS = 250;
const DEFAULT_POLL_YIELD_MS = 5_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
const DEFAULT_BUFFER_CHARACTERS = 1_000_000;
const COMPLETED_SESSION_TTL_MS = 5 * 60 * 1_000;
const POSIX_OUTPUT_DRAIN_MS = 3_000;
const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;

export interface StartCommandInput {
  requestKey?: string;
  workspaceId: string;
  command: string;
  cwd: string;
  workspaceRoot?: string;
  tty?: boolean;
  columns?: number;
  rows?: number;
  yieldTimeMs?: number;
  maxOutputTokens?: number;
  resources?: string[];
  workRunId?: string;
}

export interface WriteStdinInput {
  workspaceId: string;
  sessionId: number;
  /** Exact managed execution identity when supplied by the client. */
  executionId?: string;
  chars?: string;
  columns?: number;
  rows?: number;
  yieldTimeMs?: number;
  maxOutputTokens?: number;
}

export interface ProcessSnapshot {
  execution: ExecutionContract;
  phase: "running" | "root_exited_stdio_open" | "closed";
  rootExitedElapsedMs?: number;
  terminalReplay: boolean;
  outputScope: "since_previous_read";
  operationId?: string;
  workRunId?: string;
  sessionId?: number;
  executionId?: string;
  claimId?: string;
  resourceState?: "reconcile_required";
  output: string;
  outputTruncated: boolean;
  running: boolean;
  exitCode?: number;
  signal?: string;
  wallTimeMs: number;
}

interface ManagedProcess {
  write(data: string): void;
  kill(signal?: NodeJS.Signals): void;
  resize?(columns: number, rows: number): void;
}

interface ProcessSession {
  execution: ExecutionContract;
  rootExitedAt?: number;
  finishedAt?: number;
  terminalReceipt?: ProcessSnapshot;
  outputDrainTimedOut?: boolean;
  id: number;
  executionId?: string;
  /** Flushes partial multi-byte sequences held by per-stream decoders. */
  flushOutput?: () => void;
  /** Legacy win32 pipe path: owns the shell's descendants for terminate. */
  pipeJob?: WindowsJobObject;
  /** Job assignment or cleanup failure cannot authorize a legacy Claim release. */
  pipeJobSafetyUnverified?: boolean;
  posixCommand?: {
    childStarted: boolean;
    cancellationRequested: boolean;
    quarantined?: boolean;
    drainTimer?: NodeJS.Timeout;
  };
  managedReleased?: boolean;
  workFinalized?: boolean;
  workspaceId: string;
  process?: ManagedProcess;
  startedAt: number;
  columns: number;
  rows: number;
  buffer: HeadTailBuffer;
  running: boolean;
  exitCode?: number;
  signal?: string;
  exitWaiters: Set<() => void>;
  cleanupTimer?: NodeJS.Timeout;
  executionClaim?: ExecutionClaim;
  workOperationId?: string;
  workRunId?: string;
  failure?: Record<string, unknown>;
  outputBytes: number;
  outputHash: Hash;
}

interface ProcessSessionManagerOptions {
  diagnostics?: (event: string, fields: Record<string, unknown>, level: "info" | "warn" | "error") => void;
  maxBufferCharacters?: number;
  completedSessionTtlMs?: number;
  maxCompletedSessions?: number;
  stateDir?: string;
  managedWindowsCommands?: boolean;
  hideWindowsCommandRunner?: boolean;
  posixCommandRecovery?: boolean;
  posixAgentRecovery?: boolean;
  allowLegacySessionId?: boolean;
}

function boundedInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Duration and output limits must be non-negative.");
  }
  return Math.min(Math.floor(value), maximum);
}

function terminalSize(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > 1_000) {
    throw new Error("Terminal dimensions must be integers between 1 and 1000.");
  }
  return value;
}

function processEnvironment(input?: {
  workspaceId?: string;
  workspaceRoot?: string;
}): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    NO_COLOR: "1",
    TERM: "dumb",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GH_PAGER: "cat",
    CODEX_CI: "1",
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    ...(input?.workspaceId ? { DEVSPACE_WORKSPACE_ID: input.workspaceId } : {}),
    ...(input?.workspaceRoot ? { DEVSPACE_WORKSPACE_ROOT: input.workspaceRoot } : {}),
  };
}

function splitBudget(maxCharacters: number): { head: number; tail: number } {
  return { head: Math.ceil(maxCharacters / 2), tail: Math.floor(maxCharacters / 2) };
}

function retainedSlice(text: string, start: number, end?: number): string {
  const slice = text.slice(start, end);
  // Sever large backing strings when retaining just a portion of an input.
  return slice.length * 2 < text.length ? Buffer.from(slice, "utf16le").toString("utf16le") : slice;
}

interface OutputPart {
  text: string;
  characters: number;
  skipped: number;
}

export class HeadTailBuffer {
  private readonly budget: ReturnType<typeof splitBudget>;
  private head = "";
  private tail: OutputPart[] = [];
  private tailStart = 0;
  private tailCharacters = 0;
  private totalCharacters = 0;

  constructor(private readonly maxCharacters: number) {
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
      throw new Error("Head/tail buffer limit must be a positive integer.");
    }
    this.budget = splitBudget(maxCharacters);
  }

  append(output: string): void {
    if (!output) return;

    const index = buildDocumentTextIndex(output);
    const previousTotal = this.totalCharacters;
    this.totalCharacters += index.codepoints;
    if (previousTotal <= this.maxCharacters) {
      this.head += output;
      if (this.totalCharacters <= this.maxCharacters) return;

      const full = this.head;
      const fullIndex = buildDocumentTextIndex(full);
      this.head = retainedSlice(full, 0, documentTextOffset(full, fullIndex, Math.min(this.budget.head, fullIndex.codepoints)));
      this.appendTail(full, fullIndex);
      return;
    }

    // A direct caller can split a surrogate pair across string appends.
    const last = this.tail.at(-1)?.text;
    const high = last?.charCodeAt(last.length - 1) ?? 0;
    const low = output.charCodeAt(0);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
      const joined = this.tailText() + output;
      this.resetTail();
      this.appendTail(joined, buildDocumentTextIndex(joined));
    } else {
      this.appendTail(output, index);
    }
  }

  private appendTail(output: string, index: DocumentTextIndex): void {
    const characters = Math.min(index.codepoints, this.budget.tail);
    if (!characters) return;
    if (characters === this.budget.tail) this.resetTail();

    const start = documentTextOffset(output, index, index.codepoints - characters);
    const text = retainedSlice(output, start);
    const last = this.tail.at(-1);
    // Coalesce small writes so per-chunk bookkeeping is bounded too.
    if (last && !last.skipped && last.text.length + text.length <= 4_096) {
      last.text += text;
      last.characters += characters;
    } else {
      this.tail.push({ text, characters, skipped: 0 });
    }

    this.tailCharacters += characters;
    let discard = Math.max(0, this.tailCharacters - this.budget.tail);
    this.tailCharacters -= discard;
    while (discard > 0) {
      const first = this.tail[this.tailStart]!;
      const available = first.characters - first.skipped;
      if (discard < available) {
        first.skipped += discard;
        break;
      }
      discard -= available;
      this.tailStart++;
    }
    if (this.tailStart > 0 && this.tailStart * 2 >= this.tail.length) {
      this.tail = this.tail.slice(this.tailStart);
      this.tailStart = 0;
    }
  }

  private tailText(): string {
    return this.tail.slice(this.tailStart).map(part =>
      part.skipped ? part.text.slice(documentTextOffset(part.text,
        buildDocumentTextIndex(part.text), part.skipped)) : part.text).join("");
  }

  private resetTail(): void {
    this.tail = [];
    this.tailStart = this.tailCharacters = 0;
  }

  hasOutput(): boolean { return this.totalCharacters > 0; }

  drain(maxCharacters: number): { output: string; truncated: boolean } {
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
      throw new Error("Output limit must be a positive integer.");
    }
    const omitted = Math.max(0, this.totalCharacters - buildDocumentTextIndex(this.head).codepoints - this.tailCharacters);
    const marker = omitted ? `\n... output truncated (${omitted} characters omitted) ...\n` : "";
    const retained = this.head + marker + this.tailText();
    const output = truncateOutput(retained, maxCharacters);
    this.head = "";
    this.totalCharacters = 0;
    this.resetTail();
    return { output: output.output, truncated: omitted > 0 || output.truncated };
  }
}

function truncateOutput(output: string, maxCharacters: number): { output: string; truncated: boolean } {
  const index = buildDocumentTextIndex(output);
  if (index.codepoints <= maxCharacters) return { output, truncated: false };

  const marker = "\n... output truncated ...\n";
  const { head, tail } = splitBudget(Math.max(0, maxCharacters - marker.length));
  return {
    output: sliceDocumentText(output, index, 0, head) + marker +
      sliceDocumentText(output, index, index.codepoints - tail, index.codepoints),
    truncated: true,
  };
}

export class ProcessSessionManager {
  private readonly workStateDir?: string;
  private readonly sessions = new Map<number, ProcessSession>();
  private readonly completedSessions = new Set<number>();
  private readonly maxBufferCharacters: number;
  private readonly completedSessionTtlMs: number;
  private nextSessionId = 1;
  readonly executionCoordinator?: ExecutionCoordinator;
  private readonly managedOwner?: ExecutionOwnerIdentity;
  private readonly managedLease?: ManagedOwnerLease;
  private recoveryTimer?: NodeJS.Timeout;
  private initialRecoveryTimer?: NodeJS.Timeout;
  private recoveryCursor?: string;
  private legacyRecoveryCursor?: string;
  private readonly claims = new Set<ExecutionClaim>();
  private shuttingDown = false;

  constructor(private readonly options: ProcessSessionManagerOptions = {}) {
    if (options.maxCompletedSessions !== undefined && (!Number.isInteger(options.maxCompletedSessions) || options.maxCompletedSessions < 1)) throw new Error("Terminal receipt cap must be a positive integer.");
    this.workStateDir = options.stateDir;
    if (options.allowLegacySessionId) this.nextSessionId = randomInt(1, 2 ** 47);
    this.maxBufferCharacters = options.maxBufferCharacters ?? DEFAULT_BUFFER_CHARACTERS;
    this.completedSessionTtlMs = options.completedSessionTtlMs ?? COMPLETED_SESSION_TTL_MS;
    if (options.stateDir) {
      this.executionCoordinator = new ExecutionCoordinator(options.stateDir);
      if (options.posixAgentRecovery) {
        try {
          const count = recoverPriorBootAgentClaims(this.executionCoordinator.sharedDatabaseHandle.sqlite);
          if (count) this.options.diagnostics?.("posix_agent_claims_recovered", { count }, "info");
        } catch (error) {
          this.options.diagnostics?.("posix_agent_claim_recovery_error", diagnosticError(error), "warn");
        }
      }
      if (process.platform === "win32" && options.managedWindowsCommands === true) {
        const runtimeIdentity = randomUUID();
        this.managedOwner = {
          id: this.executionCoordinator.managedOwnerId,
          kind: "mcp", pid: process.pid,
          processCreatedAt: windowsProcessCreatedAt(process.pid),
          bootId: windowsBootIdentity(),
          generation: runtimeIdentity,
        };
        this.executionCoordinator.registerManagedOwner(this.managedOwner);
        this.managedLease = new ManagedOwnerLease(
          this.executionCoordinator.sharedDatabaseHandle.sqlite, this.managedOwner);
        this.managedLease.start();
        // Heartbeat silence triggers an inspection, never a TTL unlock.
        this.recoveryTimer = setInterval(() => this.recoverStaleManagedClaims(), 30_000);
        this.recoveryTimer.unref();
        const recoverStartup = () => this.recoverStaleManagedClaims(true);
        this.initialRecoveryTimer = setTimeout(() => {
          // Keep the two-second recheck for a Job that is still closing.
          this.initialRecoveryTimer = setTimeout(recoverStartup, 1_750).unref();
          recoverStartup();
        }, 250).unref();
      }
    }
  }

  private recoverStaleManagedClaims(startup = false): void {
    if (this.shuttingDown || !this.managedLease || !this.executionCoordinator) return;
    try {
      this.managedLease.assertCanAdmit();
      const result = sweepManagedRecovery(this.executionCoordinator.sharedDatabaseHandle.sqlite, {
        afterExecutionId: this.recoveryCursor, limit: 25, minOwnerSilenceMs: 95_000,
        isCleaningUp: (id) => this.isManagedCommandInFlight(id),
      });
      this.recoveryCursor = result.nextCursor; // Wrap after last page.
      for (const entry of result.entries) {
        if (entry.status === "released" && entry.claimId) this.forgetRecoveredClaim(entry.claimId);
        if (entry.status === "released" || entry.status === "failed") {
          this.options.diagnostics?.("managed_claim_recovery", {
            executionId: entry.executionId, status: entry.status, reason: entry.reason,
          }, entry.status === "released" ? "info" : "warn");
        }
      }
      const legacy = recoverCommandClaims(this.executionCoordinator.sharedDatabaseHandle.sqlite,
        { action: "recover", legacyOnly: !startup, afterClaimId: this.legacyRecoveryCursor,
          isCleaningUp: (id) => this.isManagedCommandInFlight(id) });
      if (!startup) this.legacyRecoveryCursor = legacy.nextCursor;
      for (const item of legacy.items) {
        if (item.status === "released") {
          this.forgetRecoveredClaim(item.claimId);
          this.options.diagnostics?.("command_claim_recovered", { ...item }, "info");
        }
      }
    } catch (error) {
      this.options.diagnostics?.("managed_claim_recovery_error",
        diagnosticError(error), "warn");
    }
  }

  recoverTasks(workspaceRoot: string, action: "inspect" | "recover", claimId?: string,
    agentWorkspaceId?: string | null): ReturnType<typeof recoverCommandClaims> {
    if (!this.executionCoordinator || this.shuttingDown) throw new Error("Execution recovery is unavailable.");
    const result = recoverCommandClaims(this.executionCoordinator.sharedDatabaseHandle.sqlite,
      { action, root: canonicalExecutionRoot(workspaceRoot), claimId,
        includePosixAgents: this.options.posixAgentRecovery && agentWorkspaceId !== null,
        agentWorkspaceId: agentWorkspaceId ?? undefined,
        isCleaningUp: (id) => this.isManagedCommandInFlight(id),
        isPosixClaimActive: (id) => [...this.sessions.values()].some((session) =>
          session.posixCommand && session.running && session.executionClaim?.id === id) });
    for (const item of result.items) if (item.status === "released") this.forgetRecoveredClaim(item.claimId);
    return result;
  }

  private isManagedCommandInFlight(executionId: string): boolean {
    return [...this.sessions.values()].some((session) => session.executionId === executionId && session.running);
  }

  private forgetRecoveredClaim(claimId: string): void {
    for (const claim of this.claims) if (claim.id === claimId) this.claims.delete(claim);
    for (const session of this.sessions.values()) {
      if (session.executionClaim?.id === claimId && !session.running) {
        session.executionClaim = undefined;
        session.managedReleased = true;
      }
    }
  }

  mutate<T>(workspaceRoot: string, operation: () => Promise<T>): Promise<T> {
    return this.runWhileClaimed(workspaceRoot, "write", operation);
  }

  /** Direct host reads are free of provider work and share a source read claim. */
  readWorkspace<T>(workspaceRoot: string, operation: () => Promise<T>): Promise<T> {
    return this.runWhileClaimed(workspaceRoot, "read", operation);
  }

  private async runWhileClaimed<T>(workspaceRoot: string,
    access: "write" | "read", operation: () => Promise<T>): Promise<T> {
    if (this.shuttingDown) throw new Error("Execution manager is shutting down.");
    const claim = this.executionCoordinator?.acquire({ workspaceRoot, kind: access === "write" ? "mutation" : "read", access });
    if (claim) this.claims.add(claim);
    try { return await operation(); } finally { this.releaseClaim(claim); }
  }

  private releaseClaim(claim?: ExecutionClaim): void {
    if (claim) { claim.release(); this.claims.delete(claim); }
    if (this.shuttingDown && this.claims.size === 0) this.executionCoordinator?.close();
  }

  acquireDocumentClaim(workspaceRoot: string, operationId: string, write: boolean): () => void {
    const coordinator = this.executionCoordinator;
    if (this.shuttingDown || !coordinator) throw new Error("Document claim admission is unavailable.");
    const claim = coordinator.withManagedState((sqlite) => {
      const claimed = coordinator.acquire({ workspaceRoot, kind: write ? "mutation" : "read", access: write ? "write" : "read" });
      sqlite.prepare("insert into alink_native_document_claims(claim_id,operation_id) values(?,?)")
        .run(claimed.id, operationId);
      return claimed;
    });
    this.claims.add(claim);
    return () => this.releaseClaim(claim);
  }

  /** Called only with durable receipts while the exclusive document journal
   * lease is held. Untagged claims and uncertain write outcomes are untouched. */
  recoverDocumentClaims(operationIds: readonly string[]): readonly string[] {
    const coordinator = this.executionCoordinator;
    if (this.shuttingDown || !coordinator) throw new Error("Document claim recovery is unavailable.");
    const { released, retained } = coordinator.withManagedState((sqlite) => {
      const remove = sqlite.prepare(`delete from execution_claims
        where id=(select claim_id from alink_native_document_claims where operation_id=?)
        and kind in ('mutation','read') and execution_id is null returning id`);
      const released = operationIds.flatMap(id => {
        const row = remove.get(id) as { id: string } | undefined;
        return row ? [row.id] : [];
      });
      const retained = (sqlite.prepare("select operation_id from alink_native_document_claims").all() as { operation_id: string }[])
        .map(row => row.operation_id);
      return { released, retained };
    });
    for (const id of released) this.forgetRecoveredClaim(id);
    if (released.length) this.options.diagnostics?.("document_claims_recovered", { count: released.length }, "info");
    return retained;
  }

  async start(input: StartCommandInput): Promise<ProcessSnapshot> {
    if (this.shuttingDown) throw new Error("Execution manager is shutting down.");
    if (this.managedOwner && this.executionCoordinator) {
      this.managedLease?.assertCanAdmit();
      return this.startManaged(input);
    }
    const posix = this.options.posixCommandRecovery && process.platform !== "win32";
    if (!posix && input.requestKey) {
      if (!input.workRunId || !this.workStateDir) throw new Error("Command requestKey requires persistent workRunId.");
      const ledger = new WorkLedger(this.workStateDir);
      try {
        ledger.requireScope(input.workRunId, input.workspaceRoot ?? input.cwd, input.workspaceId);
        const prior = ledger.db.prepare("select id from console_operations where run_id=? and request_key=?").get(input.workRunId, `command:${input.requestKey}`) as { id: string } | undefined;
        if (prior) throw new Error(`RECORDED_OPERATION: ${prior.id}; recover through work_task get. Command was not replayed.`);
      } finally { ledger.close(); }
    }
    const yieldTimeMs = boundedInteger(input.yieldTimeMs, DEFAULT_EXEC_YIELD_MS, MAX_PROCESS_YIELD_MS);
    boundedInteger(input.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 100_000);
    const session = this.createSession(input);
    const requirement={workspaceRoot:input.workspaceRoot??input.cwd,kind:"command" as const,resources:input.resources};
    if(posix){
      const boot=nativePosixBootIdentity(),coordinator=this.executionCoordinator;
      if(!boot||!coordinator||!input.workRunId||!this.workStateDir||!input.requestKey)
        throw Error("POSIX command admission requires native boot proof and a durable request identity.");
      const admission=coordinator.withManagedState((sqlite,handle)=>{
        const ledger=new WorkLedger(this.workStateDir!,handle);
        ledger.requireScope(input.workRunId!,requirement.workspaceRoot,input.workspaceId);
        const prior = sqlite.prepare("select id from console_operations where run_id=? and request_key=?")
          .get(input.workRunId!, "command:" + input.requestKey) as { id: string } | undefined;
        if (prior) throw new Error(`RECORDED_OPERATION: ${prior.id}; command was not replayed.`);
        const claim=coordinator.acquire(requirement);
        const operationId=ledger.operation({runId:input.workRunId!,requestKey:"command:"+input.requestKey,
          kind:"command",label:"Alink POSIX command",status:"starting"});
        sqlite.prepare("insert into alink_posix_command_claims(claim_id,operation_id,machine_id,boot_id) values(?,?,?,?)")
          .run(claim.id,operationId,boot.machine,boot.boot);
        return {claim,operationId};
      });
      session.executionClaim=admission.claim;
      session.workOperationId=admission.operationId;
      session.executionId = "ex_" + admission.operationId.slice(3);
      session.posixCommand = { childStarted: false, cancellationRequested: false };
      this.commitPosixDispatch(session);
    }else session.executionClaim=this.executionCoordinator?.acquire(requirement);
    if (session.executionClaim) this.claims.add(session.executionClaim);
    this.sessions.set(session.id, session);

    try {
      if (!posix && input.workRunId && this.workStateDir) {
        const ledger = new WorkLedger(this.workStateDir);
        try {
          ledger.requireScope(input.workRunId, input.workspaceRoot ?? input.cwd, input.workspaceId);
          if (input.requestKey) {
            const prior = ledger.db.prepare("select id from console_operations where run_id=? and request_key=?").get(input.workRunId, `command:${input.requestKey}`) as { id: string } | undefined;
            if (prior) throw new Error(`RECORDED_OPERATION: ${prior.id}; recover through work_task get. Command was not replayed.`);
          }
          session.workOperationId = ledger.operation({ runId: input.workRunId, requestKey: `command:${input.requestKey ?? randomUUID()}`,
            kind: "command", label: "受管命令（不记录原始命令或凭据）", status: "running" });
        } finally { ledger.close(); }
      } else if (!posix && input.workRunId) throw new Error("Work accounting is unavailable; command was not started.");
      this.startPipe(session, input);
    } catch (error) {
      session.failure = diagnosticError(error);
      this.record(session, "process_start_failed", session.failure, "error");
      if (session.posixCommand) {
        if (session.posixCommand.childStarted) this.quarantinePosixCommand(session, "POSIX_START_UNVERIFIED");
        this.finish(session);
        throw error;
      }
      this.endWorkOperation(session, false);
      this.sessions.delete(session.id);
      this.releaseClaim(session.executionClaim);
      throw error;
    }

    await this.waitForExit(session, yieldTimeMs);

    const snapshot = this.consume(session, input.maxOutputTokens);
    return snapshot;
  }

  private commitPosixDispatch(session: ProcessSession): void {
    const coordinator = this.executionCoordinator!;
    // Recovery can revoke a starting claim in the same transaction. A process
    // can only be spawned after changing its exact operation to running.
    coordinator.withManagedState((sqlite, handle) => {
      const started = sqlite.prepare(`update console_operations set status='running'
        where id=? and run_id=? and kind='command' and status='starting' and exists (
          select 1 from alink_posix_command_claims a join execution_claims c on c.id=a.claim_id
          where a.operation_id=console_operations.id and c.id=? and c.owner_id=? and c.kind='command'
          and c.execution_id is null)`).run(
        session.workOperationId, session.workRunId, session.executionClaim!.id, coordinator.managedOwnerId,
      );
      if (started.changes !== 1) throw new Error("POSIX_COMMAND_DISPATCH_REVOKED");
      new WorkLedger(this.workStateDir!, handle).touch(session.workRunId!);
    });
  }

  /** Win32 managed command path. No user command starts until SQLite has
   * atomically admitted its claim, work receipt and execution identity, and
   * a suspended-by-protocol Runner has durably persisted Job membership.
   */
  private async startManaged(input: StartCommandInput): Promise<ProcessSnapshot> {
    const owner = this.managedOwner!;
    const coordinator = this.executionCoordinator!;
    if (input.requestKey && (!input.workRunId || !this.workStateDir)) {
      throw new Error("Command requestKey requires persistent workRunId.");
    }
    const yieldTimeMs = boundedInteger(input.yieldTimeMs, DEFAULT_EXEC_YIELD_MS, MAX_PROCESS_YIELD_MS);
    boundedInteger(input.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 100_000);
    const session = this.createSession(input);
    const semanticHash = createHash("sha256").update(JSON.stringify({
      workspaceId: input.workspaceId, command: input.command, cwd: input.cwd,
      workspaceRoot: input.workspaceRoot ?? input.cwd,
      tty: Boolean(input.tty), resources: [...new Set(input.resources ?? [])].sort(),
      workRunId: input.workRunId ?? null,
    })).digest("hex");

    // Network reconnect/retry must report the prior durable command identity
    // BEFORE attempting admission. Otherwise a still-running first attempt
    // looks like a generic occupied-checkout error, inviting the host to
    // retry a potentially non-idempotent command under a new request key.
    // This preflight is advisory; the transactional check below remains the
    // definitive defense when two clients race on the same requestKey.
    if (input.requestKey && input.workRunId && this.workStateDir) {
      const ledger = new WorkLedger(this.workStateDir, coordinator.sharedDatabaseHandle);
      ledger.requireScope(input.workRunId, input.workspaceRoot ?? input.cwd, input.workspaceId);
      const prior = ledger.db.prepare(`select id,request_hash,command_operation_id
        from managed_executions where idempotency_scope=? and request_key=?`)
        .get(`command:${input.workRunId}`, input.requestKey) as
        { id: string; request_hash: string; command_operation_id: string | null } | undefined;
      if (prior) {
        if (prior.request_hash !== semanticHash) {
          throw new Error("IDEMPOTENCY_CONFLICT: requestKey belongs to different command inputs; no command replayed.");
        }
        if (prior.command_operation_id) {
          throw new Error(`RECORDED_OPERATION: ${prior.command_operation_id}; recover through work_task get. Command was not replayed.`);
        }
        throw new Error(`RECORDED_EXECUTION: ${prior.id}; original command outcome requires reconciliation. Command was not replayed.`);
      }
      const oldOperation = ledger.db.prepare(`select id from console_operations
        where run_id=? and request_key=?`)
        .get(input.workRunId, `command:${input.requestKey}`) as {id:string} | undefined;
      if (oldOperation) {
        throw new Error(`RECORDED_OPERATION: ${oldOperation.id}; recover through work_task get. Command was not replayed.`);
      }
    }

    const environment = processEnvironment({ workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot });
    const commandLine = prepareWindowsCommand(input.command, environment);

    // The SQLite callback MUST stay synchronous. Admission rolls everything
    // back, including the claim, if the work run is closed or a request is
    // duplicated. Node/Windows process creation happens after commit.
    const admitted = coordinator.admitManaged({
      workspaceRoot: input.workspaceRoot ?? input.cwd,
      kind: "command", resources: input.resources,
    }, (sqlite, borrowedDatabase) => {
      const store = new ExecutionStateStore(sqlite);
      const ledger = input.workRunId && this.workStateDir
        ? new WorkLedger(this.workStateDir, borrowedDatabase) : undefined;
      if (input.workRunId && !ledger) throw new Error("Work accounting is unavailable; command was not started.");
      if (ledger && input.workRunId) {
        ledger.requireScope(input.workRunId, input.workspaceRoot ?? input.cwd, input.workspaceId);
        if (input.requestKey) {
          const prior = sqlite.prepare("select id from console_operations where run_id=? and request_key=?")
            .get(input.workRunId, `command:${input.requestKey}`) as { id: string } | undefined;
          if (prior) throw new Error(`RECORDED_OPERATION: ${prior.id}; recover through work_task get. Command was not replayed.`);
        }
      }
      const result = store.create({
        kind: "command", workspaceId: input.workspaceId,
        checkoutRoot: canonicalExecutionRoot(input.workspaceRoot ?? input.cwd),
        workRunId: input.workRunId, owner, access: "write",
        resources: [...(input.resources ?? [])],
        idempotencyScope: input.workRunId
          ? `command:${input.workRunId}` : `command:ephemeral:${owner.id}`,
        requestKey: input.requestKey,
        requestHash: semanticHash, initialPhase: "starting",
      }, () => {
        if (ledger && input.workRunId) {
          session.workOperationId = ledger.operation({
            runId: input.workRunId, requestKey: `command:${input.requestKey ?? randomUUID()}`,
            kind: "command", label: "受管命令（不记录原始命令或凭据）", status: "running",
          });
        }
      });
      if (!result.created) {
        throw new Error(`RECORDED_EXECUTION: ${result.execution.id}; previous command was not replayed.`);
      }
      sqlite.prepare("update managed_executions set recovery_reason=? where id=?")
        .run(commandAwaitingArm, result.execution.id);
      // The command ledger operation is created by onCreate, inside the same
      // outer admission transaction. Persist its exact identity before GO:
      // without this link a crash recovery can free the native Job claim but
      // leave console_operations running forever (work_task cannot finish).
      // Never guess an operation from timestamps, command text or PID.
      if (input.workRunId) {
        if (!session.workOperationId) throw new Error("MANAGED_COMMAND_LEDGER_LINK_MISSING");
        const linked = sqlite.prepare(`update managed_executions
          set command_operation_id=?
          where id=? and kind='command' and work_run_id=? and command_operation_id is null`)
          .run(session.workOperationId, result.execution.id, input.workRunId);
        if (linked.changes !== 1) throw new Error("MANAGED_COMMAND_LEDGER_LINK_CONFLICT");
      }
      return { executionId: result.execution.id, value: result.execution.id };
    });
    session.executionClaim = admitted.claim;
    session.executionId = admitted.value;
    session.workRunId = input.workRunId;
    this.claims.add(admitted.claim);
    this.sessions.set(session.id, session);
    // One decoder per stream: a multi-byte UTF-8 sequence may be split across
    // pipe chunks. Flushed by flushManagedOutput() before the session ends.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    session.flushOutput = () => {
      this.append(session, stdoutDecoder.end());
      this.append(session, stderrDecoder.end());
    };
    try {
      const runner = await WindowsCommandRunner.start({
        executionId: session.executionId, generation: 1,
        command: input.command, commandLine, cwd: input.cwd, environment,
        windowsHide: this.options.hideWindowsCommandRunner,
        persistArmed: (proof) => new ExecutionStateStore(coordinator.sharedDatabaseHandle.sqlite).armForDispatch({
          executionId: proof.executionId, expectedVersion: 0, expectedGeneration: proof.generation,
          pid: proof.runnerPid, createdAt: proof.runnerCreatedAt,
          bootId: owner.bootId, jobIdentity: proof.jobIdentity,
          evidence: JSON.stringify({ kind: "os_job_membership", count: proof.memberCount,
            jobIdentity: proof.jobIdentity, createdAt: proof.runnerCreatedAt }),
        }),
        onStdout: (data) => this.append(session, stdoutDecoder.write(data)),
        onStderr: (data) => this.append(session, stderrDecoder.write(data)),
        onRootExit: () => { session.rootExitedAt = Date.now(); },
      });
      session.process = {
        write: (data) => runner.sendInput(data),
        kill: () => { void runner.cancel(0).catch((error) =>
          this.record(session, "managed_cancel_failed", diagnosticError(error), "error")); },
      };
      this.record(session, "process_started", { childPid: runner.runnerPid, executionId: session.executionId });
      void runner.finished.then((proof) => this.completeManagedSession(session, proof),
        (error: unknown) => this.failManagedSession(session, error));
    } catch (error) {
      this.record(session, "managed_start_failed", diagnosticError(error), "error");
      if (error instanceof WindowsCommandStartError && error.proof) {
        this.completeManagedSession(session, error.proof);
      } else {
        this.failManagedSession(session, error);
      }
      throw error;
    }
    await this.waitForExit(session, yieldTimeMs);
    return this.consume(session, input.maxOutputTokens);
  }

  private completeManagedSession(session: ProcessSession, proof: JobExitEvidence | BeforeGoEvidence): void {
    const claim = session.executionClaim;
    const owner = this.managedOwner;
    if (!session.executionId || !this.executionCoordinator || !claim || !owner || !session.running) return;
    const beforeGo = proof.stopReason === "before_go";
    try {
      const successful = proof.stopReason === "root_exit" && proof.rootExitCode === 0;
      const outcome = proof.stopReason === "cancelled" ? "cancelled"
        : proof.stopReason === "runner_lost" || proof.stopReason === "startup_failed" ? "unknown"
        : successful ? "completed" : "failed";
      const status = successful ? "completed" : "failed";
      this.executionCoordinator.completeManaged(session.executionId, (sqlite, database) => {
        const store = new ExecutionStateStore(sqlite);
        const row = store.get(session.executionId!);
        const validProof = beforeGo
          ? row?.runner_pid === null || (proof.job?.runnerPid === row?.runner_pid && proof.job?.identity === row?.job_identity)
          : row?.phase === "running" && row.job_identity === proof.jobIdentity && row.runner_pid === proof.runnerPid &&
            proof.activeProcesses === 0;
        if (!row || !validProof || row.id !== proof.executionId || row.kind !== "command" ||
          row.owner_id !== owner.id || row.owner_generation !== owner.generation || row.generation !== proof.generation ||
          row.resource_state !== "held" || !["starting", "running"].includes(row.phase) ||
          row.work_run_id !== (session.workRunId ?? null) || row.command_operation_id !== (session.workOperationId ?? null)) {
          throw new Error("MANAGED_RELEASE_IDENTITY_MISMATCH: execution, Job or operation does not match.");
        }
        store.finishVerified(row, { outcome, stopReason: proof.stopReason }, {
          kind: beforeGo ? "never_dispatched_verified" : "job_empty_verified",
          verifiedAt: proof.verifiedAt, verifier: "WindowsCommandRunner", detail: JSON.stringify(proof),
        });
        if (session.workOperationId && this.workStateDir) {
          const operation = sqlite.prepare(`select 1 from console_operations where id=? and run_id=?
            and kind='command' and status in ('starting','queued','running')`).get(session.workOperationId, session.workRunId);
          if (!operation) throw new Error("MANAGED_COMMAND_LEDGER_LINK_CONFLICT");
          new WorkLedger(this.workStateDir, database).endOperation(session.workOperationId, status, [{
            label: beforeGo ? "Command dispatch did not begin" : "Windows Job verified empty",
            reference: JSON.stringify(proof), outcome: successful ? "passed" : "failed",
          }]);
        }
      }, claim.id);
      session.managedReleased = true;
      session.workFinalized = true;
      if (!beforeGo) session.outputDrainTimedOut = proof.outputDrainTimedOut;
      this.finish(session, beforeGo ? undefined : proof.rootExitCode, beforeGo ? undefined : proof.rootSignal);
    } catch (error) {
      this.failManagedSession(session, error);
    }
  }

  private failManagedSession(session: ProcessSession, error: unknown): void {
    if (!session.running) return;
    session.failure = diagnosticError(error);
    this.record(session, "managed_cleanup_unverified", session.failure, "error");
    try {
      this.executionCoordinator?.withManagedState((sqlite) => {
        const store = new ExecutionStateStore(sqlite);
        const row = store.get(session.executionId!);
        if (row && row.phase !== "terminal") store.transition({
          executionId: row.id, expectedVersion: row.state_version, expectedGeneration: row.generation,
          phase: "terminal", outcome: "unknown", resourceState: "quarantined",
          recoveryReason: row.runner_pid === null ? commandFailedBeforeArm : "managed_runner_cleanup_unverified",
        });
      });
    } catch (stateError) {
      this.record(session, "managed_quarantine_failed", diagnosticError(stateError), "error");
    }
    this.append(session, "Windows Job cleanup or database receipt is unverified; claim retained for recovery.\n");
    session.workFinalized = true;
    this.finish(session, undefined, "SIGTERM");
  }

  async write(input: WriteStdinInput): Promise<ProcessSnapshot> {
    const session = this.getOwnedSession(input.workspaceId, input.sessionId);
    if (session.executionId && input.executionId !== session.executionId &&
        (input.executionId !== undefined || !this.options.allowLegacySessionId)) {
      throw new Error("EXECUTION_ID_MISMATCH: provide the execution_id returned by exec_command; session_id alone is not sufficient.");
    }
    const chars = input.chars ?? "";
    const interactionRequested =
      chars.length > 0 || input.columns !== undefined || input.rows !== undefined;
    if (!session.running && interactionRequested) throw new Error("Process is terminal; only empty polls can replay its receipt.");

    if (input.columns !== undefined || input.rows !== undefined) {
      session.columns = terminalSize(input.columns, session.columns);
      session.rows = terminalSize(input.rows, session.rows);
      if (!session.process?.resize) {
        throw new Error(`Process session ${session.id} is not a PTY and cannot be resized.`);
      }
      session.process.resize(session.columns, session.rows);
    }

    const interruptRequested = chars.includes("\u0003") && session.running;
    if (interruptRequested) {
      session.process?.kill("SIGINT");
    }
    const writableChars = chars.replaceAll("\u0003", "");
    if (writableChars && session.running) session.process?.write(writableChars);

    if ((interactionRequested || !session.buffer.hasOutput()) && session.running) {
      const fallback = interactionRequested ? DEFAULT_INTERACTIVE_YIELD_MS : DEFAULT_POLL_YIELD_MS;
      const yieldTimeMs = boundedInteger(input.yieldTimeMs, fallback, MAX_PROCESS_YIELD_MS);
      await this.waitForExit(session, yieldTimeMs);
    }

    const snapshot = this.consume(session, input.maxOutputTokens);
    return snapshot;
  }

  terminate(workspaceId: string, sessionId: number): void {
    const session = this.getOwnedSession(workspaceId, sessionId);
    if (session.running) session.process?.kill("SIGTERM");
  }

  listOwnedSessions(workspaceId: string) {
    return [...this.sessions.values()].filter(session => session.workspaceId === workspaceId).map(session => ({
      sessionId: session.id, executionId: session.executionId, running: session.running,
      phase: !session.running ? "closed" : session.rootExitedAt === undefined ? "running" : "root_exited_stdio_open",
      wallTimeMs: (session.finishedAt ?? Date.now()) - session.startedAt, exitCode: session.exitCode,
    }));
  }

  get hasActiveSessions(): boolean {
    return this.claims.size > 0 || [...this.sessions.values()].some(session => session.running);
  }

  shutdown(): void {
    this.shuttingDown = true;
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    if (this.initialRecoveryTimer) clearTimeout(this.initialRecoveryTimer);
    this.managedLease?.stop();
    for (const session of this.sessions.values()) {
      if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
      if (session.posixCommand?.drainTimer) clearTimeout(session.posixCommand.drainTimer);
      if (session.running) session.process?.kill("SIGTERM");
    }
    this.sessions.clear();
    this.completedSessions.clear();
    if (this.claims.size === 0) this.executionCoordinator?.close();
  }

  private waitForExit(session: ProcessSession, yieldTimeMs: number): Promise<void> {
    if (!session.running) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        session.exitWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, yieldTimeMs);
      session.exitWaiters.add(done);
    });
  }

  private createSession(input: StartCommandInput): ProcessSession {
    return {
      execution: executionContract(input.tty),
      // Managed sessions use unpredictable safe integers so stale IDs after a
      // daemon restart cannot readily target an unrelated live command.
      id: this.managedOwner ? randomBytes(6).readUIntBE(0, 6) : this.nextSessionId++,
      workspaceId: input.workspaceId,
      workRunId: input.workRunId,
      outputBytes: 0,
      outputHash: createHash("sha256"),
      startedAt: Date.now(),
      columns: terminalSize(input.columns, DEFAULT_COLUMNS),
      rows: terminalSize(input.rows, DEFAULT_ROWS),
      buffer: new HeadTailBuffer(this.maxBufferCharacters),
      running: true,
      exitWaiters: new Set(),
    };
  }

  private startPipe(session: ProcessSession, input: StartCommandInput): void {
    // A WindowsApps execution alias can launch descendants outside our Job.
    const shell = resolveShellCommand(input.command, process.platform, process.env, process.platform === "win32");
    const cmd = process.platform === "win32" && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell.executable);
    const args = cmd ? ["/d", "/s", "/c", `"${input.command}"`] : shell.args;
    const detached = process.platform !== "win32";
    const child = spawn(shell.executable, args, {
      cwd: input.cwd,
      env: processEnvironment({
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
      }),
      stdio: "pipe",
      windowsHide: true,
      windowsVerbatimArguments: cmd,
      detached,
      shell: false,
    });
    const posix = session.posixCommand;
    if (posix) posix.childStarted = child.pid !== undefined;
    // Job Objects are only verified on win32 x64. Elsewhere (e.g. Windows on
    // ARM64) keep the prior taskkill-based behavior: failing closed there
    // would retain every write claim with no recovery path and lock the
    // checkout after the first command.
    if (windowsJobObjectsSupported() && child.pid) {
      session.pipeJob = this.attachPipeJob(session, child.pid);
      if (!session.pipeJob) {
        // The shell may have launched a descendant before Job assignment.
        // Stop the known root by its live ChildProcess handle; never release
        // the Claim on root exit alone when the process tree is unverified.
        session.pipeJobSafetyUnverified = true;
        session.failure = { code: "WINDOWS_PIPE_JOB_ASSIGNMENT_UNVERIFIED" };
        session.workFinalized = true;
        this.append(session,
          "Windows Job assignment failed. Command cancellation requested; write claim retained for manual reconciliation.\n");
        try { child.kill(); }
        catch (error) { this.record(session, "process_unmanaged_root_terminate_failed",
          diagnosticError(error), "error"); }
      }
    }

    session.process = {
      write: (data) => {
        if (posix && session.rootExitedAt !== undefined) throw new Error("The command's root process has already exited.");
        child.stdin.write(data);
      },
      kill: (signal = "SIGTERM") => this.killPipe(session, child, signal, detached),
    };
    child.once("spawn", () => this.record(session, "process_started", {
      childPid: child.pid, containment: posix ? "original_process_group" : undefined,
    }));
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data: string) => this.append(session, data));
    child.stderr.on("data", (data: string) => this.append(session, data));
    if (posix) {
      child.stdin.on("error", (error) => this.record(session, "process_input_failed", diagnosticError(error), "warn"));
    }
    child.on("error", (error) => {
      session.failure = diagnosticError(error);
      this.record(session, "process_error", session.failure, "error");
      this.append(session, `${error.message}\n`);
    });
    child.on("close", (code, signal) => { void (async () => {
      if (!session.running) return;
      if (posix) {
        if (posix.childStarted) {
          if (posix.cancellationRequested || signal || code === null || session.rootExitedAt === undefined || session.failure) {
            this.quarantinePosixCommand(session, "POSIX_TERMINATION_UNVERIFIED");
          } else if (!posixGroupAbsent(child.pid)) {
            this.quarantinePosixCommand(session, "POSIX_GROUP_EXIT_UNVERIFIED");
          }
        }
        this.finish(session, posix.quarantined ? undefined : code ?? undefined, signal ?? undefined);
        return;
      }
      // Deliberate: once all stdio is closed the session is terminal and its
      // claim is released only after native Job members are verified empty.
      // A detached GUI process may hold no pipe even while it is still alive.
      if (!(await this.closePipeJob(session))) {
        session.pipeJobSafetyUnverified = true;
        session.failure = { code: "WINDOWS_PIPE_JOB_CLOSE_UNVERIFIED" };
        session.workFinalized = true;
        this.append(session,
          "Windows Job handle cleanup is unverified. The write claim is retained for manual reconciliation.\n");
      }
      this.finish(session, code ?? undefined, signal ?? undefined);
    })().catch((error: unknown) => {
      if (posix) {
        this.quarantinePosixCommand(session, "POSIX_TERMINATION_UNVERIFIED", diagnosticError(error));
        this.finish(session);
        return;
      }
      session.pipeJobSafetyUnverified = true;
      session.failure = diagnosticError(error);
      session.workFinalized = true;
      this.record(session, "process_job_cleanup_unverified", session.failure, "error");
      this.finish(session, undefined, "SIGTERM");
    }); });
    child.once("exit", (_code, signal) => {
      session.rootExitedAt = Date.now();
      if (!posix) return;
      // Inherited pipes can stay open indefinitely after the shell is reaped.
      // Bound the drain without treating pipe closure as termination proof.
      posix.drainTimer = setTimeout(() => {
        session.outputDrainTimedOut = true;
        this.quarantinePosixCommand(session, "POSIX_STDIO_DRAIN_UNVERIFIED");
        child.stdout.destroy();
        child.stderr.destroy();
        this.finish(session, undefined, signal ?? undefined);
      }, POSIX_OUTPUT_DRAIN_MS);
      posix.drainTimer.unref();
    });
  }

  /** Assigned right after spawn returns. A descendant the shell creates
   * before assignment escapes the Job; that small race is accepted. */
  private attachPipeJob(session: ProcessSession, pid: number): WindowsJobObject | undefined {
    let job: WindowsJobObject | undefined;
    try {
      job = new WindowsJobObject();
      job.assignVerified(pid);
      return job;
    } catch (error) {
      // Fail closed if assignment succeeded but verification did not.
      try { job?.close(); } catch {}
      this.record(session, "process_job_unavailable", { childPid: pid, ...diagnosticError(error) }, "warn");
      return undefined;
    }
  }

  private async closePipeJob(session: ProcessSession): Promise<boolean> {
    const job = session.pipeJob;
    if (!job) return true;
    try {
      const remaining = job.activeProcesses();
      if (remaining > 0) {
        this.record(session, "process_job_closed_with_members", { remaining }, "warn");
        job.terminate(1);
      }
      // CloseHandle with KILL_ON_JOB_CLOSE requests termination but does not
      // itself give a durable observation of an empty tree. The Claim must
      // survive until the Job accounting query confirms zero processes.
      const deadline = Date.now() + 3_000;
      while (job.activeProcesses() !== 0) {
        if (Date.now() >= deadline) throw new Error("WINDOWS_PIPE_JOB_EMPTY_UNVERIFIED");
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
    } catch (error) {
      this.record(session, "process_job_cleanup_unverified", diagnosticError(error), "error");
      return false;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        job.close();
        session.pipeJob = undefined;
        return true;
      } catch (error) {
        this.record(session, "process_job_close_failed",
          { attempt, ...diagnosticError(error) }, "error");
      }
    }
    // Keep the handle available to manual reconciliation; never turn an
    // unverified CloseHandle failure into proof for releasing the Claim.
    return false;
  }

  private killPipe(
    session: ProcessSession,
    child: Parameters<typeof terminateProcessTree>[0],
    signal: NodeJS.Signals,
    detached: boolean,
  ): void {
    if (session.posixCommand) {
      session.posixCommand.cancellationRequested = true;
      if (session.rootExitedAt !== undefined) {
        this.record(session, "process_terminate_skipped", { reason: "posix_root_already_exited" }, "warn");
        return;
      }
    }
    if (session.pipeJob) {
      // Kills the whole Job, including descendants started after assignment
      // and those orphaned after the root shell exited.
      try { session.pipeJob.terminate(1); return; }
      catch (error) { this.record(session, "process_job_terminate_failed", diagnosticError(error), "error"); }
    }
    if (process.platform === "win32" && session.rootExitedAt !== undefined) {
      // The root PID may already be reused; never taskkill it. Without a Job,
      // orphaned descendants cannot be located safely.
      this.record(session, "process_terminate_skipped", {
        reason: "root_exited_without_job", rootExitedElapsedMs: Date.now() - session.rootExitedAt,
      }, "warn");
      return;
    }
    terminateProcessTree(child, signal, detached);
  }

  private finish(session: ProcessSession, exitCode?: number, signal?: string): void {
    if (!session.running) return;
    // Managed runner exposes no stdio-end hook; its Job-empty proof is the
    // last point before the receipt, so emit any trailing partial sequence.
    session.flushOutput?.();
    session.flushOutput = undefined;
    session.process = undefined;
    session.running = false;
    session.finishedAt = Date.now();
    session.exitCode = exitCode;
    session.signal = signal;
    if (session.posixCommand?.drainTimer) {
      clearTimeout(session.posixCommand.drainTimer);
      session.posixCommand.drainTimer = undefined;
    }
    if (session.posixCommand && !session.posixCommand.quarantined) {
      this.finalizePosixCommand(session, exitCode === 0 && !signal && !session.failure);
    }
    if (session.posixCommand?.quarantined) session.exitCode = undefined;
    const success = exitCode === 0 && !signal && !session.failure;
    this.record(session, "process_finished", { exitCode, signal, outputBytes: session.outputBytes, ...session.failure }, success ? "info" : "warn");
    if (!session.posixCommand && !session.workFinalized) this.endWorkOperation(session, success);
    if (!session.posixCommand && session.executionId) {
      // The SQLite proof-gated transaction already deleted a verified claim.
      // On failed cleanup, preserve the active claim for Stage 3 recovery.
      if (session.managedReleased && session.executionClaim) {
        this.claims.delete(session.executionClaim);
        if (this.shuttingDown && this.claims.size === 0) this.executionCoordinator?.close();
      }
    } else if (!session.posixCommand && !session.pipeJobSafetyUnverified) {
      this.releaseClaim(session.executionClaim);
    }
    for (const done of session.exitWaiters) done();
    if (!this.sessions.has(session.id)) return;
    session.cleanupTimer = setTimeout(() => this.removeSession(session.id), this.completedSessionTtlMs);
    session.cleanupTimer.unref();
    this.completedSessions.add(session.id);
    while (this.completedSessions.size > (this.options.maxCompletedSessions ?? 64)) {
      this.removeSession(this.completedSessions.values().next().value!);
    }
  }

  private quarantinePosixCommand(session: ProcessSession, code: string, cause?: Record<string, unknown>): void {
    if (session.posixCommand!.quarantined) return;
    session.posixCommand!.quarantined = true;
    session.failure = { ...cause, code, resourceState: "reconcile_required" };
    this.append(session, `POSIX command termination or settlement is unverified (${code}); claim retained for recovery.\n`);
  }

  private finalizePosixCommand(session: ProcessSession, success: boolean): void {
    const coordinator = this.executionCoordinator!;
    const claim = session.executionClaim!;
    try {
      coordinator.withManagedState((sqlite, handle) => {
        const identity = sqlite.prepare(`select o.id from alink_posix_command_claims a
          join execution_claims c on c.id=a.claim_id join console_operations o on o.id=a.operation_id
          where c.id=? and c.owner_id=? and c.kind='command' and c.execution_id is null
          and o.id=? and o.run_id=? and o.kind='command' and o.status in ('starting','running')`)
          .get(claim.id, coordinator.managedOwnerId, session.workOperationId, session.workRunId);
        if (!identity) throw new Error("POSIX_COMMAND_SETTLEMENT_IDENTITY_UNVERIFIED");
        this.recordWorkOperation(new WorkLedger(this.workStateDir!, handle), session, success);
        if (sqlite.prepare("delete from execution_claims where id=? and owner_id=?")
            .run(claim.id, coordinator.managedOwnerId).changes !== 1) {
          throw new Error("POSIX_COMMAND_SETTLEMENT_CLAIM_CHANGED");
        }
      });
    } catch (error) {
      this.quarantinePosixCommand(session, "POSIX_COMMAND_SETTLEMENT_UNVERIFIED", diagnosticError(error));
      return;
    }
    this.claims.delete(claim);
    session.executionClaim = undefined;
    if (this.shuttingDown && this.claims.size === 0) coordinator.close();
  }

  private endWorkOperation(session: ProcessSession, success: boolean): void {
    if (!session.workOperationId || !this.workStateDir) return;
    let ledger: WorkLedger | undefined;
    try {
      ledger = new WorkLedger(this.workStateDir);
      this.recordWorkOperation(ledger, session, success);
    } catch (error) {
      this.record(session, "process_accounting_failed", diagnosticError(error), "error");
      this.append(session, "Work accounting could not be finalized; reconcile the work run before marking it complete.\n");
    } finally {
      try { ledger?.close(); }
      catch (error) { this.record(session, "process_accounting_failed", diagnosticError(error), "error"); }
    }
  }

  private recordWorkOperation(ledger: WorkLedger, session: ProcessSession, success: boolean): void {
    ledger.endOperation(session.workOperationId!, success ? "completed" : "failed", [{
      label: success ? "Managed process exited successfully (not deployment acceptance)" : "Managed process failed; inspect state before retrying",
      reference: JSON.stringify({ version: 1, boundary: "process", sessionId: session.id, pid: process.pid,
        exitCode: session.exitCode ?? null, signal: session.signal ?? null, elapsedMs: Date.now() - session.startedAt,
        outputBytes: session.outputBytes, outputSha256: session.outputHash.copy().digest("hex"),
        logReference: { event: "process_finished", operationId: session.workOperationId, sessionId: session.id, pid: process.pid },
        outputRecovery: "metadata_only", hostAcknowledgment: "unknown", ...session.failure,
        terminationScope: session.posixCommand?.childStarted ? "root_exit_and_original_group_absent" : undefined,
        retry: "reconcile_before_replay" }),
      outcome: success ? "passed" : "failed",
    }]);
  }

  private record(session: ProcessSession, event: string, fields: Record<string, unknown> = {}, level: "info" | "warn" | "error" = "info"): void {
    try {
      this.options.diagnostics?.(event, { workspaceId: session.workspaceId, workRunId: session.workRunId,
        operationId: session.workOperationId, sessionId: session.id, elapsedMs: Date.now() - session.startedAt, ...fields }, level);
    } catch {}
  }

  private append(session: ProcessSession, output: string): void {
    session.outputBytes += Buffer.byteLength(output);
    session.outputHash.update(output);
    session.buffer.append(output);
  }

  private consume(session: ProcessSession, maxOutputTokens?: number): ProcessSnapshot {
    if (session.terminalReceipt) return { ...session.terminalReceipt, execution: { ...session.execution }, terminalReplay: true };
    const limit = boundedInteger(maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 100_000);
    const maxCharacters = Math.max(256, limit * 4);
    const buffered = session.buffer.drain(maxCharacters);
    this.record(session, "process_output_consumed", { running: session.running,
      returnedOutputBytes: Buffer.byteLength(buffered.output), outputTruncated: buffered.truncated || session.outputDrainTimedOut === true });

    const snapshot: ProcessSnapshot = {
      execution: { ...session.execution },
      phase: !session.running ? "closed" : session.rootExitedAt === undefined ? "running" : "root_exited_stdio_open",
      rootExitedElapsedMs: session.running && session.rootExitedAt !== undefined ? Date.now() - session.rootExitedAt : undefined,
      terminalReplay: false,
      outputScope: "since_previous_read",
      operationId: session.workOperationId,
      workRunId: session.workRunId,
      sessionId: session.id,
      executionId: session.executionId,
      claimId: session.posixCommand?.quarantined ? session.executionClaim?.id : undefined,
      resourceState: session.posixCommand?.quarantined ? "reconcile_required" : undefined,
      output: buffered.output,
      outputTruncated: buffered.truncated || session.outputDrainTimedOut === true,
      running: session.running,
      exitCode: session.exitCode,
      signal: session.signal,
      wallTimeMs: (session.finishedAt ?? Date.now()) - session.startedAt,
    };
    if (!session.running) session.terminalReceipt = { ...snapshot, execution: { ...snapshot.execution } };
    return snapshot;
  }

  private getOwnedSession(workspaceId: string, sessionId: number): ProcessSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown process session: ${sessionId}`);
    if (session.workspaceId !== workspaceId) {
      throw new Error(`Process session ${sessionId} does not belong to workspace ${workspaceId}.`);
    }
    return session;
  }

  private removeSession(sessionId: number): void {
    const session = this.sessions.get(sessionId);
    if (session?.cleanupTimer) clearTimeout(session.cleanupTimer);
    this.completedSessions.delete(sessionId);
    this.sessions.delete(sessionId);
  }
}
