// Pure contract for the separate synthetic preflight. No listeners, file or account access.
import { createHash, randomBytes } from "node:crypto";

export const PILOT = Object.freeze({
  clientId: "fixture-sdk-client",
  redirectUri: "https://client.example.invalid/pilot-callback",
  resource: "https://pilot.example.invalid/mcp",
  scope: "fixture:read",
  deviceId: "fixture-pilot-device",
  folderKey: "fixture.txt",
  operation: "read",
});
export const TTL = Object.freeze({ consent: 90_000, code: 30_000, access: 120_000, pilot: 900_000 });
const tag = (prefix = "") => prefix + randomBytes(32).toString("hex");
const sha256 = (input, encoding = "hex") => createHash("sha256").update(input).digest(encoding);
const familySyntax = /^[a-f0-9]{64}$/;
const challengeSyntax = /^[A-Za-z0-9_-]{43}$/;
const verifierSyntax = /^[A-Za-z0-9._~-]{43,128}$/;
const codeSyntax = /^MOCK_PILOT_CODE_[a-f0-9]{64}$/;
const accessSyntax = /^MOCK_PILOT_ACCESS_[a-f0-9]{64}$/;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const canonicalChallenge = value => matches(challengeSyntax, value) &&
  Buffer.from(value, "base64url").toString("base64url") === value;
const exact = ({ clientId, redirectUri, resource }) =>
  clientId === PILOT.clientId && redirectUri === PILOT.redirectUri && resource === PILOT.resource;
// All invalid/unavailable operations return one constant denial without diagnostics.
const deny = fn => { try { return fn(); } catch { return false; } };

function atomic(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch {
    db.exec("ROLLBACK");
    return false;
  }
}

export function syntheticPilotGrants({ db, owner, endsAt, now = Date.now }) {
  if (typeof owner !== "object" || owner === null || !Number.isSafeInteger(endsAt))
    throw Error("invalid pilot fixture");
  db.exec(`CREATE TABLE IF NOT EXISTS pilot_grant_window (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), starts INTEGER NOT NULL, ends INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pilot_grant_families (
    family TEXT PRIMARY KEY, challenge TEXT NOT NULL, consent_until INTEGER NOT NULL, phase TEXT NOT NULL,
    code_digest TEXT UNIQUE, code_until INTEGER, access_digest TEXT UNIQUE, access_until INTEGER
  );`);
  const proposedStart = now();
  const currentWindow = db.prepare("SELECT starts, ends FROM pilot_grant_window WHERE singleton=1");
  if (!currentWindow.get()) {
    if (!Number.isSafeInteger(proposedStart) || endsAt <= proposedStart || endsAt - proposedStart > TTL.pilot)
      throw Error("invalid pilot window");
    db.prepare("INSERT INTO pilot_grant_window VALUES (1,?,?) ON CONFLICT(singleton) DO NOTHING")
      .run(proposedStart, endsAt);
  }
  const window = currentWindow.get();
  if (endsAt !== window.ends) throw Error("pilot window is immutable");
  const currentTime = () => {
    const value = now();
    return Number.isSafeInteger(value) && value >= window.starts && value < window.ends ? value : undefined;
  };
  const bounded = (value, duration) => Math.min(window.ends, value + duration);
  const prepare = db.prepare("INSERT INTO pilot_grant_families (family,challenge,consent_until,phase) VALUES (?,?,?,'pending')");
  const approve = db.prepare(`UPDATE pilot_grant_families SET phase='approved',code_digest=?,code_until=?
    WHERE family=? AND phase='pending' AND consent_until>?`);
  const approvedCode = db.prepare(`SELECT family,challenge FROM pilot_grant_families
    WHERE phase='approved' AND code_digest=? AND code_until>?`);
  const issueAccess = db.prepare(`UPDATE pilot_grant_families SET phase='active',access_digest=?,access_until=?
    WHERE family=? AND phase='approved'`);
  const active = db.prepare("SELECT 1 FROM pilot_grant_families WHERE phase='active' AND access_digest=? AND access_until>?");
  const revoke = db.prepare("UPDATE pilot_grant_families SET phase='revoked' WHERE family=? AND phase<>'revoked'");

  return Object.freeze({
    prepare(input) {
      const request = input ?? {};
      if (!exact(request) || request.scope !== PILOT.scope || request.codeChallengeMethod !== "S256" ||
          !canonicalChallenge(request.codeChallenge)) return false;
      return deny(() => {
        const time = currentTime();
        if (time === undefined) return false;
        const familyId = tag();
        prepare.run(familyId, request.codeChallenge, bounded(time, TTL.consent));
        return Object.freeze({ mode: "mock", familyId });
      });
    },
    approve(handle, input) {
      const { familyId, deviceId, folderKey, scope } = input ?? {};
      if (handle !== owner || deviceId !== PILOT.deviceId || folderKey !== PILOT.folderKey || scope !== PILOT.scope ||
          !matches(familySyntax, familyId)) return false;
      return deny(() => {
        const time = currentTime();
        if (time === undefined) return false;
        const code = tag("MOCK_PILOT_CODE_");
        const expiresAt = bounded(time, TTL.code);
        return approve.run(sha256(code), expiresAt, familyId, time).changes === 1
          ? Object.freeze({ mode: "mock", code, expiresAt }) : false;
      });
    },
    exchange(input) {
      const request = input ?? {};
      if (!exact(request) || !matches(codeSyntax, request.code) || !matches(verifierSyntax, request.codeVerifier)) return false;
      return deny(() => atomic(db, () => {
        const time = currentTime();
        if (time === undefined) return false;
        const row = approvedCode.get(sha256(request.code), time);
        if (!row || row.challenge !== sha256(request.codeVerifier, "base64url")) return false;
        const accessToken = tag("MOCK_PILOT_ACCESS_");
        const expiresAt = bounded(time, TTL.access);
        return issueAccess.run(sha256(accessToken), expiresAt, row.family).changes === 1
          ? Object.freeze({ mode: "mock", familyId: row.family, accessToken, expiresAt, scope: PILOT.scope }) : false;
      }));
    },
    authorize(input) {
      const { accessToken, clientId, resource, deviceId, folderKey, operation, scope } = input ?? {};
      if (!matches(accessSyntax, accessToken) || clientId !== PILOT.clientId || resource !== PILOT.resource ||
          deviceId !== PILOT.deviceId || folderKey !== PILOT.folderKey || operation !== PILOT.operation ||
          scope !== PILOT.scope) return false;
      return deny(() => {
        const time = currentTime();
        return time !== undefined && !!active.get(sha256(accessToken), time);
      });
    },
    revoke(handle, familyId) {
      return handle === owner && matches(familySyntax, familyId) &&
        deny(() => revoke.run(familyId).changes === 1);
    },
  });
}
