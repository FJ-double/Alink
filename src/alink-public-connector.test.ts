import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { AlinkPublicConnector, isolatedCloudflaredStartPlan, type PublicConnectorLease } from "./alink-public-connector.js";

const token = "not_a_real_cloudflared_token_012345";
const lease: PublicConnectorLease = {
  version: 1, deviceId: "fixture-device", generation: 1, publicHost: "example.invalid",
  gateway: "local-mcp-gateway", expiresAt: 11_000, token,
};

test("Public connector prototype is dormant by default and exposes no credentials", async () => {
  const unsupported = new AlinkPublicConnector();
  assert.deepEqual(await unsupported.connect(lease), { phase: "unsupported", publicReady: false });
  const fixture = resolve("isolated-public-connector-fixture");
  const plan = isolatedCloudflaredStartPlan(token, fixture, {
    CF_API_TOKEN: "other-secret", TUNNEL_TOKEN: "existing-token", TUNNEL_LOGFILE: "/existing/log",
    HOME: "/existing/home", WINDIR: "C:\\Windows",
  });
  assert.deepEqual(plan.env, {
    HOME: fixture, USERPROFILE: fixture, APPDATA: fixture, LOCALAPPDATA: fixture,
    TMPDIR: fixture, TEMP: fixture, TMP: fixture, TUNNEL_TOKEN: token, WINDIR: "C:\\Windows",
  });
  assert.ok(plan.args.includes("--no-autoupdate") && plan.args.includes("127.0.0.1:0"));
  assert.throws(() => isolatedCloudflaredStartPlan(token, "relative"));
  assert.throws(() => isolatedCloudflaredStartPlan("invalid-token!", fixture));
  assert.ok(!plan.args.join(" ").includes(token));
});

test("Explicit connect verifies device, host and expiry, starts exactly once and stops only owned child", async () => {
  let launches = 0, stops = 0;
  const childExited = Promise.withResolvers<void>();
  const connector = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000,
    validateLease: async request => request as PublicConnectorLease,
    startOwned: async privateLease => {
      assert.equal(privateLease.token, token);
      launches++;
      return { closed: childExited.promise, stop: async () => { stops++; childExited.resolve(); } };
    },
  });
  assert.equal(launches, 0);
  assert.equal((await connector.connect({ ...lease, publicHost: "wrong.invalid" })).reason, "invalid-lease");
  assert.equal((await connector.connect({ ...lease, deviceId: "foreign" })).reason, "invalid-lease");
  assert.equal((await connector.connect({ ...lease, expiresAt: 999 })).reason, "invalid-lease");
  assert.equal(launches, 0);
  assert.deepEqual(await connector.connect(lease), { phase: "running", publicReady: false });
  assert.deepEqual(await connector.connect(lease), { phase: "running", publicReady: false });
  assert.equal(launches, 1);
  assert.ok(!JSON.stringify(connector.status()).includes(token));
  assert.equal((await connector.disconnect()).phase, "idle");
  assert.equal(stops, 1);
  assert.equal((await connector.connect(lease)).reason, "invalid-lease");
  assert.equal(launches, 1);
});

test("Disconnect stops a late-owned child; subprocess errors cannot leak into status", async () => {
  const pending = Promise.withResolvers<{ closed: Promise<void>; stop(): Promise<void> }>();
  const entered = Promise.withResolvers<void>();
  let stops = 0;
  const connector = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000,
    validateLease: async () => lease,
    startOwned: async () => { entered.resolve(); return pending.promise; },
  });
  const starting = connector.connect({});
  await entered.promise;
  const stopping = connector.disconnect();
  const exited = Promise.withResolvers<void>();
  pending.resolve({ closed: exited.promise, stop: async () => { stops++; exited.resolve(); } });
  await Promise.all([starting, stopping]);
  assert.deepEqual(connector.status(), { phase: "idle", publicReady: false });
  assert.equal(stops, 1);
  const failing = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000,
    validateLease: async () => lease,
    startOwned: async () => { throw new Error(token); },
  });
  assert.deepEqual(await failing.connect({}), { phase: "failed", publicReady: false, reason: "start-failed" });
});

