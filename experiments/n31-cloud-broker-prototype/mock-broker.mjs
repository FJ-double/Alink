import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

const SUFFIX = "connect.alink.invalid";
const ENROLL_MS = 10 * 60_000, LEASE_MS = 5 * 60_000, HEARTBEAT_MS = 30_000;
const secret = () => randomBytes(32).toString("base64url");
const hash = x => createHash("sha256").update(x).digest();
const code = () => randomBytes(5).toString("hex").toUpperCase();
function expect(ok, label) { if (!ok) throw new Error(label); }

function fakeCloud() {
  const tunnels = new Map(), dns = new Map(), ingress = new Map(), local = new Map();
  const fault = { value: null };
  const log = [];
  function fail(stage) {
    if (fault.value === stage) { fault.value = null; throw new Error("indeterminate provider response"); }
  }
  function owns(row, id) { return row?.owner === id; }
  return {
    tunnels, dns, ingress, local, fault, log,
    ensureTunnel(d) {
      expect(!tunnels.has(d.id) || owns(tunnels.get(d.id), d.id), "tunnel ownership conflict");
      if (!tunnels.has(d.id)) tunnels.set(d.id, { owner: d.id, token: "MOCK_ONLY_" + secret() });
      fail("tunnel-write");
    },
    ensureIngress(d) {
      expect(owns(tunnels.get(d.id), d.id), "missing owned tunnel");
      const existing = ingress.get(d.host);
      expect(!existing || owns(existing, d.id), "ingress ownership conflict");
      ingress.set(d.host, { owner: d.id, gateway: "local-mcp-gateway", enabled: true });
      fail("ingress-write");
    },
    ensureDns(d) {
      expect(owns(ingress.get(d.host), d.id), "missing owned ingress");
      const existing = dns.get(d.host);
      expect(!existing || owns(existing, d.id), "DNS ownership conflict");
      dns.set(d.host, { owner: d.id, endpoint: "mock-tunnel:" + d.id });
      fail("dns-write");
    },
    leaseToken(d) { return tunnels.get(d.id)?.owner === d.id ? tunnels.get(d.id).token : undefined; },
    connectorObservation(d, now) {
      const row = local.get(d.id);
      return !!row && row.generation === d.generation && row.expiry > now && row.running;
    },
    reply(d, path, now) {
      const gate = ingress.get(d.host);
      if (!owns(dns.get(d.host), d.id) || !owns(gate, d.id) || !gate.enabled ||
          !this.connectorObservation(d, now)) return { status: 503 };
      if (path === "/mcp") return { status: 401, authority: "oauth", resource: "https://" + d.host + "/mcp" };
      if (path === "/.well-known/oauth-protected-resource/mcp") return { status: 200, resource: "https://" + d.host + "/mcp" };
      return { status: 404 };
    },
    stopLocal(d) {
      const row = local.get(d.id);
      if (row && row.generation === d.generation) row.running = false;
      log.push(["stop-local", d.id]);
    },
    disableIngress(d) {
      const row = ingress.get(d.host);
      if (owns(row, d.id)) row.enabled = false;
      log.push(["disable-ingress", d.id]);
    },
    disconnect(d) { fail("disconnect"); log.push(["disconnect", d.id]); },
    removeDns(d) { if (owns(dns.get(d.host), d.id)) dns.delete(d.host); },
    removeIngress(d) { if (owns(ingress.get(d.host), d.id)) ingress.delete(d.host); },
    removeTunnel(d) { if (owns(tunnels.get(d.id), d.id)) tunnels.delete(d.id); }
  };
}

