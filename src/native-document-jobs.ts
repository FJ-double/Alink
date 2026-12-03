import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { documentReply, encodeDocumentResult, MAX_DOCUMENT_REPLY_BYTES } from "./native-document-replies.js";
import { isDocumentEdit, validateDocumentInputSize, type DocumentInput } from "./native-documents.js";
import { DocumentCanceledBeforeCommitError, type DocumentExecutionStage } from "./native-document-executor.js";
import { NativeDocumentJobStore } from "./native-document-job-store.js";
import { acquireAlinkLifecycleLock } from "./alink-lifecycle-lock.js";
import type { ProcessSessionManager } from "./process-sessions.js";

export interface DocumentJobScope { workspaceId: string; workspaceRoot: string; callerId: string }
export interface DocumentJobReply { operationId: string; result: string; durable: boolean; isError?: boolean }
export type DocumentJobStatus = "queued" | "running" | "finalizing" | "succeeded" | "failed" | "cancelled" | "interrupted" | "outcome_unknown";
interface RecordData {
  id: string; scopeHash: string; path: string; action: DocumentInput["action"]; write: boolean; fingerprint: string; keyHash?: string;
  status: DocumentJobStatus; createdAt: number; updatedAt: number; expiresAt: number; resultExpiresAt?: number; result?: string;
  error?: string; cancelRequested?: boolean; resultExpired?: boolean; revision: number;
}
interface ActiveJob {
  controller: AbortController;
  done: Promise<void>;
  finish(): void;
  waiters: Set<() => void>;
}
export interface NativeDocumentJobsOptions {
  stateDir?: string;
  workspaceClaims?: {
    acquire(workspaceRoot: string, operationId: string, write: boolean): () => void;
    recover(operationIds: readonly string[]): readonly string[];
  };
  maxRecords?: number;
  /** Completed reads without a request key have a separate evictable cache. */
  maxReadRecords?: number;
  maxActive?: number;
  maxBytes?: number;
  resultTtlMs?: number;
  recoveryTtlMs?: number;
  now?: () => number;
}
export interface DocumentJobSubmission {
  scope: DocumentJobScope; path: string; input: DocumentInput; requestKey?: string; waitMs?: number; signal?: AbortSignal;
}
export type DocumentJobRun = (signal: AbortSignal, onStage: (stage: DocumentExecutionStage) => Promise<void>) => Promise<string>;

export function createAlinkDocumentJobs(stateDir: string, sessions: Pick<ProcessSessionManager,
  "acquireDocumentClaim" | "recoverDocumentClaims">): NativeDocumentJobs {
  return new NativeDocumentJobs({ stateDir, workspaceClaims: {
    acquire: (root, id, write) => sessions.acquireDocumentClaim(root, id, write),
    recover: ids => sessions.recoverDocumentClaims(ids),
  } });
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const normalized = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
const pending = (record: RecordData) => ["queued", "running", "finalizing"].includes(record.status);
const protectedRecord = (record: RecordData) => record.write || record.keyHash !== undefined;
function encodeRecord(record: RecordData) {
  const data = JSON.stringify(record);
  return { id: record.id, revision: record.revision, data, bytes: Buffer.byteLength(data) };
}
function canonical(value: unknown): unknown {
  return Array.isArray(value) ? value.map(canonical) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])])) : value;
}
function limit(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1) throw new Error(`${name} must be a positive safe integer.`);
  return result;
}
function scopeHash(scope: DocumentJobScope): string { return hash(JSON.stringify([scope.workspaceId, normalized(scope.workspaceRoot), scope.callerId])); }
export function documentJobCaller(extra: { authInfo?: { clientId?: string }; _meta?: Record<string, unknown> }): string {
  const client = extra.authInfo?.clientId;
  if (typeof client === "string" && client) return "oauth:" + hash(client);
  const session = extra._meta?.["openai/session"];
  // The external HTTP endpoint authenticates before this handler. Unauthenticated local transports are already trusted local access.
  return "local:" + hash(typeof session === "string" && session.length <= 1024 ? session : "local-owner");
}

