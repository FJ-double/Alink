import type Database from "better-sqlite3";
import { nativePosixBootIdentity, type PosixBootIdentity } from "./posix-boot-identity.js";

interface AgentClaim {
  checkout_root: string;
  owner_id: string;
  agent_id: string;
  agent_execution_id: string;
  turn_id: number | null;
  machine_id: string;
  boot_id: string;
  run_id: string;
  status: string;
  turn_status: string | null;
}

const bootIdentity = /^[a-f0-9]{64}$/;
const uncertainOutcome = "Alink lost the Agent execution. Inspect its workspace and provider session before deciding whether to resume related work.";
const neverDispatched = "Alink restarted before this Agent was dispatched. The original request was not replayed.";

/** Apply only to the exact Agent turn from a previous boot on this machine. */
export function recoverPosixAgentClaim(sqlite: Database.Database, claimId: string, apply: boolean,
  current: PosixBootIdentity | undefined, root?: string, workspaceId?: string) {
  const recover = () => {
    const claim = sqlite.prepare(`select c.checkout_root,c.owner_id,c.agent_id,a.agent_execution_id,a.turn_id,
      a.machine_id,a.boot_id,e.run_id,e.status,t.status as turn_status
      from alink_posix_agent_claims a join execution_claims c on c.id=a.claim_id
      join console_executions e on e.id=a.agent_execution_id and e.agent_id=c.agent_id
      join console_work_runs r on r.id=e.run_id join console_projects p on p.id=r.project_id and p.root=c.checkout_root
      join local_agent_sessions s on s.id=e.agent_id and s.provider=e.provider
      left join local_agent_turns t on t.id=a.turn_id and t.agent_id=e.agent_id
      where c.id=? and c.kind='agent' and c.execution_id is null and (? is null or c.checkout_root=?)
      and (? is null or r.workspace_id=?) and (a.turn_id is null or t.id is not null)`)
      .get(claimId, root ?? null, root ?? null, workspaceId ?? null, workspaceId ?? null) as AgentClaim | undefined;
    const quarantined = (reason: string) => ({ claimId, status: "quarantined" as const, reason, resourceState: "reconcile_required" });
    if (!claim) return quarantined("POSIX_AGENT_EXECUTION_IDENTITY_UNVERIFIED");
    const unsettled = ["queued", "starting", "running", "reconciliation_required"].includes(claim.status);
    if (!unsettled && !["completed", "failed", "cancelled"].includes(claim.status)) {
      return quarantined("POSIX_AGENT_EXECUTION_STATE_UNVERIFIED");
    }
    if (!current || !bootIdentity.test(claim.machine_id) || !bootIdentity.test(claim.boot_id) ||
      !bootIdentity.test(current.boot) || current.machine !== claim.machine_id) {
      return quarantined("POSIX_AGENT_MACHINE_OR_BOOT_UNVERIFIED");
    }
    if (current.boot === claim.boot_id) {
      return quarantined("POSIX_AGENT_SAME_BOOT_REQUIRES_RECONCILIATION");
    }
    const reason = "POSIX_AGENT_PREVIOUS_BOOT_VERIFIED";
    if (!apply) return { claimId, status: "candidate" as const, reason };
    const at = new Date().toISOString();
    if (unsettled) {
      const completed = claim.turn_status === "completed";
      sqlite.prepare(`update console_executions set status=?,finished_at=coalesce(finished_at,?),
        usage_quality=case when usage_quality='not_used' and ? is not null then 'unavailable' else usage_quality end,
        boundary_reason=case when usage_quality='not_used' and ? is not null then 'provider_dispatch_unconfirmed' else boundary_reason end
        where id=?`).run(completed ? "completed" : "reconciliation_required", at, claim.turn_id, claim.turn_id, claim.agent_execution_id);
      sqlite.prepare(`update console_work_runs set status=case when status='running' and ?=0 then 'reconciliation_required' else status end,
        revision=revision+1 where id=?`).run(Number(completed), claim.run_id);
      if (!completed && claim.turn_id !== null) {
        sqlite.prepare(`update local_agent_turns set status='failed',error=?,error_code='OWNER_LOST_REQUIRE_RECONCILIATION',
          error_retryable='false',completed_at=? where id=? and status='running'`).run(uncertainOutcome, at, claim.turn_id);
        sqlite.prepare(`update local_agent_sessions set status='error',control_state='reconcile_required',
          error=?,error_code='OWNER_LOST_REQUIRE_RECONCILIATION',error_retryable='false',
          control_revision=control_revision+1,updated_at=?
          where id=? and control_state!='desktop_owned'
          and ?=(select max(id) from local_agent_turns where agent_id=?)`)
          .run(uncertainOutcome, at, claim.agent_id, claim.turn_id, claim.agent_id);
      }
    }
    const removed = sqlite.prepare(`delete from execution_claims where id=? and owner_id=? and kind='agent' and execution_id is null`)
      .run(claimId, claim.owner_id);
    if (removed.changes !== 1) throw new Error("POSIX_AGENT_CLAIM_IDENTITY_CHANGED");
    sqlite.prepare(`insert into alink_posix_agent_recoveries
      (claim_id,checkout_root,agent_execution_id,previous_boot,current_boot,recovered_at) values(?,?,?,?,?,?)`)
      .run(claimId, claim.checkout_root, claim.agent_execution_id, claim.boot_id, current.boot, at);
    return { claimId, status: "released" as const, reason };
  };
  return apply ? sqlite.transaction(recover).immediate() : recover();
}

