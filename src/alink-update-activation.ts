import { execFile } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import semver from "semver";
import { z } from "zod";
import { hasAlinkWork } from "./alink-lifecycle-lock.js";
import { loadAlinkConfig } from "./alink-home.js";
import { withAlinkIdleState } from "./alink-maintenance.js";
import { assertAlinkInstallationSettled, inspect, isFinishedJournal, journalName, readJson, syncMacDirectory,
  type FinishedJournal } from "./alink-installation-journal.js";
import { withVerifiedAlinkUpdate } from "./alink-update-download.js";
import type { AvailableAlinkUpdate } from "./alink-update.js";
import { databasePath } from "./db/client.js";
import { getDatabaseMigrationPlan } from "./db/migrations.js";
import { canonicalPathIdentity } from "./roots.js";
import { alinkUpdateBackupName, alinkUpdateBuildInfo, assertAlinkUpdateMigrationPlan, backupAlinkUpdateDatabase,
  readAlinkMigrationHistory, readAlinkUpdateSourceHistory, withRehearsedAlinkUpdateDatabase } from "./alink-update-migrations.js";

export { assertAlinkInstallationSettled } from "./alink-installation-journal.js";

const workspaceName = /^\.alink-update-[a-zA-Z0-9]{6}$/;
const execute = promisify(execFile);
const fileIdentity = z.string().regex(/^\d+:[1-9]\d*$/);
const installedBuildInfo = alinkUpdateBuildInfo.omit({ stateMigrations: true });
const installReceipt = z.object({
  product: z.literal("Alink"), schema: z.literal(1), version: z.string().optional(), destination: z.string(),
  home: z.string().optional(), label: z.string().optional(), node: z.string().optional(), path: z.string().optional(),
  dataDirectory: z.string().optional(), startupShortcut: z.string().nullable().optional(),
  runtime: z.enum(["node", "go"]).optional(),
});
const originalJournal = z.object({
  schema: z.literal(1), destination: z.string(), workspace: z.string().regex(workspaceName),
  previousVersion: z.string(), version: z.string(), previousId: fileIdentity, candidateId: fileIdentity,
});
const databaseJournal = z.object({ directory: z.string().regex(alinkUpdateBackupName), backupId: fileIdentity, liveId: fileIdentity });
const currentJournal = originalJournal.extend({ schema: z.literal(2), database: databaseJournal.optional() });
const activationJournal = z.discriminatedUnion("schema", [originalJournal, currentJournal]);
type ActivationJournal = z.infer<typeof activationJournal>;

const samePath = (a: string, b: string) => canonicalPathIdentity(a) === canonicalPathIdentity(b);
function containsPath(directory: string, path: string): boolean {
  const child = relative(directory, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

async function assertExternalInstallationRuntime(...directories: string[]): Promise<void> {
  const runtimePaths = await Promise.all([process.cwd(), process.execPath, fileURLToPath(import.meta.url)].map(path => realpath(path)));
  if (directories.some(directory => runtimePaths.some(path => containsPath(directory, path)))) {
    throw new Error("Run installation maintenance from a separate Alink package and working directory.");
  }
}
async function identifyPath(path: string, kind: "file" | "directory"): Promise<string | undefined> {
  const stat = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  if (!(kind === "directory" ? stat.isDirectory() : stat.isFile()) || stat.ino === 0n) {
    throw new Error(`Alink could not identify the update ${kind}.`);
  }
  return `${stat.dev}:${stat.ino}`;
}

async function moveInstallationDirectory(source: string, destination: string, sourceId: string): Promise<void> {
  for (let wait = 40; ; wait *= 2) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM" || wait > 160) throw error;
      await delay(wait);
      // Retry only while the journal still describes an unperformed move.
      const [current, target] = await Promise.all([identifyPath(source, "directory"), identifyPath(destination, "directory")]);
      if (current !== sourceId || target !== undefined) throw error;
    }
  }
}

