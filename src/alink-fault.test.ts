import assert from "node:assert/strict";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, access, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { initAlink, loadAlinkConfig, alinkEnvironment } from "./alink-home.js";
import { setDevspaceConfigValues } from "./user-config.js";
import { StaticTokenStore } from "./static-token-store.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { NativeDocumentJobs, type DocumentJobScope } from "./native-document-jobs.js";
import { DocumentCanceledBeforeCommitError } from "./native-document-executor.js";
import { nativePosixBootIdentity } from "./posix-boot-identity.js";
import { nativeRecoveryProbe } from "./windows-recovery-observer.js";
import { recoverCommandClaims } from "./command-claim-recovery.js";
import { recoverUndispatchedPosixAgentWork } from "./alink-posix-agent-recovery.js";
import { LocalAgentDaemonLock, localAgentDaemonPaths } from "./local-agent-daemon-lifecycle.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { WorkLedger } from "./work-ledger.js";
import Database from "better-sqlite3";
import ExcelJS from "exceljs";

test("macOS document worker crash releases only claims with a durable known outcome", {
  skip: process.platform !== "darwin", timeout: 30000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-document-crash-"));
  const state = join(root, "state");
  const names = ["running", "finalizing", "unrelated"];
  const scope = (name: string): DocumentJobScope => ({
    workspaceId: name, workspaceRoot: join(root, name), callerId: "fixture",
  });
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Sheet1").getCell("A1").value = "before";
  const original = Buffer.from(await workbook.xlsx.writeBuffer());
  for (const name of names) {
    const workspace = scope(name).workspaceRoot;
    await mkdir(join(workspace, ".git"), { recursive: true });
    await writeFile(join(workspace, "sample.xlsx"), original);
  }
  const fixture = `
    import {join} from "node:path";
    import {NativeDocumentExecutor} from "./native-document-executor.ts";
    import {NativeDocumentJobs} from "./native-document-jobs.ts";
    import {ProcessSessionManager} from "./process-sessions.ts";
    const [root, state] = process.argv.slice(1);
    const manager = new ProcessSessionManager({stateDir: state});
    const jobs = new NativeDocumentJobs({stateDir: state, workspaceClaims: {
      acquire: (...args) => manager.acquireDocumentClaim(...args),
      recover: ids => manager.recoverDocumentClaims(ids),
    }});
    const documents = new NativeDocumentExecutor();
    const blocked = new Promise(() => {});
    void manager.mutate(join(root, "unrelated"), async () => blocked);
    for (const [name, stage] of [["running", "working"], ["finalizing", "finalizing"]]) {
      const workspaceRoot = join(root, name);
      const scope = {workspaceId: name, workspaceRoot, callerId: "fixture"};
      const path = join(workspaceRoot, "sample.xlsx");
      const input = {action: "cell_set", path, cell: "A1", value: "after"};
      const reply = await jobs.submit({scope, path, input, requestKey: name, waitMs: 0}, (signal, onStage) =>
        documents.execute(path, input, {signal, onStage: async current => {
          await onStage(current);
          if (current === stage) { process.send({stage: name}); await blocked; }
        }}));
      process.send({name, id: reply.operationId});
    }
  `;
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", fixture, root, state], {
    cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const exit = once(child, "exit");
  void exit.catch(() => undefined);
  const dbPath = join(state, "devspace.sqlite");
  let manager: ProcessSessionManager | undefined;
  let jobs: NativeDocumentJobs | undefined;
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", text => { stderr += text; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit.catch(() => undefined);
    try { await jobs?.close(); }
    finally { manager?.shutdown(); await rm(root, { recursive: true, force: true }); }
  });
  const reached = new Set<string>();
  const ids = new Map<string, string>();
  await Promise.race([
    new Promise<void>(resolve => child.on("message", (message: { stage?: string; name?: string; id?: string }) => {
      if (message.stage) reached.add(message.stage);
      if (message.name && message.id) ids.set(message.name, message.id);
      if (reached.size === 2 && ids.size === 2) resolve();
    })),
    exit.then(([code, signal]) => { throw new Error(`Fixture exited early (${code ?? signal}): ${stderr}`); }),
    delay(8000, undefined, { ref: false }).then(() => { throw new Error(`Fixture did not reach both stages: ${[...reached]} ${stderr}`); }),
  ]);
  const claims = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.prepare(`select claim.id, link.operation_id from execution_claims claim
        left join alink_native_document_claims link on link.claim_id=claim.id order by claim.id`)
        .all() as { id: string; operation_id: string | null }[];
    } finally { db.close(); }
  };
  const prior = claims();
  assert.equal(prior.length, 3);
  assert.deepEqual(new Set(prior.map(row => row.operation_id)), new Set([ids.get("running"), ids.get("finalizing"), null]));
  manager = new ProcessSessionManager({ stateDir: state });
  const startJobs = () => new NativeDocumentJobs({ stateDir: state, workspaceClaims: {
    acquire: (...args) => manager!.acquireDocumentClaim(...args),
    recover: values => manager!.recoverDocumentClaims(values),
  } });
  const contender = startJobs();
  try {
    await assert.rejects(contender.query(ids.get("running")!, scope("running"), "status"), /Another Alink document coordinator/);
    assert.deepEqual(claims(), prior);
  } finally { await contender.close(); }
  assert.ok(child.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  jobs = startJobs();
  for (const [name, status] of [["running", "interrupted"], ["finalizing", "outcome_unknown"]]) {
    const receipt = await jobs.query(ids.get(name)!, scope(name), "status");
    assert.equal(receipt.durable, true);
    assert.equal(JSON.parse(receipt.result).status, status);
    assert.deepEqual(await readFile(join(scope(name).workspaceRoot, "sample.xlsx")), original);
  }
  const retained = prior.filter(row => row.operation_id !== ids.get("running"));
  assert.deepEqual(claims(), retained);
  await manager.mutate(scope("running").workspaceRoot, async () => undefined);
  await assert.rejects(manager.mutate(scope("finalizing").workspaceRoot, async () => undefined), /occupied/);
  await jobs.close();
  jobs = startJobs();
  await jobs.query(ids.get("finalizing")!, scope("finalizing"), "status");
  assert.deepEqual(claims(), retained);

  const path = join(scope("running").workspaceRoot, "sample.xlsx");
  const submission = { scope: scope("running"), path, waitMs: 1000,
    input: { action: "cell_set" as const, path, cell: "A1", value: "after" } };
  const cancelled = await jobs.submit({ ...submission, requestKey: "cancelled" }, async (_signal, onStage) => {
    await onStage("finalizing");
    throw new DocumentCanceledBeforeCommitError();
  });
  assert.equal(JSON.parse(cancelled.result).status, "cancelled");
  assert.deepEqual(claims(), retained);
  const uncertain = await jobs.submit({ ...submission, requestKey: "uncertain" }, async (_signal, onStage) => {
    await onStage("finalizing");
    throw new DOMException("commit may have started", "AbortError");
  });
  assert.equal(JSON.parse(uncertain.result).status, "outcome_unknown");
  assert.deepEqual(claims().filter(row => row.operation_id !== uncertain.operationId), retained);
  assert.ok(claims().some(row => row.operation_id === uncertain.operationId));
});

