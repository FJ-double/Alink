import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initAlink, loadAlinkConfig } from "./alink-home.js";
import { LocalAgentDaemonAlreadyRunningError, LocalAgentDaemonLock, localAgentDaemonPaths } from "./local-agent-daemon-lifecycle.js";
import { devspaceConfigPath, setDevspaceConfigValue } from "./user-config.js";
import { acquireAlinkLifecycleLock } from "./alink-lifecycle-lock.js";
import { initializeAlinkNativeState } from "./alink-maintenance.js";
import { openDatabase } from "./db/client.js";
import { getDatabaseMigrationPlan } from "./db/migrations.js";
import { StaticTokenStore } from "./static-token-store.js";

test("Alink has independent state, credentials, defaults and daemon endpoint", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const full = join(root, "taskquay"), home = join(root, "alink");
  await mkdir(full);
  const sentinel = join(full, "config.jsonc");
  await writeFile(sentinel, "existing Taskquay configuration");
  const env = { ALINK_HOME: home, DEVSPACE_CONFIG_DIR: full, DEVSPACE_OAUTH_OWNER_TOKEN: "not-the-alink-owner-secret" };
  assert.throws(() => loadAlinkConfig(env), /not initialized/);
  initAlink(env);
  const config = loadAlinkConfig(env);
  assert.equal(config.toolMode, "lite");
  assert.equal(config.port, 7686);
  assert.equal(config.liteAdminPort, 7687);
  assert.deepEqual(config.allowedRoots, []);
  assert.deepEqual(config.liteRootRules, []);
  assert.equal(config.subagents.enabled, false);
  assert.notEqual(config.oauth.ownerToken, env.DEVSPACE_OAUTH_OWNER_TOKEN);
  const database = openDatabase(config.stateDir);
  try {
    assert.equal(await realpath(config.stateDir), await realpath(join(home, "state")));
    assert.deepEqual(database.sqlite.prepare("select version, name from devspace_schema_migrations order by version").all(),
      [...getDatabaseMigrationPlan()].sort((left, right) => left.version - right.version));
  } finally {
    database.close();
  }
  assert.notEqual(localAgentDaemonPaths(config.stateDir).endpoint, localAgentDaemonPaths(join(full,"state")).endpoint);
  initAlink(env);
  assert.equal(loadAlinkConfig(env).oauth.ownerToken, config.oauth.ownerToken);
  assert.throws(() => initAlink({ ...env, ALINK_HOME: full }), /empty, dedicated/);
  assert.equal(await readFile(sentinel, "utf8"), "existing Taskquay configuration");
  setDevspaceConfigValue(["storage", "stateDir"], join(full, "state"), { DEVSPACE_CONFIG_DIR: home });
  assert.throws(() => loadAlinkConfig(env), /dedicated home/);
});

test("Opening already migrated Alink state does not wait for the SQLite writer", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-migrated-state-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const writer = openDatabase(stateDir);
  try {
    writer.sqlite.exec("begin immediate");
    try {
      const reader = openDatabase(stateDir);
      try {
        assert.deepEqual(reader.sqlite.prepare("select version, name from devspace_schema_migrations order by version").all(),
          getDatabaseMigrationPlan());
        assert.equal(writer.sqlite.inTransaction, true);
      } finally {
        reader.close();
      }
    } finally {
      writer.sqlite.exec("rollback");
    }
  } finally {
    writer.close();
  }
});

test("Go installation prepares fresh SQLite state and preserves existing migration history", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "alink-native-init-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ALINK_HOME: home, DEVSPACE_CONFIG_DIR: home };
  assert.equal(devspaceConfigPath(env), join(home, "config.jsonc"));
  initAlink(env);
  const { stateDir } = loadAlinkConfig(env);
  await initializeAlinkNativeState(stateDir, true);
  const store = new StaticTokenStore(stateDir);
  const token = store.create({ name: "existing", allowedTools: ["read"] });
  store.close();
  await initializeAlinkNativeState(stateDir, true);
  const reused = new StaticTokenStore(stateDir);
  try { assert.equal(reused.verify(token.token)?.id, token.id); }
  finally { reused.close(); }

  const database = openDatabase(stateDir);
  try {
    const history = database.sqlite.prepare("select version, name from devspace_schema_migrations order by version");
    assert.deepEqual(history.all(), getDatabaseMigrationPlan());
    const previous = getDatabaseMigrationPlan().slice(0, -1);
    database.sqlite.prepare("delete from devspace_schema_migrations where version > ?").run(previous.at(-1)!.version);
    await assert.rejects(initializeAlinkNativeState(stateDir, true), /Use the Alink updater/);
    assert.deepEqual(history.all(), previous);
  } finally { database.close(); }
});

test("The Alink host lock excludes an independent process and releases on host death", { timeout: 10000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), "alink-host-lock-"));
  const moduleUrl = new URL("./alink-lifecycle-lock.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
    `import { acquireAlinkLifecycleLock } from ${JSON.stringify(moduleUrl)};
    acquireAlinkLifecycleLock(${JSON.stringify(state)});
    process.stdout.write("held");
    setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    await rm(state, { recursive: true, force: true });
  });
  const [ready] = await once(child.stdout, "data");
  assert.equal(ready.toString(), "held");
  assert.throws(() => acquireAlinkLifecycleLock(state), /Another Alink host or maintenance operation/);
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  const release = acquireAlinkLifecycleLock(state);
  release();
});

test("The macOS Agent lease distinguishes an active owner from a reused PID", {
  skip: process.platform !== "darwin", timeout: 10000,
}, async t => {
  const state = await mkdtemp(join(tmpdir(), "alink-agent-lease-"));
  const paths = localAgentDaemonPaths(state);
  const moduleUrl = new URL("./local-agent-daemon-lifecycle.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval",
    `import { LocalAgentDaemonLock, localAgentDaemonPaths } from ${JSON.stringify(moduleUrl)};
    new LocalAgentDaemonLock(localAgentDaemonPaths(${JSON.stringify(state)}), true).acquire();
    process.stdout.write("held");
    setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(child, "exit");
  void exit.catch(() => undefined);
  const replacement = new LocalAgentDaemonLock(paths, true);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit.catch(() => undefined);
    replacement.release();
    await rm(state, { recursive: true, force: true });
  });
  const ready = await Promise.race([
    once(child.stdout!, "data").then(([data]) => data.toString()),
    exit.then(([exitCode, signal]) => { throw Error(`Lease fixture exited early (${exitCode ?? signal}).`); }),
  ]);
  assert.equal(ready, "held");
  assert.equal(await readFile(paths.lockPath, "utf8"), `${child.pid}\nsqlite-v1\n`);
  assert.throws(() => replacement.acquire(), LocalAgentDaemonAlreadyRunningError);
  assert.throws(() => new LocalAgentDaemonLock(paths).acquire(), LocalAgentDaemonAlreadyRunningError);
  assert.ok(child.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);

  await writeFile(paths.lockPath, `${process.pid}\nsqlite-v1\n`);
  assert.throws(() => new LocalAgentDaemonLock(paths).acquire(), LocalAgentDaemonAlreadyRunningError);
  replacement.acquire();
  replacement.release();
  await assert.rejects(readFile(paths.lockPath), { code: "ENOENT" });

  await writeFile(paths.lockPath, `${process.pid}\n`);
  assert.throws(() => replacement.acquire(), LocalAgentDaemonAlreadyRunningError);
  await rm(paths.lockPath);
  replacement.acquire();
  replacement.release();
});
