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
import Database from "better-sqlite3";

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
  assert.ok(!["starting","queued","running"].includes(stopped.status),JSON.stringify(stopped));
  assert.deepEqual((await result("recover_tasks",{action:"inspect"})).items,[]);
  const exit=once(child!,"exit");
  const shut=await fetch(admin+"/api/shutdown",{method:"POST",headers:{Authorization:"Bearer "+config.oauth.ownerToken},signal:AbortSignal.timeout(10000)});
  assert.equal(shut.status,200);await shut.json();assert.equal((await exit)[0],0);
});