function broker(store, provider, now) {
  const devices = store.devices;
  const enrollments = store.enrollments;
  const indexes = store.indexes;
  const invited = store.invitedAccounts;
  function nativeAuth(id, proof) {
    const d = devices.get(id);
    const candidate = typeof proof === "string" && /^[A-Za-z0-9_-]{43}$/.test(proof) ? hash(proof) : null;
    expect(d && candidate && timingSafeEqual(candidate, d.proofHash), "device authentication failed");
    return d;
  }
  function deviceOwner(id, actor) {
    const d = devices.get(id);
    expect(d && d.account === actor && invited.has(actor), "device ownership required");
    return d;
  }
  function observed(d) {
    if (!d.ack || !d.expiry || d.expiry <= now() || now() - d.lastHeartbeat >= HEARTBEAT_MS ||
      !provider.connectorObservation(d, now())) return false;
    const mcp = provider.reply(d, "/mcp", now());
    const pr = provider.reply(d, "/.well-known/oauth-protected-resource/mcp", now());
    const admin = provider.reply(d, "/api/settings", now());
    const exact = "https://" + d.host + "/mcp";
    return mcp.status === 401 && mcp.authority === "oauth" && mcp.resource === exact &&
      pr.status === 200 && pr.resource === exact && admin.status === 404;
  }
  function state(d) {
    const verified = d.phase === "active" && observed(d);
    let ui = "provisioning";
    if (d.phase === "awaiting_approval") ui = "invitation_needed";
    if (d.phase === "revoked" || d.phase === "expired") ui = "revoked";
    if (d.phase === "active") ui = verified ? "online" : "offline";
    return { mode: "mock", state: ui, verified,
      ...(d.phase === "active" ? { publicMcpUrl: "https://" + d.host + "/mcp" } : {}),
      ...(d.ack ? { lastHeartbeat: new Date(d.lastHeartbeat).toISOString() } : {}),
      ...(d.phase === "revoked" ? { cleanupPending: !d.cleanupComplete } : {}) };
  }
  function cleanup(d) {
    if (d.cleanupComplete) return state(d);
    try {
      provider.disableIngress(d);
      provider.removeDns(d);
      provider.disconnect(d);
      provider.removeIngress(d);
      provider.removeTunnel(d);
      d.cleanupComplete = true;
    } catch {
      d.cleanupComplete = false; // desired state remains revoked; reconcile later.
    }
    return state(d);
  }
  function advance(d) {
    if (d.phase === "revoked") return cleanup(d);
    if (d.phase === "awaiting_approval" || d.phase === "expired" || d.phase === "active") return state(d);
    if (d.enrollExpiry <= now()) { d.phase = "revoked"; ++d.generation; return cleanup(d); }
    if (!d.authorizedToProvision) return state(d);
    if (d.phase === "awaiting_connector" && d.ack && observed(d)) { d.phase = "active"; return state(d); }
    try {
      if (d.phase === "approved") { provider.ensureTunnel(d); d.phase = "tunnel"; }
      if (d.phase === "tunnel") { provider.ensureIngress(d); d.phase = "ingress"; }
      if (d.phase === "ingress") {
        provider.ensureDns(d);
        d.phase = "awaiting_connector";
        d.expiry = now() + LEASE_MS;
      }
    } catch { return state(d); }  // Unknown writes retried from durable intent, never marked online.
    return state(d);
  }
  return {
    begin({ operation, proofHash }) {
      expect(/^[a-f0-9]{32}$/.test(operation) && /^[a-f0-9]{64}$/.test(proofHash), "invalid enrollment binding");
      const prior = indexes.get(operation);
      if (prior) {
        expect(prior.proofHash.toString("hex") === proofHash && prior.enrollExpiry > now(),
          "enrollment retry binding changed or expired");
        return { id: prior.id, comparisonCode: prior.userCode, expiresAt: prior.enrollExpiry, mode: "mock" };
      }
      expect([...devices.values()].filter(d => d.phase === "awaiting_approval" && d.enrollExpiry > now()).length < 32,
        "mock enrollment limit");
      let userCode;
      do { userCode = code(); } while (enrollments.has(userCode));
      const id = randomBytes(16).toString("hex");
      const d = { id, userCode, proofHash: Buffer.from(proofHash, "hex"),
        host: "d-" + id + "." + SUFFIX, enrollExpiry: now() + ENROLL_MS,
        phase: "awaiting_approval", generation: 1 };
      devices.set(id, d); enrollments.set(userCode, d); indexes.set(operation, d);
      return { id, comparisonCode: userCode, expiresAt: d.enrollExpiry, mode: "mock" };
    },
    approveBrowser(actor, comparisonCode) {
      expect(invited.has(actor), "operator invitation required");
      const d = enrollments.get(comparisonCode);
      expect(d && d.enrollExpiry > now() && d.phase === "awaiting_approval", "approval expired or already consumed");
      expect(![...devices.values()].some(x => x.account === actor && !["revoked","expired"].includes(x.phase)),
        "one pilot device per account");
      d.account = actor; d.phase = "approved";
      enrollments.delete(comparisonCode);
      return { mode: "mock", state: "provisioning", verified: false };
    },
    claim(id, proof) {
      const d = nativeAuth(id, proof);
      if (d.phase === "approved") d.authorizedToProvision = true;
      advance(d);
      if (d.phase !== "awaiting_connector" || d.ack || d.expiry <= now()) return state(d);
      const token = provider.leaseToken(d);
      expect(typeof token === "string" && token.startsWith("MOCK_ONLY_"), "missing owned connector credential");
      return { mode: "mock", state: state(d), privateLease: {
        version: 1, deviceId: id, generation: d.generation, publicHost: d.host,
        gateway: "local-mcp-gateway", expiresAt: d.expiry, token
      }};
    },
    acknowledge(id, proof, generation) {
      const d = nativeAuth(id, proof);
      expect(d.phase === "awaiting_connector" && d.generation === generation && d.expiry > now(),
        "stale connector lease");
      expect(provider.connectorObservation(d, now()), "no owned connector observed");
      d.ack = true; d.lastHeartbeat = now();
      if (observed(d)) d.phase = "active"; // No URL yet if ingress/auth health fails.
      return state(d);
    },
    heartbeat(id, proof, generation) {
      const d = nativeAuth(id, proof);
      expect(["active", "awaiting_connector"].includes(d.phase) && d.ack &&
        d.generation === generation && d.expiry > now(), "stale device heartbeat");
      d.lastHeartbeat = now();
      if (observed(d)) d.phase = "active";
      return state(d);
    },
    status(id, proof) { return state(nativeAuth(id, proof)); },
    ownerStatus(id, actor) { return state(deviceOwner(id, actor)); },
    disableLocal(id, proof) {
      const d = nativeAuth(id, proof);
      provider.stopLocal(d);
      if (d.phase !== "revoked") { d.phase = "revoked"; ++d.generation; }
      return cleanup(d);
    },
    disableViaOwner(id, actor) {
      const d = deviceOwner(id, actor);
      if (d.phase !== "revoked") { d.phase = "revoked"; ++d.generation; }
      return cleanup(d);
    },
    reconcile() {
      for (const d of devices.values()) {
        if (d.phase === "awaiting_approval" && d.enrollExpiry <= now()) {
          d.phase = "expired"; enrollments.delete(d.userCode);
        } else if (d.phase !== "active") advance(d);
      }
    }
  };
}

export { broker, fakeCloud, secret, hash, ENROLL_MS, HEARTBEAT_MS };
