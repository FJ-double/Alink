import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AlinkPublicConnector } from "../../src/alink-public-connector.ts";
import { interpretDarwinGroupProbeError, startOwnedDarwinGroup } from "./owned-process-group.mjs";

const apple = process.platform === "darwin";
const scratch = dirname(fileURLToPath(import.meta.url));
const lease = generation => ({ version: 1, deviceId: "offline-fixture-device",
  publicHost: "example.invalid", gateway: "local-mcp-gateway", generation,
  expiresAt: 10_000, token: "SyntheticFixtureOnlyNotACloudflareToken" });
const unconfirmed = { phase: "failed", reason: "stop-unconfirmed", publicReady: false };

async function harness(t, rejectFirstStart) {
  const cwd = await mkdtemp(join(scratch, "controller-fixture-"));
  const reportExit = Promise.withResolvers();
  const native = [];
  const connector = new AlinkPublicConnector({
    deviceId: lease(1).deviceId, expectedPublicHost: lease(1).publicHost, now: () => 1_000,
    validateLease: async request => request, stopTimeoutMs: 40,
    startOwned: async () => {
      const first = native.length === 0;
      const handle = startOwnedDarwinGroup({
        executable: first && rejectFirstStart ? join(cwd, "no-such-fixture-executable") : process.execPath,
        args: ["-e", "process.on('SIGTERM',()=>{}); setTimeout(()=>process.exit(0),6000)"],
        cwd, env: { HOME: cwd, TMPDIR: cwd, LANG: "C" }, graceMs: 200,
      });
      native.push(handle);
      // Never await handle.started here. Its failure can't undo the creation
      // of an owned group. Hand ownership over before observing readiness.
      return {
        stop: () => handle.stop(),
        closed: handle.closed.then(() => first ? reportExit.promise : undefined),
      };
    },
  });
  t.after(async () => {
    reportExit.resolve();
    await Promise.allSettled(native.map(async handle => { await handle.stop(); await handle.closed; }));
    await rm(cwd, { recursive: true, force: true });
  });
  return { connector, native, reportExit };
}

test("Controller keeps the Mac group claim past deadline and until positive proof is delivered",
  { skip: !apple, timeout: 10_000 }, async t => {
    const { connector, native, reportExit } = await harness(t, false);
    assert.deepEqual(await connector.connect(lease(1)), { phase:"running", publicReady:false });
    await native[0].started;
    assert.deepEqual(await connector.disconnect(), unconfirmed);
    assert.deepEqual(await connector.connect(lease(2)), unconfirmed);
    assert.equal(native.length, 1);
    await native[0].closed;
    // OS exit can precede delivery/observation, but never grants access early.
    assert.deepEqual(await connector.connect(lease(2)), unconfirmed);
    assert.equal(native.length, 1);
    reportExit.resolve();
    await new Promise(setImmediate);
    assert.deepEqual(connector.status(), { phase:"idle", publicReady:false });
    assert.deepEqual(await connector.connect(lease(2)), { phase:"running", publicReady:false });
    assert.equal(native.length, 2);
  });

test("Readiness rejection cannot lose the already handed-over Mac group claim",
  { skip: !apple, timeout: 10_000 }, async t => {
    const { connector, native, reportExit } = await harness(t, true);
    assert.equal((await connector.connect(lease(1))).publicReady, false);
    await assert.rejects(native[0].started, /failed to start/);
    assert.deepEqual(await connector.disconnect(), unconfirmed);
    assert.deepEqual(await connector.connect(lease(2)), unconfirmed);
    assert.equal(native.length, 1);
    await native[0].closed;
    reportExit.resolve();
    await new Promise(setImmediate);
    assert.equal(connector.status().phase, "idle");
    assert.equal((await connector.connect(lease(2))).phase, "running");
    assert.equal(native.length, 2);
  });

test("Signal-zero diagnostics retain only typed OS evidence and ESRCH is the sole positive absence",
  () => {
    assert.equal(interpretDarwinGroupProbeError({ code: "ESRCH" }, "armed"), undefined);
    const raw = Object.assign(Error("PRIVATE_FIXTURE_TOKEN /private/example 982743"), {
      code: "EPERM", errno: -1, syscall: "kill", pid: 982743, path: "/private/example",
    });
    const refused = interpretDarwinGroupProbeError(raw, "armed");
    assert.equal(refused.code, "ALINK_DARWIN_EXIT_UNCONFIRMED");
    assert.deepEqual(refused.diagnostic, {
      phase: "post-exit-signal-zero", stage: "armed", code: "EPERM", errno: -1, syscall: "kill",
    });
    assert.equal(refused.cause, undefined);
    assert.doesNotMatch(refused.message + JSON.stringify(refused), /PRIVATE_FIXTURE_TOKEN|private\/example|982743/);
    const unknown = interpretDarwinGroupProbeError({
      code: "SECRETFIXTURE", errno: 982743, syscall: "private-command",
    }, "private-stage");
    assert.deepEqual(unknown.diagnostic, {
      phase: "post-exit-signal-zero", stage: "unknown", code: null, errno: null, syscall: null,
    });
    assert.ok(interpretDarwinGroupProbeError(undefined, "pre-arm"));
  });

test("Unconfirmed observer evidence keeps controller fail closed without a new launch",
  async () => {
    let starts = 0, stops = 0;
    const closed = Promise.withResolvers();
    const connector = new AlinkPublicConnector({
      deviceId: lease(1).deviceId, expectedPublicHost: lease(1).publicHost, now: () => 1_000,
      validateLease: async request => request, stopTimeoutMs: 40,
      startOwned: async () => {
        starts++;
        return { closed: closed.promise, stop: async () => { stops++; } };
      },
    });
    assert.equal((await connector.connect(lease(1))).phase, "running");
    closed.reject(interpretDarwinGroupProbeError({ code: "EPERM", errno: -1, syscall: "kill" }, "armed"));
    await new Promise(setImmediate);
    assert.deepEqual(connector.status(), unconfirmed);
    assert.deepEqual(await connector.disconnect(), unconfirmed);
    assert.deepEqual(await connector.connect(lease(2)), unconfirmed);
    assert.deepEqual(await connector.connect(lease(3)), unconfirmed);
    assert.equal(starts, 1);
    assert.equal(stops, 1);
  });
