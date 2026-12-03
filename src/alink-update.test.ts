import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { once } from "node:events";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import filesystem from "node:fs/promises";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { checkAlinkUpdate, receiveAlinkUpdate } from "./alink-update.js";
import { prepareAlinkUpdate } from "./alink-update-preparation.js";
import { getDatabaseMigrationPlan } from "./db/migrations.js";
import { databasePath, openDatabase } from "./db/client.js";
import { acquireAlinkLifecycleLock } from "./alink-lifecycle-lock.js";
import { LocalAgentDaemonLock, localAgentDaemonPaths } from "./local-agent-daemon-lifecycle.js";
import { ExecutionCoordinator } from "./execution-coordinator.js";
import { activateAlinkInstallation, applyAlinkUpdate, assertAlinkInstallationSettled, installVerifiedAlinkRelease, readInstalledAlinkVersion, recoverAlinkInstallation,
  stageAlinkInstallation, stageVerifiedAlinkRelease } from "./alink-update-activation.js";
import { alinkEnvironment, initAlink } from "./alink-home.js";
import { loadDevspaceFiles, writeDevspaceConfig } from "./user-config.js";
import { DEVSPACE_VERSION } from "./version.js";

const assetName = "alink-macos-arm64-node-required.tar.gz";
const digest = "e".repeat(64);
const options = { currentVersion: "0.1.1-dev.1", platform: "darwin", arch: "arm64" } as const;
const build = (tag: string, prerelease: boolean, origin = "https://github.com/FJ-double/Alink/") => ({
  tag_name: tag, prerelease, draft: false,
  assets: [{ name: assetName, state: "uploaded", browser_download_url: origin + "releases/download/" + tag + "/" + assetName,
    size: 287000, digest: "sha256:" + digest }],
});

async function confirmRelease(release: ReturnType<typeof build>) {
  const approved = await checkAlinkUpdate({ ...options, includePrereleases: true }, async () => Response.json([release]));
  assert.equal(approved.status, "update_available");
  return approved;
}

test("Alink selects a newer published release for the current platform and honors prerelease opt-in", async () => {
  const request: typeof fetch = async (url, init) => {
    assert.equal(url, "https://api.github.com/repos/FJ-double/Alink/releases?per_page=30");
    assert.equal(init?.redirect, "error");
    return Response.json([build("v0.2.0-dev.1", true), build("v0.1.1", false), { ...build("v0.3.0", false), draft: true }]);
  };
  const stable = await checkAlinkUpdate(options, request);
  assert.equal(stable.status, "update_available");
  if (stable.status === "update_available") {
    assert.equal(stable.version, "0.1.1");
    assert.equal(stable.asset.sha256, digest);
  }
  const preview = await checkAlinkUpdate({ ...options, includePrereleases: true }, request);
  assert.equal(preview.status, "update_available");
  if (preview.status === "update_available") assert.equal(preview.version, "0.2.0-dev.1");
});

test("Alink excludes update assets with a mismatched origin, platform or digest", async () => {
  const media = build("v0.1.2", false);
  const missingDigest = { ...media, assets: media.assets.map(asset => ({ ...asset, digest: null })) };
  for (const release of [build("v0.1.2", false, "https://invalid.example/"), missingDigest]) {
    assert.equal((await checkAlinkUpdate(options, async () => Response.json([release]))).status, "asset_unavailable");
  }
  const windows = await checkAlinkUpdate({ ...options, platform: "win32", arch: "x64" }, async () => Response.json([media]));
  assert.equal(windows.status, "asset_unavailable");
});

test("Alink receives only the explicitly confirmed asset through the allowed release origin", async () => {
  const release = build("v0.2.0-dev.1", true);
  release.assets[0]!.size = 4;
  const approved = await confirmRelease(release);
  const cdn = "https://release-assets.githubusercontent.com/example";
  const targets: string[] = [];
  const request: typeof fetch = async (url, init) => {
    targets.push(String(url));
    if (targets.length === 1) return Response.json([release]);
    assert.equal(init?.redirect, "manual");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    if (url === release.assets[0]!.browser_download_url) return Response.redirect(cdn, 302);
    assert.equal(url, cdn);
    return new Response(new ReadableStream({ start(stream) {
      stream.enqueue(Uint8Array.of(0, 255));
      stream.enqueue(Uint8Array.of(1, 2));
      stream.close();
    } }), { headers: { "content-length": "4" } });
  };
  const bytes: number[] = [];
  const result = await receiveAlinkUpdate({ ...options, approved }, chunk => { bytes.push(...chunk); }, request);
  assert.equal(result.version, approved.version);
  assert.deepEqual(bytes, [0, 255, 1, 2]);
  assert.deepEqual(targets.slice(1), [release.assets[0]!.browser_download_url, cdn]);

  let checks = 0;
  await assert.rejects(receiveAlinkUpdate({ ...options, approved }, () => assert.fail(), async () => {
    checks++;
    return Response.json([build("v0.2.1", false)]);
  }), /confirmed Alink candidate is unavailable/);
  assert.equal(checks, 1);
});

test("Alink requires renewed confirmation when the asset or installed version changes", async () => {
  const release = build("v0.1.2", false);
  const approved = await confirmRelease(release);
  for (const replacement of [{ digest: "sha256:" + "a".repeat(64) }, { size: release.assets[0]!.size + 1 }]) {
    let checks = 0;
    await assert.rejects(receiveAlinkUpdate({ ...options, approved }, () => assert.fail("unconfirmed bytes"), async () => {
      assert.equal(++checks, 1, "no asset request before confirmation");
      return Response.json([{ ...release, assets: [{ ...release.assets[0], ...replacement }] }]);
    }), /candidate is unavailable or has changed/);
    assert.equal(checks, 1);
  }
  await assert.rejects(receiveAlinkUpdate({ ...options, currentVersion: "0.1.1", approved },
    () => assert.fail("unconfirmed bytes"), async () => assert.fail("stale confirmation made a request")),
  /currently installed version/);
});

