import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ACTIVATION_TTL_MS, mockActivation } from "./ledger.mjs";

const seller = {}, nativeA = {}, nativeA2 = {}, nativeB = {}, buyerA = {}, buyerB = {}, observer = {};
const nativeWithoutDevice = {}, nativeInvalidDevice = {};
const customerA = "fixture-customer-a", customerB = "fixture-customer-b";
const deviceA = "a".repeat(32), deviceA2 = "f".repeat(32), deviceB = "b".repeat(32);
const actors = new Map([
  [seller, { role: "seller" }],
  [nativeA, { role: "native", customer: customerA, device: deviceA }],
  [nativeA2, { role: "native", customer: customerA, device: deviceA2 }],
  [nativeB, { role: "native", customer: customerB, device: deviceB }],
  [nativeWithoutDevice, { role: "native", customer: customerA, device: null }],
  [nativeInvalidDevice, { role: "native", customer: customerA, device: "fixture-malformed" }],
  [buyerA, { role: "buyer", customer: customerA }],
  [buyerB, { role: "buyer", customer: customerB }],
  [observer, { role: "observer" }],
]);
const assets = (prefix, customer) => ({
  customer, tunnelRef: "fixture-tunnel-" + prefix, dnsRef: "fixture-dns-" + prefix,
  routeRef: "fixture-route-" + prefix, hostname: "d-" + prefix.repeat(32) + ".connect.alink.invalid",
  connectorCredential: "MOCK_CONNECTOR_" + prefix.repeat(64),
});
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "alink-n38-activation-"));
  const path = join(directory, "fixture-ledger.sqlite");
  let db = new DatabaseSync(path);
  let time = 100;
  t.after(() => { try { db.close(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  const state = { ledger: mockActivation({ db, actors, now: () => time }) };
  const getters = {
    advance(delta) { time += delta; },
    reopen() {
      db.close(); db = new DatabaseSync(path);
      state.ledger = mockActivation({ db, actors, now: () => time });
    },
    persisted(id) { return db.prepare("SELECT * FROM n38_entitlements WHERE id=?").get(id); },
  };
  return Object.assign(state, getters);
}
const exchange = handoff => ({ id: handoff.entitlementId, code: handoff.activationCode });

test("N38 seller reserves distinct entitlements and delivers only one scoped connector credential", t => {
  const f = fixture(t);
  const a = assets("1", customerA), b = assets("2", customerB);
  assert.equal(f.ledger.preprovision(buyerA, a), false);
  const orderA = f.ledger.preprovision(seller, a);
  for (const field of ["tunnelRef", "dnsRef", "routeRef", "hostname", "connectorCredential"]) {
    assert.equal(f.ledger.preprovision(seller, { ...b, [field]: a[field] }), false, "no shared " + field);
  }
  const orderB = f.ledger.preprovision(seller, b);
  assert.deepEqual(Object.keys(orderA).sort(), ["activationCode", "entitlementId", "expiresAt", "installer", "mode"]);
  assert.equal(orderA.mode, "mock");
  assert.ok(!JSON.stringify(orderA).includes(a.connectorCredential));
  assert.notEqual(orderA.activationCode, orderB.activationCode);
  assert.notEqual(f.persisted(orderA.entitlementId).code_digest, orderA.activationCode);
  assert.equal(f.ledger.getStatus(buyerA, orderA.entitlementId).activation, "unactivated");
  for (const malformedNative of [nativeWithoutDevice, nativeInvalidDevice]) {
    assert.equal(f.ledger.getStatus(malformedNative, orderA.entitlementId), false, "exact native device required even before binding");
    assert.equal(f.ledger.activate(malformedNative, exchange(orderA)), false);
  }
  assert.equal(f.ledger.getStatus(buyerB, orderA.entitlementId), false);
  assert.equal(f.ledger.activate(buyerA, exchange(orderA)), false, "browser role cannot receive connector credentials");
  assert.equal(f.ledger.activate({}, exchange(orderA)), false);
  assert.equal(f.ledger.activate({ role: "native", customer: customerA, device: deviceA }, exchange(orderA)), false);
  assert.equal(f.ledger.activate(nativeB, exchange(orderA)), false, "other customer cannot consume leaked code");
  assert.equal(f.ledger.activate(nativeA, { id: orderA.entitlementId, code: orderB.activationCode }), false);

  f.reopen();
  const first = f.ledger.activate(nativeA, exchange(orderA));
  assert.deepEqual(first.connector, { hostname: a.hostname, credential: a.connectorCredential });
  assert.deepEqual(first.status, { mode: "mock", source: "managed", id: orderA.entitlementId, activation: "device_bound",
    tunnel: "not_checked", mcp: "not_tested", observationEpoch: 0 });
  assert.equal(f.persisted(orderA.entitlementId).device, deviceA);
  assert.equal(f.persisted(orderA.entitlementId).connector_credential, null);
  assert.equal(f.ledger.getStatus(nativeA2, orderA.entitlementId), false, "other installation is not bound");
  assert.deepEqual(f.ledger.getStatus(buyerA, orderA.entitlementId), first.status);
  assert.notEqual(first.connector.hostname, b.hostname);

  f.reopen();
  assert.equal(f.ledger.activate(nativeA, exchange(orderA)), false, "exact-context replay does not redisclose");
  assert.equal(f.ledger.activate(nativeA2, exchange(orderA)), false, "same buyer cannot move a consumed entitlement");
  assert.deepEqual(f.ledger.getStatus(nativeA, orderA.entitlementId), first.status);
  assert.equal(f.ledger.getStatus(nativeA, "fixture-invalid-entitlement"), false);
  assert.equal(f.ledger.getStatus(nativeB, orderA.entitlementId), false);
  assert.equal(f.ledger.activate(nativeB, exchange(orderB)).connector.credential, b.connectorCredential);
  assert.equal(f.ledger.preprovision(seller, { ...assets("3", customerA), connectorCredential: a.connectorCredential }), false,
    "an already delivered connector credential cannot be assigned again");
});

test("N38 expiry and bound/online/usable evidence are independent and scoped", t => {
  const f = fixture(t);
  const expired = f.ledger.preprovision(seller, assets("1", customerA));
  f.advance(ACTIVATION_TTL_MS);
  assert.equal(f.ledger.activate(nativeA, exchange(expired)), false);
  assert.equal(f.ledger.getStatus(buyerA, expired.entitlementId).activation, "expired");
  const unexpired = f.ledger.preprovision(seller, assets("3", customerA));
  assert.equal(f.ledger.expireUnused(buyerA), false);
  assert.equal(f.ledger.expireUnused(seller), 1);
  assert.equal(f.ledger.expireUnused(seller), 0);
  assert.equal(f.persisted(expired.entitlementId).connector_credential, null);
  assert.ok(f.persisted(unexpired.entitlementId).connector_credential);
  assert.equal(f.ledger.preprovision(seller, { ...assets("4", customerA),
    connectorCredential: assets("1", customerA).connectorCredential }), false, "expiry does not free credential reuse");

  const spec = assets("2", customerA);
  const good = f.ledger.preprovision(seller, spec);
  const id = good.entitlementId;
  const probe = { id, device: deviceA, hostname: spec.hostname, tunnelRef: spec.tunnelRef, observationSeq: 1 };
  const mcp = { ...probe, resource: "https://" + spec.hostname + "/mcp", observationEpoch: 1, probeSeq: 1 };
  assert.equal(f.ledger.reportTunnel(observer, { ...probe, outcome: "online" }), false, "no activation");
  assert.ok(f.ledger.activate(nativeA, exchange(good)));
  assert.equal(f.ledger.reportMcp(observer, { ...mcp, outcome: "passed" }), false, "no observed online tunnel");
  assert.equal(f.ledger.reportTunnel(nativeA, { ...probe, outcome: "online" }), false);
  assert.equal(f.ledger.reportTunnel(observer, { ...probe, device: deviceA2, outcome: "online" }), false);
  assert.equal(f.ledger.reportTunnel(observer, { ...probe, tunnelRef: "fixture-wrong-tunnel", outcome: "online" }), false);
  assert.ok(f.ledger.reportTunnel(observer, { ...probe, outcome: "online" }));
  assert.deepEqual(f.ledger.getStatus(buyerA, id), { mode: "mock", source: "managed", id, activation: "device_bound",
    tunnel: "online", mcp: "not_tested", observationEpoch: 1 });
  assert.equal(f.ledger.reportMcp(observer, { ...mcp, resource: mcp.resource + "/another", outcome: "passed" }), false);
  assert.ok(f.ledger.reportMcp(observer, { ...mcp, probeSeq: 2, outcome: "failed" }));
  f.reopen();
  assert.equal(f.ledger.reportMcp(observer, { ...mcp, outcome: "passed" }), false, "older probe within live epoch");
  assert.equal(f.ledger.reportMcp(observer, { ...mcp, probeSeq: 2, outcome: "passed" }), false, "duplicate probe identity");
  assert.equal(f.ledger.getStatus(buyerA, id).mcpUrl, undefined);
  assert.ok(f.ledger.reportMcp(observer, { ...mcp, probeSeq: 3, outcome: "passed" }));
  assert.equal(f.ledger.getStatus(buyerA, id).mcpUrl, mcp.resource);
  assert.ok(f.ledger.reportTunnel(observer, { ...probe, observationSeq: 3, outcome: "offline" }));
  f.reopen();
  assert.equal(f.ledger.reportTunnel(observer, { ...probe, observationSeq: 2, outcome: "online" }), false, "older tunnel observation");
  assert.equal(f.ledger.reportTunnel(observer, { ...probe, observationSeq: 3, outcome: "online" }), false, "duplicate observation identity");
  assert.equal(f.ledger.getStatus(buyerA, id).tunnel, "offline");
  assert.equal(f.ledger.getStatus(buyerA, id).mcpUrl, undefined);
  assert.ok(f.ledger.reportTunnel(observer, { ...probe, observationSeq: 4, outcome: "online" }));
  assert.equal(f.ledger.reportMcp(observer, { ...mcp, probeSeq: 4, outcome: "passed" }), false, "old probe epoch is stale");
  assert.ok(f.ledger.reportMcp(observer, { ...mcp, observationEpoch: 3, outcome: "passed" }));
  assert.equal(f.ledger.getStatus(buyerA, id).mcpUrl, mcp.resource);
  assert.ok(f.ledger.reportTunnel(observer, { ...probe, observationSeq: 6, outcome: "online" }));
  assert.equal(f.ledger.reportTunnel(observer, { ...probe, observationSeq: 5, outcome: "offline" }), false,
    "even an unchanged observation advances ordering");
  assert.equal(f.ledger.getStatus(buyerA, id).mcpUrl, mcp.resource);
});