async function installedPath(path: string): Promise<string> {
  if (!isAbsolute(path) || dirname(path) === path) throw new Error("Specify the installed Alink app directory by absolute path.");
  const clean = resolve(path);
  return join(await realpath(dirname(clean)), basename(clean));
}

// Older Windows installers recorded the user's lexical path, including parent
// junctions. Accept that receipt only if it still names this same directory.
async function sameRecordedInstallationPath(recorded: string, expected: string): Promise<boolean> {
  if (!isAbsolute(recorded)) return false;
  if (samePath(recorded, expected)) return true;
  if (process.platform !== "win32") return false;
  const actual = await realpath(recorded).catch(() => undefined);
  return actual !== undefined && samePath(actual, expected);
}

async function readAlinkPackage(directory: string) {
  if (!(await inspect(directory))?.isDirectory()) throw new Error("Alink installation must be a real directory.");
  const app = process.platform === "win32" ? join(directory, "app") : directory;
  if (!(await inspect(app))?.isDirectory()) throw new Error("Alink application directory is missing.");
  const manifest = z.object({ name: z.literal("alink-local"), version: z.string() }).parse(await readJson(join(app, "package.json")));
  const rawBuild = await readJson(join(app, "build-info.json"));
  const build = installedBuildInfo.parse(rawBuild);
  if (!semver.valid(manifest.version) || manifest.version !== build.version || build.platform !== process.platform || build.arch !== process.arch) {
    throw new Error("The Alink package version or platform does not match the target.");
  }
  const nativeHost = join(app, "bin", process.platform === "win32" ? "alink-native-host.exe" : "alink-native-host");
  if (build.nativeHost && !(await inspect(nativeHost))?.isFile()) {
    throw new Error("The declared Alink native host is missing from the package.");
  }
  if (build.nativeHost?.mutationWorker && !(await inspect(join(app, "dist", "alink-mutation-worker.js")))?.isFile()) {
    throw new Error("The declared Alink mutation worker is missing from the package.");
  }
  return { version: manifest.version, rawBuild, app, hasNativeHost: Boolean(build.nativeHost) };
}

function assertSelectedRuntime(receipt: z.infer<typeof installReceipt>, hasNativeHost: boolean) {
  if (receipt.runtime === "go" && !hasNativeHost) {
    throw new Error("The installed Go runtime requires an Alink hybrid package.");
  }
}

function installedMigrationPlan(rawBuild: unknown) {
  if (rawBuild && typeof rawBuild === "object" && "stateMigrations" in rawBuild) {
    return alinkUpdateBuildInfo.parse(rawBuild).stateMigrations;
  }
}

async function readInstallation(directory: string, destination: string, dataHome: string) {
  const { version, rawBuild, app, hasNativeHost } = await readAlinkPackage(directory);
  const windows = process.platform === "win32";
  const receipt = installReceipt.parse(await readJson(join(directory, "alink-install.json")));
  const home = windows ? receipt.dataDirectory : receipt.home;
  // The first public installers did not include the version in the receipt.
  const legacyWithoutVersion = receipt.version === undefined && version === "0.1.0-dev.1";
  if (!await sameRecordedInstallationPath(receipt.destination, destination) ||
    !home || !await sameRecordedInstallationPath(home, dataHome) || (!legacyWithoutVersion && receipt.version !== version) ||
    (windows ? receipt.startupShortcut === undefined || (receipt.startupShortcut !== null && !isAbsolute(receipt.startupShortcut))
      : !receipt.label || !receipt.node || !isAbsolute(receipt.node) || !receipt.path)) {
    throw new Error("Alink installation receipt, version or platform does not match the target.");
  }
  assertSelectedRuntime(receipt, hasNativeHost);
  const paths = [join(app, "bin", "alink.js"), join(app, "dist", "alink-cli.js")];
  const directories = [join(app, "bin"), join(app, "dist")];
  if (windows) {
    paths.push(join(directory, "runtime", "node.exe"), join(directory, "start-alink.vbs"),
      join(directory, "alink.ps1"), join(directory, "alink-uninstall-windows.ps1"));
    directories.push(join(directory, "runtime"));
  } else {
    paths.push(join(directory, "install-macos.mjs"));
  }
  for (const path of directories) {
    if (!(await inspect(path))?.isDirectory()) throw new Error("An Alink runtime directory is missing.");
  }
  for (const path of paths) {
    if (!(await inspect(path))?.isFile()) throw new Error("An Alink installed launcher or runtime file is missing.");
  }
  return { receipt: { ...receipt, version }, rawBuild, app };
}