export function recoverPriorBootAgentClaims(sqlite: Database.Database): number {
  if (!sqlite.prepare("select 1 from alink_posix_agent_claims limit 1").get()) return 0;
  const current = nativePosixBootIdentity();
  if (!current) return 0;
  const claims = sqlite.prepare("select claim_id from alink_posix_agent_claims where machine_id=? and boot_id!=?")
    .all(current.machine, current.boot) as { claim_id: string }[];
  let released = 0;
  for (const { claim_id } of claims) {
    if (recoverPosixAgentClaim(sqlite, claim_id, true, current).status === "released") released++;
  }
  return released;
}

/** The caller holds the exclusive macOS Agent daemon lease. A waiting ticket
 * has no executable claim. A promoted claim must record its turn before the
 * driver is called. Reconcile those slots and their receipts together. */
export function recoverUndispatchedPosixAgentWork(sqlite: Database.Database): number {
  if (!sqlite.prepare(`select 1 from alink_posix_agent_claims where turn_id is null
    union all select 1 from execution_waiters where kind='agent' and owner_generation is null and agent_id is not null
    limit 1`).get()) return 0;
  const current = nativePosixBootIdentity();
  if (!current) return 0;
  return sqlite.transaction(() => {
    const rows = sqlite.prepare(`with slots as (
      select c.id,c.owner_id,c.checkout_root,c.agent_id,a.agent_execution_id,a.boot_id,'claim' as kind
      from alink_posix_agent_claims a join execution_claims c on c.id=a.claim_id
      where c.kind='agent' and c.execution_id is null and a.turn_id is null and a.machine_id=?
      and not exists(select 1 from execution_waiters w where w.agent_id=c.agent_id)
      union all
      select w.id,w.owner_id,w.checkout_root,w.agent_id,null,?,'ticket'
      from execution_waiters w where w.kind='agent' and w.owner_generation is null and w.agent_id is not null
      and not exists(select 1 from execution_claims c where c.id=w.id or c.agent_id=w.agent_id)
      and not exists(select 1 from execution_waiters other where other.agent_id=w.agent_id and other.id!=w.id)
    )
    select a.id,a.owner_id,a.checkout_root,a.agent_id,a.boot_id,a.kind,e.id as execution_id,e.run_id,
      (select id from local_agent_turns t where t.agent_id=s.id and t.created_at>=e.created_at
        and (t.status='running' or (t.status='failed' and t.error_code='DAEMON_UNAVAILABLE'))
        order by id desc limit 1) as turn_id
    from slots a join local_agent_sessions s on s.id=a.agent_id
    join console_executions e on e.id=(select id from console_executions where agent_id=s.id order by rowid desc limit 1)
    join console_work_runs r on r.id=e.run_id join console_projects p on p.id=r.project_id and p.root=a.checkout_root
    where (a.agent_execution_id is null or a.agent_execution_id=e.id) and e.provider=s.provider
    and (r.workspace_id is null or r.workspace_id=s.workspace_id)
    and s.control_state='terminal' and s.status in ('starting','queued','running','error')
    and e.status in ('starting','queued','reconciliation_required') and e.requested=0 and e.provider_finished=0
    and e.provider_turn_id is null and e.delta is null and e.cumulative is null
    and e.boundary_reason in ('no_provider_request','confirmed_before_inference')
    and (a.kind='claim' or not exists(select 1 from console_executions other where other.agent_id=s.id and other.id!=e.id
      and other.status in ('starting','queued','running','reconciliation_required')))
    and (select count(*) from local_agent_turns t where t.agent_id=s.id and t.status='running') <= 1
    and not exists(select 1 from local_agent_turns t where t.agent_id=s.id and t.status='running' and t.created_at<e.created_at)`)
      .all(current.machine, current.boot) as { id: string; owner_id: string; checkout_root: string; agent_id: string;
        boot_id: string; kind: "claim" | "ticket"; execution_id: string; run_id: string; turn_id: number | null }[];
    const deleteClaim = sqlite.prepare("delete from execution_claims where id=? and owner_id=?");
    const deleteTicket = sqlite.prepare("delete from execution_waiters where id=? and owner_id=?");
    const at = new Date().toISOString();
    let released = 0;
    for (const row of rows) {
      if (!bootIdentity.test(row.boot_id)) continue;
      const removed = (row.kind === "claim" ? deleteClaim : deleteTicket).run(row.id, row.owner_id);
      if (removed.changes !== 1) throw new Error("POSIX_AGENT_ADMISSION_IDENTITY_CHANGED");
      if (row.turn_id !== null) {
        sqlite.prepare(`update local_agent_turns set status='stopped',error=?,error_code='PROVIDER_CANCELLED',
          error_retryable='false',completed_at=? where id=?
          and (status='running' or (status='failed' and error_code='DAEMON_UNAVAILABLE'))`).run(neverDispatched, at, row.turn_id);
      }
      sqlite.prepare(`update local_agent_sessions set status='stopped',error=?,error_code='PROVIDER_CANCELLED',
        error_retryable='false',updated_at=? where id=?`).run(neverDispatched, at, row.agent_id);
      sqlite.prepare(`update console_executions set status='cancelled',finished_at=?,usage_quality='not_used',
        boundary_reason='confirmed_before_inference' where id=?`).run(at, row.execution_id);
      sqlite.prepare("update console_work_runs set revision=revision+1 where id=?").run(row.run_id);
      sqlite.prepare(`insert into alink_posix_agent_recoveries
        (claim_id,checkout_root,agent_execution_id,previous_boot,current_boot,recovered_at) values(?,?,?,?,?,?)`)
        .run(row.id, row.checkout_root, row.execution_id, row.boot_id, current.boot, at);
      released++;
    }
    return released;
  }).immediate();
}
