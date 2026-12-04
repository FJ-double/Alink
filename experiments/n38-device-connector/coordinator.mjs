// Isolated entitlement/connector acceptance experiment. No production wiring.
const fields = ["issuer", "audience", "entitlementId", "installationId", "deviceId", "publicHost", "gateway"];
const refused = Object.freeze({ phase: "refused", publicReady: false });
const disabled = Object.freeze({ phase: "disabled", publicReady: false });
const phases = new Set(["unsupported", "idle", "starting", "running", "stopping", "failed"]);
const unknown = () => ({ stop: async () => {}, closed: new Promise(() => {}) });
const own = Object.prototype.hasOwnProperty;
const canonicalId = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const fixedHost = /^d-[a-f0-9]{32}\.connect\.alink\.invalid$/;

/** verify is a synthetic authenticated transport boundary, not a real verifier.
 * No caller/body DTO should be given directly to validateLease or startOwned.
 * startOwned must resolve an owned handle; an unclassified rejection locks out
 * this fixture permanently because a process may already have been spawned.
 */
export function makeDeviceConnector({ scope, verify, startOwned, makeConnector, clock }) {
  if (scope.issuer !== "fixture:broker" || scope.audience !== "fixture:device-connector" ||
      !canonicalId(scope.entitlementId) || !canonicalId(scope.installationId) ||
      !canonicalId(scope.deviceId) || !fixedHost.test(scope.publicHost) ||
      scope.publicHost !== "d-" + scope.deviceId + ".connect.alink.invalid" ||
      scope.gateway !== "local-mcp-gateway") throw Error("Invalid synthetic entitlement scope.");
  const expected = Object.freeze(Object.fromEntries(fields.map(k => [k, scope[k]])));
  let epoch = 0, highTime = -1, generation = 0, expires = Infinity, pending, terminal = false;
  let controller;

  const stop = () => {
    // Queue after a currently executing transport or native-start callback,
    // never await reentrant calls on themselves.
    queueMicrotask(() => { void Promise.resolve().then(() => controller.disconnect()).catch(() => {}); });
  };
  const revoke = () => {
    if (!terminal) { terminal = true; epoch++; stop(); }
    return disabled;
  };
  const time = () => {
    let value;
    try { value = clock(); } catch { revoke(); return Infinity; }
    if (!Number.isSafeInteger(value) || value < 0) { revoke(); return Infinity; }
    highTime = Math.max(value, highTime);
    if (highTime >= expires) revoke();
    return highTime;
  };
  const status = () => {
    time();
    if (terminal) return disabled;
    const phase = controller.status().phase;
    return Object.freeze({ phase: phases.has(phase) ? phase : "failed", publicReady: false });
  };
  controller = makeConnector({
    deviceId: expected.deviceId, expectedPublicHost: expected.publicHost, now: time,
    validateLease: async proof => {
      if (!proof || proof !== pending || proof.epoch !== epoch || terminal) throw Error("Refused.");
      const { claims } = proof;
      if (time() >= claims.expiresAt || terminal || proof.epoch !== epoch || claims.generation <= generation) throw Error("Refused.");
      generation = claims.generation;
      expires = claims.expiresAt;
      return {
        version: 1, deviceId: claims.deviceId, generation: claims.generation,
        publicHost: claims.publicHost, gateway: claims.gateway, expiresAt: claims.expiresAt, token: claims.token,
      };
    },
    startOwned: async lease => {
      // Let the owning controller install its pending-start barrier before any
      // injected adapter can synchronously call status or revoke.
      await Promise.resolve();
      if (terminal || time() >= lease.expiresAt) throw Error("Refused before spawn.");
      try { return await startOwned(lease); }
      catch {
        // No positive no-child evidence: do not release the ownership slot.
        revoke();
        return unknown();
      }
    },
  });
  const connect = async handle => {
    time();
    if (terminal) return disabled;
    const current = controller.status();
    if (pending || current.reason === "stop-unconfirmed" || !["idle", "failed"].includes(current.phase)) return refused;
    const proof = { epoch, claims: null };
    pending = proof; // lock before the injected verifier can reenter
    try {
      const claims = await verify(handle);
      const now = time();
      if (terminal || pending !== proof || epoch !== proof.epoch || !claims ||
          !fields.every(k => own.call(claims, k) && claims[k] === expected[k]) ||
          claims.version !== 1 || !Number.isSafeInteger(claims.generation) || claims.generation <= generation ||
          !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now || claims.expiresAt - now > 3600000 ||
          typeof claims.token !== "string" || !/^FIXTURE_[a-f0-9]{64}$/.test(claims.token)) return terminal ? disabled : refused;
      proof.claims = Object.freeze({
        ...expected, version: 1, generation: claims.generation, expiresAt: claims.expiresAt, token: claims.token,
      });
      await controller.connect(proof);
      return status();
    } catch { return terminal ? disabled : refused; }
    finally { if (pending === proof) pending = undefined; proof.claims = null; }
  };
  const disconnect = async () => {
    time();
    if (terminal) return disabled;
    ++epoch;
    try { await controller.disconnect(); } catch { revoke(); }
    return status();
  };
  return Object.freeze({ connect, disconnect, revoke, status });
}
