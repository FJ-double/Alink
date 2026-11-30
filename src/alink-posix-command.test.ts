import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,mkdir,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as delay} from "node:timers/promises";
import {ProcessSessionManager} from "./process-sessions.js";
import {WorkLedger} from "./work-ledger.js";
import {nativePosixBootIdentity} from "./posix-boot-identity.js";

test("POSIX commands preserve an exact boot receipt and quarantine surviving group members",{
  skip:!["darwin","linux"].includes(process.platform),timeout:20000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"alink-posix-"));
  const root=join(dir,"work"),state=join(dir,"state");
  await mkdir(join(root,".git"),{recursive:true});
  const manager=new ProcessSessionManager({stateDir:state,posixCommandRecovery:true});
  const ledger=new WorkLedger(state);
  t.after(async()=>{manager.shutdown();ledger.close();await delay(3200);await rm(dir,{recursive:true,force:true});});
  const native=nativePosixBootIdentity();assert.ok(native);
  const run=(key:string)=>ledger.begin({root,workspaceId:"posix",workItemId:"posix",runKey:key,title:key,
    origin:{entryPoint:"other_mcp",evidence:"server_entry"}});
  const exec=(key:string,command:string)=>manager.start({workspaceId:"posix",workspaceRoot:root,cwd:root,command,
    workRunId:run(key).id,requestKey:key,yieldTimeMs:5000});
  const normal=await exec("normal","printf POSIX_OK");
  assert.equal(normal.exitCode,0);assert.match(normal.output,/POSIX_OK/);
  assert.equal((ledger.db.prepare("select count(*) n from alink_posix_command_claims").get() as {n:number}).n,0);
  const background=await exec("background","sleep 3 </dev/null >/dev/null 2>&1 &");
  assert.equal(background.running,false);
  assert.match(background.output,/claim retained/);
  const claim=ledger.db.prepare("select claim_id,boot_id,machine_id from alink_posix_command_claims").get() as {claim_id:string;boot_id:string;machine_id:string};
  assert.equal(claim.boot_id,native.boot);assert.equal(claim.machine_id,native.machine);
  assert.equal(manager.recoverTasks(root,"recover",claim.claim_id).items[0]?.reason,"POSIX_SAME_BOOT_REQUIRES_RECONCILIATION");
  await assert.rejects(exec("blocked","echo DO_NOT_RUN"),/occupied/);
});