async function installationPaths(options: { stateDir: string; destination: string }) {
  if (!((process.platform === "darwin" && process.arch === "arm64") || (process.platform === "win32" && process.arch === "x64"))) {
    throw new Error("Alink installation switching supports macOS ARM64 and Windows x64.");
  }
  const destination = await installedPath(options.destination);
  const stateDir = await installedPath(options.stateDir);
  const state = await inspect(stateDir);
  if (state && !state.isDirectory()) throw new Error("The Alink state directory must be a real directory.");
  const home = dirname(stateDir);
  if (containsPath(destination, home) || containsPath(home, destination)) {
    throw new Error("Alink installation and data directories must be separate.");
  }
  return { destination, stateDir, home };
}

export async function readInstalledAlinkVersion(options: { stateDir: string; destination: string }): Promise<string> {
  const { destination, stateDir, home } = await installationPaths(options);
  await assertAlinkInstallationSettled(stateDir);
  const { receipt } = await readInstallation(destination, destination, home);
  return receipt.version;
}

async function reserveLegacyAlinkAdminPort(destination: string, stateDir: string) {
  const { rawBuild } = await readAlinkPackage(destination);
  if (alinkUpdateBuildInfo.safeParse(rawBuild).success) return;

  // Older hosts lack the lifecycle lease. They bind local management before
  // starting MCP, so holding that port also excludes a concurrent startup.
  const { liteAdminPort } = loadAlinkConfig({ ALINK_HOME: dirname(stateDir) });
  const listener = createServer(socket => socket.destroy());
  try {
    listener.listen({ port: liteAdminPort, host: "127.0.0.1", exclusive: true });
    await once(listener, "listening");
  } catch (cause) {
    throw new Error("Cannot reserve the legacy Alink management port. Shut down the installed host before updating.", { cause });
  }
  return () => new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
}

// The host lease remains held through validation and rollback.
async function withIdleInstallation<T>(options: { stateDir: string; destination: string; switching?: boolean },
  action: (destination: string, stateDir: string, db: Database.Database | undefined) => Promise<T>) {
  const { destination, stateDir } = await installationPaths(options);
  return withAlinkIdleState(stateDir, async db => {
    if (options.switching) await assertAlinkInstallationSettled(stateDir);
    const releaseLegacyPort = options.switching ? await reserveLegacyAlinkAdminPort(destination, stateDir) : undefined;
    try { return await action(destination, stateDir, db); }
    finally { await releaseLegacyPort?.(); }
  });
}

function locations(destination: string, workspace: string) {
  const directory = join(dirname(destination), workspace);
  return { directory, candidate: join(directory, "candidate"), previous: join(directory, "previous") };
}

async function updateLocations(destination: string, workspacePath: string) {
  const workspace = basename(workspacePath);
  if (!workspaceName.test(workspace)) throw new Error("Invalid Alink installation workspace.");
  const paths = locations(destination, workspace);
  if (samePath(paths.directory, destination) || !samePath(paths.directory, resolve(workspacePath)) ||
    !(await inspect(paths.directory))?.isDirectory() || await inspect(paths.previous)) {
    throw new Error("Alink requires a fresh private workspace beside the installed app.");
  }
  return { workspace, ...paths };
}

type StageOptions = { stateDir: string; destination: string; workspace: string; currentVersion: string; version: string };

function assertConfirmedInstallation(installedVersion: string, currentVersion: string): void {
  if (installedVersion !== currentVersion) {
    throw new Error("The installed Alink version has changed since confirmation. Check for updates again.");
  }
}