test("Alink rejects off-origin redirects, malformed responses, and incorrectly sized streams", async () => {
  const release = build("v0.1.2", false);
  release.assets[0]!.size = 3;
  const update = { ...options, approved: await confirmRelease(release) };
  const rejected = async (response: Response, reason: RegExp, received = 0) => {
    let requests = 0;
    let bytes = 0;
    await assert.rejects(receiveAlinkUpdate(update, chunk => { bytes += chunk.byteLength; }, async () => {
      requests++;
      return requests === 1 ? Response.json([release]) : response;
    }), reason);
    assert.equal(requests, 2);
    assert.equal(bytes, received);
  };
  await rejected(Response.redirect("https://outside.invalid/object"), /outside the allowed GitHub origins/);
  await rejected(Response.redirect("https://objects.githubusercontent.com:444/object"), /outside the allowed GitHub origins/);
  await rejected(new Response(null, { status: 302 }), /has no destination/);
  await rejected(new Response("abc", { headers: { "content-encoding": "gzip" } }), /does not match/);
  await rejected(new Response("abc", { headers: { "content-length": "4" } }), /does not match/);
  await rejected(new Response("abcd"), /exceeded its published size/);
  await rejected(new Response("ab"), /ended before its published size/, 2);

  let requests = 0;
  await assert.rejects(receiveAlinkUpdate(update, () => assert.fail(), async () => {
    requests++;
    return requests === 1 ? Response.json([release]) : Response.redirect("https://objects.githubusercontent.com/loop");
  }), /Too many redirects/);
  assert.equal(requests, 6);
});

test("Alink update preparation backs up committed SQLite state and identifies rollback compatibility", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-prepare-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"), buildInfoPath = join(root, "candidate.json");
  const command = { ...options, platform: process.platform, arch: process.arch, stateDir, buildInfoPath };
  const installed = getDatabaseMigrationPlan();
  const additional = { version: installed.at(-1)!.version + 1, name: "next-migration-fixture" };
  const candidate = { product: "Alink", version: "0.1.2", platform: process.platform, arch: process.arch,
    stateMigrations: [...installed, additional] };
  const writeCandidate = (value: typeof candidate) => writeFile(buildInfoPath, JSON.stringify(value));
  await writeCandidate(candidate);
  const empty = await prepareAlinkUpdate(command);
  assert.equal(empty.backupPath, null);
  assert.equal(empty.rollbackDatabase, "originally_absent");

  const database = openDatabase(stateDir);
  try {
    database.sqlite.pragma("wal_autocheckpoint = 0");
    database.sqlite.exec("create table fixture_state (value text); insert into fixture_state values ('latest WAL record');");
    const result = await prepareAlinkUpdate(command);
    assert.equal(result.database, "backed_up");
    assert.equal(result.rollbackDatabase, "restore_backup");
    assert.deepEqual(result.pendingMigrations, [additional]);
    const copy = new Database(result.backupPath!, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(copy.prepare("select value from fixture_state").get(), { value: "latest WAL record" });
      assert.deepEqual(copy.prepare("select version, name from devspace_schema_migrations order by version").all(), installed);
    } finally { copy.close(); }
    assert.deepEqual(database.sqlite.prepare("select version, name from devspace_schema_migrations order by version").all(), installed);

    await writeCandidate({ ...candidate, stateMigrations: [...installed] });
    const compatible = await prepareAlinkUpdate(command);
    assert.equal(compatible.rollbackDatabase, "compatible_migrations");
    assert.deepEqual(compatible.pendingMigrations, []);
    const backups = (await readdir(stateDir)).filter(name => name.startsWith("before-update-"));
    assert.equal(backups.length, 2);

    await writeCandidate({ ...candidate, stateMigrations: [...installed.slice(1), additional] });
    await assert.rejects(prepareAlinkUpdate(command), /does not extend/);
    await writeCandidate({ ...candidate, version: options.currentVersion });
    await assert.rejects(prepareAlinkUpdate(command), /newer than/);
    await writeCandidate({ ...candidate, platform: "invalid" });
    await assert.rejects(prepareAlinkUpdate(command), /does not match/);
    await writeCandidate(candidate);

    const release = acquireAlinkLifecycleLock(stateDir);
    try { await assert.rejects(prepareAlinkUpdate(command), /Another Alink host/); }
    finally { release(); }
    const daemon = new LocalAgentDaemonLock(localAgentDaemonPaths(stateDir), process.platform === "darwin");
    daemon.acquire();
    try { await assert.rejects(prepareAlinkUpdate(command), /daemon is already running/); }
    finally { daemon.release(); }

    const execution = new ExecutionCoordinator(stateDir);
    const claim = execution.acquire({ workspaceRoot: root, kind: "mutation" });
    try { await assert.rejects(prepareAlinkUpdate(command), /active work or unresolved claims/); }
    finally { claim.release(); execution.close(); }

    const last = installed.at(-1)!;
    database.sqlite.prepare("update devspace_schema_migrations set name=? where version=?").run("wrong-history", last.version);
    await assert.rejects(prepareAlinkUpdate(command), /migration history is incompatible/);
    assert.deepEqual((await readdir(stateDir)).filter(name => name.startsWith("before-update-")), backups);
  } finally { database.close(); }
});

