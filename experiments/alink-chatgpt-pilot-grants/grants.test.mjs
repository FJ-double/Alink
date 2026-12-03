import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PILOT, TTL, syntheticPilotGrants } from "./grants.mjs";

const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"; // RFC 7636 Appendix B fixture
const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const binding = Object.freeze({ clientId: PILOT.clientId, redirectUri: PILOT.redirectUri, resource: PILOT.resource });
const controlled = Object.freeze({ deviceId: PILOT.deviceId, folderKey: PILOT.folderKey, scope: PILOT.scope });
const prepareArgs = Object.freeze({ ...binding, scope: PILOT.scope, codeChallengeMethod: "S256", codeChallenge: challenge });
const readArgs = Object.freeze({ ...controlled, clientId: PILOT.clientId, resource: PILOT.resource, operation: "read" });
const mismatched = [
  { clientId: "different-fixture-client" },
  { redirectUri: PILOT.redirectUri + "/different" },
  { resource: PILOT.resource + "/different" },
];
const deny = result => assert.ok(result === false, "expected a generic denial");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "alink-pilot-auth-"));
  const path = join(root, "fixture.sqlite");
  const owner = Object.freeze({});
  let db = new DatabaseSync(path, { timeout: 0 });
  let time = 10_000;
  const endsAt = time + TTL.pilot;
  const options = () => ({ db, owner, now: () => time, endsAt });
  let grants = syntheticPilotGrants(options());
  t.after(() => {
    try { if (db.isOpen) db.close(); } finally { rmSync(root, { force: true, recursive: true }); }
  });
  return {
    owner, endsAt, get grants() { return grants; }, get db() { return db; },
    advance: delta => { time += delta; },
    reopen() {
      db.close(); db = new DatabaseSync(path, { timeout: 0 });
      grants = syntheticPilotGrants(options());
    },
    otherConnection() {
      const other = new DatabaseSync(path, { timeout: 0 });
      t.after(() => { if (other.isOpen) other.close(); });
      return { db: other, grants: syntheticPilotGrants({ ...options(), db: other }) };
    },
    cannotExtend() {
      assert.throws(() => syntheticPilotGrants({ ...options(), endsAt: endsAt + 1 }), /pilot window is immutable/);
    },
    begin() { return grants.prepare(prepareArgs).familyId; },
    approve(familyId) { return grants.approve(owner, { ...controlled, familyId }); },
    exchange(code) { return grants.exchange({ ...binding, code, codeVerifier: verifier }); },
  };
}

test("exact registration, mandatory S256 and separate private owner consent", t => {
  const f = fixture(t);
  for (const changed of mismatched) deny(f.grants.prepare({ ...prepareArgs, ...changed }));
  deny(f.grants.prepare({ ...prepareArgs, scope: "fixture:write" }));
  deny(f.grants.prepare({ ...prepareArgs, codeChallengeMethod: "plain", codeChallenge: verifier }));
  deny(f.grants.prepare({ ...prepareArgs, codeChallengeMethod: undefined }));
  deny(f.grants.prepare({ ...prepareArgs, codeChallenge: undefined }));
  deny(f.grants.prepare({ ...prepareArgs, codeChallenge: challenge.slice(0, -1) + "N" }));
  const pending = f.grants.prepare(prepareArgs);
  assert.deepEqual(Object.keys(pending).sort(), ["familyId", "mode"]);
  deny(f.exchange("MOCK_PILOT_CODE_" + "0".repeat(64)));
  deny(f.grants.approve({ ...f.owner }, { ...controlled, familyId: pending.familyId }));
  deny(f.grants.approve("isolated-owner-token-example", { ...controlled, familyId: pending.familyId }));
  deny(f.grants.approve(f.owner, { ...controlled, familyId: pending.familyId, deviceId: "another-device" }));
  deny(f.grants.approve(f.owner, { ...controlled, familyId: pending.familyId, folderKey: "another-fixture.txt" }));
  deny(f.grants.approve(f.owner, { ...controlled, familyId: pending.familyId, scope: "fixture:write" }));
  assert.ok(f.approve(pending.familyId).code);
  deny(f.approve(pending.familyId));
});