/** The updater supplies its private archive only after verifying the published
 * digest. The extracted tree is isolated from both the installation and data. */
export async function stageVerifiedAlinkRelease(options: StageOptions & { archive: string },
  prepareMacDependencies = async (cwd: string) => {
    await execute("pnpm", ["install", "--prod", "--frozen-lockfile"], { cwd, timeout: 300_000, killSignal: "SIGKILL" });
  }): Promise<void> {
  const { destination, home } = await installationPaths(options);
  const { directory, candidate } = await updateLocations(destination, options.workspace);
  if (containsPath(directory, home) || containsPath(home, directory)) throw new Error("Alink update workspace and data directories must be separate.");
  if (await inspect(candidate)) throw new Error("An Alink candidate already occupies the installation workspace.");
  if (!isAbsolute(options.archive) || !(await inspect(options.archive))?.isFile()) throw new Error("The verified Alink archive is missing.");
  const { receipt } = await readInstallation(destination, destination, home);
  assertConfirmedInstallation(receipt.version, options.currentVersion);
  const windows = process.platform === "win32";
  const unpacked = join(directory, "unpacked");
  const tar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
  await mkdir(unpacked, { mode: 0o700 });
  try {
    await execute(tar, ["-x", "--no-same-owner", "--no-same-permissions", "-k", "-f", options.archive, "-C", unpacked],
      { cwd: directory, timeout: 120_000, killSignal: "SIGKILL", windowsHide: true });
    const { version, app, hasNativeHost } = await readAlinkPackage(windows ? join(unpacked, "alink-windows-x64") : unpacked);
    if (version !== options.version || !semver.gt(version, receipt.version)) {
      throw new Error("The extracted Alink package is not the approved newer version.");
    }
    assertSelectedRuntime(receipt, hasNativeHost);
    if (!windows) await prepareMacDependencies(app);
    await stageAlinkInstallation(options);
  } finally {
    await rm(unpacked, { recursive: true, force: true });
  }
}

/** Prepare authenticated release contents in the updater's sibling workspace.
 * The caller extracts the release under `unpacked` and prepares its dependencies
 * before calling this function. Existing launchers remain registered at the same path. */
export async function stageAlinkInstallation(options: StageOptions): Promise<void> {
  const { destination, home } = await installationPaths(options);
  const { directory, candidate } = await updateLocations(destination, options.workspace);
  if (containsPath(directory, home) || containsPath(home, directory)) throw new Error("Alink update workspace and data directories must be separate.");
  if (await inspect(candidate)) throw new Error("An Alink candidate already occupies the installation workspace.");
  const { receipt } = await readInstallation(destination, destination, home);
  assertConfirmedInstallation(receipt.version, options.currentVersion);
  const windows = process.platform === "win32";
  const unpacked = join(directory, "unpacked");
  if (!(await inspect(unpacked))?.isDirectory()) throw new Error("Alink release contents have not been extracted in the update workspace.");
  const source = windows ? join(unpacked, "alink-windows-x64") : unpacked;
  const { app, version, hasNativeHost } = await readAlinkPackage(source);
  if (version !== options.version || !semver.gt(version, receipt.version)) {
    throw new Error("The extracted Alink package is not the approved newer version.");
  }
  assertSelectedRuntime(receipt, hasNativeHost);
  if (!(await inspect(join(app, "node_modules")))?.isDirectory()) throw new Error("The extracted Alink package needs its production dependencies.");
  if (windows) {
    await copyFile(join(destination, "start-alink.vbs"), join(source, "start-alink.vbs"), constants.COPYFILE_EXCL);
    await rm(join(source, "alink-install-windows.ps1"), { force: true });
    await rm(join(source, "INSTALL.md"), { force: true });
  }
  await writeFile(join(source, "alink-install.json"), JSON.stringify({ ...receipt, version }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await readInstallation(source, destination, home);
  await rename(source, candidate);
}

async function writeJournal(stateDir: string, record: ActivationJournal | FinishedJournal): Promise<void> {
  const temporary = join(stateDir, journalName + "." + randomUUID() + ".tmp");
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(record)); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, join(stateDir, journalName));
    await syncMacDirectory(stateDir);
  } finally { await rm(temporary, { force: true }); }
}