test("macOS Agent host death releases only unstarted work until verified prior-boot recovery", {
  skip: process.platform !== "darwin", timeout: 20_000,
}, async t => {
  const identity = nativePosixBootIdentity();
  assert.ok(identity);
  const root = await mkdtemp(join(tmpdir(), "alink-agent-crash-"));
  const state = join(root, "state"), cwd = join(root, "work"), other = join(root, "other");
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(other, ".git"), { recursive: true });
  const provider = `
    const fs = require('node:fs');
    const [ready, stop, exited] = process.argv.slice(1);
    const timer = setInterval(() => { if (fs.existsSync(stop)) finish(); }, 25);
    function finish() { clearInterval(timer); fs.writeFileSync(exited, 'exited'); }
    setTimeout(finish, 5000).unref();
    fs.writeFileSync(ready, 'ready');
  `;
  const fixture = `
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { join } from 'node:path';
    import { Result } from 'better-result';
    import { LocalAgentManager } from './local-agent-manager.ts';
    import { LocalAgentStore } from './local-agent-store.ts';
    import { LocalAgentRuntimePool } from './local-agent-runtime-pool.ts';
    import { LocalAgentDaemonLock, localAgentDaemonPaths } from './local-agent-daemon-lifecycle.ts';
    const [root, cwd, state, code] = process.argv.slice(1);
    const daemonLock = new LocalAgentDaemonLock(localAgentDaemonPaths(state), true);
    daemonLock.acquire();
    process.once('disconnect', () => daemonLock.release());
    const runtime = {
      provider: 'pi', isAlive: () => true, close: async () => {}, releaseSession: async () => {},
      async run(_input, callbacks) {
        await callbacks.onSessionId('fixture-session');
        await callbacks.onRequest();
        const child = spawn(process.execPath, ['--eval', code, join(root,'ready'), join(root,'stop'), join(root,'exited')], {stdio:'ignore'});
        await once(child, 'exit');
        callbacks.onProviderFinished();
        return Result.ok({provider:'pi', providerSessionId:'fixture-session', finalResponse:'completed', items:[]});
      }
    };
    const manager = new LocalAgentManager({
      store: new LocalAgentStore(state), pool: new LocalAgentRuntimePool(), loadProfiles: async () => [],
      allowedRoots: [cwd], posixAgentRecovery: true,
      subagents: {enabled: true, instructions: 'on-demand', providers: [{id:'pi', enabled:true}]},
      drivers: [{provider:'pi', reportsWorkLifecycle:true, runtimeKey: c => c.agentId, createRuntime: async () => Result.ok(runtime)}],
    });
    const started = await manager.start({target:'pi', workspaceRoot:cwd, workspaceId:'fixture', prompt:'fixture', taskKey:'once'});
    if (started.isErr()) throw started.error;
    const queued = await manager.start({target:'pi', workspaceRoot:cwd, workspaceId:'fixture', prompt:'queue', taskKey:'queue'});
    if (queued.isErr() || queued.value.status !== 'queued') throw Error('Expected queued Agent work.');
    process.send({agentId:started.value.id, queuedId:queued.value.id});
  `;
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", fixture, root, cwd, state, provider], {
    cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const exit = once(child, "exit");
  void exit.catch(() => undefined);
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", text => { stderr += text; });
  const exists = (name: string) => access(join(root, name)).then(() => true, () => false);
  const waitFor = async (name: string) => {
    for (let i = 0; i < 100; i++) {
      if (await exists(name)) return;
      await delay(35);
    }
    throw new Error(`Fixture did not write ${name}: ${stderr}`);
  };
  let manager: ProcessSessionManager | undefined;
  let ledger: WorkLedger | undefined;
  t.after(async () => {
    await writeFile(join(root, "stop"), "stop");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit.catch(() => undefined);
    if (await exists("ready")) await waitFor("exited");
    manager?.shutdown(); ledger?.close();
    await rm(root, { recursive: true, force: true });
  });
  const { agentId, queuedId } = await Promise.race([
    once(child, "message").then(([ids]) => ids as { agentId: string; queuedId: string }),
    exit.then(([code, signal]) => { throw new Error(`Agent fixture exited early (${code ?? signal}): ${stderr}`); }),
  ]);
  await waitFor("ready");
  ledger = new WorkLedger(state);
  const proof = ledger.db.prepare(`select a.claim_id,a.boot_id,a.machine_id,a.turn_id,c.checkout_root,e.id as execution_id
    from alink_posix_agent_claims a join execution_claims c on c.id=a.claim_id
    join console_executions e on e.id=a.agent_execution_id where c.agent_id=?`).get(agentId) as
    { claim_id: string; boot_id: string; machine_id: string; turn_id: number; checkout_root: string; execution_id: string };
  assert.ok(proof.turn_id > 0);
  assert.equal(proof.boot_id, identity.boot);
  assert.equal(proof.machine_id, identity.machine);
  const queued = ledger.db.prepare(`select w.id,e.id as execution_id from execution_waiters w
    join console_executions e on e.agent_id=w.agent_id where w.agent_id=?`).get(queuedId) as { id: string; execution_id: string };
  assert.ok(queued.id);
  const lease = new LocalAgentDaemonLock(localAgentDaemonPaths(state), true);
  assert.throws(() => lease.acquire(), /daemon is already running/);
  assert.ok(child.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  manager = new ProcessSessionManager({ stateDir: state, posixAgentRecovery: true });
  const store = new LocalAgentStore(state);
  try {
    const waitingAgent = store.create({ workspaceRoot: other, workspaceId: "fixture", profileName: "pi", provider: "pi" });
    const run = ledger.begin({ root: other, workspaceId: "fixture", workItemId: "agent-admission", runKey: "admission",
      title: "Staged admission fixture", origin: { entryPoint: "other_mcp", evidence: "server_entry" } });
    const execution = ledger.beginExecution({ runId: run.id, agentId: waitingAgent.id, provider: "pi" });
    const claim = manager.executionCoordinator!.acquire({ workspaceRoot: other, kind: "agent", agentId: waitingAgent.id });
    ledger.db.prepare(`insert into alink_posix_agent_claims (claim_id,agent_execution_id,machine_id,boot_id) values(?,?,?,?)`)
      .run(claim.id, execution, identity.machine, identity.boot);
    const turn = store.beginTurn(waitingAgent.id, { prompt: "staged, before dispatch" }).turn;

    lease.acquire();
    try {
      assert.equal(recoverUndispatchedPosixAgentWork(ledger.db), 2);
      assert.equal(recoverUndispatchedPosixAgentWork(ledger.db), 0);
    } finally { lease.release(); }
    assert.equal(ledger.execution(queued.execution_id).status, "cancelled");
    assert.equal(ledger.execution(queued.execution_id).usage_quality, "not_used");
    assert.equal(store.getById(queuedId)?.status, "stopped");
    assert.equal(store.getLatestTurn(queuedId)?.status, "stopped");
    assert.equal(store.getTurnById(turn.id)?.status, "stopped");
    assert.equal(ledger.execution(execution).status, "cancelled");
    assert.equal(manager.recoverTasks(cwd, "inspect", queued.id, "fixture").items[0]?.status, "released");
    assert.equal(manager.recoverTasks(other, "inspect", claim.id, "fixture").items[0]?.status, "released");
    assert.equal(ledger.db.prepare("select 1 from execution_waiters where id=?").get(queued.id), undefined);
  } finally { store.close(); }
  const unrelated = manager.executionCoordinator!.acquire({ workspaceRoot: other, kind: "agent" });
  const sameBoot = manager.recoverTasks(cwd, "recover", proof.claim_id).items[0];
  assert.equal(sameBoot?.reason, "POSIX_AGENT_SAME_BOOT_REQUIRES_RECONCILIATION");
  assert.equal(await exists("exited"), false);
  assert.equal(manager.recoverTasks(other, "recover", proof.claim_id).items[0]?.status, "not_found");
  assert.equal(manager.recoverTasks(cwd, "recover", proof.claim_id, "unrelated-client").items[0]?.status, "not_found");
  assert.equal(manager.recoverTasks(cwd, "inspect", proof.claim_id, "fixture").items[0]?.status, "quarantined");
  await assert.rejects(manager.mutate(cwd, async () => undefined), /occupied/);
  await writeFile(join(root, "stop"), "stop");
  await waitFor("exited");
  assert.equal(manager.recoverTasks(cwd, "recover", proof.claim_id).items[0]?.status, "quarantined");

  const recover = (action: "inspect" | "recover", posixBoot: typeof nativePosixBootIdentity) => recoverCommandClaims(ledger!.db, {
    action, root: proof.checkout_root, claimId: proof.claim_id, includePosixAgents: true,
  }, { ...nativeRecoveryProbe, posixBoot }).items[0];
  const otherBoot = () => ({ machine: identity.machine, boot: (identity.boot.startsWith("a") ? "b" : "a").repeat(64) });
  assert.equal(recover("recover", () => ({ ...otherBoot(), machine: "0".repeat(64) }))?.status, "quarantined");
  assert.equal(recover("inspect", otherBoot)?.status, "candidate");
  assert.equal(recover("recover", otherBoot)?.status, "released");
  assert.equal(recover("recover", otherBoot)?.status, "released");
  assert.equal(manager.recoverTasks(cwd, "recover", proof.claim_id, "unrelated-client").items[0]?.status, "not_found");
  assert.equal(manager.recoverTasks(cwd, "inspect", proof.claim_id, "fixture").items[0]?.status, "released");
  assert.equal(ledger.execution(proof.execution_id).status, "reconciliation_required");
  assert.equal((ledger.db.prepare("select status from local_agent_turns where id=?").get(proof.turn_id) as { status: string }).status, "failed");
  assert.deepEqual(ledger.db.prepare("select provider_session_id,control_state from local_agent_sessions where id=?").get(agentId),
    { provider_session_id: "fixture-session", control_state: "reconcile_required" });
  assert.equal((ledger.db.prepare("select count(*) n from alink_posix_agent_recoveries").get() as { n: number }).n, 3);
  assert.ok(ledger.db.prepare("select id from execution_claims where id=?").get(unrelated.id));
  await manager.mutate(cwd, async () => undefined);
  unrelated.release();
});

