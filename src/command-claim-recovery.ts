import type Database from "better-sqlite3";
import { inspectManagedRecovery } from "./windows-recovery-transaction.js";
import { nativeRecoveryProbe, type RecoveryOsProbe } from "./windows-recovery-observer.js";
import { failInterruptedCommand } from "./work-ledger.js";
import { recoverPosixAgentClaim } from "./alink-posix-agent-recovery.js";

export const commandClaimIdPattern = /^claim_[a-f0-9]{32}$/;

interface CommandClaim {
  id: string; checkout_root: string; owner_id: string; owner_pid: number;
  acquired_at: string; execution_id: string | null;
  kind: "command" | "agent";
}
interface Operation { id: string; run_id: string; created_at: string }
interface RecoveryItem {
  claimId: string;
  status: "active" | "candidate" | "quarantined" | "released" | "not_found";
  reason?: string;
  executionId?: string;
  resourceState?: string;
}
interface RecoveryRequest {
  action: "inspect" | "recover";
  root?: string;
  claimId?: string;
  legacyOnly?: boolean;
  includePosixAgents?: boolean;
  agentWorkspaceId?: string;
  afterClaimId?: string;
  isCleaningUp?: (executionId: string) => boolean;
  isPosixClaimActive?: (claimId: string) => boolean;
}

function bootTime(probe: RecoveryOsProbe): number | undefined {
  try {
    const ticks = /^win-ntboot-v1:[a-f0-9-]{36}:([a-f0-9]{16})$/i.exec(probe.boot())?.[1];
    if (!ticks) return undefined;
    const time = Number((BigInt("0x" + ticks) - 116444736000000000n) / 10_000n);
    if (time >= Date.UTC(2010, 0, 1) && time + 5_000 < Date.now()) return time;
  } catch { /* OS evidence is unavailable. */ }
}

function matchingOperations(sqlite: Database.Database, root: string): Operation[] {
  return sqlite.prepare(`select o.id,o.run_id,o.created_at from console_operations o
    join console_work_runs r on r.id=o.run_id join console_projects p on p.id=r.project_id
    where p.root=? and o.kind='command' and o.status in ('starting','queued','running')
    limit 2`).all(root) as Operation[];
}

/** Same-boot recovery is possible only before the durable dispatch gate. */
function recoverPosix(sqlite:Database.Database,claim:CommandClaim,apply:boolean,probe:RecoveryOsProbe,
  isActive:RecoveryRequest["isPosixClaimActive"]):RecoveryItem|undefined{
  const saved=sqlite.prepare("select operation_id,machine_id,boot_id from alink_posix_command_claims where claim_id=?")
    .get(claim.id) as {operation_id:string;machine_id:string;boot_id:string}|undefined;
  if(!saved)return;
  const item={claimId:claim.id};
  const current=probe.posixBoot?.();
  if(!current || !/^[a-f0-9]{64}$/.test(saved.boot_id) || !/^[a-f0-9]{64}$/.test(saved.machine_id) ||
    !/^[a-f0-9]{64}$/.test(current.boot) || current.machine!==saved.machine_id)
    return {...item,status:"quarantined",reason:"POSIX_MACHINE_OR_BOOT_UNVERIFIED"};
  const sameBoot = current.boot === saved.boot_id;
  if (sameBoot && isActive?.(claim.id)) return { ...item, status: "active", reason: "POSIX_COMMAND_SESSION_ACTIVE" };
  const decide=():RecoveryItem=>{
    const exact=sqlite.prepare(`select o.id,o.run_id,o.status,r.status as run_status
      from alink_posix_command_claims a join execution_claims c on c.id=a.claim_id
      join console_operations o on o.id=a.operation_id join console_work_runs r on r.id=o.run_id
      join console_projects p on p.id=r.project_id
      where c.id=? and c.owner_id=? and c.checkout_root=? and c.kind='command' and c.execution_id is null
      and a.machine_id=? and a.boot_id=? and a.operation_id=? and p.root=c.checkout_root and o.kind='command'`)
      .get(claim.id,claim.owner_id,claim.checkout_root,saved.machine_id,saved.boot_id,saved.operation_id) as
      {id:string;run_id:string;status:string;run_status:string}|undefined;
    if(!exact || (!["starting","queued","running","completed","failed"].includes(exact.status)) ||
       (["starting","queued","running"].includes(exact.status)&&exact.run_status!=="running"))
      return {...item,status:"quarantined",reason:"POSIX_OPERATION_IDENTITY_UNVERIFIED"};
    if (sameBoot && exact.status !== "starting") {
      return { ...item, status: "quarantined", reason: "POSIX_SAME_BOOT_REQUIRES_RECONCILIATION",
        resourceState: "reconcile_required" };
    }
    const reason = sameBoot ? "POSIX_COMMAND_NEVER_DISPATCHED" : "POSIX_PREVIOUS_BOOT_VERIFIED";
    if(!apply)return {...item,status:"candidate",reason};
    const verifiedAt=new Date().toISOString();
    const evidence={claimId:claim.id,outcome:"interrupted",verifiedAt,recoveryReason:reason,
      previousBoot:saved.boot_id,currentBoot:current.boot};
    if(["starting","queued","running"].includes(exact.status))failInterruptedCommand(sqlite,exact.id,exact.run_id,verifiedAt,evidence);
    if(sqlite.prepare("delete from execution_claims where id=? and owner_id=? and execution_id is null").run(claim.id,claim.owner_id).changes!==1)
      throw Error("POSIX_CLAIM_IDENTITY_CHANGED");
    sqlite.prepare("insert into command_claim_recoveries(claim_id,checkout_root,operation_id,evidence,recovered_at) values(?,?,?,?,?)")
      .run(claim.id,claim.checkout_root,exact.id,JSON.stringify(evidence),verifiedAt);
    return {...item,status:"released",reason:evidence.recoveryReason};
  };
  return apply?sqlite.transaction(decide).immediate():decide();
}