async function syncInstallationDirectories(destination: string, workspace: string): Promise<void> {
  await Promise.all([syncMacDirectory(dirname(destination)), syncMacDirectory(workspace)]);
}

async function finishJournal(stateDir: string, destination: string, workspace: string): Promise<void> {
  await syncInstallationDirectories(destination, workspace);
  // A reboot must never make a settled update look pending again after Alink
  // has admitted work. Persist the terminal state before removing the journal.
  await writeJournal(stateDir, { schema: 3, status: "finished" });
  await removeFinishedJournal(stateDir);
}

async function removeFinishedJournal(stateDir: string): Promise<void> {
  await rm(join(stateDir, journalName));
  await syncMacDirectory(stateDir);
}

async function reconcileUpdateDatabase(stateDir: string, record: z.infer<typeof databaseJournal>,
  previous?: { live: Database.Database; rawBuild: unknown }): Promise<void> {
  const directory = join(stateDir, record.directory);
  const backupPath = databasePath(directory);
  const livePath = databasePath(stateDir);
  if (!(await inspect(directory))?.isDirectory() || await identifyPath(backupPath, "file") !== record.backupId ||
    await identifyPath(livePath, "file") !== record.liveId) {
    throw new Error("The Alink database or its pending update backup could not be identified.");
  }
  const backup = new Database(backupPath, { readonly: true, fileMustExist: true });
  try {
    if (backup.pragma("quick_check", { simple: true }) !== "ok") throw new Error("The Alink update backup failed SQLite verification.");
    if (previous) {
      const plan = installedMigrationPlan(previous.rawBuild) ?? readAlinkMigrationHistory(backup);
      try { readAlinkUpdateSourceHistory(previous.live, plan); }
      catch (cause) { throw new Error("The previous installation and live database migration history disagree. The pending update was retained.", { cause }); }
    } else {
      await backup.backup(livePath);
    }
  } finally { backup.close(); }
}

async function restorePrevious(stateDir: string, destination: string, record: ActivationJournal, db: Database.Database | undefined): Promise<void> {
  const recorded = process.platform === "win32"
    ? await installedPath(record.destination).catch(() => undefined)
    : record.destination;
  if (!recorded || !samePath(recorded, destination)) throw new Error("Pending Alink installation targets another directory.");
  const { directory, candidate, previous } = locations(destination, record.workspace);
  if (!(await inspect(directory))?.isDirectory()) throw new Error("Pending Alink installation workspace is missing.");
  await assertExternalInstallationRuntime(destination, candidate, previous);
  const previousId = await identifyPath(previous, "directory");
  const candidateId = await identifyPath(candidate, "directory");
  const installedId = await identifyPath(destination, "directory");
  const candidateInstalled = previousId === record.previousId && installedId === record.candidateId && !candidateId;
  const betweenRenames = previousId === record.previousId && !installedId && candidateId === record.candidateId;
  const previousInstalled = !previousId && installedId === record.previousId && candidateId === record.candidateId;
  if (!candidateInstalled && !betweenRenames && !previousInstalled) {
    throw new Error("The interrupted Alink installation layout could not be reconciled.");
  }
  if (record.schema === 2 && record.database) {
    // The previous directory can reappear after a filesystem rollback. Check
    // the live migration history before admitting work, without replacing data.
    if (previousInstalled) {
      const { receipt, rawBuild } = await readInstallation(destination, destination, dirname(stateDir));
      if (receipt.version !== record.previousVersion || !db) throw new Error("The previous Alink installation or its live database could not be identified.");
      await reconcileUpdateDatabase(stateDir, record.database, { live: db, rawBuild });
    } else {
      await reconcileUpdateDatabase(stateDir, record.database);
    }
  }
  if (candidateInstalled) await moveInstallationDirectory(destination, candidate, record.candidateId);
  if (candidateInstalled || betweenRenames) await moveInstallationDirectory(previous, destination, record.previousId);
  await finishJournal(stateDir, destination, directory);
}

