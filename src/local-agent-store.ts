import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Result, type Result as BetterResult } from "better-result";
import { openDatabase, databasePath, type DatabaseHandle } from "./db/client.js";
import { AgentConflictError, AgentStoreError, isProgrammerDefect } from "./local-agent-errors.js";
import { recordAgentUsage, readAgentUsage, type AgentUsageObservation } from "./agent-usage.js";
import { decodeAgentProgress, type AgentActivity, type AgentProgress } from "./agent-progress.js";
import type { LocalAgentWriteMode } from "./local-agent-runtime.js";

export type LocalAgentStatus = "starting" | "queued" | "running" | "idle" | "error" | "stopped";
export type LocalAgentTurnStatus = "running" | "completed" | "failed" | "stopped";
export type AgentControlState = "devspace_active" | "interrupting" | "desktop_pending" | "desktop_owned" | "reconcile_required" | "terminal";

export interface AgentControlEvent {
  sequence: number;
  eventType: string;
  state: AgentControlState;
  providerThreadId?: string;
  providerTurnId?: string;
  createdAt: string;
}

export interface LocalAgentRecord {
  progress?: AgentProgress;
  id: string;
  workspaceId?: string;
  workspaceRoot: string;
  profileName: string;
  provider: string;
  model?: string;
  effort?: string;
  providerSessionId?: string;
  providerSessionWriteMode?: LocalAgentWriteMode;
  status: LocalAgentStatus;
  latestResponse?: string;
  error?: string;
  errorCode?: string;
  errorRetryable?: boolean;
  createdAt: string;
  updatedAt: string;
  contextKey?: string;
  contextSignature?: string;
  workItemId?: string;
  recoveryType?: "fresh_thread_handoff";
  parentProviderSessionId?: string;
  controlState: AgentControlState;
  providerTurnId?: string;
  controlRevision: number;
}

export type LocalAgentSummary = Pick<LocalAgentRecord, "id" | "status" | "provider">;

export interface CreateLocalAgentRecordInput {
  workspaceId?: string;
  workspaceRoot: string;
  profileName: string;
  provider: string;
  model?: string;
  effort?: string;
  contextKey?: string;
  contextSignature?: string;
  workItemId?: string;
}

export interface LocalAgentTurnState {
  id: number;
  agentId: string;
  status: LocalAgentTurnStatus;
  response?: string;
  error?: string;
  errorCode?: string;
  errorRetryable?: boolean;
}

export interface BeginLocalAgentTurnInput {
  prompt: string;
  model?: string;
  effort?: string;
}

export type FinishLocalAgentTurnInput =
  | { status: "completed"; response?: string; providerSessionId?: string; contextSignature?: string }
  | { status: "failed"; error: string; errorCode: string; errorRetryable: boolean }
  | { status: "stopped"; error?: string; errorCode?: string; errorRetryable?: boolean };

export interface BegunLocalAgentTurn {
  agent: LocalAgentRecord;
  turn: LocalAgentTurnState;
}

export interface LocalAgentWorkspaceScope {
  workspaceId?: string;
  workspaceRoot: string;
}

type LocalAgentListScope = Partial<LocalAgentWorkspaceScope>;

interface LocalAgentRow {
  progress: string | null;
  id: string;
  workspace_id: string | null;
  workspace_root: string;
  profile_name: string;
  provider: string;
  model: string | null;
  effort: string | null;
  provider_session_id: string | null;
  provider_session_write_mode: LocalAgentWriteMode | null;
  status: string;
  latest_response?: string | null;
  error: string | null;
  error_code: string | null;
  error_retryable: string | null;
  created_at: string;
  updated_at: string;
  context_key: string | null;
  context_signature: string | null;
  work_item_id: string | null;
  recovery_type: string | null;
  parent_provider_session_id: string | null;
  control_state: string;
  provider_turn_id: string | null;
  control_revision: number;
}

interface LocalAgentTurnRow {
  id: number;
  agent_id: string;
  status: string;
  response?: string | null;
  error: string | null;
  error_code: string | null;
  error_retryable: string | null;
}

