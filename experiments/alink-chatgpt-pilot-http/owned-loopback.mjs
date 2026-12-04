// Dormant localhost-only test owner. Not imported by any Alink runtime.
import { TTL } from "../alink-chatgpt-pilot-grants/grants.mjs";
import { openPinnedSyntheticFile } from "../alink-chatgpt-pilot-sdk/pinned-fixture.mjs";
import { startOAuthLoopback } from "./oauth-loopback.mjs";

function monotonicEpoch() {
  const epoch = Date.now(), start = performance.now();
  return () => epoch + Math.floor(performance.now() - start);
}
function after(ms, callback) {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
}

export async function startOwnedPilotLoopback({
  db, owner, callback, marker, endsAt, now: clock = monotonicEpoch(), schedule = after,
}) {
  if (typeof clock !== "function" || typeof schedule !== "function") throw Error("invalid pilot clock");
  let last = clock();
  if (!Number.isSafeInteger(last) || !Number.isSafeInteger(endsAt) || endsAt <= last ||
      endsAt - last > TTL.pilot) throw Error("invalid pilot deadline");
  function now() {
    let observed;
    try { observed = clock(); } catch { observed = endsAt; }
    last = Math.max(last, Number.isSafeInteger(observed) ? observed : endsAt);
    return last;
  }
  const file = await openPinnedSyntheticFile(marker);
  let edge, closing, cancelTimer;
  const closed = Promise.withResolvers();
  void closed.promise.catch(() => {});
  function close() {
    if (closing) return closing;
    // close() unpublishes the OAuth edge and starts closing both listeners
    // synchronously, before awaiting sockets or the descriptor.
    const listeners = edge.close();
    const cancel = cancelTimer;
    cancelTimer = undefined;
    closing = (async () => {
      try {
        try { cancel?.(); }
        finally { await listeners; }
      } finally { await file.close(); }
    })();
    closing.then(closed.resolve, closed.reject);
    return closing;
  }
  function arm() {
    const remaining = endsAt - now();
    if (remaining <= 0) { void close(); return; }
    const cancel = schedule(remaining, () => {
      cancelTimer = undefined;
      if (!closing) {
        try { arm(); } catch { void close(); }
      }
    });
    if (typeof cancel !== "function") throw Error("invalid pilot timer");
    if (closing) cancel();
    else cancelTimer = cancel;
  }
  try {
    edge = await startOAuthLoopback({ db, owner, callback, marker, endsAt, now, readFixture: file.read });
    arm();
    if (closing) { await closing; throw Error("pilot expired before start"); }
  } catch (error) {
    if (edge) await close();
    else await file.close();
    throw error;
  }
  return Object.freeze({
    origin: edge.origin, innerOrigin: edge.innerOrigin, readCount: edge.readCount,
    fixturePath: file.path, descriptorClosed: file.isClosed, closed: closed.promise, close,
    approveLocal: edge.approveLocal,
    revokeLocal(actor, familyId) {
      if (closing || !edge.revokeLocal(actor, familyId)) return false;
      void close(); // Persisted revoke precedes logical closure; await closed for physical proof.
      return true;
    },
  });
}
