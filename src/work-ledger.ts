import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Statement } from "better-sqlite3";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { canonicalExecutionRoot } from "./execution-coordinator.js";
import { tokenGrowth, type AgentUsageObservation, type TokenCounts } from "./agent-usage.js";
import { managedSessionTitle } from "./managed-session-title.js";

export type UsageQuality = "complete" | "partial" | "unavailable" | "not_used";
export type WorkOrigin = {
  entryPoint: "chatgpt_mcp" | "other_mcp" | "devspace_cli" | "console" | "legacy_unknown";
  clientLabel?: string; clientIdHash?: string; conversationHash?: string;
  modelLabel?: string; evidence: "server_entry" | "client_reported" | "historical_association";
};
export interface Evidence { label: string; reference: string; outcome: "passed" | "failed" | "not_run" }
export interface WorkRunRow {
  id: string; project_id: string; item_id: string; workspace_id: string | null;
  run_key: string; request_hash: string; origin: string; status: string; acceptance: string;
  summary: string; evidence: string; revision: number; created_at: string; finished_at: string | null;
  title?: string;
}
export interface ProjectRow { id: string; root: string; name: string; created_at: string }
export interface ManagedThreadRow {
  id: string; project_id: string; agent_id: string; instance_id: string; thread_id: string;
  created_here: number; identity_verified: number; origin: string; title: string; name_status: string;
  external_activity: number; protected: number; archive_state: string; revision: number;
  created_at: string; updated_at: string;
}
export interface ExecutionRow {
  id: string; run_id: string; agent_id: string; provider: string; managed_thread_id: string | null;
  provider_turn_id: string | null; status: string; requested: number; provider_finished: number;
  baseline: string | null; cumulative: string | null; delta: string | null; usage_quality: UsageQuality;
  boundary_reason: string; requested_model: string | null; requested_effort: string | null;
  created_at: string; finished_at: string | null;
}
export interface ProviderThreadObservation {
  instanceId: string; identityVerified: boolean; threadId: string; createdHere: boolean;
  priorTurnIds: string[] | null; priorTurnsClosed: boolean; title?: string;
}
const now = () => new Date().toISOString();
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const projectIdForRoot = (root: string) => `prj_${digest(root).slice(0, 24)}`;
const zero = (): TokenCounts => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
const active = (status: string) => ["starting", "queued", "running"].includes(status);

function usageDelta(total: TokenCounts, baseline: TokenCounts | null, zeroMissing = false): TokenCounts | null {
  if (!baseline || !(total.inputTokens >= baseline.inputTokens && total.outputTokens >= baseline.outputTokens
      && total.totalTokens >= baseline.totalTokens)) return null;
  return tokenGrowth(total, baseline, zeroMissing) as TokenCounts;
}

/** Called inside the same immediate transaction that releases the exact command claim. */
export function failInterruptedCommand(sqlite: DatabaseHandle["sqlite"], operationId: string, runId: string,
  timestamp: string, recovery: Record<string, unknown>): void {
  const evidence = JSON.stringify([{
    label: "Interrupted command recovered; verify side effects before retrying",
    reference: JSON.stringify({ ...recovery, operationId, replay: "forbidden_without_explicit_reconciliation" }), outcome: "failed",
  }]);
  const ended = sqlite.prepare(`update console_operations set status='failed',evidence=?,finished_at=?
    where id=? and run_id=? and kind='command' and status in ('starting','queued','running')
    and exists (select 1 from console_work_runs where id=? and status='running')`)
    .run(evidence, timestamp, operationId, runId, runId);
  if (ended.changes !== 1) throw new Error("RECOVERY_COMMAND_OPERATION_IDENTITY_CONFLICT");

  const closed = sqlite.prepare(`update console_work_runs set status='failed',acceptance='failed',
    summary=case when summary='' then 'A managed command was interrupted.' else summary end,
    evidence=case when evidence='[]' then ? else json_insert(evidence,'$[#]',json_extract(?,'$[0]')) end,
    finished_at=?,revision=revision+1 where id=? and status='running'
    and not exists (select 1 from console_operations where run_id=? and status in ('starting','queued','running'))
    and not exists (select 1 from console_executions where run_id=?
      and status in ('starting','queued','running','reconciliation_required'))`)
    .run(evidence, evidence, timestamp, runId, runId, runId);
  if (closed.changes === 0) sqlite.prepare("update console_work_runs set revision=revision+1 where id=?").run(runId);
}

