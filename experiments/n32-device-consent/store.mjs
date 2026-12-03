// Isolated native prototype. No listener, path API, provider, or production DB integration.
import { createHash, randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const ACTIONS = new Set(["read", "list_directory", "search"]);
const nameOK = s => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(s);
const hex32 = s => typeof s === "string" && /^[a-f0-9]{32}$/.test(s);
const digest = s => createHash("sha256").update(s).digest("hex");

// Paths are supplied ONLY by a trusted local picker/root registry, never a remote argument.
function identity(localPath) {
  if (typeof localPath !== "string" || !isAbsolute(localPath)) throw Error("Invalid local folder");
  const canonical = realpathSync.native(localPath);
  if (resolve(localPath) !== canonical) throw Error("Select the canonical folder directly");
  const st = statSync(canonical, { bigint: true });
  if (!st.isDirectory() || !st.ino) throw Error("Unidentifiable local folder");
  return [canonical, String(st.dev), String(st.ino)];
}

// Caller owns a private SQLite DB in a protected local directory and supplies
// authenticated broker enrollment details. Proof must come from private native
// state, never from the WebUI, an MCP parameter, or a user-visible shared token.
// DB stores only a proof digest. Zero implicit enrollment on reopen/request.
export function deviceConsent(db, { deviceId, proof, resource }) {
  if (!hex32(deviceId) || typeof proof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
      resource !== "https://d-" + deviceId + ".connect.alink.invalid/mcp") throw Error("Invalid isolated device");
  db.exec(`
    CREATE TABLE IF NOT EXISTS n32_binding (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), device TEXT NOT NULL,
      proof_digest TEXT NOT NULL, resource TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS n32_grants (
      grant_id TEXT PRIMARY KEY, client TEXT NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS n32_scopes (
      grant_id TEXT NOT NULL, folder TEXT NOT NULL, action TEXT NOT NULL,
      canonical TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL,
      PRIMARY KEY(grant_id,folder,action));`);
  const proofDigest = digest(proof);
  const validBinding = db.prepare("SELECT 1 FROM n32_binding WHERE singleton=1 AND device=? AND proof_digest=? AND resource=? AND disabled=0");
  const bound = () => !!validBinding.get(deviceId, proofDigest, resource);
  const bind = db.transaction(() => {
    db.prepare("INSERT INTO n32_binding(singleton,device,proof_digest,resource) VALUES(1,?,?,?) ON CONFLICT(singleton) DO NOTHING")
      .run(deviceId, proofDigest, resource);
    if (!bound()) throw Error("Device binding rejected");
  });
  const issue = db.transaction((clientId, scopes) => {
    if (!bound() || !nameOK(clientId) || !Array.isArray(scopes) || !scopes.length || scopes.length > 32)
      throw Error("Invalid local approval");
    const id = randomBytes(16).toString("hex");
    db.prepare("INSERT INTO n32_grants(grant_id,client) VALUES(?,?)").run(id, clientId);
    const insert = db.prepare("INSERT INTO n32_scopes(grant_id,folder,action,canonical,dev,ino) VALUES(?,?,?,?,?,?)");
    const seen = new Set();
    for (const s of scopes) {
      if (!s || !nameOK(s.folderId) || seen.has(s.folderId) || !Array.isArray(s.actions) || !s.actions.length ||
          s.actions.length > ACTIONS.size || s.actions.some(a => !ACTIONS.has(a))) throw Error("Invalid local scope");
      seen.add(s.folderId);
      const pin = identity(s.localPath);
      for (const a of s.actions) insert.run(id, s.folderId, a, ...pin);
    }
    return id; // An identifier, not a bearer credential.
  });
  const active = db.prepare(`SELECT 1 FROM n32_grants g JOIN n32_binding b ON b.singleton=1
    WHERE b.device=? AND b.proof_digest=? AND b.resource=? AND b.disabled=0
      AND g.grant_id=? AND g.client=? AND g.disabled=0`);
  const exact = db.prepare(`SELECT 1 FROM n32_scopes s JOIN n32_grants g USING(grant_id) JOIN n32_binding b ON b.singleton=1
    WHERE b.device=? AND b.proof_digest=? AND b.resource=? AND b.disabled=0 AND g.disabled=0
      AND g.grant_id=? AND g.client=? AND s.folder=? AND s.action=? AND s.canonical=? AND s.dev=? AND s.ino=?`);
  const revoke = db.transaction(id => bound() && hex32(id) &&
    db.prepare("UPDATE n32_grants SET disabled=1 WHERE grant_id=? AND disabled=0").run(id).changes === 1);
  return Object.freeze({
    // Owner-local calls only; never expose any mutator to the public request surface.
    enroll: () => bind.immediate(),
    approve: (clientId, scopes) => issue.immediate(clientId, scopes),
    revoke: id => revoke.immediate(id),
    disable: () => db.prepare("UPDATE n32_binding SET disabled=1 WHERE singleton=1 AND device=? AND proof_digest=? AND resource=? AND disabled=0")
      .run(deviceId, proofDigest, resource).changes === 1,
    // Supply clientId and audience from a separate verified transport credential, not from MCP arguments.
    active(id, clientId, audience) {
      if (audience !== resource || !hex32(id) || !nameOK(clientId)) return false;
      // Unavailable local authorization is never permission; do not expose native DB errors.
      try { return !!active.get(deviceId, proofDigest, resource, id, clientId); }
      catch { return false; }
    },
    allows(id, clientId, audience, folderId, action, localPath) {
      if (audience !== resource || !hex32(id) || !nameOK(clientId) || !nameOK(folderId) || !ACTIONS.has(action)) return false;
      // Do not pass arbitrary paths to this predicate. It checks the registered folder, not child paths.
      try {
        return !!exact.get(deviceId, proofDigest, resource, id, clientId, folderId, action, ...identity(localPath));
      } catch { return false; }
    },
  });
}