type AgentPatch = Partial<Omit<LocalAgentRecord, "id" | "createdAt">>;
type AgentPatchField = keyof AgentPatch;
const AGENT_COLUMNS = {
  workspaceId: "workspace_id",
  workspaceRoot: "workspace_root",
  profileName: "profile_name",
  provider: "provider",
  model: "model",
  effort: "effort",
  providerSessionId: "provider_session_id",
  providerSessionWriteMode: "provider_session_write_mode",
  status: "status",
  latestResponse: "latest_response",
  error: "error",
  errorCode: "error_code",
  errorRetryable: "error_retryable",
  updatedAt: "updated_at",
  contextKey: "context_key",
  contextSignature: "context_signature",
  workItemId: "work_item_id",
  recoveryType: "recovery_type",
  parentProviderSessionId: "parent_provider_session_id",
  controlState: "control_state",
  providerTurnId: "provider_turn_id",
  controlRevision: "control_revision",
  progress: "progress",
} satisfies Record<AgentPatchField, string>;
const agentFields = Object.keys(AGENT_COLUMNS) as AgentPatchField[];
const AGENT_METADATA_COLUMNS = ["id", "created_at", ...agentFields
  .filter(field => field !== "latestResponse").map(field => AGENT_COLUMNS[field])].join(", ");

const TURN_STATE_COLUMNS = "id, agent_id, status, error, error_code, error_retryable";

export class LocalAgentStore {
  private database: DatabaseHandle;
  private ownsDatabase = true;

  constructor(readonly stateDir: string) {
    this.database = openDatabase(stateDir);
  }

  /**
   * Rebind before accepting turns. The coordinator owns the connection, and
   * managed session updates can join its claim and ledger transactions.
   */
  useSharedDatabase(database: DatabaseHandle): void {
    if (!this.ownsDatabase || this.database === database) {
      throw new Error("LOCAL_AGENT_STORE_ALREADY_BORROWED");
    }
    if (resolve(databasePath(this.stateDir)).toLowerCase() !==
        resolve(database.sqlite.name).toLowerCase()) {
      throw new Error("LOCAL_AGENT_STORE_DATABASE_PATH_MISMATCH");
    }
    this.database.close();
    this.database = database;
    this.ownsDatabase = false;
  }

  recordUsageResult(agentId: string, usage: AgentUsageObservation): BetterResult<void, AgentStoreError> {
    return storeResult("usage", () => recordAgentUsage(this.database.sqlite, agentId, usage));
  }

  usage(agentId: string) { return readAgentUsage(this.database.sqlite, agentId); }

  controlEvents(agentId: string, limit = 40): AgentControlEvent[] {
    const rows = this.database.sqlite.prepare(`select sequence,event_type,control_state,provider_thread_id,provider_turn_id,created_at
      from agent_control_events where agent_id=? order by sequence desc limit ?`).all(agentId, Math.max(1, Math.min(100, limit))) as Array<{
        sequence: number; event_type: string; control_state: string; provider_thread_id: string | null; provider_turn_id: string | null; created_at: string;
      }>;
    return rows.reverse().map((row) => ({ sequence: row.sequence, eventType: row.event_type,
      state: readControlState(row.control_state), providerThreadId: row.provider_thread_id ?? undefined,
      providerTurnId: row.provider_turn_id ?? undefined, createdAt: row.created_at }));
  }

  setControlState(agentId: string, state: AgentControlState, providerTurnId: string | null, eventType: string,
    omitResponse = false): LocalAgentRecord {
    return this.database.sqlite.transaction(() => {
      const current = this.getById(agentId, omitResponse);
      if (!current) throw new Error(`Unknown subagent id: ${agentId}`);
      const now = new Date().toISOString();
      this.database.sqlite.prepare(`update local_agent_sessions set control_state=?,provider_turn_id=?,control_revision=control_revision+1,updated_at=? where id=?`)
        .run(state, providerTurnId, now, agentId);
      this.database.sqlite.prepare(`insert into agent_control_events(agent_id,event_type,control_state,provider_thread_id,provider_turn_id,created_at)
        values(?,?,?,?,?,?)`).run(agentId, eventType, state, current.providerSessionId ?? null, providerTurnId, now);
      return { ...current, controlState: state, providerTurnId: providerTurnId ?? undefined,
        controlRevision: current.controlRevision + 1, updatedAt: now };
    }).immediate();
  }