/** Work/task accounting is separate from model sessions. No model calls occur here. */
export class WorkLedger {
  readonly database: DatabaseHandle;
  private readonly ownsDatabase: boolean;
  private savedUsage?: Statement<[string, string, string], string | null>;
  constructor(readonly stateDir: string, borrowedDatabase?: DatabaseHandle) {
    this.database = borrowedDatabase ?? openDatabase(stateDir);
    this.ownsDatabase = !borrowedDatabase;
  }
  close(): void { if (this.ownsDatabase) this.database.close(); }
  get db(): DatabaseHandle["sqlite"] { return this.database.sqlite; }

  project(root: string, name?: string): ProjectRow {
    if (name !== undefined && (!name.trim() || name.length > 200)) throw new Error("Project name must contain 1–200 characters.");
    const canonical = canonicalExecutionRoot(root);
    const projectId = projectIdForRoot(canonical);
    this.db.prepare("insert or ignore into console_projects(id, root, name, created_at) values (?,?,?,?)")
      .run(projectId, canonical, basename(root), now());
    if (name !== undefined) this.db.prepare("update console_projects set name = ? where id = ?").run(name.trim(), projectId);
    return this.getProject(projectId);
  }
  getProject(projectId: string): ProjectRow {
    const row = this.db.prepare("select * from console_projects where id=?").get(projectId) as ProjectRow | undefined;
    if (!row) throw new Error("Project not found.");
    return row;
  }
  begin(input: { root: string; workspaceId?: string; workItemId: string; runKey: string; title: string; origin: WorkOrigin }): WorkRunRow {
    for (const key of [input.workItemId, input.runKey]) if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(key)) throw new Error("Invalid work identity.");
    const title = input.title.trim().slice(0, 200);
    if (!title) throw new Error("A work title is required.");
    const identity = (projectId: string) => ({
      itemId: `work_${digest([projectId, input.workItemId]).slice(0, 24)}`,
      requestHash: digest([projectId, input.workItemId, input.runKey, title, input.workspaceId ?? null, input.origin]),
    });
    const readRun = this.db.prepare<[string, string], WorkRunRow>("select * from console_work_runs where item_id=? and run_key=?");
    const replay = ({ itemId, requestHash }: ReturnType<typeof identity>) => {
      const existing = readRun.get(itemId, input.runKey);
      if (existing && existing.request_hash !== requestHash) throw new Error("Work request key belongs to different inputs.");
      return existing;
    };
    // A replay can use the committed row while another connection is writing.
    const committedKey = identity(projectIdForRoot(canonicalExecutionRoot(input.root)));
    return replay(committedKey) ?? this.db.transaction(() => {
      const project = this.project(input.root);
      const key = identity(project.id);
      const existing = replay(key);
      if (existing) return existing;
      this.db.prepare("insert or ignore into console_work_items(id,project_id,item_key,title,created_at) values (?,?,?,?,?)")
        .run(key.itemId, project.id, input.workItemId, title, now());
      const runId = id("run");
      this.db.prepare(`insert into console_work_runs(id,project_id,item_id,workspace_id,run_key,request_hash,origin,created_at)
        values(?,?,?,?,?,?,?,?)`).run(runId, project.id, key.itemId, input.workspaceId ?? null, input.runKey, key.requestHash, JSON.stringify(input.origin), now());
      return this.run(runId);
    }).immediate();
  }
  run(runId: string): WorkRunRow {
    const row = this.db.prepare(`select r.*, i.title from console_work_runs r join console_work_items i on r.item_id=i.id where r.id=?`)
      .get(runId) as WorkRunRow | undefined;
    if (!row) throw new Error("Work run not found.");
    return row;
  }
  requireScope(runId: string, root: string, workspaceId?: string): WorkRunRow {
    const row = this.run(runId);
    if (this.getProject(row.project_id).root !== canonicalExecutionRoot(root) ||
      (row.workspace_id !== null && row.workspace_id !== workspaceId)) throw new Error("Work run is outside this workspace scope.");
    return row;
  }

  agentWorkRun(input: { agentId: string; root: string; workspaceId?: string; workRunId?: string; workItemId?: string }): WorkRunRow {
    this.assertAgentUsable(input.agentId);
    if (input.workRunId) return this.requireScope(input.workRunId, input.root, input.workspaceId);
    const latest = this.latestExecution(input.agentId);
    const previous = latest && this.run(latest.run_id);
    if (previous?.status === "running" && JSON.parse(previous.origin).entryPoint === "devspace_cli") {
      return this.requireScope(previous.id, input.root, input.workspaceId);
    }
    return this.begin({ root: input.root, workspaceId: input.workspaceId,
      workItemId: input.workItemId ?? `agent-${input.agentId}`, runKey: `cli-${randomUUID()}`,
      title: `DevSpace · ${input.workItemId ?? input.agentId}`.slice(0, 160),
      origin: { entryPoint: "devspace_cli", evidence: "server_entry" } });
  }
  touch(runId: string): void { this.db.prepare("update console_work_runs set revision=revision+1 where id=?").run(runId); }

  operation(input: { runId: string; requestKey: string; kind: string; label: string; status: string; evidence?: Evidence[] }): string {
    return this.db.transaction(() => {
      const run = this.run(input.runId);
      if (run.status !== "running") throw new Error("Cannot add operations to a closed work run.");
      const evidence = validateEvidence(input.evidence ?? []);
      const previous = this.db.prepare("select * from console_operations where run_id=? and request_key=?")
        .get(input.runId, input.requestKey) as { id: string; kind: string; label: string; status: string; evidence: string } | undefined;
      if (previous) {
        if (previous.kind !== input.kind || previous.label !== input.label || previous.status !== input.status || previous.evidence !== JSON.stringify(evidence)) {
          throw new Error("Operation request key cannot be reused with different evidence.");
        }
        return previous.id;
      }
      const operationId = id("op");
      this.db.prepare(`insert into console_operations(id,run_id,request_key,kind,label,status,evidence,created_at,finished_at) values(?,?,?,?,?,?,?,?,?)`)
        .run(operationId, input.runId, input.requestKey.slice(0, 160), input.kind.slice(0, 64), input.label.slice(0, 200),
          input.status, JSON.stringify(evidence), now(), active(input.status) ? null : now());
      this.touch(input.runId); return operationId;
    }).immediate();
  }
  endOperation(operationId: string, status: "completed" | "failed", evidence: Evidence[] = []): void {
    const op = this.db.prepare("select run_id,status from console_operations where id=?").get(operationId) as { run_id: string; status: string } | undefined;
    if (!op || !active(op.status)) return;
    this.db.prepare("update console_operations set status=?, evidence=?, finished_at=? where id=?")
      .run(status, JSON.stringify(validateEvidence(evidence)), now(), operationId);
    this.touch(op.run_id);
  }

  beginExecution(input: { runId: string; agentId: string; provider: string; model?: string; effort?: string }): string {
    return this.db.transaction(() => {
    const run = this.run(input.runId);
    if (run.status !== "running") throw new Error("Work run has closed; begin a new run before invoking a provider.");
    this.assertAgentUsable(input.agentId);
    const executionId = id("exec");
    this.db.prepare(`insert into console_executions(id,run_id,agent_id,provider,status,requested_model,requested_effort,created_at)
      values(?,?,?,?,?,?,?,?)`).run(executionId, run.id, input.agentId, input.provider, "queued", input.model ?? null, input.effort ?? null, now());
    this.touch(run.id); return executionId;
    }).immediate();
  }
  execution(executionId: string): ExecutionRow {
    const row = this.db.prepare("select * from console_executions where id=?").get(executionId) as ExecutionRow | undefined;
    if (!row) throw new Error("Execution not found.");
    return row;
  }
  latestExecution(agentId: string): ExecutionRow | undefined {
    return this.db.prepare("select * from console_executions where agent_id=? order by rowid desc limit 1").get(agentId) as ExecutionRow | undefined;
  }

  saveResponse(executionId: string, response: string): void {
    this.execution(executionId);
    this.db.prepare("insert or ignore into execution_responses(execution_id,response,sha256,bytes) values(?,?,?,?)")
      .run(executionId, response, createHash("sha256").update(response).digest("hex"), Buffer.byteLength(response));
  }

  latestSuccessfulResponse(agentId: string, runId: string) {
    return this.db.prepare(`select e.id as executionId, r.response from console_executions e
      left join execution_responses r on r.execution_id=e.id
      where e.agent_id=? and e.run_id=? and e.status='completed' order by e.rowid desc limit 1`)
      .get(agentId, runId) as { executionId: string; response: string | null } | undefined;
  }

  providerNotRequested(executionId: string): void {
    const row = this.execution(executionId);
    // Positive adapter evidence cannot erase a lifecycle/usage observation.
    this.db.prepare(`update console_executions set usage_quality='not_used',boundary_reason='confirmed_before_inference'
      where id=? and requested=0 and provider_turn_id is null and provider_finished=0 and delta is null and cumulative is null`).run(executionId);
    this.touch(row.run_id);
  }

  reconcileInterruptedExecutions(): number {
    return this.db.transaction(() => {
      const pending = "status in ('starting','queued','running')";
      const runs = this.db.prepare(`select run_id, count(*) as count from console_executions where ${pending} group by run_id`)
        .all() as { run_id: string; count: number }[];
      if (!runs.length) return 0;
      const changed = this.db.prepare(`update console_executions set status='reconciliation_required',finished_at=? where ${pending}`).run(now());
      const markRun = this.db.prepare("update console_work_runs set status='reconciliation_required',revision=revision+? where id=?");
      for (const { run_id, count } of runs) markRun.run(count, run_id);
      return changed.changes;
    }).immediate();
  }
  assertAgentUsable(agentId: string): void {
    const locked = this.db.prepare("select archive_state from console_threads where agent_id=? and archive_state != 'active'").get(agentId);
    if (locked) throw new Error("The managed Codex thread is archived or needs reconciliation; restore it before resuming.");
  }

  attachThread(executionId: string, observation: ProviderThreadObservation): string {
    return this.db.transaction(() => {
      const execution = this.execution(executionId); const run = this.run(execution.run_id);
      const threadKey = `thr_${digest([observation.instanceId, observation.threadId]).slice(0, 32)}`;
      const found = this.db.prepare("select * from console_threads where id=?").get(threadKey) as ManagedThreadRow | undefined;
      if (!observation.createdHere && this.db.prepare("select id from console_threads where agent_id=? and instance_id!=?").get(execution.agent_id, observation.instanceId)) {
        throw new Error("The provider instance changed; a registered conversation cannot be resumed under another identity.");
      }
      if (found && (found.project_id !== run.project_id || found.agent_id !== execution.agent_id || found.archive_state !== "active")) {
        throw new Error("Provider thread identity is already owned elsewhere or is not active.");
      }
      if (!found) this.db.prepare(`insert into console_threads(id,project_id,agent_id,instance_id,thread_id,created_here,
        identity_verified,origin,title,protected,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(threadKey, run.project_id, execution.agent_id, observation.instanceId, observation.threadId,
          observation.createdHere ? 1 : 0, observation.identityVerified ? 1 : 0, run.origin,
          observation.title ?? this.sessionTitle(run.id, execution.agent_id), observation.createdHere ? 0 : 1, now(), now());
      const ids = observation.priorTurnIds;
      let baseline: TokenCounts | null = observation.createdHere && ids?.length === 0 ? zero() : null;
      let reason = baseline ? "new_managed_thread" : "unverified_history_boundary";
      if (ids && !baseline) {
        const unmatched = new Set(ids);
        const distinct = unmatched.size === ids.length;
        const currentTurn = execution.managed_thread_id === threadKey ? execution.provider_turn_id : null;
        const known = this.db.prepare(`select provider_turn_id from console_executions
          where managed_thread_id=? and provider_turn_id is not null and provider_turn_id<>''`).pluck().all(threadKey) as string[];
        for (const turnId of known) if (turnId !== currentTurn) unmatched.delete(turnId);
        if (unmatched.size) {
          this.db.prepare("update console_threads set external_activity=1,revision=revision+1,updated_at=? where id=?").run(now(), threadKey);
          reason = "unmapped_external_turns";
        } else if (observation.priorTurnsClosed && distinct && ids.length === known.length - Number(Boolean(currentTurn))) {
          const last = this.db.prepare(`select provider_finished,cumulative,usage_quality from console_executions
            where managed_thread_id=? and id!=? order by rowid desc limit 1`).get(threadKey, executionId) as
            Pick<ExecutionRow, "provider_finished" | "cumulative" | "usage_quality"> | undefined;
          if (last?.provider_finished && last.cumulative && last.usage_quality === "complete") {
            baseline = JSON.parse(last.cumulative) as TokenCounts;
            reason = "continuous_managed_history";
          }
        }
      }
      this.db.prepare("update console_executions set managed_thread_id=?,baseline=?,boundary_reason=? where id=?")
        .run(threadKey, baseline ? JSON.stringify(baseline) : null, reason, executionId);
      this.touch(run.id); return threadKey;
    }).immediate();
  }
  sessionTitle(runId: string, agentId: string): string {
    const run = this.run(runId); const project = this.getProject(run.project_id);
    // A run may have several independent contexts. Its ID cannot distinguish
    // their sidebar titles; the persisted agent identity survives continuations.
    return managedSessionTitle(project.name, agentId.replace(/^agt_/, ""), run.title ?? "Task");
  }
  nameResult(executionId: string, success: boolean): void {
    const execution = this.execution(executionId);
    if (execution.managed_thread_id) this.db.prepare("update console_threads set name_status=?,updated_at=? where id=?")
      .run(success ? "named" : "failed", now(), execution.managed_thread_id);
  }
  requestStarted(executionId: string): void {
    const row = this.execution(executionId);
    this.db.prepare("update console_executions set requested=1,status='running',usage_quality='unavailable' where id=?").run(executionId);
    this.touch(row.run_id);
  }
  providerDispatchStarted(executionId: string): void {
    const row = this.execution(executionId);
    // Written by the manager BEFORE entering the pool, independent of adapter
    // callbacks. If the process/adapter fails, uncertainty must not become zero.
    this.db.prepare("update console_executions set usage_quality='unavailable',boundary_reason='provider_dispatch_unconfirmed' where id=? and requested=0")
      .run(executionId);
    this.touch(row.run_id);
  }
  requestedConfiguration(executionId: string, model?: string, effort?: string): void {
    this.db.prepare("update console_executions set requested_model=?,requested_effort=? where id=?").run(model ?? null, effort ?? null, executionId);
  }
  turnStarted(executionId: string, turnId: string): void {
    if (!turnId || turnId.length > 256) throw new Error("Invalid provider turn identity.");
    const row = this.execution(executionId);
    if (row.provider_turn_id && row.provider_turn_id !== turnId) throw new Error("Execution already belongs to another provider turn.");
    this.db.prepare("update console_executions set provider_turn_id=?,requested=1 where id=?").run(turnId, executionId);
    this.touch(row.run_id);
  }
  usage(executionId: string, observation: AgentUsageObservation): void {
    const total = observation.total;
    const recordedTotal = JSON.stringify(total);
    const savedUsage = this.savedUsage ??= this.db.prepare<[string, string, string], string | null>(
      `select e.cumulative from console_executions e join console_threads t on t.id=e.managed_thread_id
        where e.id=? and e.provider_turn_id=? and t.thread_id=?`).pluck();
    if (savedUsage.get(executionId, observation.turnId, observation.threadId) === recordedTotal) return;
    this.db.transaction(() => {
      const execution = this.execution(executionId);
      if (!execution.managed_thread_id || execution.provider_turn_id !== observation.turnId) return;
      const thread = this.thread(execution.managed_thread_id);
      if (thread.thread_id !== observation.threadId) return;
      if (![total.inputTokens, total.outputTokens, total.totalTokens].every((value) => Number.isSafeInteger(value) && value >= 0)) return;
      if (execution.cumulative === recordedTotal) return;
      const previous = execution.cumulative ? JSON.parse(execution.cumulative) as TokenCounts : undefined;
      if (previous && (total.totalTokens < previous.totalTokens || total.inputTokens < previous.inputTokens || total.outputTokens < previous.outputTokens)) return;
      const baseline = execution.baseline ? JSON.parse(execution.baseline) as TokenCounts : null;
      const delta = usageDelta(total, baseline, execution.boundary_reason === "new_managed_thread");
      this.db.prepare("update console_executions set cumulative=?,delta=?,usage_quality=? where id=?")
        .run(recordedTotal, delta ? JSON.stringify(delta) : null, delta ? (execution.provider_finished ? "complete" : "partial") : "unavailable", executionId);
      this.touch(execution.run_id);
      // If a predecessor's terminal usage arrived late, correct its direct successor's
      // saved baseline instead of billing that predecessor a second time to the successor.
      if (previous) {
        const followers = this.db.prepare(`select id,run_id,cumulative,provider_finished from console_executions
          where managed_thread_id=? and id!=? and baseline=? and boundary_reason='continuous_managed_history'`)
          .all(execution.managed_thread_id, executionId, JSON.stringify(previous)) as
          Pick<ExecutionRow, "id" | "run_id" | "cumulative" | "provider_finished">[];
        if (!followers.length) return;
        const update = this.db.prepare("update console_executions set baseline=?,delta=?,usage_quality=? where id=?");
        for (const follower of followers) {
          const corrected = follower.cumulative ? usageDelta(JSON.parse(follower.cumulative) as TokenCounts, total) : null;
          update.run(recordedTotal, corrected ? JSON.stringify(corrected) : null,
            corrected ? (follower.provider_finished ? "complete" : "partial") : "unavailable", follower.id);
          this.touch(follower.run_id);
        }
      }
    }).immediate();
  }
  providerFinished(executionId: string): void {
    const row = this.execution(executionId);
    this.db.prepare("update console_executions set provider_finished=1,usage_quality=case when delta is not null then 'complete' else usage_quality end where id=?").run(executionId);
    this.touch(row.run_id);
  }
  endExecution(executionId: string, status: string): void {
    this.db.transaction(() => {
      const missingUsage = "provider='codex' and @status='completed' and requested=0 and coalesce(delta,'')=''";
      const row = this.db.prepare(`update console_executions set status=@status,finished_at=@finished,
        usage_quality=case when ${missingUsage} then 'unavailable' else usage_quality end,
        boundary_reason=case when ${missingUsage} then 'missing_lifecycle_events' else boundary_reason end
        where id=@executionId returning run_id`).get({ status, finished: now(), executionId }) as Pick<ExecutionRow, "run_id"> | undefined;
      if (!row) throw new Error("Execution not found.");
      this.touch(row.run_id);
    }).immediate();
  }

  thread(threadKey: string): ManagedThreadRow {
    const row = this.db.prepare("select * from console_threads where id=?").get(threadKey) as ManagedThreadRow | undefined;
    if (!row) throw new Error("Managed thread not found.");
    return row;
  }

}

export function validateEvidence(value: Evidence[]): Evidence[] {
  if (!Array.isArray(value) || value.length > 40 || value.some((entry) => !entry ||
    typeof entry.label !== "string" || entry.label.length > 200 || typeof entry.reference !== "string" || entry.reference.length > 1200 ||
    !["passed", "failed", "not_run"].includes(entry.outcome))) throw new Error("Invalid bounded acceptance evidence.");
  return value.map(({ label, reference, outcome }) => ({ label, reference, outcome }));
}
