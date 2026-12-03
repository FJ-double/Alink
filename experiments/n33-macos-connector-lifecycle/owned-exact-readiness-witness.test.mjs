import assert from "node:assert/strict";
import test from "node:test";
import { describeProbe, exactReadyWorker, finishReadiness } from "./owned-exact-readiness-witness.mjs";
import { witnessExitCode } from "./owned-exact-natural-exit-witness.mjs";

const node = "/fixture/node", adapter = "/fixture/owned-process-group.mjs";
const args = [adapter, "--alink-isolated-group-worker", "200"];
const opts = { detached: true, stdio:["ignore","ignore","ignore","ipc"] };
test("only the readiness fixture's exact existing supervisor invocation is admitted", () => {
  assert.equal(exactReadyWorker(node,args,opts,node,adapter),true);
  assert.equal(exactReadyWorker(node,[adapter,args[1],"350"],opts,node,adapter),false);
  assert.equal(exactReadyWorker(node,args,{...opts,detached:false},node,adapter),false);
  assert.equal(exactReadyWorker(node,[...args,"extra"],opts,node,adapter),false);
});
const phase = (phase, ms) => ({ phase, ms });
const observed = (label, probe) => ({
  phases:[phase("owned-supervisor-spawned",0),phase("group-ready",20),
    phase("observer-parent-exit-callback",80),phase("original-"+label,80)],
  samples:0, firstProbe:{...probe,ms:80},
});
test("first syscall refusal and supplemental labels cannot normalize the original failure", () => {
  const error=Object.assign(Error("PRIVATE_MARKER arbitrary-path"),{
    code:"EPERM",errno:-1,syscall:"kill",pid:987654,errorContext:"do-not-echo",
  });
  const trace=observed("EPERM",describeProbe(error));
  trace.firstRefusal=trace.firstProbe;
  trace.phases.push(phase("supplemental-ESRCH",110));
  trace.samples=1;
  const result=finishReadiness(trace,7,null);
  assert.equal(result.status,"observed");
  assert.deepEqual(result.firstProbe,{label:"EPERM",code:"EPERM",errno:-1,syscall:"kill",ms:80});
  assert.equal(witnessExitCode(result),7);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_MARKER|arbitrary-path|987654|do-not-echo/);
  assert.equal(witnessExitCode(finishReadiness(trace,0,null)),2);
});
test("clean zero requires a scope-consistent trace; signal and timeout never pass", () => {
  const trace=observed("ESRCH",describeProbe({code:"ESRCH",errno:-3,syscall:"kill"}));
  assert.equal(witnessExitCode(finishReadiness(trace,0,null)),0);
  assert.equal(witnessExitCode(finishReadiness(trace,null,"SIGTERM")),2);
  assert.equal(witnessExitCode(finishReadiness(trace,0,null,true)),2);
  trace.phases.splice(2,0,phase("connector-started",40));
  assert.equal(finishReadiness(trace,0,null).status,"observation-unavailable");
});
test("absent or non-owned observations keep even a real nonzero exit intact", () => {
  const result=finishReadiness(undefined,59,null);
  assert.deepEqual(result,{status:"observation-unavailable",inheritedExitCode:59,interrupted:false});
  assert.equal(witnessExitCode(result),59);
});
