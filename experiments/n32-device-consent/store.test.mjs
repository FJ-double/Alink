import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import Database from "better-sqlite3";
import { deviceConsent } from "./store.mjs";

test("N32 durable exact local read scope, binding and revoke with no implicit reenrollment", () => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "alink-n32-binding-")));
  const dbPath = join(temp, "owner.sqlite");
  const folder = join(temp, "granted");
  const other = join(temp, "other");
  const id = "a".repeat(32), resource = "https://d-" + id + ".connect.alink.invalid/mcp";
  const keys = { deviceId: id, proof: randomBytes(32).toString("base64url"), resource };
  let db = new Database(dbPath);
  try {
    mkdirSync(folder); mkdirSync(other);
    const scope = { folderId: "a", actions: ["read"], localPath: folder };
    const make = () => deviceConsent(db, keys);
    const check = (s, grant, path=folder) => s.allows(grant, "client", resource, "a", "read", path);
    let owner = make();
    assert.throws(() => owner.approve("client", [scope]));
    owner.enroll(); owner.enroll();
    const grant = owner.approve("client", [scope]);
    assert.ok(check(owner, grant));
    assert.ok(!check(owner, grant, other));
    for (const args of [[grant,"client",resource,"b","read",folder],
      [grant,"wrong",resource,"a","read",folder],[grant,"client",resource,"a","search",folder],
      [grant,"client",resource,"a","write",folder],[grant,"client",resource+"/wrong","a","read",folder]]) {
      assert.equal(owner.allows(...args), false);
    }
    const wrong = deviceConsent(db, { ...keys, proof: randomBytes(32).toString("base64url") });
    assert.throws(() => wrong.enroll()); assert.ok(!wrong.active(grant,"client",resource));
    assert.ok(!check(wrong, grant)); assert.ok(!wrong.revoke(grant)); assert.ok(!wrong.disable());
    const b = "b".repeat(32);
    const foreign = deviceConsent(db, { ...keys, deviceId: b, resource: "https://d-" + b + ".connect.alink.invalid/mcp" });
    assert.throws(() => foreign.enroll()); assert.ok(!foreign.disable());
    assert.throws(() => owner.approve("client", [scope,{...scope,folderId:"b",actions:["terminal"]}]));
    assert.equal(db.prepare("SELECT count(*) AS n FROM n32_grants").get().n,1);
    renameSync(folder, join(temp,"original")); mkdirSync(folder); // same label and canonical path, new object
    assert.ok(!check(owner,grant));
    db.close();
    assert.equal(owner.active(grant, "client", resource), false, "authorization read failure is a denial");
    assert.equal(check(owner, grant, other), false, "scope read on closed store is a denial");
    db = new Database(dbPath); owner = make();
    assert.ok(owner.active(grant,"client",resource)); assert.ok(!check(owner,grant));
    assert.ok(owner.revoke(grant)); assert.ok(!owner.revoke(grant));
    assert.ok(!owner.active(grant,"client",resource));
    const next = owner.approve("client",[scope]); assert.ok(check(owner,next)); assert.ok(owner.disable());
    db.close(); db = new Database(dbPath); owner = make();
    assert.ok(!owner.active(next,"client",resource)); assert.ok(!check(owner,next)); assert.throws(() => owner.enroll());
    assert.throws(() => owner.approve("client",[scope]));
  } finally { if (db.open) db.close(); rmSync(temp,{recursive:true, force:true}); }
});
