import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { z } from "zod";
import { databasePath } from "./db/client.js";

const migration = z.object({ version: z.number().int().positive(), name: z.string().min(1) });
export const alinkUpdateBuildInfo = z.object({
  product: z.literal("Alink"), version: z.string(), platform: z.string(), arch: z.string(),
  nativeHost: z.object({ sourceSha: z.string().regex(/^[a-f0-9]{40}$/), goVersion: z.string().min(1),
    mutationWorker: z.literal(true).optional(), agentCache: z.literal(true).optional() }).optional(),
  stateMigrations: z.array(migration).min(1),
});
type Migration = z.infer<typeof migration>;
const execute = promisify(execFile);
export const alinkUpdateBackupName = /^before-update-[a-zA-Z0-9]{6}$/;

export async function backupAlinkUpdateDatabase(source: Database.Database, stateDir: string): Promise<string> {
  const directory = await mkdtemp(join(stateDir, "before-update-"));
  const path = databasePath(directory);
  try {
    await source.backup(path);
    await chmod(path, 0o600);
    return path;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export function assertAlinkUpdateMigrationPlan(target: readonly Migration[], installed: readonly Migration[]): void {
  if (target.some((entry, index) => index > 0 && entry.version <= target[index - 1]!.version) ||
    installed.some((entry, index) => target[index]?.version !== entry.version || target[index]?.name !== entry.name)) {
    throw new Error("The candidate does not extend the installed database migration plan.");
  }
}

export function readAlinkMigrationHistory(sqlite: Database.Database): Migration[] {
  return z.array(migration).parse(sqlite.prepare("select version, name from devspace_schema_migrations order by version").all());
}

export function readAlinkUpdateSourceHistory(sqlite: Database.Database, installed: readonly Migration[]): Migration[] {
  const applied = readAlinkMigrationHistory(sqlite);
  const known = new Map(installed.map(entry => [entry.version, entry.name]));
  if (applied.some(entry => known.get(entry.version) !== entry.name)) {
    throw new Error("The installed database migration history is incompatible with this Alink runtime.");
  }
  return applied;
}

/** Run the candidate's actual schema code before the installation path moves.
 * Only the disposable SQLite copy is passed to the candidate process. The
 * updater may then publish the checked copy while it still holds its leases. */
export async function withRehearsedAlinkUpdateDatabase<T>(options: {
  source: Database.Database | undefined; workspace: string; client: string; node: string; migrations: readonly Migration[];
}, use: (sqlite: Database.Database) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(options.workspace, "migration-"));
  try {
    const path = databasePath(directory);
    if (options.source) await options.source.backup(path);
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    try {
      await execute(options.node, ["--input-type=module", "--eval", `
        const { openDatabase } = await import(process.argv[1]);
        openDatabase(process.argv[2]).close();
      `, pathToFileURL(options.client).href, directory], {
        cwd: directory, env, timeout: 60_000, killSignal: "SIGKILL", windowsHide: true,
      });
    } catch (error) {
      throw new Error("Alink could not migrate the disposable database copy.", { cause: error });
    }
    const sqlite = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const applied = readAlinkMigrationHistory(sqlite);
      if (applied.length !== options.migrations.length || applied.some((entry, index) =>
        entry.version !== options.migrations[index]!.version || entry.name !== options.migrations[index]!.name) ||
        sqlite.pragma("quick_check", { simple: true }) !== "ok") {
        throw new Error("The rehearsal database does not match the candidate migration plan or failed SQLite verification.");
      }
      return await use(sqlite);
    } finally { sqlite.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}
