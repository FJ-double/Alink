import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { CHALLENGE_TTL_MS, enrollmentFlow } from "./flow.mjs";

function fixture(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "alink-n36-enrollment-")));
  const brokerPath = join(directory, "broker.sqlite");
  const localPath = join(directory, "local.sqlite");
  const sample = join(directory, "sample");
  const elsewhere = join(directory, "elsewhere");
  const body = "synthetic Alink sample";
  mkdirSync(sample); mkdirSync(elsewhere);
  writeFileSync(join(sample, "sample.txt"), body);
  const registry = new Map([["sample", sample], ["notes", elsewhere]]);
  const deviceId = "1".repeat(32);
  const resource = "https://d-" + deviceId + ".connect.alink.invalid/mcp";
  const ownerId = "fixture-owner";
  const ownerClient = "fixture-client";
  const binding = { deviceId, resource, proof: randomBytes(32).toString("base64url") };
  let time = 1_000;
  const current = { brokerDb: new Database(brokerPath), localDb: new Database(localPath) };
  t.after(() => {
    if (current.brokerDb.open) current.brokerDb.close();
    if (current.localDb.open) current.localDb.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const build = (patch = {}) => enrollmentFlow({
    ...current, binding, ownerId, localRegistry: registry, now: () => time, ...patch,
  });
  current.flow = build();
  return Object.assign(current, {
    directory, sample, elsewhere, body, resource, binding, build,
    advance: delta => { time += delta; },
    restart() {
      current.brokerDb.close(); current.localDb.close();
      current.brokerDb = new Database(brokerPath);
      current.localDb = new Database(localPath);
      current.flow = build();
    },
    start() {
      const challenge = current.flow.request({ client: ownerClient });
      return [challenge, {
        id: challenge.id, owner: ownerId, device: deviceId, client: ownerClient, audience: resource,
      }];
    },
  });
}

test("N36 persists a single exact owner/device/client/resource redemption across broker and native reopens", t => {
  const state = fixture(t);
  state.flow.install();
  const [challenge, context] = state.start();
  assert.deepEqual(Object.keys(challenge).sort(), ["code", "expiresAt", "id"]);
  assert.equal(state.flow.redeem(context, challenge.code), false, "no local grant");
  assert.equal(state.flow.approveLocal(context, challenge.code, "unselected"), false);
  const mismatched = [
    { owner: "other-owner" }, { device: "2".repeat(32) }, { client: "other-client" },
    { audience: state.resource + "/other" },
  ];
  for (const patch of mismatched) assert.equal(state.flow.approveLocal({ ...context, ...patch }, challenge.code, "sample"), false);
  assert.ok(state.flow.approveLocal(context, challenge.code, "sample"));
  assert.equal(state.flow.approveLocal(context, challenge.code, "notes"), false, "local approval cannot broaden");
  assert.equal(state.flow.authorize(context, "sample", "read"), false, "local grant without committed redemption");

  state.restart();
  for (const patch of mismatched) assert.equal(state.flow.redeem({ ...context, ...patch }, challenge.code), false);
  const wrongCode = (challenge.code[0] === "0" ? "1" : "0") + challenge.code.slice(1);
  assert.equal(state.flow.redeem(context, wrongCode), false);
  const wrongDeviceProof = state.build({ binding: { ...state.binding, proof: randomBytes(32).toString("base64url") } });
  assert.equal(wrongDeviceProof.redeem(context, challenge.code), false, "matching display tuple is not native proof");
  assert.deepEqual(state.flow.redeem(context, challenge.code), { mode: "mock", resource: state.resource });
  state.restart();
  assert.equal(state.flow.redeem(context, challenge.code), false, "one-use survives store restart");
  assert.equal(state.flow.approveLocal(context, challenge.code, "sample"), false);
  for (const patch of mismatched) assert.equal(state.flow.authorize({ ...context, ...patch }, "sample", "read"), false);
  for (const folder of ["notes", state.elsewhere, "missing"]) assert.equal(state.flow.authorize(context, folder, "read"), false);
  assert.equal(state.flow.authorize(context, "sample", "search"), false);
  const staleCaller = state.flow;
  let reads = 0;
  const simulatedRead = () => staleCaller.authorize(context, "sample", "read")
    ? (reads++, readFileSync(join(state.sample, "sample.txt"), "utf8")) : undefined;
  assert.equal(simulatedRead(), state.body);
  assert.equal(reads, 1);

  // A fresh owner-local connection revokes while the caller remains initialized.
  const ownerDb2 = new Database(join(state.directory, "local.sqlite"));
  try { assert.ok(state.build({ localDb: ownerDb2 }).revokeLocal(context)); }
  finally { ownerDb2.close(); }
  assert.equal(simulatedRead(), undefined);
  assert.equal(reads, 1);
  state.restart();
  assert.equal(state.flow.authorize(context, "sample", "read"), false);
  assert.equal(state.flow.redeem(context, challenge.code), false);
});

test("N36 rejects uninstalled, expired, and orphaned approvals without exposing scopes to the broker", t => {
  const state = fixture(t);
  const [unused, unusedContext] = state.start();
  assert.equal(state.flow.approveLocal(unusedContext, unused.code, "sample"), false, "no implicit installation");
  state.flow.install();
  state.advance(CHALLENGE_TTL_MS);
  assert.equal(state.flow.approveLocal(unusedContext, unused.code, "sample"), false, "expiry is inclusive");

  const [expiring, expiringContext] = state.start();
  assert.ok(state.flow.approveLocal(expiringContext, expiring.code, "sample"));
  state.advance(CHALLENGE_TTL_MS);
  state.restart();
  assert.equal(state.flow.redeem(expiringContext, expiring.code), false, "not even prior native approval extends expiry");
  assert.equal(state.flow.authorize(expiringContext, "sample", "read"), false);
  const brokerRow = state.brokerDb.prepare("SELECT * FROM n36_challenges WHERE id=?").get(expiring.id);
  assert.equal(brokerRow.redeemed, 0);
  assert.deepEqual(Object.keys(brokerRow).sort(),
    ["client", "code_digest", "device", "expires", "id", "owner", "redeemed", "resource"]);
  assert.ok(Buffer.isBuffer(brokerRow.code_digest) && brokerRow.code_digest.length === 32);
  assert.ok(!JSON.stringify(brokerRow).includes(expiring.code));
  assert.ok(!JSON.stringify(brokerRow).includes(state.sample));

  const [retryable, retryableContext] = state.start();
  state.localDb.exec("CREATE TRIGGER reject_fixture_link BEFORE INSERT ON n36_local_approvals BEGIN SELECT RAISE(ABORT,'test-only failure'); END");
  const count = () => state.localDb.prepare("SELECT count(*) AS n FROM n32_grants").get().n;
  const previous = count();
  assert.equal(state.flow.approveLocal(retryableContext, retryable.code, "sample"), false);
  assert.equal(count(), previous, "failure to link approval rolls back the native grant");
  assert.equal(state.flow.redeem(retryableContext, retryable.code), false);
  state.localDb.exec("DROP TRIGGER reject_fixture_link");
  assert.ok(state.flow.approveLocal(retryableContext, retryable.code, "sample"));
  assert.ok(state.flow.redeem(retryableContext, retryable.code));
  state.brokerDb.close();
  assert.equal(state.flow.authorize(retryableContext, "sample", "read"), false, "no cached authorization while broker is unavailable");
});
