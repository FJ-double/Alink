// Deliberately in-process, source-only fixture; no network or credential issuer.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { deviceConsent } from "../n32-device-consent/store.mjs";

export const CHALLENGE_TTL_MS = 120_000;
const validId = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const validActor = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(value);
const digest = value => createHash("sha256").update(value).digest();
const denied = fn => { try { return fn(); } catch { return false; } };

/**
 * The two DB handles belong to separate fixture stores. Context identities are
 * trusted synthetic actor inputs from the test harness, not raw request JSON.
 * Only localRegistry owns paths; nothing from a browser becomes a file path.
 */
export function enrollmentFlow({ brokerDb, localDb, binding, ownerId, localRegistry, now = Date.now }) {
  const { deviceId, resource } = binding;
  if (!validActor(ownerId)) throw Error("Invalid fixture owner");
  const folders = new Map(localRegistry);
  const consent = deviceConsent(localDb, binding);
  brokerDb.exec(`CREATE TABLE IF NOT EXISTS n36_challenges (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, device TEXT NOT NULL, client TEXT NOT NULL,
    resource TEXT NOT NULL, code_digest BLOB NOT NULL, expires INTEGER NOT NULL, redeemed INTEGER NOT NULL DEFAULT 0
  )`);
  localDb.exec(`CREATE TABLE IF NOT EXISTS n36_local_approvals (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, device TEXT NOT NULL, client TEXT NOT NULL,
    resource TEXT NOT NULL, grant_id TEXT NOT NULL
  )`);
  const insertChallenge = brokerDb.prepare(
    "INSERT INTO n36_challenges(id,owner,device,client,resource,code_digest,expires) VALUES(?,?,?,?,?,?,?)");
  const findChallenge = brokerDb.prepare(
    "SELECT * FROM n36_challenges WHERE id=? AND owner=? AND device=? AND client=? AND resource=?");
  const insertApproval = localDb.prepare(
    "INSERT INTO n36_local_approvals(id,owner,device,client,resource,grant_id) VALUES(?,?,?,?,?,?)");
  const findApproval = localDb.prepare(
    "SELECT grant_id FROM n36_local_approvals WHERE id=? AND owner=? AND device=? AND client=? AND resource=?");
  const markRedeemed = brokerDb.prepare(
    "UPDATE n36_challenges SET redeemed=1 WHERE id=? AND redeemed=0 AND expires>?");
  const tuple = ({ id, owner, device, client, audience }) =>
    validId(id) && owner === ownerId && device === deviceId && validActor(client) && audience === resource
      ? [id, owner, device, client, audience] : undefined;
  const activeApproval = args => {
    const row = findApproval.get(...args);
    return row && consent.active(row.grant_id, args[3], args[4]) ? row : undefined;
  };
  const checkCode = (row, code) => row && !row.redeemed && row.expires > now() &&
    typeof code === "string" && /^[a-f0-9]{24}$/.test(code) && timingSafeEqual(row.code_digest, digest(code));
  // Durable local consent and its challenge linkage are committed atomically.
  // If broker redemption has not committed, this grant cannot authorize via this fixture.
  const approve = localDb.transaction((args, code, folderId) => {
    const row = findChallenge.get(...args);
    if (!checkCode(row, code) || !folders.has(folderId) || findApproval.get(...args)) return false;
    const grantId = consent.approve(args[3], [{ folderId, actions: ["read"], localPath: folders.get(folderId) }]);
    insertApproval.run(...args, grantId);
    return true;
  });
  const redeem = brokerDb.transaction((args, code) => {
    if (!checkCode(findChallenge.get(...args), code) || !activeApproval(args)) return false;
    return markRedeemed.run(args[0], now()).changes === 1;
  });
  return Object.freeze({
    install() { consent.enroll(); }, // explicitly called only by the native fixture
    request({ client }) {
      if (!validActor(client)) throw Error("Invalid fixture client");
      const id = randomBytes(16).toString("hex");
      const code = randomBytes(12).toString("hex");
      const expiresAt = now() + CHALLENGE_TTL_MS;
      insertChallenge.run(id, ownerId, deviceId, client, resource, digest(code), expiresAt);
      return Object.freeze({ id, code, expiresAt }); // comparison code returned only at creation
    },
    approveLocal(context, code, folderId) {
      const args = tuple(context);
      return args ? denied(() => approve.immediate(args, code, folderId)) : false;
    },
    redeem(context, code) {
      const args = tuple(context);
      return args && denied(() => redeem.immediate(args, code)) ? Object.freeze({ mode: "mock", resource }) : false;
    },
    authorize(context, folderId, action) {
      const args = tuple(context);
      return args ? denied(() => {
        if (!findChallenge.get(...args)?.redeemed || !folders.has(folderId)) return false;
        const grant = activeApproval(args);
        return !!grant && consent.allows(grant.grant_id, args[3], args[4], folderId, action, folders.get(folderId));
      }) : false;
    },
    revokeLocal(context) {
      const args = tuple(context);
      return args ? denied(() => {
        const row = findApproval.get(...args);
        return !!row && consent.revoke(row.grant_id);
      }) : false;
    },
  });
}
