import { lstat } from "node:fs/promises";
import Database from "better-sqlite3";
import { acquireAlinkLifecycleLock, hasAlinkWork } from "./alink-lifecycle-lock.js";
import { assertAlinkInstallationSettled, inspect } from "./alink-installation-journal.js";
import { assertAlinkUpdateMigrationPlan, readAlinkMigrationHistory } from "./alink-update-migrations.js";
import { databasePath, openDatabase } from "./db/client.js";
import { getDatabaseMigrationPlan } from "./db/migrations.js";
import { LocalAgentDaemonLock, localAgentDaemonPaths } from "./local-agent-daemon-lifecycle.js";
import { StaticTokenStore, staticTokenDatabasePath } from "./static-token-store.js";

/** Keep startup barred and all existing claims idle throughout maintenance. */
export async function withAlinkIdleState<T>(stateDir: string,
  action: (db: Database.Database | undefined) => Promise<T>): Promise<T> {
  const release = acquireAlinkLifecycleLock(stateDir);
  const daemon = new LocalAgentDaemonLock(localAgentDaemonPaths(stateDir), process.platform === "darwin");
  try {
    daemon.acquire();
    const releaseDocuments = acquireAlinkLifecycleLock(stateDir, "documents");
    try {
      const path = databasePath(stateDir);
      const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (info && !info.isFile()) throw new Error("The Alink database must be a regular file.");
      const db = info ? new Database(path, { readonly: true, fileMustExist: true }) : undefined;
      try {
        if (db && hasAlinkWork(db)) throw new Error("Alink has active work or unresolved claims.");
        return await action(db);
      } finally { db?.close(); }
    } finally { releaseDocuments(); }
  } finally {
    try { daemon.release(); }
    finally { release(); }
  }
}

export async function initializeAlinkNativeState(stateDir: string, staticTokens: boolean): Promise<void> {
  await withAlinkIdleState(stateDir, async db => {
    await assertAlinkInstallationSettled(stateDir);
    if (db) {
      const migrations = getDatabaseMigrationPlan();
      const applied = readAlinkMigrationHistory(db);
      if (applied.length !== migrations.length) throw new Error("Use the Alink updater to migrate the existing database before selecting the Go runtime.");
      assertAlinkUpdateMigrationPlan(migrations, applied);
    } else {
      openDatabase(stateDir).close();
    }
    if (staticTokens) {
      const info = await inspect(staticTokenDatabasePath(stateDir));
      if (info && !info.isFile()) throw new Error("The Alink static token database must be a regular file.");
      new StaticTokenStore(stateDir).close();
    }
  });
}
