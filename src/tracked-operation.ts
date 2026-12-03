import { randomUUID } from "node:crypto";
import { digest, WorkLedger } from "./work-ledger.js";
import { diagnosticError } from "./server-diagnostics.js";
import type { DatabaseHandle } from "./db/client.js";

export async function trackedWork<T>(stateDir: string, workRunId: string | undefined,
  scope: { root: string; workspaceId: string }, kind: string, action: (operationId?: string) => Promise<T>,
  metadata?: { argumentFingerprint: string; selectionCount: number; requestKey?: string },
  database?: DatabaseHandle): Promise<T> {
  if (!workRunId) return action();
  const ledger = new WorkLedger(stateDir, database);
  let operationId: string | undefined;
  try {
    ledger.requireScope(workRunId, scope.root, scope.workspaceId);
    const requestKey = `${kind}:${metadata?.requestKey ?? randomUUID()}`;
    operationId = ledger.db.transaction(() => {
      if (metadata?.requestKey) {
        const previous = ledger.db.prepare("select id from console_operations where run_id=? and request_key=?").get(workRunId, requestKey) as { id: string } | undefined;
        if (previous) throw new Error(`RECORDED_OPERATION: ${previous.id}; use work_task get in this run. No mutation was replayed. A reused key cannot request new work.`);
      }
      return ledger.operation({ runId: workRunId, requestKey, kind, label: kind, status: "running" });
    }).immediate();
    const result = await action(operationId);
    const failed = result !== null && typeof result === "object" && "isError" in result && result.isError === true;
    ledger.endOperation(operationId, failed ? "failed" : "completed", failed ? [{
      label: "Tool returned isError; inspect state before retrying",
      reference: JSON.stringify({ version: 1, boundary: "tool_result", retry: "reconcile_before_replay" }), outcome: "failed",
    }] : [{ label: "Produced tool result; host acknowledgment unknown", outcome: "passed",
      reference: JSON.stringify({ version: 1, boundary: "tool_result", ...metadata, producedBytes: Buffer.byteLength(JSON.stringify(result ?? null)),
        producedSha256: digest(result ?? null), hostAcknowledgment: "unknown",
        ...(result && typeof result === "object" && "contextId" in result ? { contextId: result.contextId } : {}) }) }]); return result;
  } catch (error) {
    if (operationId) {
      try { ledger.endOperation(operationId, "failed", [{ label: "Tool threw; inspect state before retrying",
        reference: JSON.stringify({ version: 1, boundary: "tool_exception", ...diagnosticError(error), retry: "reconcile_before_replay" }), outcome: "failed" }]); }
      catch (accountingError) {
        try { console.error(JSON.stringify({ event: "work_operation_accounting_failed", operationId, workRunId,
          ...diagnosticError(accountingError) })); } catch {}
      }
    }
    throw error;
  }
  finally { ledger.close(); }
}