test("exact exchange and one successful redemption across handles and restart", t => {
  const f = fixture(t);
  const familyId = f.begin();
  const { code } = f.approve(familyId);
  f.reopen();
  for (const changed of mismatched) {
    deny(f.grants.exchange({ ...binding, code, codeVerifier: verifier, ...changed }));
  }
  deny(f.grants.exchange({ ...binding, code }));
  deny(f.grants.exchange({ ...binding, code, codeVerifier: "a".repeat(43) }));
  const other = f.otherConnection();
  other.db.exec("BEGIN IMMEDIATE");
  try { deny(f.exchange(code)); } // unavailable writer has no authority
  finally { other.db.exec("ROLLBACK"); }
  const minted = f.exchange(code);
  assert.ok(minted?.accessToken);
  assert.equal(minted.familyId, familyId);
  deny(other.grants.exchange({ ...binding, code, codeVerifier: verifier }));
  const retained = JSON.stringify(f.db.prepare("SELECT * FROM pilot_grant_families WHERE family=?").get(familyId));
  assert.ok(!retained.includes(code) && !retained.includes(minted.accessToken) && !retained.includes(verifier),
    "only hashes/challenge are persisted; no credentials are diagnostics");
  f.reopen();
  deny(f.exchange(code));
  assert.ok(f.grants.authorize({ ...readArgs, accessToken: minted.accessToken }));
});

test("one read purpose only; same opaque access token denied after separate owner revoke", t => {
  const f = fixture(t);
  const familyId = f.begin();
  const { code } = f.approve(familyId);
  const { accessToken } = f.exchange(code);
  const input = { ...readArgs, accessToken };
  assert.ok(f.grants.authorize(input));
  for (const changed of [
    { ...mismatched[0] }, { ...mismatched[2] }, { scope: "fixture:write" }, { deviceId: "another-device" },
    { folderKey: "another-fixture.txt" }, { operation: "write" }, { accessToken: "isolated-owner-token-example" },
  ]) deny(f.grants.authorize({ ...input, ...changed }));
  const { grants: native } = f.otherConnection();
  deny(native.revoke("isolated-owner-token-example", familyId));
  assert.ok(native.revoke(f.owner, familyId));
  deny(f.grants.authorize(input));
  deny(f.exchange(code));
  const outstanding = f.begin();
  const approved = f.approve(outstanding);
  assert.ok(native.revoke(f.owner, outstanding));
  deny(f.exchange(approved.code));
  f.reopen();
  deny(f.grants.authorize(input));
  deny(f.exchange(approved.code));
  f.db.close();
  deny(f.grants.authorize(input));
});

test("separate consent/code/access deadlines and immutable hard stop", t => {
  const f = fixture(t);
  const pending = f.begin();
  f.advance(TTL.consent);
  deny(f.approve(pending));
  const approved = f.approve(f.begin());
  f.advance(TTL.code);
  deny(f.exchange(approved.code));
  const unexpired = f.approve(f.begin());
  const { accessToken } = f.exchange(unexpired.code);
  f.advance(TTL.access - 1);
  assert.ok(f.grants.authorize({ ...readArgs, accessToken }));
  f.advance(1);
  deny(f.grants.authorize({ ...readArgs, accessToken }));
  f.advance(TTL.pilot - TTL.consent - TTL.code - TTL.access - 1);
  const closing = f.approve(f.begin());
  const clamped = f.exchange(closing.code);
  assert.equal(closing.expiresAt, f.endsAt);
  assert.equal(clamped.expiresAt, f.endsAt);
  f.advance(1);
  f.reopen();
  f.cannotExtend();
  deny(f.grants.authorize({ ...readArgs, accessToken: clamped.accessToken }));
  deny(f.grants.prepare(prepareArgs));
});