test("Alink real HTTP disconnect and host crash recover without command replay", {
  skip: process.platform !== "win32" || process.arch !== "x64", timeout: 90000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(),"alink-fault-"));
  const home=join(root,"data"), cwd=join(root,"workspace");
  await mkdir(join(cwd,".git"),{recursive:true});
  const env=alinkEnvironment({...process.env,ALINK_HOME:home});
  initAlink(env);
  const fakePi=join(root,"fake-pi.cjs"), piCommand=join(root,"fake-pi.cmd");
  await writeFile(fakePi,`
const a=process.argv.slice(2),id=a[a.indexOf("--session-id")+1];
const send=o=>process.stdout.write(JSON.stringify(o)+"\\n");
let active=false;
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
const q=JSON.parse(line),reply=data=>send({id:q.id,type:"response",success:true,data});
if(q.type==="get_state")reply({sessionId:id,isStreaming:active});
if(q.type==="prompt"){active=true;reply({disposition:"started"});}
if(q.type==="abort"){active=false;reply({});send({type:"agent_settled",aborted:true});}
if(q.type==="get_session_stats")reply({sessionId:id,tokens:{input:8,output:2,cacheRead:0,cacheWrite:0,total:10}});
});
`);
  await writeFile(piCommand,`@"${process.execPath}" "${fakePi}" %*\r\n`);
  const reserve=async()=>{const s=createServer().listen(0,"127.0.0.1");await once(s,"listening");return s;};
  const [a,b]=await Promise.all([reserve(),reserve()]);
  const port=(a.address() as {port:number}).port,adminPort=(b.address() as {port:number}).port;
  await Promise.all([a,b].map(s=>new Promise<void>((yes,no)=>s.close(e=>e?no(e):yes()))));
  setDevspaceConfigValues([
    {path:["server","port"],value:port},{path:["ui","liteAdminPort"],value:adminPort},
    {path:["workspaces","allowedRoots"],value:[cwd]},
    {path:["workspaces","liteRootRules"],value:[{path:cwd,read:true,write:true,delete:true,shell:true,agent:true}]},
    {path:["subagents"],value:{enabled:true,instructions:"on-demand",providers:[{id:"pi",enabled:true,writeMode:"read_only",env:{PI_COMMAND:piCommand}}]}},
    {path:["logging","level"],value:"silent"},
  ],env);
  const config=loadAlinkConfig(env),store=new StaticTokenStore(config.stateDir);
  const {token}=store.create({name:"fault",allowedTools:["exec_command","write_stdin","terminal_sessions","recover_tasks","agent_task"]});
  store.close();
  const mcp="http://127.0.0.1:"+port,admin="http://127.0.0.1:"+adminPort;
  const cli=fileURLToPath(new URL("./alink-cli.ts",import.meta.url));
  let child:ChildProcess|undefined, log="";
  const wait=async(check:()=>Promise<boolean>,label:string,rounds=100)=>{
    for(let i=0;i<rounds;i++){if(await check())return;await delay(100);}
    throw Error(label+" not confirmed: "+log.slice(-1200));
  };
  const start=async()=>{
    child=spawn(process.execPath,["--import",import.meta.resolve("tsx"),cli,"serve"],{cwd:root,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
    child.stdout?.on("data",x=>log=(log+x).slice(-4000));child.stderr?.on("data",x=>log=(log+x).slice(-4000));
    await wait(async()=>fetch(mcp+"/healthz",{signal:AbortSignal.timeout(500)}).then(r=>r.ok).catch(()=>false),"health");
  };
  const kill=async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){
      const closed=once(child,"exit"); child.kill("SIGKILL"); await closed;
    }
  };
  t.after(async()=>{await kill();await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
  const call=async(name:string,args:Record<string,unknown>,signal:AbortSignal=AbortSignal.timeout(10000))=>{
    const response=await fetch(mcp+"/mcp",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{cwd,...args}}}),signal});
    assert.equal(response.status,200);
    const raw=await response.text();return JSON.parse(raw.startsWith("event:")?raw.split("\n").find(l=>l.startsWith("data: "))!.slice(6):raw).result;
  };
  const result=async(name:string,args:Record<string,unknown>)=>{const r=await call(name,args);assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text);};
  const fileExists=(name:string)=>access(join(cwd,name)).then(()=>true,()=>false);
  await start();
  // Abort the real HTTP socket before the tool response, AFTER the child has
  // performed its first visible effect. No second submission is permitted.
  const abort=new AbortController();
  const cmd='powershell.exe -NoProfile -Command "Add-Content once.txt ONCE; Start-Sleep -Seconds 3; Set-Content done.txt DONE"';
  const disconnected=call("exec_command",{cmd,request_key:"lost-reply",yield_time_ms:5000},abort.signal);
  void disconnected.catch(()=>undefined);
  await wait(()=>fileExists("once.txt"),"first command effect");
  abort.abort();
  await assert.rejects(disconnected);
  await wait(async()=>{const s=await result("terminal_sessions",{action:"status",request_key:"lost-reply"});return s.status==="completed";},"durable completed receipt");
  assert.equal((await readFile(join(cwd,"once.txt"),"utf8")).trim(),"ONCE");
  assert.ok(await fileExists("done.txt"));
  assert.equal((await call("exec_command",{cmd,request_key:"lost-reply",yield_time_ms:100})).isError,true);
  assert.equal((await readFile(join(cwd,"once.txt"),"utf8")).trim(),"ONCE");
  // Real service process death during a Job-backed command, not a simulated
  // database row or a shutdown API. Only the child we spawned is killed.
  const crashCmd='powershell.exe -NoProfile -Command "Add-Content crash-once.txt START; Start-Sleep -Seconds 30; Set-Content late.txt LATE"';
  const running=await result("exec_command",{cmd:crashCmd,request_key:"crash",yield_time_ms:100});
  assert.equal(running.running,true);
  await wait(()=>fileExists("crash-once.txt"),"crash command effect");
  await kill(); await start();
  await wait(async()=>{const s=await result("terminal_sessions",{action:"status",request_key:"crash"});return s.status==="failed" && s.execution?.resource_state==="released";},"crash recovery receipt",200);
  assert.equal((await call("exec_command",{cmd:crashCmd,request_key:"crash",yield_time_ms:100})).isError,true);
  assert.equal((await readFile(join(cwd,"crash-once.txt"),"utf8")).trim(),"START");
  assert.equal(await fileExists("late.txt"),false);
  const next=await result("exec_command",{cmd:"echo RECOVERED",request_key:"fresh-after-crash",yield_time_ms:5000});
  assert.equal(next.exit_code,0);assert.match(next.output,/RECOVERED/);
  assert.deepEqual((await result("recover_tasks",{action:"inspect"})).items,[]);
  const db=new Database(join(config.stateDir,"devspace.sqlite"),{readonly:true});
  try{
    assert.equal((db.prepare("select count(*) n from execution_claims").get() as {n:number}).n,0);
    assert.equal((db.prepare("select count(*) n from managed_executions").get() as {n:number}).n,3);
  }finally{db.close();}
  const started=await result("agent_task",{action:"start",provider:"pi",prompt:"hold",request_key:"job-pi"});
  let agent:any;
  await wait(async()=>{
    agent=await result("agent_task",{action:"observe",agent_id:started.agent_id,wait_ms:0});
    if(!["starting","queued","running"].includes(agent.status))throw Error("Agent unexpectedly ended: "+JSON.stringify(agent));
    return agent.control?.actions?.includes("cancel")===true && !!agent.provider_turn_id;
  },"real managed Pi turn",200);
  const agentDb=new Database(join(config.stateDir,"devspace.sqlite"),{readonly:true});
  try{
    const managed=agentDb.prepare("select phase,resource_state,job_identity from managed_executions where kind='agent'").get() as {phase:string;resource_state:string;job_identity:string};
    assert.equal(managed.phase,"running");
    assert.equal(managed.resource_state,"held");
    assert.ok(managed.job_identity);
  }finally{agentDb.close();}
  assert.equal((await call("agent_task",{action:"cancel",agent_id:started.agent_id,request_key:"wrong-turn",expected_turn_id:"unrelated"})).isError,true);
  await result("agent_task",{action:"cancel",agent_id:started.agent_id,request_key:"real-cancel",expected_turn_id:agent.provider_turn_id});
  const stopped=await result("agent_task",{action:"observe",agent_id:started.agent_id,wait_ms:5000});
  assert.equal(stopped.status,"stopped",JSON.stringify(stopped));
  assert.equal(stopped.error_code,"PROVIDER_CANCELLED");
  const cancelledDb=new Database(join(config.stateDir,"devspace.sqlite"),{readonly:true});
  try{
    assert.deepEqual(cancelledDb.prepare(`select m.outcome, m.resource_state, e.status as ledger_status
      from managed_executions m join console_executions e on e.id=m.agent_execution_id where m.kind='agent'`).get(),
    {outcome:"cancelled",resource_state:"released",ledger_status:"cancelled"});
  }finally{cancelledDb.close();}
  assert.deepEqual((await result("recover_tasks",{action:"inspect"})).items,[]);
  const exit=once(child!,"exit");
  const shut=await fetch(admin+"/api/shutdown",{method:"POST",headers:{Authorization:"Bearer "+config.oauth.ownerToken},signal:AbortSignal.timeout(10000)});
  assert.equal(shut.status,200);await shut.json();assert.equal((await exit)[0],0);
});
