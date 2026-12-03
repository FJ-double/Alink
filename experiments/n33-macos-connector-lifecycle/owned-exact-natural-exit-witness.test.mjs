import assert from "node:assert/strict";
import test from "node:test";
import { isOwnSupervisorSpawn, sampleSupplemental, signalZeroLabel } from "./owned-exact-natural-exit-witness.mjs";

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
