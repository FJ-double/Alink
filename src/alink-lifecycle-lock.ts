import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

const lifecycle = {
  host: { file: "alink-lifecycle.sqlite", busy: "Another Alink host or maintenance operation is using this data directory." },
  documents: { file: "alink-document-lifecycle.sqlite", busy: "Another Alink document coordinator is using this data directory." },
  agent: { file: "alink-agent-lifecycle.sqlite", busy: "Another Alink Agent daemon or maintenance operation is using this data directory." },
};

export class AlinkLifecycleBusyError extends Error {}
export class AlinkServiceBusy extends Error {}

/** A separate SQLite transaction serializes host startup and maintenance
 * without locking the task database. The OS releases it if the holder dies. */
export function acquireAlinkLifecycleLock(stateDir: string, scope: keyof typeof lifecycle = "host"): () => void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lease = new Database(join(stateDir, lifecycle[scope].file), { timeout: 0 });
  try {
    lease.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lease.close();
    const code = (error as { code?: string }).code;
    if (code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED")) {
      throw new AlinkLifecycleBusyError(lifecycle[scope].busy, { cause: error });
    }
    throw error;
  }
  return () => { if (lease.open) lease.close(); };
}

export function hasAlinkWork(sqlite: Database.Database): boolean {
  const row = sqlite.prepare(`select
    exists(select 1 from execution_claims) or
    exists(select 1 from execution_waiters) or
    exists(select 1 from local_agent_sessions where status in ('starting','queued','running')) as busy`).get() as { busy: number };
  return row.busy !== 0;
}
