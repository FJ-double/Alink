import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bootstrapEmptySyntheticLedger, openSyntheticOwnership } from "./durable-ownership.mjs";
import { makeDeviceConnector } from "./coordinator.mjs";
import { AlinkPublicConnector } from "../../src/alink-public-connector.ts";

const id = "a".repeat(32);
const lease = generation => ({ generation, expiresAt: 10000 });
const childHandle = deferred => ({ stop: async () => {}, closed: deferred.promise });
const open = (db, startOwned, clock = () => 1) => openSyntheticOwnership(db, id, { startOwned, clock });
const error = { message: "Synthetic ownership unavailable." };
const inert = async () => childHandle(Promise.withResolvers());

if (process.argv[2] === "--synthetic-ledger-worker") {
  process.on("disconnect", () => process.exit(0));
  process.once("message", async command => {
    if (!["abrupt", "contender"].includes(command)) process.exit(2);
    const db = new DatabaseSync("fixture.sqlite", { readOnly: false });
    let result;
    const witness = open(db, async () => {
      // Synthetic DB owner disappears at injection entry, no process is launched.
      if (command === "abrupt") process.exit(23);
      throw Error("Unexpected contender start.");
    });
    try { await witness.startOwned(lease(2)); } catch {
      // Examine fixture state only, not any private identity fields.
      result = db.prepare("SELECT generation FROM connector_ownership").get().generation;
    }
    db.close();
    process.send?.(result === 1 ? "contended" : "unexpected", () => process.disconnect?.());
  });
} else {
  const pathOf = home => join(home, "fixture.sqlite");
  async function fixture(action) {
    const home = await mkdtemp(join(tmpdir(), "alink-ownership-"));
    let clean = false;
    try {
      const db = new DatabaseSync(pathOf(home));
      try { bootstrapEmptySyntheticLedger(db, id); } finally { db.close(); }
      await action(home);
      clean = true;
    } finally {
      // If a child/connection is not confirmed closed, preserve the fixture.
      if (clean) await rm(home, { recursive: true, force: false });
    }
  }
  const worker = (home, command) => new Promise((resolve, reject) => {
    const p = fork(fileURLToPath(import.meta.url), ["--synthetic-ledger-worker"], {
      cwd: home, env: {}, execArgv: ["--experimental-transform-types"],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let msg, ended = false, failed = false;
    const timer = setTimeout(() => {
      if (ended) return;
      ended = true;
      if (p.connected) p.disconnect();
      p.unref();
      reject(Error("Synthetic DB worker closure unconfirmed; fixture retained."));
    }, 5000);
    p.on("message", value => { msg = value === "contended" ? value : undefined; });
    p.once("error", () => { failed = true; });
    p.once("close", (code, signal) => {
      clearTimeout(timer);
      if (ended) return;
      if (failed || signal) reject(Error("Synthetic DB worker failed."));
      else resolve({ code, msg });
    });
    p.send(command, error => { if (error) failed = true; });
  });

  test("real second process cannot reserve an active generation; positive private close permits a higher lease only", () => fixture(async home => {
    const db = new DatabaseSync(pathOf(home)), child = Promise.withResolvers();
    try {
      const owner = open(db, async lease => lease.generation === 1 ? childHandle(child) : { stop: async () => {}, closed: Promise.resolve() });
      const owned = await owner.startOwned(lease(1));
      await owned.stop();
      assert.deepEqual(await worker(home, "contender"), { code: 0, msg: "contended" });
      child.resolve();
      await owned.closed;
      await assert.rejects(owner.startOwned(lease(1)), error);
      const next = await owner.startOwned(lease(2));
      await next.closed;
    } finally { db.close(); }
  }));

  test("abrupt owner exit preserves dirty reservation across a real process and reopen", () => fixture(async home => {
    assert.deepEqual(await worker(home, "abrupt"), { code: 23, msg: undefined });
    const db = new DatabaseSync(pathOf(home));
    try {
      let startCount = 0;
      const next = open(db, async () => { startCount++; return inert(); });
      await assert.rejects(next.startOwned(lease(3)), error);
      assert.equal(startCount, 0);
    } finally { db.close(); }
  }));

  test("rollback and revoke remain blocked across reopen; trusted close does not reset them", () => fixture(async home => {
    let now = 5;
    const db = new DatabaseSync(pathOf(home)), child = Promise.withResolvers();
    try {
      const owner = open(db, async () => childHandle(child), () => now);
      const owned = await owner.startOwned(lease(1));
      now--;
      assert.throws(owner.clock, error);
      owner.revoke();
      child.resolve();
      await owned.closed;
    } finally { db.close(); }
    const next = new DatabaseSync(pathOf(home));
    try { await assert.rejects(open(next, inert, () => 9).startOwned(lease(2)), error); }
    finally { next.close(); }
  }));

  test("failed idle revoke denies this wrapper even after write access recovers", () => fixture(async home => {
    const db = new DatabaseSync(pathOf(home));
    let starts = 0;
    try {
      const owner = open(db, async () => { starts++; return inert(); });
      db.exec("CREATE TEMP TRIGGER refuse_revoke BEFORE UPDATE OF blocked ON connector_ownership BEGIN SELECT RAISE(ABORT,'synthetic'); END");
      assert.throws(owner.revoke, error);
      db.exec("DROP TRIGGER refuse_revoke");
      assert.throws(owner.clock, error);
      await assert.rejects(owner.startOwned(lease(1)), error);
      assert.equal(starts, 0);
      assert.equal(db.prepare("SELECT generation FROM connector_ownership").get().generation, 0);
      owner.revoke();
      await assert.rejects(open(db, inert).startOwned(lease(1)), error);
    } finally { db.close(); }
  }));

  test("revoke reentered from the injected clock denies a pending start on persistence failure", () => fixture(async home => {
    const db = new DatabaseSync(pathOf(home));
    let starts = 0, clockCalled = 0, owner;
    try {
      db.exec("CREATE TEMP TRIGGER refuse_revoke BEFORE UPDATE OF blocked ON connector_ownership BEGIN SELECT RAISE(ABORT,'synthetic'); END");
      owner = open(db, async () => { starts++; return inert(); }, () => {
        clockCalled++;
        try { owner.revoke(); } catch { /* intentionally swallow inside the callback */ }
        return 1;
      });
      await assert.rejects(owner.startOwned(lease(1)), error);
      assert.equal(clockCalled, 1);
      assert.equal(starts, 0);
      assert.equal(db.prepare("SELECT generation FROM connector_ownership").get().generation, 0);
      db.exec("DROP TRIGGER refuse_revoke");
      await assert.rejects(owner.startOwned(lease(1)), error);
      assert.equal(clockCalled, 1);
    } finally { db.close(); }
  }));

  test("a durable close-write failure never grants free ownership", () => fixture(async home => {
    const db = new DatabaseSync(pathOf(home)), child = Promise.withResolvers();
    try {
      const owner = open(db, async () => childHandle(child));
      const owned = await owner.startOwned(lease(1));
      db.exec("CREATE TEMP TRIGGER refuse_close BEFORE UPDATE OF owner ON connector_ownership WHEN new.owner IS NULL BEGIN SELECT RAISE(ABORT,'synthetic'); END");
      child.resolve();
      await assert.rejects(owned.closed, error);
      db.exec("DROP TRIGGER refuse_close");
    } finally { db.close(); }
    const next = new DatabaseSync(pathOf(home));
    try { await assert.rejects(open(next, inert).startOwned(lease(2)), error); }
    finally { next.close(); }
  }));

  test("V3 synthetic coordinator runs through durable fence while preserving finite status", () => fixture(async home => {
    const db = new DatabaseSync(pathOf(home)), child = Promise.withResolvers();
    const scope = { issuer: "fixture:broker", audience: "fixture:device-connector", entitlementId: id, installationId: "b".repeat(32),
      deviceId: "c".repeat(32), publicHost: "d-" + "c".repeat(32) + ".connect.alink.invalid", gateway: "local-mcp-gateway" };
    const handle = {};
    let starts = 0;
    try {
      const fence = open(db, async () => { starts++; return childHandle(child); });
      const device = makeDeviceConnector({ scope, clock: fence.clock, startOwned: fence.startOwned,
        makeConnector: opts => new AlinkPublicConnector(opts),
        verify: async value => value === handle ? { ...scope, ...lease(1), version: 1, token: "FIXTURE_" + "d".repeat(64) } : undefined,
      });
      assert.deepEqual(await device.connect(handle), { phase: "running", publicReady: false });
      assert.equal(starts, 1);
      fence.revoke();
      assert.deepEqual(device.revoke(), { phase: "disabled", publicReady: false });
      child.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(device.status(), { phase: "disabled", publicReady: false });
      await assert.rejects(open(db, inert).startOwned(lease(2)), error);
    } finally { db.close(); }
  }));
}