  reserveControlRequest(agentId: string, requestKey: string, requestHash: string, action: string): unknown | undefined {
    return this.database.sqlite.transaction(() => {
      const old = this.database.sqlite.prepare(`select request_hash,status,receipt from agent_control_requests where agent_id=? and request_key=?`)
        .get(agentId, requestKey) as { request_hash: string; status: string; receipt: string | null } | undefined;
      if (old) {
        if (old.request_hash !== requestHash) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
          operation: "control_identity", retryable: false, message: "Control request key already belongs to a different request." });
        if (old.status === "completed" && old.receipt) return JSON.parse(old.receipt);
        if (old.status === "rejected") throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
          operation: "control_rejected", retryable: false, message: "The prior control request was rejected and will not be replayed." });
        throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId, operation: "control_reconciliation", retryable: false,
          message: "The prior control request has no confirmed result. Reconcile the active turn; it will not be replayed automatically." });
      }
      const now = new Date().toISOString();
      this.database.sqlite.prepare(`insert into agent_control_requests(agent_id,request_key,request_hash,action,status,created_at,updated_at)
        values(?,?,?,?,?,?,?)`).run(agentId, requestKey, requestHash, action, "pending", now, now);
      return undefined;
    }).immediate();
  }

  completeControlRequest(agentId: string, requestKey: string, receipt: unknown, status: "completed" | "rejected" | "reconcile_required" = "completed"): void {
    this.database.sqlite.prepare(`update agent_control_requests set status=?,receipt=?,updated_at=? where agent_id=? and request_key=?`)
      .run(status, JSON.stringify(receipt), new Date().toISOString(), agentId, requestKey);
  }

  recordActivityResult(agentId: string, activity: AgentActivity): BetterResult<void, AgentStoreError> {
    return storeResult("activity", () => {
      const row = this.database.sqlite.prepare(
        "select progress from local_agent_sessions where id=? and status='running'",
      ).get(agentId) as { progress: string | null } | undefined;
      if (!row?.progress) return;
      const previous = decodeAgentProgress(JSON.parse(row.progress));
      if (!previous) return;
      const now = new Date().toISOString();
      const next = decodeAgentProgress({ ...previous, phase: activity.phase,
        toolCategory: activity.phase === "tool" ? activity.toolCategory : undefined, lastActivityAt: now });
      if (!next) return;
      // Coalesce identical activity to at most one persisted heartbeat per second.
      if (next.phase === previous.phase && next.toolCategory === previous.toolCategory &&
        Date.parse(now) - Date.parse(previous.lastActivityAt) < 1000) return;
      this.database.sqlite.prepare("update local_agent_sessions set progress=? where id=? and status='running' and progress=?")
        .run(JSON.stringify(next), agentId, row.progress);
    });
  }

  list(scope: LocalAgentListScope = {}): LocalAgentRecord[] {
    return (this.selectList(scope, "*") as LocalAgentRow[]).map(rowToLocalAgentRecord);
  }

  listResult(scope: LocalAgentListScope = {}): BetterResult<LocalAgentRecord[], AgentStoreError> {
    return storeResult("list", () => this.list(scope));
  }

  listSummaries(scope: LocalAgentWorkspaceScope, limit: number): BetterResult<LocalAgentSummary[], AgentStoreError> {
    return storeResult("list", () =>
      (this.selectList(scope, "id, status, provider", limit) as Pick<LocalAgentRow, "id" | "provider" | "status">[])
        .map(({ id, status, provider }) => ({ id, status: readStatus(status), provider })));
  }

  private selectList(scope: LocalAgentListScope, columns: "*" | "id, status, provider", limit?: number): unknown[] {
    const filters: string[] = [], parameters: Array<string | number> = [];
    if (scope.workspaceId) {
      filters.push("workspace_id=?");
      parameters.push(scope.workspaceId);
    }
    if (scope.workspaceRoot) {
      filters.push("workspace_root=?");
      parameters.push(resolve(scope.workspaceRoot));
    }
    const where = filters.length ? " where " + filters.join(" and ") : "";
    if (limit !== undefined) parameters.push(limit);
    return this.database.sqlite.prepare(`select ${columns} from local_agent_sessions${where}
      order by updated_at desc${limit === undefined ? "" : " limit ?"}`).all(...parameters);
  }

  create(input: CreateLocalAgentRecordInput): LocalAgentRecord {
    const now = new Date().toISOString();
    const record: LocalAgentRecord = {
      id: `agt_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
      workspaceId: input.workspaceId,
      workspaceRoot: resolve(input.workspaceRoot),
      profileName: input.profileName,
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      contextKey: input.contextKey,
      contextSignature: input.contextSignature,
      workItemId: input.workItemId,
      status: "starting",
      controlState: "terminal",
      controlRevision: 0,
      createdAt: now,
      updatedAt: now,
    };

    this.database.sqlite
      .prepare(
        `insert into local_agent_sessions (
          id,
          workspace_id,
          workspace_root,
          profile_name,
          provider,
          model,
          effort,
          status,
          created_at,
          updated_at,
          context_key,
          context_signature,
          work_item_id
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.workspaceId ?? null,
        record.workspaceRoot,
        record.profileName,
        record.provider,
        record.model ?? null,
        record.effort ?? null,
        record.status,
        record.createdAt,
        record.updatedAt,
        record.contextKey ?? null,
        record.contextSignature ?? null,
        record.workItemId ?? null,
      );

    return record;
  }

  createResult(input: CreateLocalAgentRecordInput): BetterResult<LocalAgentRecord, AgentStoreError> {
    return storeResult("create", () => this.create(input));
  }

  createTaskResult(input: CreateLocalAgentRecordInput, task?: { key: string; hash: string; canonicalRoot: string },
    reuseContext = true, maximumNewSessions = 3):
    BetterResult<{ record: LocalAgentRecord; reused: boolean; resumedContext?: boolean }, AgentStoreError | AgentConflictError> {
    try {
      const readTask = task && this.database.sqlite.prepare<
        [string, string, string, string, string], LocalAgentRow & { keyed_agent_id: string; request_hash: string }
      >(`select s.*, k.agent_id as keyed_agent_id, k.request_hash from agent_task_keys k
        left join local_agent_sessions s on s.id=k.agent_id and k.request_hash=?
        where k.workspace_root=? and k.workspace_scope=? and k.target=? and k.task_key=?`);
      const replay = () => {
        if (!task || !readTask) return;
        const existing = readTask.get(task.hash, task.canonicalRoot, input.workspaceId ?? "", input.profileName, task.key);
        if (!existing) return;
        if (existing.request_hash !== task.hash) throw new AgentConflictError({
          code: "AGENT_CONFLICT", agentId: existing.keyed_agent_id, operation: "task_identity", retryable: false,
          message: `Task key already belongs to ${existing.keyed_agent_id}. Use continue for related follow-up work; do not overwrite or replay the original request.`,
        });
        if (!existing.id) throw new Error("Task identity references a missing agent.");
        return { record: rowToLocalAgentRecord(existing), reused: true };
      };
      return Result.ok(replay() ?? this.database.sqlite.transaction(() => {
        const existing = replay();
        if (existing) return existing;
        let record: LocalAgentRecord | undefined;
        let resumedContext = false;
        if (reuseContext && input.contextKey && input.workItemId && input.contextSignature) {
          const found = this.database.sqlite.prepare(`select ${AGENT_METADATA_COLUMNS} from local_agent_sessions where workspace_root = ?
            and coalesce(workspace_id, '') = ? and profile_name = ? and work_item_id = ? and context_key = ?
            and context_signature = ? and status in ('starting', 'queued', 'running', 'idle', 'error', 'stopped')
            and not (status = 'error' and coalesce(error, '') like '%PAGINATED_HISTORY_UNSUPPORTED%')
            order by updated_at desc limit 1`)
            .get(resolve(input.workspaceRoot), input.workspaceId ?? "", input.profileName, input.workItemId,
              input.contextKey, input.contextSignature) as LocalAgentRow | undefined;
          if (found) {
            if (["desktop_owned", "reconcile_required"].includes(found.control_state)) throw new AgentConflictError({
              code: "AGENT_CONFLICT", agentId: found.id, operation: "control_owner", retryable: false,
              message: found.control_state === "desktop_owned"
                ? "Codex Desktop owns the related thread; return control before starting related work."
                : "The related thread requires control reconciliation before reuse." });
            if (!["idle", "error", "stopped"].includes(found.status)) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId: found.id,
              operation: "context_affinity", retryable: true,
              message: "The related session is occupied. Observe it, then continue; do not create another copy of its context." });
            if (found.provider_session_id) {
              // An explicit new task may resume a terminal context even after a
              // provider failure. Keep its identity; never silently fork around
              // quota, history, or reconciliation checks in the normal run path.
              record = this.update(found.id, { status: "starting" });
              resumedContext = true;
            }
          }
        }
        if (!record) {
          if (input.workItemId) {
            const used = (this.database.sqlite.prepare(`select count(*) as n from local_agent_sessions where workspace_root = ?
              and coalesce(workspace_id, '') = ? and work_item_id = ? and (status != 'stopped' or provider_session_id is not null)`)
              .get(resolve(input.workspaceRoot), input.workspaceId ?? "", input.workItemId) as { n: number }).n;
            if (used >= maximumNewSessions) throw new AgentConflictError({ code: "AGENT_CONFLICT", operation: "session_budget", retryable: false,
              message: "New-session budget reached for this work item. Reuse a related session or explicitly adjust the configured budget." });
          }
          record = this.create(input);
        }
        if (task) this.database.sqlite.prepare(`insert into agent_task_keys
          (workspace_root, workspace_scope, target, task_key, request_hash, agent_id) values (?, ?, ?, ?, ?, ?)`)
          .run(task.canonicalRoot, input.workspaceId ?? "", input.profileName, task.key, task.hash, record.id);
        return { record, reused: false, resumedContext };
      }).immediate());
    } catch (error) {
      return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("task_identity", error));
    }
  }

  reserveContinueResult(agentId: string, key: string, hash: string): BetterResult<boolean, AgentConflictError | AgentStoreError> {
    try {
      const readKey = this.database.sqlite.prepare<[string, string], { request_hash: string }>(
        "select request_hash from agent_continue_keys where agent_id=? and request_key=?",
      );
      const replay = () => {
        const existing = readKey.get(agentId, key);
        if (existing && existing.request_hash !== hash) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
          operation: "continue_identity", retryable: false, message: "Continuation key already belongs to a different request." });
        return existing !== undefined;
      };
      return Result.ok(replay() || this.database.sqlite.transaction(() => {
        if (replay()) return true;
        const record = this.getById(agentId, true);
        if (!record || ["starting", "queued", "running"].includes(record.status)) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
          operation: "continue", retryable: true, message: "This session already has pending work. Observe it before continuing." });
        this.database.sqlite.prepare("insert into agent_continue_keys(agent_id, request_key, request_hash) values (?, ?, ?)").run(agentId, key, hash);
        this.updateSession(record, { status: "starting" });
        return false;
      }).immediate());
    } catch (error) { return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("continue_identity", error)); }
  }

  getById(id: string, omitResponse = false): LocalAgentRecord | undefined {
    const columns = omitResponse ? AGENT_METADATA_COLUMNS : "*";
    const exact = this.database.sqlite.prepare(`select ${columns} from local_agent_sessions where id = ?`)
      .get(id) as LocalAgentRow | undefined;
    return exact ? rowToLocalAgentRecord(exact) : undefined;
  }

  getByIdResult(id: string, omitResponse = false): BetterResult<LocalAgentRecord | undefined, AgentStoreError> {
    return storeResult("get", () => this.getById(id, omitResponse));
  }

  /**
   * Compatibility alias for callers that already use the store directly.
   * Identity lookup is exact and never falls back to provider session IDs.
   */
  get(id: string): LocalAgentRecord | undefined {
    return this.getById(id);
  }

  update(id: string, patch: AgentPatch, omitResponse = false): LocalAgentRecord {
    const current = this.getById(id, omitResponse || Object.hasOwn(patch, "latestResponse"));
    if (!current) throw new Error(`Unknown subagent id: ${id}`);
    const updated = this.updateSession(current, patch);
    if (omitResponse) delete updated.latestResponse;
    return updated;
  }

  private updateSession(current: LocalAgentRecord, patch: AgentPatch): LocalAgentRecord {
    const updated: LocalAgentRecord = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const changes = { ...patch, updatedAt: updated.updatedAt };
    if (patch.status && (patch.status !== current.status || patch.status === "starting" || !current.progress)) {
      const reset = patch.status === "starting" || !current.progress || ["idle", "error", "stopped"].includes(current.status);
      const startedAt = reset ? updated.updatedAt : current.progress!.startedAt;
      changes.progress = updated.progress = { startedAt, lastActivityAt: updated.updatedAt,
        admittedAt: patch.status === "running" ? (reset ? updated.updatedAt : current.progress?.admittedAt ?? updated.updatedAt)
          : reset ? undefined : current.progress?.admittedAt,
        phase: patch.status === "queued" ? "queued" : patch.status === "starting" ? "preparing"
          : patch.status === "running" ? "provider" : "finished" };
    }

    const fields = agentFields.filter(field => Object.hasOwn(changes, field));
    const assignments = fields.map(field => AGENT_COLUMNS[field] + "=?").join(", ");
    this.database.sqlite.prepare(`update local_agent_sessions set ${assignments} where id=?`)
      .run(...fields.map(field => agentColumnValue(updated, field)), current.id);
    return updated;
  }

  updateResult(
    id: string,
    patch: AgentPatch,
    omitResponse = false,
  ): BetterResult<LocalAgentRecord, AgentStoreError> {
    return storeResult("update", () => this.update(id, patch, omitResponse));
  }

  beginTurn(agentId: string, input: BeginLocalAgentTurnInput): BegunLocalAgentTurn {
    return this.database.sqlite.transaction((): BegunLocalAgentTurn => {
      const row = this.database.sqlite.prepare<[string], LocalAgentRow>(`select ${AGENT_METADATA_COLUMNS},
        case when status <> 'running' then latest_response end as latest_response
        from local_agent_sessions where id = ?`).get(agentId);
      if (!row) throw new Error(`Unknown subagent id: ${agentId}`);
      const current = rowToLocalAgentRecord(row);
      if (current.status === "running") {
        throw new Error(`Subagent ${agentId} already has a running turn.`);
      }
      const agent = this.updateSession(current, {
        status: "running",
        model: input.model,
        effort: input.effort,
        error: undefined,
        errorCode: undefined,
        errorRetryable: undefined,
      });
      const result = this.database.sqlite
        .prepare(
          `insert into local_agent_turns (
            agent_id,
            prompt,
            status,
            created_at
          ) values (?, ?, 'running', ?)`,
        )
        .run(agentId, input.prompt, agent.updatedAt);
      return { agent, turn: { id: Number(result.lastInsertRowid), agentId, status: "running" } };
    }).immediate();
  }

  beginTurnResult(
    agentId: string,
    input: BeginLocalAgentTurnInput,
  ): BetterResult<BegunLocalAgentTurn, AgentStoreError> {
    return storeResult("begin_turn", () => this.beginTurn(agentId, input));
  }

  finishTurn(
    agentId: string,
    turnId: number,
    completion: FinishLocalAgentTurnInput,
  ): LocalAgentRecord {
    return this.database.sqlite.transaction(() => {
      const turn = this.getTurnById(turnId, true);
      if (!turn || turn.agentId !== agentId) {
        throw new Error(`Unknown turn ${turnId} for subagent ${agentId}.`);
      }
      if (turn.status !== "running") {
        throw new Error(`Turn ${turnId} for subagent ${agentId} is already ${turn.status}.`);
      }
      const completed = completion.status === "completed";
      const currentAgent = this.getById(agentId, completed);
      if (!currentAgent) throw new Error(`Unknown subagent id: ${agentId}`);

      const completedAt = new Date().toISOString();
      this.database.sqlite
        .prepare(
          `update local_agent_turns set
            status = ?,
            response = ?,
            error = ?,
            error_code = ?,
            error_retryable = ?,
            completed_at = ?
           where id = ? and agent_id = ?`,
        )
        .run(
          completion.status,
          completed ? completion.response ?? null : null,
          completed ? null : completion.error ?? null,
          completed ? null : completion.errorCode ?? null,
          completed || completion.errorRetryable === undefined
            ? null
            : String(completion.errorRetryable),
          completedAt,
          turnId,
          agentId,
        );

      if (completed) {
        return this.updateSession(currentAgent, {
          providerSessionId: completion.providerSessionId ?? currentAgent.providerSessionId,
          contextSignature: completion.contextSignature ?? currentAgent.contextSignature,
          status: "idle",
          latestResponse: completion.response,
          error: undefined,
          errorCode: undefined,
          errorRetryable: undefined,
        });
      }
      return this.updateSession(currentAgent, {
        status: completion.status === "failed" ? "error" : "stopped",
        error: completion.error,
        errorCode: completion.errorCode,
        errorRetryable: completion.errorRetryable,
      });
    }).immediate();
  }

  finishTurnResult(
    agentId: string,
    turnId: number,
    completion: FinishLocalAgentTurnInput,
  ): BetterResult<LocalAgentRecord, AgentStoreError> {
    return storeResult("finish_turn", () => this.finishTurn(agentId, turnId, completion));
  }

  getTurnById(turnId: number, omitResponse = false): LocalAgentTurnState | undefined {
    const columns = omitResponse ? TURN_STATE_COLUMNS : TURN_STATE_COLUMNS + ", response";
    const row = this.database.sqlite
      .prepare(`select ${columns} from local_agent_turns where id = ? limit 1`)
      .get(turnId) as LocalAgentTurnRow | undefined;
    return row ? rowToLocalAgentTurnState(row) : undefined;
  }

  getTurnByIdResult(
    turnId: number,
    omitResponse = false,
  ): BetterResult<LocalAgentTurnState | undefined, AgentStoreError> {
    return storeResult("get_turn", () => this.getTurnById(turnId, omitResponse));
  }

  getLatestTurn(agentId: string, omitResponse = false): LocalAgentTurnState | undefined {
    const columns = omitResponse ? TURN_STATE_COLUMNS : TURN_STATE_COLUMNS + ", response";
    const row = this.database.sqlite
      .prepare(`select ${columns} from local_agent_turns where agent_id = ? order by id desc limit 1`)
      .get(agentId) as LocalAgentTurnRow | undefined;
    return row ? rowToLocalAgentTurnState(row) : undefined;
  }

  getLatestTurnResult(
    agentId: string,
    omitResponse = false,
  ): BetterResult<LocalAgentTurnState | undefined, AgentStoreError> {
    return storeResult("get_latest_turn", () => this.getLatestTurn(agentId, omitResponse));
  }

  reconcileActiveRuns(message = "DevSpace restarted while this agent turn was running."): number {
    return this.database.sqlite.transaction(() => {
      const now = new Date().toISOString();
      this.database.sqlite.prepare(`update local_agent_sessions
        set control_state='reconcile_required', control_revision=control_revision+1, updated_at=?
        where control_state in ('devspace_active','interrupting','desktop_pending')`).run(now);
      this.database.sqlite
        .prepare(
          `update local_agent_turns
           set status = 'failed', error = ?, error_code = 'DAEMON_UNAVAILABLE',
               error_retryable = 'true', completed_at = ?
           where status = 'running'`,
        )
        .run(message, now);
      const result = this.database.sqlite
        .prepare(
          `update local_agent_sessions
           set status = 'error', error = ?, error_code = 'DAEMON_UNAVAILABLE', error_retryable = 'true', updated_at = ?
            where status in ('starting', 'queued', 'running')`,
        )
        .run(message, now);
      return Number(result.changes);
    }).immediate();
  }

  reconcileActiveRunsResult(
    message = "DevSpace restarted while this agent turn was running.",
  ): BetterResult<number, AgentStoreError> {
    return storeResult("reconcile_active_runs", () => this.reconcileActiveRuns(message));
  }

  close(): void {
    if (this.ownsDatabase) this.database.close();
  }

}

