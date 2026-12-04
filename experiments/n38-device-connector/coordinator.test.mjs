import assert from "node:assert/strict";
import test from "node:test";
import { AlinkPublicConnector } from "../../src/alink-public-connector.ts";
import { makeDeviceConnector } from "./coordinator.mjs";

const id = key => key.repeat(32);
const scope = Object.freeze({
  issuer: "fixture:broker", audience: "fixture:device-connector", entitlementId: id("a"),
  installationId: id("b"), deviceId: id("c"), publicHost: "d-" + id("c") + ".connect.alink.invalid",
  gateway: "local-mcp-gateway",
});
const fixtureValue = "FIXTURE_" + "d".repeat(64);
const createDeferred = () => Promise.withResolvers();
const flush = () => new Promise(resolve => setImmediate(resolve));
const status = (v, phase) => assert.deepEqual(v, { phase, publicReady: false });
function fixture({ inspect, spawn, deferFirstStop = false } = {}) {
  let now = 1000, spawns = 0;
  const held = new Map();
  const traces = [];
  const ctl = makeDeviceConnector({
    scope, clock: () => now,
    makeConnector: options => new AlinkPublicConnector({ ...options, stopTimeoutMs: 25 }),
    verify: async handle => { await inspect?.(ctl); return held.get(handle); },
    startOwned: async lease => {
      ++spawns;
      assert.equal(lease.token, fixtureValue);
      if (spawn) return spawn(ctl);
      const closed = createDeferred();
      const stopAck = deferFirstStop && traces.length === 0 ? createDeferred() : undefined;
      const trace = { stops: 0, closed, stopAck };
      traces.push(trace);
      return { closed: closed.promise, stop: async () => { trace.stops++; await stopAck?.promise; } };
    },
  });
  const stamp = (generation, changes = {}) => {
    const handle = {};
    held.set(handle, { ...scope, version: 1, generation, expiresAt: 60000, token: fixtureValue, ...changes });
    return handle;
  };
  return { ctl, stamp, traces, spawns: () => spawns, time: value => { now = value; } };
}
test("untrusted input and each crossed authenticated scope never start a connector", async () => {
  const f = fixture();
  status(await f.ctl.connect({ ...scope, generation: 1, token: fixtureValue }), "refused");
  for (const key of Object.keys(scope)) status(await f.ctl.connect(f.stamp(1, { [key]: "wrong" })), "refused");
  status(await f.ctl.connect(f.stamp(1, { expiresAt: 1000 })), "refused");
  status(await f.ctl.connect(f.stamp(1, { expiresAt: 3601001 })), "refused");
  assert.equal(f.spawns(), 0);
  status(await f.ctl.connect(f.stamp(1, { expiresAt: 3601000 })), "running");
  const stop = f.ctl.disconnect();
  await flush();
  f.traces[0].closed.resolve();
  await stop;
});
test("acknowledgement alone cannot rearm; confirmed exit opens only newer generation", async () => {
  const f = fixture(), one = f.stamp(1), two = f.stamp(2);
  status(await f.ctl.connect(one), "running");
  const stop = f.ctl.disconnect();
  await flush();
  assert.equal(f.traces[0].stops, 1);
  status(await f.ctl.connect(two), "refused");
  status(await stop, "failed"); // bounded wait still retains the first child
  status(await f.ctl.connect(two), "refused"); // do not burn this valid generation
  assert.equal(f.spawns(), 1);
  f.traces[0].closed.resolve();
  await flush();
  status(await f.ctl.connect(one), "refused");
  status(await f.ctl.connect(two), "running");
  assert.equal(f.spawns(), 2);
  const stopTwo = f.ctl.disconnect();
  await flush();
  f.traces[1].closed.resolve();
  await stopTwo;
});
test("old stop acknowledgement after confirmed close cannot affect the new owner", async () => {
  const f = fixture({ deferFirstStop: true });
  status(await f.ctl.connect(f.stamp(1)), "running");
  const oldStop = f.ctl.disconnect();
  await flush();
  assert.equal(f.traces[0].stops, 1);
  f.traces[0].closed.resolve();
  status(await oldStop, "idle");
  status(await f.ctl.connect(f.stamp(2)), "running");
  f.traces[0].stopAck.resolve();
  await flush();
  status(f.ctl.status(), "running");
  assert.equal(f.traces[1].stops, 0);
  const newStop = f.ctl.disconnect();
  await flush();
  f.traces[1].closed.resolve();
  await newStop;
});
test("expiry on read is irreversible despite clock rollback, no timer needed", async () => {
  const f = fixture();
  status(await f.ctl.connect(f.stamp(1, { expiresAt: 2000 })), "running");
  f.time(2000);
  status(f.ctl.status(), "disabled");
  f.time(1000);
  status(await f.ctl.connect(f.stamp(2)), "disabled");
  await flush();
  assert.equal(f.traces[0].stops, 1);
  f.traces[0].closed.resolve();
  await flush();
  assert.equal(f.spawns(), 1);
});
test("transport reentrancy is refused and revoke invalidates pending verification", async () => {
  let f;
  f = fixture({ inspect: async ctl => {
    status(await ctl.connect({}), "refused");
    status(ctl.revoke(), "disabled");
  } });
  status(await f.ctl.connect(f.stamp(1)), "disabled");
  assert.equal(f.spawns(), 0);
});
for (const reason of ["revocation", "expiry"]) test(reason + " during an uncertain start keeps late completion disabled", async () => {
  const started = createDeferred(), child = createDeferred(), exited = createDeferred();
  let stops = 0;
  const f = fixture({ spawn: ctl => {
    status(ctl.status(), "starting");
    started.resolve();
    return child.promise;
  } });
  const connect = f.ctl.connect(f.stamp(1,{ expiresAt: 2000 }));
  await started.promise;
  if (reason === "revocation") status(f.ctl.revoke(), "disabled");
  else { f.time(2000); status(f.ctl.status(), "disabled"); }
  child.resolve({ stop: async () => { ++stops; }, closed: exited.promise });
  status(await connect, "disabled");
  await flush();
  assert.equal(stops, 1);
  status(await f.ctl.connect(f.stamp(2)), "disabled");
  exited.resolve();
  await flush();
  status(f.ctl.status(), "disabled");
  assert.equal(f.spawns(), 1);
});
test("ambiguous native start rejection cannot free ownership or leak diagnostics", async () => {
  const f = fixture({ spawn: () => { throw new Error("fixture process details and " + fixtureValue); } });
  status(await f.ctl.connect(f.stamp(1)), "disabled");
  await flush();
  status(await f.ctl.connect(f.stamp(2)), "disabled");
  assert.equal(f.spawns(), 1);
});