/** Internal installation step. Its caller supplies an authenticated,
 * extracted candidate under a private sibling workspace. Validation must be
 * read-only with respect to the live data directory. */
export async function activateAlinkInstallation(options: StageOptions & {
  validate: (directory: string) => Promise<void>;
}) {
  return withIdleInstallation({ ...options, switching: true }, async (destination, stateDir, db) => {
    const home = dirname(stateDir);
    const { workspace, directory, previous, candidate } = await updateLocations(destination, options.workspace);
    if (containsPath(directory, home) || containsPath(home, directory)) throw new Error("Alink update workspace and data directories must be separate.");
    await assertExternalInstallationRuntime(destination, candidate);
    const { receipt: installed, rawBuild: installedBuild } = await readInstallation(destination, destination, home);
    assertConfirmedInstallation(installed.version, options.currentVersion);
    const { receipt: staged, rawBuild, app } = await readInstallation(candidate, destination, home);
    const previousId = await identifyPath(destination, "directory");
    const candidateId = await identifyPath(candidate, "directory");
    if (!previousId || !candidateId || previousId === candidateId) throw new Error("The Alink installation directories could not be distinguished.");
    if (staged.version !== options.version || !semver.gt(staged.version, installed.version) ||
      staged.label !== installed.label || staged.node !== installed.node || staged.path !== installed.path ||
      staged.startupShortcut !== installed.startupShortcut || staged.runtime !== installed.runtime) {
      throw new Error("The Alink candidate version or installed launch identity differs from the approved update.");
    }
    const migrations = alinkUpdateBuildInfo.parse(rawBuild).stateMigrations;
    const installedPlan = installedMigrationPlan(installedBuild);
    const applied = db ? readAlinkUpdateSourceHistory(db, installedPlan ?? getDatabaseMigrationPlan()) : [];
    assertAlinkUpdateMigrationPlan(migrations, installedPlan ?? applied);
    const client = join(app, "dist", "db", "client.js");
    if (!(await inspect(dirname(client)))?.isDirectory() || !(await inspect(client))?.isFile()) {
      throw new Error("The Alink candidate database module is missing.");
    }
    const node = process.platform === "win32" ? join(candidate, "runtime", "node.exe") : installed.node!;
    let published: z.infer<typeof currentJournal> | undefined;
    let result;
    try {
      result = await withRehearsedAlinkUpdateDatabase({ source: db, workspace: stateDir, client, node, migrations }, async migrated => {
        if (hasAlinkWork(migrated)) throw new Error("The migrated database contains active work or unresolved claims.");
        const livePath = databasePath(stateDir);
        let backupPath: string | null = null;
        let database: z.infer<typeof databaseJournal> | undefined;
        if (db && applied.length < migrations.length) {
          const liveId = await identifyPath(livePath, "file");
          if (!liveId) throw new Error("The live Alink database is missing.");
          backupPath = await backupAlinkUpdateDatabase(db, stateDir);
          const backupId = await identifyPath(backupPath, "file");
          if (!backupId) throw new Error("The Alink update backup is missing.");
          await syncMacDirectory(dirname(backupPath));
          database = { directory: basename(dirname(backupPath)), backupId, liveId };
        }
        const record = currentJournal.parse({ schema: 2, destination, workspace, previousVersion: installed.version,
          version: staged.version, previousId, candidateId, database });
        await Promise.all([syncMacDirectory(dirname(stateDir)), syncMacDirectory(dirname(destination)), syncMacDirectory(directory)]);
        await writeJournal(stateDir, record);
        published = record;
        await moveInstallationDirectory(destination, previous, record.previousId);
        await moveInstallationDirectory(candidate, destination, record.candidateId);
        if (database) {
          // Persist both directory moves before SQLite can commit its newer schema.
          await syncInstallationDirectories(destination, directory);
          if (await identifyPath(livePath, "file") !== database.liveId) throw new Error("The live Alink database changed during the update.");
          await migrated.backup(livePath);
        }
        await options.validate(destination);
        return { version: record.version, previousVersion: record.previousVersion, previousInstallation: previous, backupPath };
      });
    } catch (error) {
      if (published) {
        try { await restorePrevious(stateDir, destination, published, db); }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], "Alink installation rollback requires recovery."); }
      }
      throw error;
    }
    await finishJournal(stateDir, destination, directory);
    return result;
  });
}