async function activationFixture(t: TestContext, previousVersion = "0.1.1-dev.1") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-activation-")));
  const started: ChildProcess[] = [];
  t.after(async () => {
    for (const child of started) {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit.catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true });
  });
  const destination = join(root, "installed"), home = join(root, "data"), stateDir = join(home, "state");
  const workspace = await mkdtemp(join(root, ".alink-update-"));
  const candidate = join(workspace, "candidate"), previous = join(workspace, "previous");
  const windows = process.platform === "win32";
  const version = "0.1.2";
  const installedPlan = getDatabaseMigrationPlan();
  const nextMigration = { version: installedPlan.at(-1)!.version + 1, name: "activation-fixture" };
  const writeInstallation = async (directory: string, release: string) => {
    const app = windows ? join(directory, "app") : directory;
    await mkdir(join(app, "bin"), { recursive: true });
    await mkdir(join(app, "dist"));
    await writeFile(join(app, "bin", "alink.js"), release);
    await writeFile(join(app, "dist", "alink-cli.js"), release);
    await writeFile(join(app, "package.json"), JSON.stringify({ name: "alink-local", version: release, type: "module" }));
    await writeFile(join(app, "build-info.json"), JSON.stringify({ product: "Alink", version: release, platform: process.platform,
      arch: process.arch, stateMigrations: release === version ? [...installedPlan, nextMigration] : installedPlan }));
    const launcher = windows ? { dataDirectory: home, startupShortcut: null }
      : { home, label: "com.alink.fixture", node: process.execPath, path: "/usr/bin:/bin" };
    await writeFile(join(directory, "alink-install.json"), JSON.stringify({ product: "Alink", schema: 1, version: release, destination, ...launcher }));
    if (windows) {
      await mkdir(join(directory, "runtime"));
      if (release === version) await copyFile(process.execPath, join(directory, "runtime", "node.exe"));
      else await writeFile(join(directory, "runtime", "node.exe"), release);
      await writeFile(join(directory, "start-alink.vbs"), "fixture");
      await writeFile(join(directory, "alink.ps1"), "fixture");
      await writeFile(join(directory, "alink-uninstall-windows.ps1"), "fixture");
    } else {
      await writeFile(join(directory, "install-macos.mjs"), "fixture");
    }
  };
  const env = { ...process.env, ALINK_HOME: home };
  initAlink(env);
  const db = openDatabase(stateDir);
  try { db.sqlite.exec("create table fixture_state (value text); insert into fixture_state values ('preserved');"); }
  finally { db.close(); }
  await writeInstallation(destination, previousVersion);
  await writeInstallation(candidate, version);
  const client = join(candidate, ...(windows ? ["app"] : []), "dist", "db", "client.js");
  await mkdir(dirname(client));
  const migrationModule = `
    import Database from ${JSON.stringify(import.meta.resolve("better-sqlite3"))};
    import { join } from 'node:path';
    export function openDatabase(stateDir) {
      const db = new Database(join(stateDir, 'devspace.sqlite'), { fileMustExist: true });
      try {
        if (db.prepare('select value from fixture_state').pluck().get() !== 'preserved') throw Error('Expected source data');
        db.exec("update fixture_state set value = 'migrated'");
        db.prepare('insert into devspace_schema_migrations (version, name, applied_at) values (?, ?, ?)')
          .run(${nextMigration.version}, ${JSON.stringify(nextMigration.name)}, 'fixture');
      } catch (error) { db.close(); throw error; }
      return db;
    }
  `;
  await writeFile(client, migrationModule);
  const readVersion = (directory: string) => readFile(join(directory, ...(windows ? ["app"] : []), "bin", "alink.js"), "utf8");
  const readDatabase = (path = databasePath(stateDir)) => {
    const sqlite = new Database(path, { readonly: true, fileMustExist: true });
    try {
      return { value: sqlite.prepare("select value from fixture_state").pluck().get(),
        migrations: sqlite.prepare("select version, name from devspace_schema_migrations order by version").all() };
    } finally { sqlite.close(); }
  };
  return { destination, stateDir, workspace, version, currentVersion: previousVersion, previousVersion, readVersion, previous, candidate, env, started,
    client, migrationModule, installedPlan, nextMigration, readDatabase };
}

