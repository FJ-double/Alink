// Offline test fixture: no account, payment, DNS, provider, socket or installer APIs.
import { createHash, randomBytes } from "node:crypto";

export const ACTIVATION_TTL_MS = 15 * 60_000;
const idPattern = /^[a-f0-9]{32}$/;
const secretPattern = /^[a-f0-9]{64}$/;
const customerPattern = /^fixture-[a-z0-9-]{1,32}$/;
const assetPattern = /^fixture-[a-z0-9-]{1,48}$/;
const hostPattern = /^d-[a-f0-9]{32}\.connect\.alink\.invalid$/;
const credentialPattern = /^MOCK_CONNECTOR_[a-f0-9]{64}$/;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const random = size => randomBytes(size).toString("hex");
const positiveSeq = value => Number.isSafeInteger(value) && value > 0;
const digest = value => createHash("sha256").update(value).digest("hex");
const endpoint = hostname => "https://" + hostname + "/mcp";
const denied = fn => { try { return fn(); } catch { return false; } };

function atomic(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Actor handles are pre-authenticated synthetic object identities supplied by
 * the harness, not an account API, wire body, bearer token or actual device proof. */
export function mockActivation({ db, actors, now = Date.now }) {
  const principals = new Map([...actors].map(([handle, claims]) => [handle, Object.freeze({ ...claims })]));
  const who = (handle, role) => {
    const principal = principals.get(handle);
    return principal?.role === role ? principal : undefined;
  };
  const nativeActor = handle => {
    const principal = who(handle, "native");
    return principal && matches(customerPattern, principal.customer) && matches(idPattern, principal.device)
      ? principal : undefined;
  };
  db.exec(`CREATE TABLE IF NOT EXISTS n38_entitlements (
    id TEXT PRIMARY KEY, customer TEXT NOT NULL, code_digest TEXT NOT NULL UNIQUE,
    expires INTEGER NOT NULL, tunnel_ref TEXT NOT NULL UNIQUE, dns_ref TEXT NOT NULL UNIQUE,
    route_ref TEXT NOT NULL UNIQUE, hostname TEXT NOT NULL UNIQUE, credential_digest TEXT NOT NULL UNIQUE,
    connector_credential TEXT, device TEXT, tunnel TEXT NOT NULL DEFAULT 'not_checked',
    mcp TEXT NOT NULL DEFAULT 'not_tested', observation_epoch INTEGER NOT NULL DEFAULT 0,
    tunnel_seq INTEGER NOT NULL DEFAULT 0, mcp_probe_seq INTEGER NOT NULL DEFAULT 0
  )`);
  const insert = db.prepare(`INSERT INTO n38_entitlements
    (id, customer, code_digest, expires, tunnel_ref, dns_ref, route_ref, hostname, credential_digest, connector_credential)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const find = db.prepare("SELECT * FROM n38_entitlements WHERE id=?");
  const bind = db.prepare(`UPDATE n38_entitlements SET device=?, connector_credential=NULL
    WHERE id=? AND customer=? AND code_digest=? AND expires>? AND device IS NULL AND connector_credential IS NOT NULL
    RETURNING id`);
  const purgeExpired = db.prepare(`UPDATE n38_entitlements SET connector_credential=NULL
    WHERE expires<=? AND device IS NULL AND connector_credential IS NOT NULL`);
  const observeTunnel = db.prepare(`UPDATE n38_entitlements
    SET mcp=CASE WHEN tunnel<>$outcome THEN 'not_tested' ELSE mcp END,
      observation_epoch=observation_epoch+CASE WHEN tunnel<>$outcome THEN 1 ELSE 0 END,
      mcp_probe_seq=CASE WHEN tunnel<>$outcome THEN 0 ELSE mcp_probe_seq END,
      tunnel=$outcome, tunnel_seq=$seq
    WHERE id=$id AND device=$device AND hostname=$hostname AND tunnel_ref=$tunnelRef AND tunnel_seq<$seq`);
  const observeMcp = db.prepare(`UPDATE n38_entitlements SET mcp=$outcome, mcp_probe_seq=$seq
    WHERE id=$id AND device=$device AND hostname=$hostname AND tunnel_ref=$tunnelRef
      AND tunnel='online' AND observation_epoch=$epoch AND mcp_probe_seq<$seq`);

  function status(row) {
    return Object.freeze({
      mode: "mock", source: "managed", id: row.id,
      activation: row.device ? "device_bound" : row.expires <= now() ? "expired" : "unactivated",
      tunnel: row.tunnel, mcp: row.mcp, observationEpoch: row.observation_epoch,
      ...(row.device && row.tunnel === "online" && row.mcp === "passed" ? { mcpUrl: endpoint(row.hostname) } : {}),
    });
  }

  return Object.freeze({
    preprovision(handle, options) {
      const { customer, tunnelRef, dnsRef, routeRef, hostname, connectorCredential } = options ?? {};
      if (!who(handle, "seller") || !matches(customerPattern, customer) || !matches(hostPattern, hostname) ||
          ![tunnelRef, dnsRef, routeRef].every(ref => matches(assetPattern, ref)) ||
          !matches(credentialPattern, connectorCredential)) return false;
      return denied(() => {
        const id = random(16), activationCode = random(32), expiresAt = now() + ACTIVATION_TTL_MS;
        insert.run(id, customer, digest(activationCode), expiresAt,
          tunnelRef, dnsRef, routeRef, hostname, digest(connectorCredential), connectorCredential);
        // Seller's local fixture handoff; no seller master key or connector credential in it.
        return Object.freeze({ mode: "mock", installer: "alink-mock-installer", entitlementId: id, activationCode, expiresAt });
      });
    },
    activate(handle, options) {
      const { id, code } = options ?? {};
      const principal = nativeActor(handle);
      if (!principal || !matches(idPattern, id) || !matches(secretPattern, code)) return false;
      return denied(() => atomic(db, () => {
        const row = find.get(id);
        const matched = bind.get(principal.device, id, principal.customer, digest(code), now());
        if (!matched) return false;
        return Object.freeze({ status: status(find.get(id)),
          connector: Object.freeze({ hostname: row.hostname, credential: row.connector_credential }),
        });
      }));
    },
    getStatus(handle, id) {
      const buyer = who(handle, "buyer");
      const native = nativeActor(handle);
      if (!matches(idPattern, id) || (!buyer && !native)) return false;
      return denied(() => {
        const row = find.get(id);
        return row && (buyer?.customer === row.customer || (native?.customer === row.customer && native.device === row.device))
          ? status(row) : false;
      });
    },
    expireUnused(handle) {
      return who(handle, "seller") ? denied(() => purgeExpired.run(now()).changes) : false;
    },
    reportTunnel(handle, options) {
      const { id, device, hostname, tunnelRef, outcome, observationSeq } = options ?? {};
      if (!who(handle, "observer") || !matches(idPattern, id) || !matches(idPattern, device) ||
          !matches(hostPattern, hostname) || !matches(assetPattern, tunnelRef) || !positiveSeq(observationSeq) ||
          !["online", "offline"].includes(outcome)) return false;
      return denied(() => observeTunnel.run({ id, device, hostname, tunnelRef, outcome, seq: observationSeq }).changes === 1);
    },
    reportMcp(handle, options) {
      const { id, device, hostname, tunnelRef, resource, observationEpoch, probeSeq, outcome } = options ?? {};
      if (!who(handle, "observer") || !matches(idPattern, id) || !matches(idPattern, device) ||
          !matches(hostPattern, hostname) || !matches(assetPattern, tunnelRef) || resource !== endpoint(hostname) ||
          !positiveSeq(observationEpoch) || !positiveSeq(probeSeq) || !["passed", "failed"].includes(outcome)) return false;
      return denied(() => observeMcp.run({
        id, device, hostname, tunnelRef, outcome, epoch: observationEpoch, seq: probeSeq,
      }).changes === 1);
    },
  });
}
