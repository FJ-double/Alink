import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PiCliDriver, piCliArgs, piSessionUsage } from "./local-agent-pi-cli.js";
import type { AgentUsageObservation } from "./agent-usage.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerLiteAgentTool } from "./tool-surfaces/lite-agent.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { ProcessSessionManager } from "./process-sessions.js";
import type { ServerConfig } from "./config.js";

test("Pi CLI exact session, restricted tools and cumulative token normalization",async t=>{
  const root=await mkdtemp(join(tmpdir(),"alink-pi-test-"));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const workspace=join(root,"workspace"), state=join(root,"state");
  await mkdir(workspace);
  const script=join(root,"fake-pi.cjs");
  await writeFile(script,`
const fs=require("node:fs"),path=require("node:path"),rl=require("node:readline");
const a=process.argv.slice(2),get=k=>a[a.indexOf(k)+1];
const dir=get("--session-dir"), resumed=a.includes("--session"), id=resumed?path.basename(get("--session")).slice(8,-6):get("--session-id");
const file=path.join(dir,"fixture_"+id+".jsonl");
let turn=resumed?Number(fs.readFileSync(file,"utf8")):0;
let active=false;
if(!a.includes("--no-extensions")||!a.includes("--no-mcp")||get("--tools")!=="read,grep,find,ls")process.exit(8);
const send=o=>process.stdout.write(JSON.stringify(o)+"\\n");
rl.createInterface({input:process.stdin}).on("line",line=>{
 const q=JSON.parse(line),reply=data=>send({id:q.id,type:"response",success:true,data});
 if(q.type==="get_state")reply({sessionId:id,isStreaming:false});
 else if(q.type==="prompt"){
  if(q.message==="hold"){active=true;reply({disposition:"started"});return;}
  if(q.message==="oversized"){reply({disposition:"started"});process.stdout.write("x".repeat(8_000_001));return;}
  if(q.message==="fragmented"){
   reply({disposition:"started"});
   const text="历🙂\\n".repeat(150_000);
   const frame=Buffer.from(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text}],stopReason:"stop"}})+"\\n");
   const split=frame.indexOf(Buffer.from("🙂"))+2;
   process.stdout.write(frame.subarray(0,split));
   setImmediate(()=>{process.stdout.write(frame.subarray(split));send({type:"agent_settled",aborted:false});});
   return;
  }
  turn++;fs.writeFileSync(file,String(turn));reply({disposition:"started"});
  send({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"intermediate"}],stopReason:"stop"}});
  send({type:"agent_end"});
  setTimeout(()=>{send({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"reply:"+q.message}],stopReason:"stop"}});send({type:"agent_settled",aborted:false})},25);
 }else if(q.type==="abort"&&active){
  active=false;reply({});send({type:"agent_settled",aborted:true});
 }else if(q.type==="get_session_stats")reply({sessionId:id,tokens:{input:80*turn,output:20*turn,cacheRead:15*turn,cacheWrite:5*turn,total:120*turn}});
});
`);
  const command=join(root,process.platform==="win32"?"fake-pi.cmd":"fake-pi");
  await writeFile(command,process.platform==="win32"?`@"${process.execPath}" "${script}" %*\r\n`:`#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,{mode:0o755});
  const driver=new PiCliDriver({...process.env,PI_COMMAND:command},state);
  const context={agentId:"agent-fixture",provider:"pi" as const,workspaceRoot:workspace};
  const created=await driver.createRuntime(context);
  assert.ok(created.isOk());
  const runtime=created.value;
  t.after(()=>runtime.close());
  const usage:AgentUsageObservation[]=[];
  let persistedId="";
  const callbacks={onSessionId:async(id:string)=>{persistedId=id;},onUsage:(u:AgentUsageObservation)=>usage.push(u)};
  const input={workspaceRoot:workspace,prompt:"@literal-file --not-an-option",writeMode:"read_only" as const};
  const first=await runtime.run(input,callbacks);
  assert.ok(first.isOk(),JSON.stringify(first));
  assert.equal(first.value.finalResponse,"reply:"+input.prompt);
  assert.equal(first.value.providerSessionId,persistedId);
  assert.equal(usage[0]?.total.totalTokens,120);
  assert.equal(usage[0]?.total.inputTokens,100);
  await runtime.close();
  const nextRuntime=await driver.createRuntime(context);
  assert.ok(nextRuntime.isOk());
  const second=await nextRuntime.value.run({...input,prompt:"again",providerSessionId:persistedId},callbacks);
  assert.ok(second.isOk(),JSON.stringify(second));
  assert.equal(second.value.finalResponse,"reply:again");
  assert.equal(usage[1]?.total.totalTokens,240);
  assert.equal(usage[1]?.newThread,false);
  const fragments = await nextRuntime.value.run({ ...input, prompt: "fragmented", providerSessionId: persistedId });
  assert.ok(fragments.isOk(), JSON.stringify(fragments));
  assert.equal(fragments.value.finalResponse, "历🙂\n".repeat(150_000));
  let oversizedSettled = false;
  const oversized = await nextRuntime.value.run({ ...input, prompt: "oversized", providerSessionId: persistedId },
    { onProviderFinished: () => { oversizedSettled = true; } });
  assert.ok(oversized.isErr());
  assert.equal(oversizedSettled, false);
  assert.equal((await readdir(join(state,"pi-sessions"))).length,1);
  let dispatched=false;
  const missing=await nextRuntime.value.run({...input,providerSessionId:"00000000-0000-0000-0000-000000000000"},{onRequest:()=>{dispatched=true;}});
  assert.ok(missing.isErr());
  assert.equal(dispatched,false);
  const cancelled = await nextRuntime.value.run({ ...input, prompt: "hold", providerSessionId: persistedId }, {
    onControlReady: async control => {
      assert.equal(control.providerThreadId, persistedId);
      await control.interrupt();
    },
  });
  assert.ok(cancelled.isErr());
  assert.equal(cancelled.error.code, "PROVIDER_CANCELLED");
  assert.equal(cancelled.error.retryable, false);
  await nextRuntime.value.close();
  assert.equal(piSessionUsage({sessionId:"other",tokens:{input:1,output:1,cacheRead:0,cacheWrite:0,total:2}},persistedId),undefined);
  assert.equal(piSessionUsage({sessionId:persistedId,tokens:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},persistedId),undefined);
  assert.throws(()=>piCliArgs({...input,effort:"--no-tools"},state,persistedId),/thinking/);
  const stateDir=join(root,"mcp-state");
  const config={stateDir,allowedRoots:[workspace],toolMode:"lite",subagents:{enabled:true,instructions:"on-demand",providers:[{id:"pi",enabled:true,writeMode:"read_only"}]}} as ServerConfig;
  const store=new LocalAgentStore(stateDir);
  const processSessions=new ProcessSessionManager({stateDir});
  const manager=new LocalAgentManager({store,drivers:[new PiCliDriver({...process.env,PI_COMMAND:command},stateDir)],pool:new LocalAgentRuntimePool(),loadProfiles:async()=>[],allowedRoots:[workspace],subagents:config.subagents});
  const server=new McpServer({name:"pi-fixture",version:"1"});
  registerLiteAgentTool({server,config,processSessions},{
    start:i=>manager.start(i),continue:(id,prompt,overrides,scope)=>manager.continue(id,prompt,overrides,scope),
    get:async(id,scope)=>manager.get(id,scope),list:async scope=>manager.list(scope),
    wait:(ids,scope,timeout,options)=>manager.wait(ids,scope,timeout,options?.signal),
    control:i=>manager.control(i),cancelQueued:async(id,scope)=>manager.cancelQueued(id,scope)
  });
  const client=new Client({name:"fixture",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(a),server.connect(b)]);
    const call=async(args:Record<string,unknown>)=>{
      const reply=await client.callTool({name:"agent_task",arguments:{cwd:workspace,...args}});
      const body=(reply.content as Array<{text:string}>)[0]!.text;
      assert.ok(!reply.isError,body);
      return JSON.parse(body);
    };
    const started=await call({action:"start",provider:"pi",prompt:"hello",request_key:"pi-first"});
    const agent_id=started.agent_id;
    const done=await call({action:"observe",agent_id,wait_ms:5000});
    assert.equal(done.status,"completed",JSON.stringify(done));
    assert.equal(done.response,"reply:hello");
    assert.equal(done.usage.provider,"pi");
    assert.equal(done.usage.current_turn.growth.totalTokens,120);
    await call({action:"continue",agent_id,prompt:"again",request_key:"pi-next"});
    const next=await call({action:"observe",agent_id,wait_ms:5000});
    assert.equal(next.response,"reply:again");
    assert.equal(next.usage.current_turn.growth.totalTokens,120);
    assert.equal(next.usage.threads[0].totals.totalTokens,240);
    assert.equal(processSessions.executionCoordinator?.inspect(workspace).length,0);
  } finally {
    await client.close(); await server.close(); await manager.close(); processSessions.shutdown();
  }
});
