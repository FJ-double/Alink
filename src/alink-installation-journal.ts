import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";

export const journalName = "alink-pending-installation.json";
export type FinishedJournal = { schema: 3; status: "finished" };

export const inspect = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
});

export async function readJson(path: string): Promise<unknown> {
  if (!(await inspect(path))?.isFile()) throw new Error("Alink installation metadata must be a regular file.");
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
}

export function isFinishedJournal(record: unknown): record is FinishedJournal {
  return record !== null && typeof record === "object" && !Array.isArray(record) &&
    "schema" in record && record.schema === 3 && "status" in record && record.status === "finished";
}

export async function syncMacDirectory(path: string): Promise<void> {
  if (process.platform !== "darwin") return;
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function assertAlinkInstallationSettled(stateDir: string): Promise<void> {
  const path = join(stateDir, journalName);
  if (!await inspect(path)) return;
  const record = await readJson(path).catch(() => undefined);
  if (isFinishedJournal(record)) {
    await syncMacDirectory(stateDir);
    return;
  }
  throw new Error("An Alink installation switch was interrupted. Run recover-installation from a separate Alink package before starting or preparing an update.");
}
