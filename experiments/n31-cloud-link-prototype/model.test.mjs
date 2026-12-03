import assert from "node:assert/strict";
import test from "node:test";
import { createCloudLinkDemo } from "./model.mjs";
const endpoint = "https://device-fixture.alink-demo.invalid/mcp";
const OK = "9CEL258V";
const requested = { clientId: "fixture-client", actions: ["read", "list_directory"] };
function create() {
  let time = Date.parse("2026-12-03T00:00:00.000Z"), seq = 0;
  const model = createCloudLinkDemo({ now: () => time, nextId: () => "fixture-" + ++seq, nextCode: () => OK });
  const broker = (fields = {}) => model.observeBroker({ mode: "mock", state: "online", verified: true,
    publicMcpUrl: endpoint, lastHeartbeat: new Date(time).toISOString(), ...fields });
  return { model, broker, advance: ms => { time += ms; }, ready: () => { model.observeConnector("running"); broker(); } };
}
const scopes = [{ folderId: "sample-project", actions: ["read"] }];

test("connector process is not endpoint proof; URL requires current verified mock status", () => {
  const { model, broker, advance } = create();
  assert.equal(model.status().endpoint.publicMcpUrl, undefined);
  model.observeConnector("running");
  assert.equal(model.status().endpoint.verified, false);
  assert.throws(() => model.request(requested), /端点验证/);
  broker({ publicMcpUrl: "https://127.0.0.1/mcp" });
  assert.equal(model.status().endpoint.publicMcpUrl, undefined);
  broker({ publicMcpUrl: endpoint + "?credential=demo" });
  assert.equal(model.status().endpoint.publicMcpUrl, undefined);
  assert.throws(() => broker({ mode: "managed" }), /仅接受/);
  broker();
  assert.equal(model.status().endpoint.publicMcpUrl, endpoint);
  assert.equal(model.status().endpoint.mode, "mock");
  advance(2 * 60_000 + 1);
  assert.deepEqual(model.status().endpoint, { state: "offline", connector: "running", mode: "mock", verified: false, publicMcpUrl: undefined });
});

test("short pairing code is one-time and never disclosed in the owner status projection", () => {
  const { model, broker, ready, advance } = create(); ready();
  assert.throws(() => model.request({ ...requested, clientId: "other" }), /未登记/);
  assert.throws(() => model.request({ ...requested, actions: ["exec_command"] }), /只接受/);
  const one = model.request(requested);
  assert.equal(one.verificationCode, OK);
  assert.ok(!JSON.stringify(model.status().requests).includes(OK));
  assert.throws(() => model.approve({ id: one.id, verificationCode: "BAD", scopes }), /不匹配/);
  assert.throws(() => model.approve({ id: one.id, verificationCode: OK, scopes: [] }), /至少/);
  assert.throws(() => model.approve({ id: one.id, verificationCode: OK,
    scopes: [{ folderId: "sample-project", actions: ["search"] }] }), /超出/);
  const grant = model.approve({ id: one.id, verificationCode: OK, scopes });
  assert.equal(grant.status, "approved");
  assert.throws(() => model.approve({ id: one.id, verificationCode: OK, scopes }), /用过/);
  const two = model.request(requested);
  advance(2 * 60_000); broker();
  assert.throws(() => model.approve({ id: two.id, verificationCode: OK, scopes }), /过期/);
  const three = model.request(requested);
  for (let i = 0; i < 3; i++) assert.throws(() => model.approve({ id: three.id, verificationCode: "BAD", scopes }), /不匹配/);
  assert.throws(() => model.approve({ id: three.id, verificationCode: OK, scopes }), /用过/);
});

test("per-connection folder, action, revoke and offline checks never read real files", () => {
  const { model, ready, broker } = create(); ready();
  const request = model.request(requested);
  model.approve({ id: request.id, verificationCode: OK, scopes });
  const call = (folderId = "sample-project", action = "read") => model.tryFixtureCall({ id: request.id, folderId, action });
  assert.equal(call("sample-notes").allowed, false);
  assert.equal(call("sample-project", "list_directory").allowed, false);
  assert.deepEqual(call(), { allowed: true, simulated: true, result: "模拟权限校验通过。未读取真实文件，也没有云端请求。" });
  model.observeConnector("idle");
  assert.equal(call().allowed, false);
  ready();
  assert.equal(call().allowed, true);
  assert.equal(model.revoke(request.id), true);
  assert.equal(call().allowed, false);
  const another = model.request(requested);
  model.approve({ id: another.id, verificationCode: OK, scopes });
  broker({ state: "revoked" }); broker();
  assert.equal(model.tryFixtureCall({ id: another.id, folderId: "sample-project", action: "read" }).allowed, false);
});
