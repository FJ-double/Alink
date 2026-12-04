// Isolated SQLite ownership witness; DatabaseSync is caller-owned. No paths or
// recovery API are accepted here. A pre-provisioned trusted fixture is required.
import { randomUUID } from "node:crypto";

const denied = () => Error("Synthetic ownership unavailable.");
const keyPattern = /^[a-f0-9]{32}$/;
const valid = v => Number.isSafeInteger(v) && v >= 0;
const quiet = work => { try { return work(); } catch { throw denied(); } };

function transact(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch {
    try { db.exec("ROLLBACK"); } catch { /* owner stays uncertain */ }
    throw denied();
  }
}

export function bootstrapEmptySyntheticLedger(db, fixtureId) {
  if (!keyPattern.test(fixtureId)) throw denied();
  // Explicit trusted bootstrap only. Never use this on ordinary reopen.
  quiet(() => transact(db, () => {
    db.exec(`CREATE TABLE connector_ownership(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      fixture TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK(generation>=0),
      high_time INTEGER NOT NULL CHECK(high_time>=0),
      blocked INTEGER NOT NULL CHECK(blocked IN (0,1)),
      owner TEXT,
      attempt TEXT,
      CHECK((owner IS NULL AND attempt IS NULL) OR (owner IS NOT NULL AND attempt IS NOT NULL))
    ) STRICT`);
    db.prepare("INSERT INTO connector_ownership VALUES (1,?,0,0,0,NULL,NULL)").run(fixtureId);
  }));
}

export function openSyntheticOwnership(db, fixtureId, { clock, startOwned }) {
  if (!keyPattern.test(fixtureId)) throw denied();
  // Never initialize or repair during open. Force a durable journal policy
  // without changing journal mode; FULL applies to the supplied connection.
  quiet(() => {
    db.exec("PRAGMA busy_timeout=150; PRAGMA synchronous=FULL");
    const mode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
    if (!["delete", "truncate", "persist", "wal"].includes(mode)) throw denied();
  });
  const owner = randomUUID();
  const get = () => {
    const row = db.prepare("SELECT * FROM connector_ownership WHERE singleton=1").get();
    if (!row || row.fixture !== fixtureId || !valid(row.generation) || !valid(row.high_time) ||
        ![0,1].includes(row.blocked) || (row.owner === null) !== (row.attempt === null)) throw denied();
    return row;
  };
  quiet(get);
  let local;
  const stickyBlock = () => db.prepare("UPDATE connector_ownership SET blocked=1 WHERE singleton=1").run();
  const sample = (row, now) => {
    if (!valid(now) || now < row.high_time) { stickyBlock(); return false; }
    if (now !== row.high_time) db.prepare("UPDATE connector_ownership SET high_time=? WHERE singleton=1").run(now);
    return row.blocked === 0;
  };
  const observe = now => quiet(() => transact(db, () => {
    const row = get();
    return sample(row, now) && (row.owner === null || (row.owner === owner && row.attempt === local?.attempt));
  }));
  const revoke = () => quiet(() => transact(db, () => { get(); stickyBlock(); }));
  const reserve = (generation, now) => quiet(() => {
    if (!valid(generation) || generation === 0 || local) throw denied();
    const attempt = randomUUID();
    const accepted = transact(db, () => {
      const row = get();
      if (!sample(row, now) || row.owner !== null || generation <= row.generation) return false;
      const n = db.prepare(`UPDATE connector_ownership SET generation=?,owner=?,attempt=?
        WHERE singleton=1 AND fixture=? AND generation=? AND owner IS NULL AND blocked=0`)
        .run(generation, owner, attempt, fixtureId, row.generation).changes;
      if (n !== 1) throw denied();
      return true;
    });
    if (!accepted) throw denied();
    // Released only by this exact in-memory closure. No proof input, database
    // owner lookup, externally constructible capability, or timeout release.
    local = { attempt, generation };
    return () => quiet(() => {
      if (local?.attempt !== attempt || local?.generation !== generation) throw denied();
      transact(db, () => {
        get();
        const n = db.prepare(`UPDATE connector_ownership SET owner=NULL,attempt=NULL
          WHERE singleton=1 AND fixture=? AND generation=? AND owner=? AND attempt=?`)
          .run(fixtureId, generation, owner, attempt).changes;
        if (n !== 1) throw denied();
      });
      local = undefined;
    });
  });
  return fenceSyntheticConnector({ ledger: { observe, revoke, reserve }, clock, startOwned });
}

/** An adapter for V3's exact existing synthetic start/clock interface.
 * Only the direct closed promise from the same trusted handle can release
 * the reservation. This witness cannot validate the native proof itself.
 */
function fenceSyntheticConnector({ ledger, clock, startOwned }) {
  let denyLocal = false, releaseAllowed = true;
  const sample = () => {
    if (denyLocal) throw denied();
    let now;
    try { now = clock(); } catch { now = undefined; }
    if (denyLocal || !ledger.observe(now) || denyLocal) throw denied();
    return now;
  };
  return Object.freeze({
    clock: sample,
    revoke: () => {
      denyLocal = true;
      try { ledger.revoke(); } catch { releaseAllowed = false; throw denied(); }
    },
    startOwned: async lease => {
      const { generation, expiresAt } = lease;
      const now = sample();
      if (!valid(expiresAt) || now >= expiresAt || denyLocal) throw denied();
      const release = ledger.reserve(generation, now);
      if (denyLocal) throw denied();
      let owned;
      try { owned = await startOwned(lease); } catch { throw denied(); }
      if (!owned || typeof owned.stop !== "function" || !(owned.closed instanceof Promise)) throw denied();
      const closed = owned.closed.then(() => { if (!releaseAllowed) throw denied(); release(); }, () => { throw denied(); });
      void closed.catch(() => {});
      return Object.freeze({ stop: () => owned.stop(), closed });
    },
  });
}