test("An external Alink CLI checks the named installation instead of its own version", async t => {
  const f = await activationFixture(t);
  const installed = process.platform === "win32" ? join(f.destination, "app") : f.destination;
  for (const file of [join(installed, "package.json"), join(installed, "build-info.json"), join(f.destination, "alink-install.json")]) {
    const metadata = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...metadata, version: "0.1.0-dev.1" }));
  }
  const release = build("v" + DEVSPACE_VERSION, true);
  if (process.platform === "win32") {
    release.assets[0]!.name = "alink-windows-x64-offline.zip";
    release.assets[0]!.browser_download_url = release.assets[0]!.browser_download_url.replace(assetName, release.assets[0]!.name);
  }
  release.assets[0]!.size = 3;
  const preload = "data:text/javascript," + encodeURIComponent(`globalThis.fetch = async url => {
    if (url === ${JSON.stringify(release.assets[0]!.browser_download_url)}) return new Response("BAD");
    return Response.json(${JSON.stringify([release])});
  }`);
  const cli = fileURLToPath(new URL("./alink-cli.ts", import.meta.url));
  const invoke = (...args: string[]) => promisify(execFile)(process.execPath,
    ["--import", import.meta.resolve("tsx"), "--import", preload, cli, ...args],
    { env: f.env, windowsHide: true, timeout: 5000 });
  const run = (...args: string[]) => invoke("check-update", "--prerelease", ...args);
  assert.equal(JSON.parse((await run()).stdout).status, "up_to_date");
  const result = JSON.parse((await run("--destination", f.destination)).stdout);
  assert.equal(result.status, "update_available");
  assert.equal(result.currentVersion, "0.1.0-dev.1");
  assert.equal(result.version, DEVSPACE_VERSION);
  await assert.rejects(run("--destination", "relative/path"), /by absolute path/);
  const confirm = join(f.workspace, "confirmed.json");
  const apply = () => invoke("apply-update", "--destination", f.destination, "--confirm", confirm);
  await assert.rejects(invoke("apply-update", "--destination", f.destination), /--confirm FILE/);
  await writeFile(confirm, JSON.stringify({ status: "up_to_date" }));
  await assert.rejects(apply(), /available candidate from Alink check-update/);
  await writeFile(confirm, "\uFEFF" + JSON.stringify(result), "utf16le");
  await assert.rejects(apply(), /failed its published SHA-256 checksum/);
  assert.deepEqual(f.readDatabase(), { value: "preserved", migrations: f.installedPlan });
});

test("Alink refuses a staged candidate if the installed version changed after confirmation", async t => {
  const f = await activationFixture(t);
  const changedVersion = "0.1.1";
  const app = process.platform === "win32" ? join(f.destination, "app") : f.destination;
  for (const file of [join(app, "package.json"), join(app, "build-info.json"), join(f.destination, "alink-install.json")]) {
    const metadata = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...metadata, version: changedVersion }));
  }
  await writeFile(join(app, "bin", "alink.js"), changedVersion);
  await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }),
    /installed Alink version has changed since confirmation/);
  assert.equal(await f.readVersion(f.destination), changedVersion);
  assert.equal(await f.readVersion(f.candidate), f.version);
  assert.deepEqual(f.readDatabase(), { value: "preserved", migrations: f.installedPlan });
  await assert.rejects(readdir(f.previous), { code: "ENOENT" });
  assert.equal(await recoverAlinkInstallation(f), false);
});

test("The updater validates the candidate against the installed migration plan", async t => {
  const f = await activationFixture(t);
  const appInfo = (folder: string) => join(folder, ...(process.platform === "win32" ? ["app"] : []), "build-info.json");
  const installedPlan = f.installedPlan.slice(0, -2);
  const candidatePlan = f.installedPlan.slice(0, -1);
  const added = candidatePlan.at(-1)!;
  for (const [folder, stateMigrations] of [[f.destination, installedPlan], [f.candidate, candidatePlan]] as const) {
    const file = appInfo(folder);
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), stateMigrations }));
  }
  const db = new Database(databasePath(f.stateDir), { fileMustExist: true });
  try { db.prepare("delete from devspace_schema_migrations where version > ?").run(installedPlan.at(-1)!.version); }
  finally { db.close(); }
  await writeFile(f.client, f.migrationModule.replace(
    `.run(${f.nextMigration.version}, ${JSON.stringify(f.nextMigration.name)},`,
    `.run(${added.version}, ${JSON.stringify(added.name)},`));

  const installed = await activateAlinkInstallation({ ...f, validate: async () => {} });
  assert.equal(installed.version, f.version);
  assert.deepEqual(f.readDatabase(), { value: "migrated", migrations: candidatePlan });
  assert.ok(installed.backupPath);
  assert.deepEqual(f.readDatabase(installed.backupPath), { value: "preserved", migrations: installedPlan });
});

test("The updater preserves a selected Go startup runtime and refuses to drop it", async t => {
  const f = await activationFixture(t);
  const windows = process.platform === "win32";
  const app = (dir: string) => windows ? join(dir, "app") : dir;
  const receipt = (dir: string) => join(dir, "alink-install.json");
  const patch = async (path: string, values: object) =>
    writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), ...values }));
  const declareNative = async (dir: string) => {
    await patch(join(app(dir), "build-info.json"), { nativeHost: { sourceSha: "a".repeat(40), goVersion: "go1.27.3" } });
    await writeFile(join(app(dir), "bin", windows ? "alink-native-host.exe" : "alink-native-host"), "native fixture");
  };
  await declareNative(f.destination);
  await patch(receipt(f.destination), { runtime: "go" });
  const unpacked = join(f.workspace, "unpacked");
  const source = windows ? join(unpacked, "alink-windows-x64") : unpacked;
  if (windows) await mkdir(unpacked);
  await rename(f.candidate, source);
  await rm(receipt(source));
  if (windows) await rm(join(source, "start-alink.vbs"));
  await mkdir(join(app(source), "node_modules"));
  await assert.rejects(stageAlinkInstallation(f), /installed Go runtime requires an Alink hybrid package/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);

  await declareNative(source);
  await stageAlinkInstallation(f);
  assert.equal(JSON.parse(await readFile(receipt(f.candidate), "utf8")).runtime, "go");
  await patch(receipt(f.candidate), { runtime: "node" });
  await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }), /launch identity differs/);
  await patch(receipt(f.candidate), { runtime: "go" });
  await activateAlinkInstallation({ ...f, validate: async installed => {
    assert.equal(JSON.parse(await readFile(receipt(installed), "utf8")).runtime, "go");
  } });
  assert.equal(await f.readVersion(f.destination), f.version);
});