function agentColumnValue(record: LocalAgentRecord, field: AgentPatchField): string | number | null {
  switch (field) {
    case "workspaceRoot": return resolve(record.workspaceRoot);
    case "errorRetryable": return record.errorRetryable === undefined ? null : String(record.errorRetryable);
    case "progress": return record.progress ? JSON.stringify(decodeAgentProgress(record.progress)) ?? null : null;
    default: return record[field] ?? null;
  }
}

function rowToLocalAgentRecord(row: LocalAgentRow): LocalAgentRecord {
  return {
    progress: row.progress ? decodeAgentProgress(JSON.parse(row.progress)) : undefined,
    id: row.id,
    workspaceId: row.workspace_id ?? undefined,
    workspaceRoot: row.workspace_root,
    profileName: row.profile_name,
    provider: row.provider,
    model: row.model ?? undefined,
    effort: row.effort ?? undefined,
    providerSessionId: row.provider_session_id ?? undefined,
    providerSessionWriteMode: row.provider_session_write_mode ?? undefined,
    status: readStatus(row.status),
    latestResponse: row.latest_response ?? undefined,
    error: row.error ?? undefined,
    errorCode: row.error_code ?? undefined,
    errorRetryable: readOptionalBoolean(row.error_retryable),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    contextKey: row.context_key ?? undefined,
    contextSignature: row.context_signature ?? undefined,
    workItemId: row.work_item_id ?? undefined,
    recoveryType: row.recovery_type === "fresh_thread_handoff" ? row.recovery_type : undefined,
    parentProviderSessionId: row.parent_provider_session_id ?? undefined,
    controlState: readControlState(row.control_state),
    providerTurnId: row.provider_turn_id ?? undefined,
    controlRevision: row.control_revision,
  };
}