test("An expired active lease stops the owned child and is never reactivated", async () => {
  let stops = 0;
  const done = Promise.withResolvers<void>();
  const connector = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000,
    validateLease: async () => ({ ...lease, expiresAt: 1040 }),
    startOwned: async () => ({ closed: done.promise, stop: async () => { stops++; done.resolve(); } }),
  });
  assert.equal((await connector.connect(null)).phase, "running");
  await new Promise(resolve => setTimeout(resolve, 65));
  assert.deepEqual(connector.status(), { phase: "failed", publicReady: false, reason: "lease-expired" });
  assert.equal(stops, 1);
  assert.equal((await connector.connect(null)).reason, "invalid-lease");
});

test("An acknowledged stop retains ownership until the real fixture child closes", async t => {
  // IPC handshake; no tunnel, token, sockets, third-party processes or PID-based kills.
  const child = spawn(process.execPath, ["-e",
    "process.on('message',m=>{if(m==='exit')process.exit(0)});process.send('ready')"], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const actualClose = once(child, "close");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await actualClose; });
  await once(child, "message");
  let launches = 0, stops = 0;
  const connector = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000, stopTimeoutMs: 80,
    validateLease: async input => input as PublicConnectorLease,
    startOwned: async () => {
      launches++;
      return { closed: actualClose, stop: async () => { stops++; } };
    },
  });
  assert.equal((await connector.connect(lease)).phase, "running");
  const [a, b] = await Promise.all([connector.disconnect(), connector.disconnect()]);
  assert.deepEqual(a, { phase: "failed", publicReady: false, reason: "stop-unconfirmed" });
  assert.deepEqual(b, a);
  assert.deepEqual(await connector.disconnect(), a);
  assert.equal(stops, 1);
  assert.deepEqual(await connector.connect({ ...lease, generation: 2 }), a);
  assert.equal(launches, 1);
  child.send("exit");
  await actualClose;
  assert.equal(connector.status().phase, "idle");
});

test("Lost exit proof fails closed, does not expose errors and cannot arm a second generation", async () => {
  const closed = Promise.withResolvers<void>();
  const signal = Promise.withResolvers<void>();
  let launches = 0, stops = 0;
  const connector = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000, stopTimeoutMs: 50,
    validateLease: async input => input as PublicConnectorLease,
    startOwned: async () => { launches++; return { closed: closed.promise, stop: async () => { stops++; signal.resolve(); } }; },
  });
  await connector.connect(lease);
  closed.reject(new Error(token));
  await signal.promise;
  assert.deepEqual(connector.status(), { phase: "failed", publicReady: false, reason: "stop-unconfirmed" });
  for (let i = 0; i < 3; i++) assert.equal((await connector.disconnect()).reason, "stop-unconfirmed");
  await connector.connect({ ...lease, generation: 2 });
  assert.equal(stops, 1);
  assert.equal(launches, 1);
});

test("A bounded disconnect during delayed spawn still stops the late child", async () => {
  const late = Promise.withResolvers<{ closed: Promise<void>; stop(): Promise<void> }>();
  const entered = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let stops = 0;
  const connector = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000, stopTimeoutMs: 40,
    validateLease: async () => lease,
    startOwned: async () => { entered.resolve(); return late.promise; },
  });
  const starting = connector.connect(null);
  await entered.promise;
  assert.equal((await connector.disconnect()).reason, "stop-unconfirmed");
  assert.equal((await connector.connect(null)).reason, "stop-unconfirmed");
  late.resolve({ closed: closed.promise, stop: async () => { stops++; closed.resolve(); } });
  await starting;
  await closed.promise;
  assert.equal(connector.status().phase, "idle");
  assert.equal(stops, 1);
});

test("A genuine stop failure retries on the same handle, not on a new process", async () => {
  const closed = Promise.withResolvers<void>();
  let stops = 0, launches = 0;
  const connector = new AlinkPublicConnector({
    deviceId: lease.deviceId, expectedPublicHost: lease.publicHost, now: () => 1000, stopTimeoutMs: 50,
    validateLease: async () => lease,
    startOwned: async () => { launches++; return { closed: closed.promise, stop: async () => {
      if (++stops === 1) throw new Error(token);
      closed.resolve();
    } }; },
  });
  await connector.connect(null);
  assert.equal((await connector.disconnect()).reason, "stop-unconfirmed");
  assert.equal((await connector.disconnect()).phase, "idle");
  assert.equal(launches, 1);
  assert.equal(stops, 2);
});