test("Alink installation activation refuses busy state and restores the previous install after validation fails", async t => {
  const f = await activationFixture(t);
  const execution = new ExecutionCoordinator(f.stateDir);
  const claim = execution.acquire({ workspaceRoot: f.destination, kind: "command" });
  try {
    await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }), /active work or unresolved claims/);
  } finally { claim.release(); execution.close(); }
  const releaseDocuments = acquireAlinkLifecycleLock(f.stateDir, "documents");
  try {
    await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }), /document coordinator/);
  } finally { releaseDocuments(); }

  const receiptPath = join(f.candidate, "alink-install.json");
  const receipt = await readFile(receiptPath, "utf8");
  const launchIdentity = process.platform === "win32" ? { startupShortcut: join(f.workspace, "different.lnk") } : { path: "/bin" };
  await writeFile(receiptPath, JSON.stringify({ ...JSON.parse(receipt), ...launchIdentity }));
  await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }), /installed launch identity differs/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  await writeFile(receiptPath, receipt);

  const journal = join(f.stateDir, "alink-pending-installation.json");
  let interruptedRollback: string | undefined;
  await assert.rejects(activateAlinkInstallation({ ...f, validate: async directory => {
    assert.equal(await f.readVersion(directory), f.version);
    await assert.rejects(assertAlinkInstallationSettled(f.stateDir), /switch was interrupted/);
    assert.deepEqual(f.readDatabase(), { value: "migrated", migrations: [...f.installedPlan, f.nextMigration] });
    interruptedRollback = await readFile(journal, "utf8");
    throw new Error("candidate verification failed");
  } }), /candidate verification failed/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  assert.equal(await f.readVersion(f.candidate), f.version);
  assert.deepEqual(f.readDatabase(), { value: "preserved", migrations: f.installedPlan });
  assert.equal(await recoverAlinkInstallation(f), false);

  assert.ok(interruptedRollback);
  const restored = new Database(databasePath(f.stateDir), { fileMustExist: true });
  try { restored.prepare("update fixture_state set value=?").run("work after rollback"); }
  finally { restored.close(); }
  await writeFile(journal, interruptedRollback);
  assert.equal(await recoverAlinkInstallation(f), true);
  assert.deepEqual(f.readDatabase(), { value: "work after rollback", migrations: f.installedPlan });
  const reset = new Database(databasePath(f.stateDir), { fileMustExist: true });
  try { reset.prepare("update fixture_state set value=?").run("preserved"); }
  finally { reset.close(); }

  const activated = await activateAlinkInstallation({ ...f, validate: async directory => {
    assert.equal(await f.readVersion(directory), f.version);
  } });
  assert.equal(activated.previousInstallation, f.previous);
  assert.equal(await f.readVersion(f.destination), f.version);
  assert.equal(await f.readVersion(f.previous), f.previousVersion);
  await assertAlinkInstallationSettled(f.stateDir);
  assert.ok(activated.backupPath);
  assert.deepEqual(f.readDatabase(activated.backupPath), { value: "preserved", migrations: f.installedPlan });
  assert.deepEqual(f.readDatabase(), { value: "migrated", migrations: [...f.installedPlan, f.nextMigration] });

  await assert.rejects(readFile(journal), { code: "ENOENT" });
  const live = new Database(databasePath(f.stateDir), { fileMustExist: true });
  try { live.prepare("update fixture_state set value=?").run("post-update work"); }
  finally { live.close(); }
  await writeFile(journal, JSON.stringify({ schema: 3, status: "finished" }));
  await assertAlinkInstallationSettled(f.stateDir);
  assert.equal(await recoverAlinkInstallation(f), false);
  await assert.rejects(readFile(journal), { code: "ENOENT" });
  assert.deepEqual(f.readDatabase(), { value: "post-update work", migrations: [...f.installedPlan, f.nextMigration] });
});