export async function recoverAlinkInstallation(options: { stateDir: string; destination: string }): Promise<boolean> {
  return withIdleInstallation(options, async (destination, stateDir, db) => {
    const path = join(stateDir, journalName);
    if (!await inspect(path)) return false;
    const stored = await readJson(path);
    if (isFinishedJournal(stored)) {
      await syncMacDirectory(stateDir);
      await removeFinishedJournal(stateDir);
      return false;
    }
    const record = activationJournal.parse(stored);
    await restorePrevious(stateDir, destination, record, db);
    return true;
  });
}

export async function applyAlinkUpdate(options: {
  stateDir: string; destination: string; approved: AvailableAlinkUpdate; includePrereleases?: boolean;
}, request: typeof fetch = fetch, prepareMacDependencies?: (app: string) => Promise<void>) {
  const { destination, stateDir, home } = await installationPaths(options);
  await assertExternalInstallationRuntime(destination);
  await assertAlinkInstallationSettled(stateDir);
  const { receipt } = await readInstallation(destination, destination, home);
  return withVerifiedAlinkUpdate({ approved: options.approved, currentVersion: receipt.version,
    platform: process.platform, arch: process.arch, includePrereleases: options.includePrereleases },
  (archive, candidate) => installVerifiedAlinkRelease({ destination, stateDir, archive,
    currentVersion: candidate.currentVersion, version: candidate.version }, prepareMacDependencies), request);
}

/** Entry for the download verifier after it has authenticated this exact archive. */
export async function installVerifiedAlinkRelease(options: Omit<StageOptions, "workspace"> & { archive: string },
  prepareMacDependencies?: (app: string) => Promise<void>) {
  const { destination, stateDir, home } = await installationPaths(options);
  await assertExternalInstallationRuntime(destination);
  await assertAlinkInstallationSettled(stateDir);
  const workspace = await mkdtemp(join(dirname(destination), ".alink-update-"));
  const stage = { ...options, destination, stateDir, workspace };
  try {
    await stageVerifiedAlinkRelease(stage, prepareMacDependencies);
    return await activateAlinkInstallation({ ...stage, validate: async directory => {
      const { app, receipt } = await readInstallation(directory, destination, home);
      const windows = process.platform === "win32";
      const node = windows ? join(directory, "runtime", "node.exe") : receipt.node!;
      const entry = windows ? join(app, "dist", "alink-cli.js") : join(app, "bin", "alink.js");
      const probeHome = join(workspace, "probe-home");
      const env: NodeJS.ProcessEnv = { ...process.env, ALINK_HOME: probeHome, DEVSPACE_CONFIG_DIR: probeHome };
      delete env.NODE_OPTIONS;
      delete env.DEVSPACE_OAUTH_OWNER_TOKEN;
      let reportedVersion: string;
      try {
        const { stdout } = await execute(node, [entry, "verify-update-runtime"], {
          cwd: directory, env, timeout: 30_000, killSignal: "SIGKILL", windowsHide: true,
        });
        reportedVersion = stdout.trim();
      } catch (cause) {
        throw new Error("The updated Alink runtime failed its isolated startup check.", { cause });
      } finally {
        await rm(probeHome, { recursive: true, force: true });
      }
      if (reportedVersion !== options.version) throw new Error("The updated Alink runtime reported an unexpected version.");
    } });
  } catch (error) {
    const pending = await assertAlinkInstallationSettled(stateDir).then(() => false, () => true);
    if (!pending && !await inspect(join(workspace, "previous"))) {
      await rm(workspace, { recursive: true, force: true });
    }
    throw error;
  }
}
