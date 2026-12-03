import { lstat, readFile } from "node:fs/promises";
import Database from "better-sqlite3";
import semver from "semver";
import { databasePath } from "./db/client.js";
import { getDatabaseMigrationPlan } from "./db/migrations.js";
import { acquireAlinkLifecycleLock, hasAlinkWork } from "./alink-lifecycle-lock.js";
import { LocalAgentDaemonLock, localAgentDaemonPaths } from "./local-agent-daemon-lifecycle.js";
import { assertAlinkInstallationSettled } from "./alink-installation-journal.js";
import { alinkUpdateBuildInfo, assertAlinkUpdateMigrationPlan, backupAlinkUpdateDatabase, readAlinkUpdateSourceHistory } from "./alink-update-migrations.js";

/** An offline checkpoint for the selected candidate. The caller supplies its
 * build metadata. This step neither runs candidate code nor changes the schema. */
export async function prepareAlinkUpdate(options: {
  stateDir: string;
  buildInfoPath: string;
  currentVersion: string;
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
}) {
  const candidate = alinkUpdateBuildInfo.safeParse(JSON.parse(await readFile(options.buildInfoPath, "utf8")));
  if (!candidate.success || candidate.data.platform !== options.platform || candidate.data.arch !== options.arch) {
    throw new Error("The candidate build metadata does not match this Alink platform.");
  }
  const target = candidate.data;
  if (!semver.valid(options.currentVersion) || !semver.valid(target.version) || !semver.gt(target.version, options.currentVersion)) {
    throw new Error("Select a candidate newer than the installed Alink version.");
  }
  const targetPlan = target.stateMigrations;
  const installedPlan = getDatabaseMigrationPlan();
  assertAlinkUpdateMigrationPlan(targetPlan, installedPlan);

  const release = acquireAlinkLifecycleLock(options.stateDir);
  try {
    await assertAlinkInstallationSettled(options.stateDir);
    const daemon = new LocalAgentDaemonLock(localAgentDaemonPaths(options.stateDir), options.platform === "darwin");
    daemon.acquire();
    try {
      const source = databasePath(options.stateDir);
      const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      const result = { version: target.version, currentVersion: options.currentVersion };
      if (!info) return { ...result, database: "absent", backupPath: null, pendingMigrations: targetPlan,
        rollbackDatabase: "originally_absent" } as const;
      if (!info.isFile()) throw new Error("The installed Alink database must be a regular file.");

      const sqlite = new Database(source, { readonly: true, fileMustExist: true });
      try {
        const applied = readAlinkUpdateSourceHistory(sqlite, installedPlan);
        if (hasAlinkWork(sqlite)) throw new Error("Alink has active work or unresolved claims. Update preparation requires idle state.");

        const appliedVersions = new Set(applied.map(entry => entry.version));
        const pendingMigrations = targetPlan.filter(entry => !appliedVersions.has(entry.version));
        const backupPath = await backupAlinkUpdateDatabase(sqlite, options.stateDir);
        return { ...result, database: "backed_up", backupPath, pendingMigrations,
          rollbackDatabase: targetPlan.length > installedPlan.length ? "restore_backup" : "compatible_migrations" } as const;
      } finally { sqlite.close(); }
    } finally { daemon.release(); }
  } finally { release(); }
}