/** Durable bounded receipts. Raw tool arguments, bearer tokens and authentication headers are never persisted. */
export class NativeDocumentJobs {
  private readonly records = new Map<string, RecordData>();
  private readonly active = new Map<string, ActiveJob>();
  private readonly persistedRevision = new Map<string, number>();
  private readonly dirty = new Map<string, ReturnType<typeof encodeRecord>>();
  private readonly deleted = new Set<string>();
  private readonly recordBytes = new Map<string, number>();
  private readonly readAccess = new Set<string>();
  private readonly claimedOperations = new Set<string>();
  private reservedBytes = 128;
  private nextPruneAt = -Infinity;
  private store?: NativeDocumentJobStore;
  private readonly maxRecords: number;
  private readonly maxReadRecords: number;
  private readonly maxActive: number;
  private readonly maxBytes: number;
  private readonly resultTtlMs: number;
  private readonly recoveryTtlMs: number;
  private readonly now: () => number;
  private readonly journal?: string;
  private readonly lock?: string;
  private readonly owner = randomUUID();
  private readonly initialized: Promise<void>;
  private saving = Promise.resolve();
  private closed = false;
  private ready = false;
  private closing?: Promise<void>;
  private releaseLease?: () => void;
  constructor(private readonly options: NativeDocumentJobsOptions = {}) {
    this.maxRecords = limit(options.maxRecords, 512, "maxRecords"); this.maxActive = limit(options.maxActive, 10, "maxActive");
    this.maxReadRecords = limit(options.maxReadRecords, 128, "maxReadRecords");
    this.maxBytes = limit(options.maxBytes, 16 * 1024 * 1024, "maxBytes");
    this.resultTtlMs = limit(options.resultTtlMs, 60 * 60 * 1000, "resultTtlMs");
    this.recoveryTtlMs = limit(options.recoveryTtlMs, 24 * 60 * 60 * 1000, "recoveryTtlMs"); this.now = options.now ?? Date.now;
    if (options.stateDir) { this.journal = join(options.stateDir, "native-document-jobs.json"); this.lock = this.journal + ".lock"; }
    if (options.workspaceClaims && !options.stateDir) throw new Error("Managed document claims require a durable journal.");
    this.initialized = this.initialize().then(() => { this.ready = true; }).catch(error => {
      this.releaseLease?.();
      throw error;
    });
    void this.initialized.catch(() => undefined);
  }
  get managesWorkspaceClaims(): boolean { return !!this.options.workspaceClaims; }
  waitUntilReady(): Promise<void> { return this.initialized; }
  private async initialize(): Promise<void> {
    if (!this.journal || !this.lock) return;
    if (this.options.workspaceClaims) this.releaseLease = acquireAlinkLifecycleLock(this.options.stateDir!, "documents");
    await mkdir(resolve(this.journal, ".."), { recursive: true });
    const recoveryGuard = this.lock + ".recovery";
    try { await stat(recoveryGuard); throw new Error("Document job lock recovery is guarded; inspect the recovery guard before starting another server."); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    let lock;
    try { lock = await open(this.lock, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Serialize stale-owner inspection and deletion. A second recovery must never delete a new live lock.
      const guard = await open(recoveryGuard, "wx", 0o600).catch(() => { throw new Error("Document job lock recovery is already guarded; inspect before retrying."); });
      try {
        await guard.writeFile(JSON.stringify({ pid: process.pid, owner: this.owner })); await guard.sync();
        const owner = JSON.parse(await readFile(this.lock, "utf8")) as { pid?: number; lease?: string };
        if (!Number.isSafeInteger(owner.pid) || owner.pid! < 1) throw new Error("Document job journal lock is invalid; recovery requires inspection.");
        // New document owners acquire the kernel lease before publishing this
        // marker. Legacy owners still use the existing conservative check.
        if (!this.releaseLease || owner.lease !== "sqlite-v1") {
          try { process.kill(owner.pid!, 0); throw new Error("Document job journal is already owned by a live server."); }
          catch (failure) { if ((failure as NodeJS.ErrnoException).code !== "ESRCH") throw failure; }
        }
        await rm(this.lock); lock = await open(this.lock, "wx", 0o600);
      } finally { await guard.close(); await rm(recoveryGuard); }
    }
    try {
      try {
        await lock.writeFile(JSON.stringify({ pid: process.pid, owner: this.owner, lease: this.releaseLease ? "sqlite-v1" : undefined }));
        await lock.sync();
      } finally { await lock.close(); }
    } catch (error) {
      await rm(this.lock, { force: true }).catch(() => undefined);
      throw error;
    }
    try {
      let bytes: Buffer | undefined;
      try {
        const file = await open(this.journal, "r");
        try {
          if ((await file.stat()).size > this.maxBytes) throw new Error("Document job journal exceeds its capacity; inspect recovery data.");
          const chunks: Buffer[] = []; let total = 0;
          while (total <= this.maxBytes) {
            const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, this.maxBytes + 1 - total)); const read = await file.read(chunk);
            if (!read.bytesRead) break; chunks.push(chunk.subarray(0, read.bytesRead)); total += read.bytesRead;
          }
          if (total > this.maxBytes) throw new Error("Document job journal exceeds its capacity; inspect recovery data.");
          bytes = Buffer.concat(chunks, total);
        } finally { await file.close(); }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const manifest = bytes ? JSON.parse(bytes.toString("utf8")) as { version: number; records?: RecordData[]; database?: string } : undefined;
      if (bytes && (!manifest || typeof manifest !== "object" || Array.isArray(manifest))) throw new Error("Invalid document job recovery journal.");
      if (manifest && manifest.version !== 1 && (manifest.version !== 2 || manifest.database !== "native-document-jobs.sqlite")) throw new Error("Invalid document job recovery journal.");
      if (manifest?.version === 1 && !Array.isArray(manifest.records)) throw new Error("Invalid document job recovery journal records.");
      this.store = new NativeDocumentJobStore(join(resolve(this.journal, ".."), "native-document-jobs.sqlite"));
      const existingStore = this.store.initialized;
      const sourceJournalHash = manifest?.version === 1 && bytes ? hash(bytes.toString("base64")) : undefined;
      if (existingStore && sourceJournalHash && this.store.sourceJournalHash !== sourceJournalHash)
        throw new Error("Legacy journal changed after migration began; preserve both recovery stores for inspection. No work was replayed.");
      if (manifest?.version === 2 && !existingStore) throw new Error("Document recovery database is missing or uninitialized; no work was replayed.");
      const maxRestoredRecords = this.maxRecords + this.maxReadRecords + this.maxActive;
      const records = existingStore ? this.store.load(maxRestoredRecords, this.maxBytes) as Iterable<RecordData>
        : manifest?.records ?? [];
      if (Array.isArray(records) && records.length > maxRestoredRecords) throw new Error("Invalid document job recovery capacity.");
      for (const record of records) {
          if (!record || this.records.has(record.id) || !/^op_[a-f0-9]{32}$/.test(record.id) || !/^[a-f0-9]{64}$/.test(record.scopeHash) || typeof record.path !== "string"
            || typeof record.fingerprint !== "string" || typeof record.write !== "boolean" || !Number.isSafeInteger(record.revision)
            || !Number.isFinite(record.expiresAt) || !Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt)
            || !["queued", "running", "finalizing", "succeeded", "failed", "cancelled", "interrupted", "outcome_unknown"].includes(record.status)
            || (record.result !== undefined && (typeof record.result !== "string" || Buffer.byteLength(JSON.stringify({ result: record.result })) > MAX_DOCUMENT_REPLY_BYTES)))
            throw new Error("Invalid document job recovery record; no work was replayed.");
          this.records.set(record.id, record);
          this.persistedRevision.set(record.id, record.revision);
          if (!protectedRecord(record)) this.readAccess.add(record.id);
          if (pending(record)) {
            record.status = record.status === "finalizing" && record.write ? "outcome_unknown" : "interrupted";
            record.error = record.status === "outcome_unknown" ? "Server stopped during a possible document commit. Inspect the file and backups; do not replay automatically."
              : "Server stopped before a completion receipt was saved. This job will not be restarted automatically.";
            record.expiresAt = protectedRecord(record) ? Math.max(record.expiresAt, this.now() + this.recoveryTtlMs) : this.now() + this.resultTtlMs;
            this.touch(record);
          } else this.accountReservation(record, Buffer.byteLength(JSON.stringify(record)));
      }
      if (!existingStore) this.store.save([...this.records.values()].map(encodeRecord), [], true, sourceJournalHash);
      if (manifest?.version !== 2) {
        // The marker makes older servers refuse stale JSON instead of silently
        // losing newer receipts on downgrade. Keep an exact v1 migration backup.
        if (manifest?.version === 1 && bytes) {
          const backup = this.journal + ".v1-backup";
          try {
            if (hash((await readFile(backup)).toString("base64")) !== sourceJournalHash) throw new Error("Conflicting document journal migration backup; inspect recovery data.");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            const temporaryBackup = backup + "." + randomUUID() + ".tmp";
            try {
              const file = await open(temporaryBackup, "wx", 0o600);
              try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
              // The exclusive journal lock also covers migration. Never expose a
              // partially written backup as the completed recovery artifact.
              await rename(temporaryBackup, backup);
            } catch (failure) { await rm(temporaryBackup, { force: true }).catch(() => undefined); throw failure; }
          }
        }
        const temp = this.journal + "." + randomUUID() + ".tmp";
        try {
          const file = await open(temp, "wx", 0o600);
          try { await file.writeFile(JSON.stringify({ version: 2, database: "native-document-jobs.sqlite" })); await file.sync(); } finally { await file.close(); }
          await rename(temp, this.journal);
        } catch (error) { await rm(temp, { force: true }).catch(() => undefined); throw error; }
      }
      if (this.releaseLease) {
        // Persist each crash outcome before allowing the now-idle worker's
        // claim to be cleared from the separate execution database.
        await this.save();
        const retained = this.options.workspaceClaims!.recover([...this.records.values()]
          .filter(record => !pending(record) && record.status !== "outcome_unknown").map(record => record.id));
        for (const id of retained) this.claimedOperations.add(id);
      }
      this.prune(); this.trimReadCache(); await this.save();
    } catch (error) {
      try { this.store?.close(); } finally { await this.releaseLock(); }
      throw error;
    }
  }
  private touch(record: RecordData): void {
    record.updatedAt = this.now(); record.revision++; this.encode(record);
  }
  private encode(record: RecordData): void {
    const row = encodeRecord(record);
    this.dirty.set(row.id, row);
    this.accountReservation(record, row.bytes);
  }
  private accountReservation(record: RecordData, encodedBytes: number): void {
    const bytes = encodedBytes + 2 + (pending(record) ? MAX_DOCUMENT_REPLY_BYTES : 0);
    this.reservedBytes += bytes - (this.recordBytes.get(record.id) ?? 0);
    this.recordBytes.set(record.id, bytes);
  }
  private remove(record: RecordData): void {
    if (this.persistedRevision.has(record.id)) this.deleted.add(record.id);
    this.reservedBytes -= this.recordBytes.get(record.id)!;
    this.records.delete(record.id); this.recordBytes.delete(record.id); this.readAccess.delete(record.id);
    this.persistedRevision.delete(record.id); this.dirty.delete(record.id);
  }
  private removalDeadline(record: RecordData): number {
    if (this.claimedOperations.has(record.id)) return Infinity;
    return !protectedRecord(record) && record.resultExpiresAt! < record.expiresAt
      ? record.resultExpiresAt! : record.expiresAt;
  }
  private schedulePrune(record: RecordData, removalDeadline = this.removalDeadline(record)): void {
    this.nextPruneAt = Math.min(this.nextPruneAt, removalDeadline);
    if (record.result !== undefined && record.resultExpiresAt! < this.nextPruneAt) this.nextPruneAt = record.resultExpiresAt!;
  }
  private prune(): boolean {
    const now = this.now();
    if (now < this.nextPruneAt) return false;
    this.nextPruneAt = Infinity;
    let changed = false;
    for (const record of this.records.values()) {
      if (pending(record) || this.active.has(record.id)) continue;
      const removalDeadline = this.removalDeadline(record);
      if (removalDeadline <= now) { this.remove(record); changed = true; continue; }
      if (record.result !== undefined && record.resultExpiresAt! <= now) {
        delete record.result; record.resultExpired = true; this.touch(record); changed = true;
      }
      this.schedulePrune(record, removalDeadline);
    }
    return changed;
  }
  private trimReadCache(): void {
    // Set order is use order; only completed, unclaimed reads can be evicted.
    for (const id of this.readAccess) {
      if (this.readAccess.size <= this.maxReadRecords && this.reservedBytes <= this.maxBytes) break;
      const record = this.records.get(id)!;
      if (!pending(record) && !this.active.has(id) && !this.claimedOperations.has(id)) this.remove(record);
    }
  }
  diagnostics() {
    return { protectedRecords: this.records.size - this.readAccess.size, readCacheRecords: this.readAccess.size,
      active: this.active.size, reservedBytes: this.reservedBytes, storage: this.store ? { ...this.store.metrics } : undefined };
  }
  private save(): Promise<void> {
    const operation = this.saving.catch(() => undefined).then(() => {
      const records = [...this.dirty.values()];
      const removed = [...this.deleted];
      this.store?.save(records, removed);
      for (const record of records) { this.persistedRevision.set(record.id, record.revision); this.dirty.delete(record.id); }
      for (const id of removed) this.deleted.delete(id);
    });
    this.saving = operation; return operation;
  }
  private owned(id: string, scope: DocumentJobScope): RecordData {
    const record = this.records.get(id);
    if (!record || record.scopeHash !== scopeHash(scope)) throw new Error("Document operation is unavailable or its read cache expired in this workspace/caller scope.");
    if (this.readAccess.delete(id)) this.readAccess.add(id);
    return record;
  }
  async lookup(id: string, scope: DocumentJobScope): Promise<{ path: string; action: DocumentInput["action"] }> {
    await this.initialized; if (this.closed) throw new Error("Document job manager is closed.");
    if (this.prune()) await this.save().catch(() => undefined); const record = this.owned(id, scope); return { path: record.path, action: record.action };
  }
  private status(record: RecordData, scope: DocumentJobScope): DocumentJobReply {
    const available = record.status === "succeeded" && record.result !== undefined;
    const value = { operation_id: record.id, status: record.status, result_available: available,
      durable: Boolean(this.journal) && this.persistedRevision.get(record.id) === record.revision,
      result_expired: record.resultExpired === true, cancel_requested: record.cancelRequested === true,
      outcome: record.status === "succeeded" ? "completed" : record.status === "outcome_unknown" ? "unknown" : pending(record) ? "pending" : "not_completed",
      ...(record.error ? { error: record.error } : {}),
      nextAction: available ? { tool: "document_tool", action: "result", workspace_id: scope.workspaceId, operation_id: record.id }
        : pending(record) ? { tool: "document_tool", action: "status", workspace_id: scope.workspaceId, operation_id: record.id }
          : { action: "inspect_outcome", guidance: "Do not replay an interrupted/unknown write. Inspect the file and backups first; an expired result does not authorize re-execution." } };
    return { operationId: record.id, result: encodeDocumentResult(value), durable: value.durable, isError: ["failed", "interrupted", "outcome_unknown"].includes(record.status) || undefined };
  }
  private reply(record: RecordData, scope: DocumentJobScope): DocumentJobReply {
    return record.status === "succeeded" && record.result !== undefined ? { operationId: record.id, result: record.result,
      durable: Boolean(this.journal) && this.persistedRevision.get(record.id) === record.revision } : this.status(record, scope);
  }
  private async wait(record: RecordData, waitMs: number, signal?: AbortSignal): Promise<void> {
    const active = this.active.get(record.id); if (!active || !waitMs || signal?.aborted) return;
    await new Promise<void>(resolveWait => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        active.waiters.delete(finish);
        resolveWait();
      };
      const timer = setTimeout(finish, waitMs);
      active.waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
  async submit(submission: DocumentJobSubmission, run: DocumentJobRun): Promise<DocumentJobReply> {
    submission.signal?.throwIfAborted();
    await this.initialized; if (this.closed) throw new Error("Document job manager is closed.");
    submission.signal?.throwIfAborted();
    validateDocumentInputSize(submission.input); this.prune();
    const waitMs = submission.waitMs ?? 1000;
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 1000) throw new Error("Document wait must be 0–1000 ms.");
    if (submission.requestKey !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(submission.requestKey)) throw new Error("Invalid document request_key.");
    const owner = scopeHash(submission.scope), keyHash = submission.requestKey === undefined ? undefined : hash(submission.requestKey);
    const fingerprint = hash(JSON.stringify(canonical({ ...submission.input, path: normalized(submission.path) })));
    if (keyHash) {
      for (const previous of this.records.values()) {
        if (previous.scopeHash !== owner || previous.keyHash !== keyHash) continue;
        if (previous.fingerprint !== fingerprint) throw new Error("Document request_key conflicts with different input; no new operation was started.");
        await this.wait(previous, waitMs, submission.signal); return this.reply(previous, submission.scope);
      }
    }
    const write = isDocumentEdit(submission.input.action);
    const protect = write || keyHash !== undefined;
    if ((protect && this.records.size - this.readAccess.size >= this.maxRecords) || this.active.size >= this.maxActive)
      throw new Error("Document job capacity is full; existing jobs/retained idempotency records were not evicted.");
    const now = this.now(), record: RecordData = { id: "op_" + randomUUID().replaceAll("-", ""), scopeHash: owner, path: resolve(submission.path),
      action: submission.input.action, write, fingerprint, keyHash, status: protect ? "queued" : "running", createdAt: now, updatedAt: now,
      expiresAt: now + this.recoveryTtlMs, revision: 1 };
    this.records.set(record.id, record);
    this.encode(record);
    if (!protect) this.readAccess.add(record.id);
    this.trimReadCache();
    if (this.reservedBytes > this.maxBytes || (!protect && this.readAccess.size > this.maxReadRecords)) {
      this.remove(record); throw new Error("Document job storage capacity is full; active jobs and retained recovery records were not evicted.");
    }
    let finish!: () => void;
    const done = new Promise<void>(resolveDone => { finish = resolveDone; });
    const waiters = new Set<() => void>();
    const active: ActiveJob = {
      controller: new AbortController(), done, waiters,
      finish: () => {
        this.active.delete(record.id);
        this.schedulePrune(record);
        for (const notify of waiters) notify();
        finish();
      },
    };
    this.active.set(record.id, active);
    try { await this.save(); }
    catch (error) { record.status = "failed"; record.error = "Job journal could not be saved; the operation was not started."; this.touch(record); active.finish(); throw error; }
    void this.run(record, active, run, submission.scope.workspaceRoot).finally(active.finish);
    await this.wait(record, waitMs, submission.signal); return this.reply(record, submission.scope);
  }
  private async run(record: RecordData, active: ActiveJob, execute: DocumentJobRun, workspaceRoot: string): Promise<void> {
    let releaseClaim: (() => void) | undefined;
    try {
      // Unkeyed reads already saved the running receipt before dispatch.
      if (record.status === "queued") {
        record.status = "running"; this.touch(record);
        await this.save();
      }
      active.controller.signal.throwIfAborted();
      releaseClaim = this.options.workspaceClaims?.acquire(workspaceRoot, record.id, record.write);
      if (releaseClaim) this.claimedOperations.add(record.id);
      const result = await execute(active.controller.signal, async stage => {
        if (stage === "finalizing" && record.write) { record.status = "finalizing"; this.touch(record); await this.save(); }
      });
      if (Buffer.byteLength(JSON.stringify({ ...documentReply(result), structuredContent: { result, operation_id: record.id, durable: false } })) > MAX_DOCUMENT_REPLY_BYTES) {
        record.status = record.write ? "outcome_unknown" : "failed"; record.error = "Operation completed but its result exceeded recovery capacity. Inspect the outcome; do not replay a write.";
      } else { record.status = "succeeded"; record.result = result; record.resultExpiresAt = this.now() + this.resultTtlMs; }
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      const possibleCommit = record.status === "finalizing" && record.write && !(error instanceof DocumentCanceledBeforeCommitError);
      record.status = possibleCommit ? "outcome_unknown" : aborted ? "cancelled" : "failed";
      record.error = error instanceof Error ? error.message.slice(0, 1024) : "Document operation failed.";
    }
    record.expiresAt = this.now() + (protectedRecord(record) ? this.recoveryTtlMs : this.resultTtlMs); this.touch(record);
    // A failed receipt write must never relabel a completed filesystem mutation as unexecuted.
    try {
      await this.save();
      if (record.status !== "outcome_unknown" && releaseClaim) {
        releaseClaim();
        this.claimedOperations.delete(record.id);
      }
    } catch { /* A managed claim remains durable when settlement cannot be confirmed. */ }
  }
  async query(id: string, scope: DocumentJobScope, action: "status" | "result" | "cancel", waitMs = 0, signal?: AbortSignal): Promise<DocumentJobReply> {
    await this.initialized; if (this.closed) throw new Error("Document job manager is closed.");
    if (this.prune()) await this.save().catch(() => undefined); const record = this.owned(id, scope);
    if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 1000) throw new Error("Document wait must be 0–1000 ms.");
    if (action === "cancel" && this.active.has(id)) {
      record.cancelRequested = true; this.touch(record); this.active.get(id)!.controller.abort(); await this.save().catch(() => undefined);
    }
    await this.wait(record, waitMs, signal); return action === "result" ? this.reply(record, scope) : this.status(record, scope);
  }
  private async releaseLock(): Promise<void> {
    if (!this.lock) return;
    try { if ((JSON.parse(await readFile(this.lock, "utf8")) as { owner?: string }).owner === this.owner) await rm(this.lock); } catch { /* Do not remove another owner's lock. */ }
  }
  close(): Promise<void> {
    return this.closing ??= (async () => {
      this.closed = true; await this.initialized.catch(() => undefined);
      for (const active of this.active.values()) active.controller.abort();
      await Promise.all([...this.active.values()].map(active => active.done));
      if (this.ready) { this.prune(); await this.save().catch(() => undefined); }
      await this.saving.catch(() => undefined);
      try { this.store?.close(); }
      finally {
        try { await this.releaseLock(); }
        finally { this.releaseLease?.(); }
      }
    })();
  }
}