function recoverLegacy(sqlite: Database.Database, claim: CommandClaim, boot: number | undefined,
  apply: boolean, probe: RecoveryOsProbe): RecoveryItem {
  const item = { claimId: claim.id };
  if (claim.owner_pid === process.pid) return { ...item, status: "active", reason: "OWNER_PID_CURRENT" };
  const acquired = Date.parse(claim.acquired_at);
  if (!boot || !Number.isFinite(acquired) || acquired < Date.UTC(2010, 0, 1) || acquired >= boot - 5_000) {
    return { ...item, status: "quarantined", reason: "LEGACY_REQUIRES_VERIFIED_REBOOT" };
  }
  const pid = probe.legacyOwner?.(claim.owner_pid);
  if (pid !== "absent_or_reused") {
    return { ...item, status: "quarantined", reason: pid === "same" ? "LEGACY_PID_IN_USE" : "LEGACY_OWNER_UNVERIFIED" };
  }
  // Legacy admission committed an exclusive checkout claim before creating the
  // operation. Accept only a single active command consistent with that order.
  // Zero operations also covers a command without a work run or a terminal receipt.
  const decide = (): RecoveryItem => {
    const operations = matchingOperations(sqlite, claim.checkout_root);
    const operation = operations[0];
    const created = operation ? Date.parse(operation.created_at) : acquired;
    if (operations.length > 1 || !Number.isFinite(created) || created < acquired || created >= boot - 5_000) {
      return { ...item, status: "quarantined", reason: "LEGACY_OPERATION_LINK_AMBIGUOUS" };
    }
    if (!apply) return { ...item, status: "candidate", reason: "LEGACY_PREVIOUS_BOOT_VERIFIED" };
    const removed = sqlite.prepare(`delete from execution_claims where id=? and checkout_root=?
      and owner_id=? and owner_pid=? and acquired_at=? and kind='command' and execution_id is null`)
      .run(claim.id, claim.checkout_root, claim.owner_id, claim.owner_pid, claim.acquired_at);
    if (removed.changes !== 1) return { ...item, status: "not_found" };
    const verifiedAt = new Date().toISOString();
    const evidence = { claimId: claim.id, outcome: "interrupted", verifiedAt,
      recoveryReason: "LEGACY_PREVIOUS_BOOT_VERIFIED", bootTime: new Date(boot).toISOString() };
    if (operation) failInterruptedCommand(sqlite, operation.id, operation.run_id, verifiedAt, evidence);
    sqlite.prepare(`insert into command_claim_recoveries
      (claim_id,checkout_root,operation_id,evidence,recovered_at) values (?,?,?,?,?)`)
      .run(claim.id, claim.checkout_root, operation?.id ?? null, JSON.stringify(evidence), verifiedAt);
    return { ...item, status: "released", reason: evidence.recoveryReason };
  };
  return apply ? sqlite.transaction(decide).immediate() : decide();
}