test("Windows installation retries a transient rename only while its journal layout is provable", {
  skip: process.platform !== "win32", timeout: 20000,
}, async t => {
  const transient = await activationFixture(t);
  const blocked = await activationFixture(t);
  const changed = await activationFixture(t);
  const nativeRename = filesystem.rename;
  let transientAttempts = 0, blockedAttempts = 0, changedAttempts = 0;
  const locked = () => Object.assign(new Error("Test sharing violation"), { code: "EPERM" });
  const replacement = t.mock.method(filesystem, "rename", async (source: string, destination: string) => {
    if (source === transient.candidate && destination === transient.destination && ++transientAttempts < 3) throw locked();
    if (source === blocked.candidate && destination === blocked.destination) {
      blockedAttempts++;
      throw locked();
    }
    if (source === changed.candidate && destination === changed.destination) {
      changedAttempts++;
      await mkdir(destination);
      await writeFile(join(destination, "sentinel"), "independent directory");
      throw locked();
    }
    return nativeRename(source, destination);
  });
  syncBuiltinESMExports();
  try {
    const activate = (f: Awaited<ReturnType<typeof activationFixture>>) =>
      activateAlinkInstallation({ ...f, validate: async directory => { assert.equal(await f.readVersion(directory), f.version); } });
    assert.equal((await activate(transient)).version, transient.version);
    assert.equal(transientAttempts, 3);
    await assertAlinkInstallationSettled(transient.stateDir);

    await assert.rejects(activate(blocked), { code: "EPERM" });
    assert.equal(blockedAttempts, 4);
    assert.equal(await blocked.readVersion(blocked.destination), blocked.previousVersion);
    assert.equal(await blocked.readVersion(blocked.candidate), blocked.version);
    assert.deepEqual(blocked.readDatabase(), { value: "preserved", migrations: blocked.installedPlan });
    await assertAlinkInstallationSettled(blocked.stateDir);

    await assert.rejects(activate(changed), /rollback requires recovery/);
    assert.equal(changedAttempts, 1);
    assert.equal(await readFile(join(changed.destination, "sentinel"), "utf8"), "independent directory");
    assert.equal(await changed.readVersion(changed.candidate), changed.version);
    await assert.rejects(assertAlinkInstallationSettled(changed.stateDir), /switch was interrupted/);
  } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Alink accepts a first-release receipt and holds its management port through the update", async t => {
  const f = await activationFixture(t, "0.1.0-dev.1");
  const app = process.platform === "win32" ? join(f.destination, "app") : f.destination;
  const path = join(app, "build-info.json");
  const legacyBuild = JSON.parse(await readFile(path, "utf8"));
  delete legacyBuild.stateMigrations;
  await writeFile(path, JSON.stringify(legacyBuild));
  const receiptPath = join(f.destination, "alink-install.json");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  await writeFile(receiptPath, JSON.stringify({ ...receipt, version: "0.1.1-dev.1" }));
  await assert.rejects(readInstalledAlinkVersion(f), /receipt, version or platform/);
  delete receipt.version;
  await writeFile(receiptPath, JSON.stringify(receipt));
  assert.equal(await readInstalledAlinkVersion(f), f.previousVersion);

  const legacy = createServer();
  t.after(() => { if (legacy.listening) legacy.close(); });
  legacy.listen(0, "127.0.0.1");
  await once(legacy, "listening");
  const address = legacy.address();
  assert.ok(address && typeof address !== "string");
  const env = alinkEnvironment(f.env);
  const { config } = loadDevspaceFiles(env);
  writeDevspaceConfig({ ...config, ui: { ...config.ui, liteAdminPort: address.port } }, env);

  await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }), /Shut down the installed host/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  assert.deepEqual(f.readDatabase(), { value: "preserved", migrations: f.installedPlan });
  await new Promise<void>(resolve => legacy.close(() => resolve()));

  await activateAlinkInstallation({ ...f, validate: async () => {
    const attempt = createServer();
    attempt.listen(address.port, "127.0.0.1");
    try { await assert.rejects(once(attempt, "listening"), { code: "EADDRINUSE" }); }
    finally { if (attempt.listening) attempt.close(); }
  } });
  legacy.listen(address.port, "127.0.0.1");
  await once(legacy, "listening");
  assert.equal(await f.readVersion(f.destination), f.version);
  assert.deepEqual(JSON.parse(await readFile(join(f.previous, "alink-install.json"), "utf8")), receipt);
});

test("Alink rehearses the candidate database migration before touching the installed version", async t => {
  const f = await activationFixture(t);
  await writeFile(f.client, f.migrationModule.replace(JSON.stringify(f.nextMigration.name), '"wrong-migration"'));
  await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }), /does not match the candidate migration plan/);
  await assertAlinkInstallationSettled(f.stateDir);
  assert.deepEqual(await readdir(f.workspace), ["candidate"]);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  assert.equal(await f.readVersion(f.candidate), f.version);

  await writeFile(f.client, f.migrationModule.replace("return db;", "db.close(); throw Error('fixture migration failed');"));
  await assert.rejects(activateAlinkInstallation({ ...f, validate: async () => assert.fail() }), /could not migrate the disposable database copy/);
  assert.deepEqual(await readdir(f.workspace), ["candidate"]);
  await assertAlinkInstallationSettled(f.stateDir);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);

  const live = openDatabase(f.stateDir);
  try {
    assert.deepEqual(live.sqlite.prepare("select value from fixture_state").get(), { value: "preserved" });
    assert.deepEqual(live.sqlite.prepare("select version, name from devspace_schema_migrations order by version").all(), f.installedPlan);
  } finally { live.close(); }
});