function readControlState(value: string): AgentControlState {
  if (["devspace_active", "interrupting", "desktop_pending", "desktop_owned", "reconcile_required", "terminal"].includes(value)) {
    return value as AgentControlState;
  }
  return "reconcile_required";
}

function rowToLocalAgentTurnState(row: LocalAgentTurnRow): LocalAgentTurnState {
  return {
    id: row.id,
    agentId: row.agent_id,
    status: readTurnStatus(row.status),
    response: row.response ?? undefined,
    error: row.error ?? undefined,
    errorCode: row.error_code ?? undefined,
    errorRetryable: readOptionalBoolean(row.error_retryable),
  };
}

function readTurnStatus(status: string): LocalAgentTurnStatus {
  if (status === "running" || status === "completed" || status === "failed" || status === "stopped") {
    return status;
  }
  throw new Error(`Invalid stored local agent turn status: ${status}`);
}

function readOptionalBoolean(value: string | null): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function storeResult<T>(operation: string, run: () => T): BetterResult<T, AgentStoreError> {
  try {
    return Result.ok(run());
  } catch (cause) {
    if (isProgrammerDefect(cause)) throw cause;
    return Result.err(new AgentStoreError(operation, cause));
  }
}

function readStatus(status: string): LocalAgentStatus {
  if (
    status === "starting" ||
    status === "queued" ||
    status === "running" ||
    status === "idle" ||
    status === "error" ||
    status === "stopped"
  ) {
    return status;
  }
  return "error";
}
