import assert from "node:assert/strict";
import test from "node:test";
import { isOwnSupervisorSpawn, sampleSupplemental, signalZeroLabel, summarizeWitness, witnessExitCode } from "./owned-exact-natural-exit-witness.mjs";

const node = "/fixture/node", adapter = "/fixture/owned-process-group.mjs";
const args = [adapter, "--alink-isolated-group-worker", "350"];
const options = { detached:true, stdio:["ignore","ignore","ignore","ipc"] };
test("matches only the exact detached inherited worker launch", () => {
  assert.equal(isOwnSupervisorSpawn(node, args, options, node, adapter), true);
  assert.equal(isOwnSupervisorSpawn(node, [adapter, args[1], "349"], options, node, adapter), false);
  assert.equal(isOwnSupervisorSpawn(node, args, { ...options, detached:false }, node, adapter), false);
  assert.equal(isOwnSupervisorSpawn(node, ["/fixture/unrelated", ...args.slice(1)], options, node, adapter), false);
  assert.equal(isOwnSupervisorSpawn(node, [...args, "extra"], options, node, adapter), false);
});
test("later EPERM to ESRCH is label-only and stops immediately at absence evidence", async () => {
  let clock=0, attempts=0;
  const observations=[];
  const count = await sampleSupplemental(() => {
    const labels=["EPERM","EPERM","ESRCH"];
    throw Object.assign(Error("sensitive fixture marker"), {code:labels[attempts++],pid:94872});
  }, label => observations.push(label), () => clock, async ms => { clock+=ms });
  assert.equal(count,3);
  assert.deepEqual(observations, ["supplemental-EPERM","supplemental-ESRCH"]);
  assert.equal(signalZeroLabel({code:"anything else"}),"other-error");
  assert.doesNotMatch(JSON.stringify(observations),/94872|sensitive/);
});
test("accepted or denied live observations never exceed twelve samples", async () => {
  let clock=0;
  const count = await sampleSupplemental(() => {}, () => {}, () => clock, async ms => { clock+=ms });
  assert.equal(count,12);
  assert.equal(clock,300);
});

const observed = { phases: [{ phase: "observer-parent-exit-callback", ms: 80 }], samples: 0 };
test("an observed trace with a signal and null exit status cannot normalize to zero", () => {
  const result = summarizeWitness(observed, null, "SIGTERM");
  assert.equal(result.status, "observed");
  assert.equal(result.inheritedExitCode, null);
  assert.equal(result.interrupted, true);
  assert.equal(witnessExitCode(result), 2);
  assert.equal(witnessExitCode(summarizeWitness(observed, null, null)), 2);
});
test("an observed trace is nonzero when a timeout or child error accompanies even real zero", () => {
  const timedOut = summarizeWitness(observed, 0, null, true);
  const errored = summarizeWitness(observed, 0, null, false, true);
  for (const result of [timedOut, errored]) {
    assert.equal(result.status, "observed");
    assert.equal(result.inheritedExitCode, 0);
    assert.equal(result.interrupted, true);
    assert.equal(witnessExitCode(result), 2);
  }
});
test("an actual nonzero child exit code is preserved, with or without a trace", () => {
  assert.equal(witnessExitCode(summarizeWitness(observed, 37, null, true)), 37);
  const unavailable = summarizeWitness(undefined, 23, "SIGTERM");
  assert.deepEqual(unavailable, { status: "observation-unavailable", inheritedExitCode: 23, interrupted: true });
  assert.equal(witnessExitCode(unavailable), 23);
});
test("only a validated observed trace with clean inherited zero returns zero", () => {
  const clean = summarizeWitness(observed, 0, null);
  assert.equal(clean.interrupted, false);
  assert.equal(witnessExitCode(clean), 0);
  const unavailable = summarizeWitness({ phases: [], samples: 0 }, 0, null);
  assert.deepEqual(unavailable, { status: "observation-unavailable", inheritedExitCode: 0, interrupted: false });
  assert.equal(witnessExitCode(unavailable), 2);
});