test("Alink preserves launch identity and verifies the updated runtime from its installed path", async t => {
  const f = await activationFixture(t);
  const windows = process.platform === "win32";
  const unpacked = join(f.workspace, "unpacked");
  const source = windows ? join(unpacked, "alink-windows-x64") : unpacked;
  if (windows) await mkdir(unpacked);
  await rename(f.candidate, source);
  await rm(join(source, "alink-install.json"));
  if (windows) {
    await rm(join(source, "start-alink.vbs"));
    await writeFile(join(source, "alink-install-windows.ps1"), "fixture");
    await writeFile(join(source, "INSTALL.md"), "fixture");
  }

  await assert.rejects(stageAlinkInstallation({ ...f, version: "0.1.3" }), /not the approved newer version/);
  const buildPath = join(windows ? join(source, "app") : source, "build-info.json");
  const originalBuild = await readFile(buildPath, "utf8");
  const nativeHost = { sourceSha: "a".repeat(40), goVersion: "go1.27.3" };
  await writeFile(buildPath, JSON.stringify({ ...JSON.parse(originalBuild), nativeHost }));
  await assert.rejects(stageAlinkInstallation(f), /declared Alink native host is missing/);
  const binary = join(dirname(buildPath), "bin", windows ? "alink-native-host.exe" : "alink-native-host");
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(binary, "native fixture");
  await writeFile(buildPath, JSON.stringify({ ...JSON.parse(originalBuild), nativeHost: { ...nativeHost, mutationWorker: true } }));
  await assert.rejects(stageAlinkInstallation(f), /declared Alink mutation worker is missing/);
  await rm(binary);
  await writeFile(buildPath, originalBuild);
  await assert.rejects(stageAlinkInstallation(f), /needs its production dependencies/);
  if (windows) await mkdir(join(source, "app", "node_modules"));
  const allow = join(dirname(f.destination), "allow-probe");
  const entrypoint = windows ? join(source, "app", "dist", "alink-cli.js") : join(source, "bin", "alink.js");
  await writeFile(entrypoint, `
    import assert from "node:assert/strict";
    import { existsSync, realpathSync } from "node:fs";
    import { basename } from "node:path";
    assert.equal(realpathSync(process.cwd()), ${JSON.stringify(f.destination)});
    assert.equal(basename(process.env.ALINK_HOME), "probe-home");
    assert.equal(process.env.ALINK_HOME, process.env.DEVSPACE_CONFIG_DIR);
    assert.deepEqual(process.argv.slice(2), ["verify-update-runtime"]);
    assert.ok(existsSync(${JSON.stringify(allow)}), "fixture runtime failed");
    console.log(${JSON.stringify(f.version)});
  `);

  const archive = join(f.workspace, windows ? "candidate.zip" : "candidate.tar.gz");
  const execute = promisify(execFile);
  await execute(windows ? "tar.exe" : "/usr/bin/tar", [windows ? "-a" : "-z", "-cf", archive, "-C", unpacked, ...await readdir(unpacked)]);
  await rm(unpacked, { recursive: true });
  const damaged = join(f.workspace, "incomplete-archive");
  await writeFile(damaged, "not a complete release");
  await assert.rejects(stageVerifiedAlinkRelease({ ...f, archive: damaged }, async () => assert.fail()));
  await assert.rejects(readdir(unpacked), { code: "ENOENT" });

  let prepared = false;
  const prepare = async (cwd: string) => {
    assert.equal(basename(cwd), "unpacked");
    assert.equal((await readFile(join(cwd, "package.json"), "utf8")).includes(f.version), true);
    await mkdir(join(cwd, "node_modules"));
    prepared = true;
  };
  await stageVerifiedAlinkRelease({ ...f, archive }, prepare);
  assert.equal(prepared, !windows);
  await assert.rejects(readdir(unpacked), { code: "ENOENT" });
  await assert.rejects(stageAlinkInstallation(f), /already occupies/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  const readReceipt = async (directory: string) => JSON.parse(await readFile(join(directory, "alink-install.json"), "utf8"));
  assert.deepEqual(await readReceipt(f.candidate), { ...await readReceipt(f.destination), version: f.version });
  if (windows) {
    assert.equal(await readFile(join(f.candidate, "start-alink.vbs"), "utf8"), await readFile(join(f.destination, "start-alink.vbs"), "utf8"));
    await assert.rejects(readFile(join(f.candidate, "alink-install-windows.ps1")), { code: "ENOENT" });
  }
  const workspaces = await readdir(dirname(f.destination));
  await assert.rejects(installVerifiedAlinkRelease({ ...f, archive, currentVersion: "0.1.0" }, async () => assert.fail()),
    /installed Alink version has changed since confirmation/);
  const release = build("v" + f.version, false);
  const asset = release.assets[0]!;
  if (windows) {
    asset.name = "alink-windows-x64-offline.zip";
    asset.browser_download_url = asset.browser_download_url.replace(assetName, asset.name);
  }
  const bytes = await readFile(archive);
  asset.size = bytes.length;
  asset.digest = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const request = (content: Buffer): typeof fetch => async (url) => {
    if (url === "https://api.github.com/repos/FJ-double/Alink/releases?per_page=30") return Response.json([release]);
    assert.equal(url, asset.browser_download_url);
    const middle = Math.floor(content.length / 2);
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(content.subarray(0, middle));
      controller.enqueue(content.subarray(middle));
      controller.close();
    } }));
  };
  const approved = await checkAlinkUpdate({ currentVersion: f.currentVersion, platform: process.platform, arch: process.arch }, request(bytes));
  assert.equal(approved.status, "update_available");
  const update = { destination: f.destination, stateDir: f.stateDir, approved };
  const changedBytes = Buffer.from(bytes);
  changedBytes[0] = changedBytes[0]! ^ 1;
  await assert.rejects(applyAlinkUpdate(update, request(changedBytes), async () => assert.fail()), /failed its published SHA-256 checksum/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  assert.deepEqual(await readdir(dirname(f.destination)), workspaces);
  await assert.rejects(applyAlinkUpdate(update, request(bytes), prepare), /isolated startup check/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  assert.deepEqual(f.readDatabase(), { value: "preserved", migrations: f.installedPlan });
  assert.deepEqual(await readdir(dirname(f.destination)), workspaces);

  await writeFile(allow, "fixture");
  const installed = await applyAlinkUpdate(update, request(bytes), prepare);
  assert.equal(installed.version, f.version);
  assert.equal(await f.readVersion(installed.previousInstallation), f.previousVersion);
  assert.deepEqual(f.readDatabase(), { value: "migrated", migrations: [...f.installedPlan, f.nextMigration] });
});