/** Recovery never tries to acquire the occupied workspace. Both the existing
 * managed proof transaction and the legacy compatibility path fail closed. */
export function recoverCommandClaims(sqlite: Database.Database, request: RecoveryRequest,
  probe: RecoveryOsProbe = nativeRecoveryProbe) {
  if (request.action === "recover" && probe !== nativeRecoveryProbe && !process.env.NODE_TEST_CONTEXT) {
    throw new Error("RECOVERY_SYNTHETIC_OS_PROBE_FORBIDDEN_OUTSIDE_TESTS");
  }
  const values: string[] = [];
  const clauses = ["kind='command'"];
  if (request.includePosixAgents) {
    const scope = request.agentWorkspaceId === undefined ? "" : " and r.workspace_id=?";
    if (request.agentWorkspaceId !== undefined) values.push(request.agentWorkspaceId);
    clauses[0] = `(kind='command' or (kind='agent' and exists (select 1 from alink_posix_agent_claims a
      join console_executions e on e.id=a.agent_execution_id join console_work_runs r on r.id=e.run_id
      where a.claim_id=execution_claims.id${scope})))`;
  }
  if (request.root !== undefined) { clauses.push("checkout_root=?"); values.push(request.root); }
  if (request.claimId !== undefined) { clauses.push("id=?"); values.push(request.claimId); }
  if (request.legacyOnly) clauses.push("execution_id is null");
  if (request.afterClaimId) { clauses.push("id>?"); values.push(request.afterClaimId); }
  const claims = sqlite.prepare(`select id,checkout_root,owner_id,owner_pid,acquired_at,execution_id,kind
    from execution_claims where ${clauses.join(" and ")} order by id limit 26`).all(...values) as CommandClaim[];
  const page = claims.slice(0, 25);
  const boot = page.some((claim) => claim.kind === "command" && !claim.execution_id) ? bootTime(probe) : undefined;
  const items: RecoveryItem[] = page.map((claim) => {
    try {
      const apply = request.action === "recover";
      if (claim.kind === "agent") return recoverPosixAgentClaim(sqlite, claim.id, apply, probe.posixBoot?.(), request.root, request.agentWorkspaceId);
      if (!claim.execution_id) return recoverPosix(sqlite,claim,apply,probe,request.isPosixClaimActive) ??
        recoverLegacy(sqlite, claim, boot, apply, probe);
      const result = inspectManagedRecovery(sqlite, claim.execution_id,
        { apply, expectedCommandClaimId: claim.id, isCleaningUp: request.isCleaningUp }, probe);
      const state = sqlite.prepare("select resource_state,recovery_reason from managed_executions where id=?")
        .get(claim.execution_id) as { resource_state: string; recovery_reason: string | null } | undefined;
      return { claimId: claim.id, executionId: claim.execution_id, resourceState: state?.resource_state,
        status: result.status, reason: result.observation?.reason ?? state?.recovery_reason ?? undefined };
    } catch {
      return { claimId: claim.id, executionId: claim.execution_id ?? undefined,
        status: "quarantined", reason: "RECOVERY_STATE_CHANGED_OR_UNVERIFIED" };
    }
  });
  if (request.claimId && items.length === 0) {
    const recovered = request.root !== undefined && (
      sqlite.prepare("select 1 from command_claim_recoveries where claim_id=? and checkout_root=?").get(request.claimId, request.root) ||
      (request.includePosixAgents && sqlite.prepare(`select 1 from alink_posix_agent_recoveries a
        join console_executions e on e.id=a.agent_execution_id join console_work_runs r on r.id=e.run_id
        where a.claim_id=? and a.checkout_root=? and (? is null or r.workspace_id=?)`)
        .get(request.claimId, request.root, request.agentWorkspaceId ?? null, request.agentWorkspaceId ?? null)));
    items.push({ claimId: request.claimId, status: recovered ? "released" : "not_found" });
  }
  return { items, nextCursor: claims.length > page.length ? page.at(-1)?.id : undefined };
}
