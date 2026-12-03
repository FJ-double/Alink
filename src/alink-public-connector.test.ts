import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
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
  pending.resolve({ closed: new Promise(() => undefined), stop: async () => { stops++; } });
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