test("Alink can restore an interrupted installation switch after the updater process dies", { timeout: process.env.ALINK_TEST_PACKAGE_ROOT ? 120_000 : 15_000 }, async t => {
  const f = await activationFixture(t);
  let updateDestination=f.destination;
  if (process.platform === "win32") {
    const alias=join(dirname(f.destination),"junction-parent");
    await symlink(dirname(f.destination),alias,"junction");
    updateDestination=join(alias,"installed");
    const receiptPath=join(f.destination,"alink-install.json");
    const receipt=JSON.parse(await readFile(receiptPath,"utf8"));
    // Foreign/moved installations remain ineligible; a legacy same-install
    // lexical junction is accepted both before updating and by rollback.
    await writeFile(receiptPath,JSON.stringify({...receipt,destination:join(alias,"foreign")}));
    await assert.rejects(readInstalledAlinkVersion(f),/does not match the target/);
    for (const directory of [f.destination,f.candidate]) {
      const file=join(directory,"alink-install.json");
      const original=JSON.parse(await readFile(file,"utf8"));
      await writeFile(file,JSON.stringify({...original,destination:updateDestination,dataDirectory:join(alias,"data")}));
    }
    assert.equal(await readInstalledAlinkVersion({...f,destination:updateDestination}),f.previousVersion);
  }
  const options = { stateDir: f.stateDir, destination: updateDestination, workspace: f.workspace, currentVersion: f.currentVersion, version: f.version };
  // In the distribution gate, use only the extracted runtime for the updater
  // and recovery CLI. The outer test still owns a synthetic, disposable database.
  const bundle = process.env.ALINK_TEST_PACKAGE_ROOT;
  const windowsOffline = bundle && process.platform === "win32";
  const app = bundle ? (windowsOffline ? join(bundle, "app") : bundle) : undefined;
  const node = windowsOffline ? join(bundle!, "runtime", "node.exe") : process.execPath;
  const entrypoint = app ? pathToFileURL(join(app, "dist", "alink-update-activation.js")).href
    : new URL("./alink-update-activation.ts", import.meta.url).href;
  const imports = app ? [] : ["--import", import.meta.resolve("tsx")];
  const updater = spawn(node, [...imports, "--input-type=module", "--eval", `
    import { activateAlinkInstallation } from ${JSON.stringify(entrypoint)};
    await activateAlinkInstallation({ ...${JSON.stringify(options)}, validate: async () => {
      process.stdout.write('switched');
      await new Promise(() => setInterval(() => {}, 1000));
    }});`], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  f.started.push(updater);
  const exit = once(updater, "exit");
  void exit.catch(() => undefined);
  assert.equal(await Promise.race([
    once(updater.stdout!, "data").then(([bytes]) => bytes.toString()),
    exit.then(([code, signal]) => { throw new Error(`Updater exited early (${code ?? signal}).`); }),
  ]), "switched");
  assert.ok(updater.kill("SIGKILL"));
  await exit;
  assert.equal(await f.readVersion(f.destination), f.version);
  assert.deepEqual(f.readDatabase(), { value: "migrated", migrations: [...f.installedPlan, f.nextMigration] });
  await assert.rejects(assertAlinkInstallationSettled(f.stateDir), /switch was interrupted/);
  const cli = fileURLToPath(new URL("./alink-cli.ts", import.meta.url));
  const packagedOrSourceCLI = app ? join(app, "bin", "alink.js") : cli;
  const blocked = spawn(node, [...imports, packagedOrSourceCLI, "serve"], { env: f.env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  f.started.push(blocked);
  let stderr = "";
  blocked.stderr?.setEncoding("utf8").on("data", bytes => { stderr += bytes; });
  const stopped = once(blocked, "exit");
  assert.equal((await stopped)[0], 1);
  assert.match(stderr, /installation switch was interrupted/);
  const execute = promisify(execFile);
  const recover = (destination: string, cwd?: string) => execute(node,
    [...imports, packagedOrSourceCLI, "recover-installation", "--destination", destination],
    { cwd, env: f.env, windowsHide: true, timeout: app ? 20_000 : 5000 });
  await assert.rejects(recover(join(dirname(f.destination), "other")), /targets another directory/);
  await assert.rejects(recover(f.destination, f.destination), /separate Alink package and working directory/);
  assert.equal(await f.readVersion(f.destination), f.version);
  const backupDirectory = (await readdir(f.stateDir)).find(directory => directory.startsWith("before-update-"));
  assert.ok(backupDirectory);
  const backup = databasePath(join(f.stateDir, backupDirectory));
  await rename(backup, `${backup}.held`);
  await writeFile(backup, "replacement is not the recorded backup");
  await assert.rejects(recover(f.destination), /pending update backup could not be identified/);
  await rm(backup);
  await rename(`${backup}.held`, backup);
  assert.equal(await f.readVersion(f.destination), f.version);
  assert.deepEqual(f.readDatabase(), { value: "migrated", migrations: [...f.installedPlan, f.nextMigration] });
  // Model the directory entries reverting without the SQLite migration reverting.
  await rename(f.destination, f.candidate);
  await rename(f.previous, f.destination);
  await assert.rejects(recover(f.destination), /previous installation and live database migration history disagree/);
  await assert.rejects(assertAlinkInstallationSettled(f.stateDir), /switch was interrupted/);
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  assert.deepEqual(f.readDatabase(), { value: "migrated", migrations: [...f.installedPlan, f.nextMigration] });

  // Exercise recovery with no runnable directory at the stable install path.
  await rename(f.destination, f.previous);
  assert.deepEqual(JSON.parse((await recover(updateDestination)).stdout), { restored: true });
  assert.deepEqual(JSON.parse((await recover(f.destination)).stdout), { restored: false });
  assert.equal(await f.readVersion(f.destination), f.previousVersion);
  assert.equal(await f.readVersion(f.candidate), f.version);
  assert.deepEqual(f.readDatabase(), { value: "preserved", migrations: f.installedPlan });
});
