import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp,mkdir,writeFile,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { OpencodeCliDriver,opencodePermissions,verifyOpencodePermissions,opencodeSessionUsage,connectedOpenCodeModel } from "./local-agent-opencode-cli.js";
import type { AgentUsageObservation } from "./agent-usage.js";
import type { LocalAgentTurnControl } from "./local-agent-runtime.js";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerLiteAgentTool } from "./tool-surfaces/lite-agent.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { ProcessSessionManager } from "./process-sessions.js";
import type { ServerConfig } from "./config.js";

test("OpenCode effective permissions fail closed",()=>{
  const rules=Object.entries(opencodePermissions("read_only")).map(([permission,action])=>({permission,action,pattern:"*"}));
  const agents=[{name:"alink_managed",permission:rules}];
  assert.doesNotThrow(()=>verifyOpencodePermissions(agents,"read_only"));
  assert.throws(()=>verifyOpencodePermissions(agents,"full_access"),/mismatch/);
  assert.throws(()=>verifyOpencodePermissions([{name:"alink_managed",permission:[...rules,{permission:"bash",pattern:"echo *",action:"allow"}]}],"read_only"),/Unexpected/);
  const ownOutput=join(tmpdir(),"alink-owned","data","opencode","tool-output");
  assert.doesNotThrow(()=>verifyOpencodePermissions([{name:"alink_managed",permission:[...rules,{permission:"external_directory",pattern:join(ownOutput,"*"),action:"allow"}]}],"read_only",ownOutput));
  assert.throws(()=>verifyOpencodePermissions([{name:"alink_managed",permission:[...rules,{permission:"external_directory",pattern:join(tmpdir(),"other","opencode","tool-output","*"),action:"allow"}]}],"read_only",ownOutput),/Unexpected/);
  assert.equal(opencodeSessionUsage([{info:{role:"assistant",id:"m",sessionID:"wrong",tokens:{input:1,output:1,reasoning:0,cache:{read:0,write:0}}}}],"ses_fixture"),undefined);
});

test("OpenCode model preflight requires a connected provider and preserves slash-containing model IDs",()=>{
  const config={model:"offline/model"},catalog={connected:["fixture"],all:[{id:"fixture",models:{"nested/model":{}}}]};
  assert.throws(()=>connectedOpenCodeModel(undefined,config,catalog),/provider is not connected/);
  assert.throws(()=>connectedOpenCodeModel("fixture/missing",config,catalog),/missing from the connected provider's model catalog/);
  assert.deepEqual(connectedOpenCodeModel("fixture/nested/model",config,catalog),{providerID:"fixture",modelID:"nested/model"});
});

test("OpenCode local HTTP child, exact resume, scoped auth and cumulative usage",async t=>{
  const root=await mkdtemp(join(tmpdir(),"alink-opencode-test-"));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const workspace=join(root,"workspace"),state=join(root,"state");
  await mkdir(workspace);
  const script=join(root,"fake-opencode.cjs");
  await writeFile(script,`
const fs=require("node:fs"),path=require("node:path"),http=require("node:http");
const config=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const permission=Object.entries(config.agent.alink_managed.permission).map(([permission,action])=>({permission,action,pattern:"*"}));
const dir=process.env.XDG_DATA_HOME;fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,"session.json");
const session={id:"ses_fixture",directory:process.cwd()};
const auth="Basic "+Buffer.from("opencode:"+process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
const messages=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):[];
let pendingAbort;
const server=http.createServer(async(req,res)=>{
 const send=(code,data)=>{res.writeHead(code,{"Content-Type":"application/json"});res.end(JSON.stringify(data))};
 if(req.headers.authorization!==auth)return send(401,{});
 const url=new URL(req.url,"http://localhost"), p=url.pathname;
 if(p==="/global/health")return send(200,{healthy:true});
 if(p==="/agent")return send(200,[{name:"alink_managed",permission}]);
 if(url.searchParams.get("directory")!==process.cwd())return send(400,{});
 if(p==="/config")return send(200,{model:"fixture/nested/model"});
 if(p==="/provider")return send(200,{connected:["fixture"],all:[{id:"fixture",models:{"nested/model":{}}}]});
 if(p==="/session"&&req.method==="POST"){fs.writeFileSync(file,"[]");return send(200,session)}
 if(p==="/session/ses_fixture"&&fs.existsSync(file))return send(200,session);
 if(p==="/session/status")return send(200,pendingAbort?{[session.id]:{type:"busy"}}:{});
 if(p==="/session/ses_fixture/abort"&&req.method==="POST"){
  if(!pendingAbort)return send(200,false);
  const abort=pendingAbort;pendingAbort=undefined;send(200,true);abort();return;
 }
 if(p==="/session/ses_fixture/message"){
  const all=messages();if(req.method==="GET")return send(200,all);
  let raw="";for await(const c of req)raw+=c;const b=JSON.parse(raw);
  if(b.agent!=="alink_managed"||b.model?.providerID!=="fixture"||b.model?.modelID!=="nested/model")return send(400,{});
  const reply={info:{id:"m"+all.length,role:"assistant",sessionID:session.id,tokens:{input:80,output:15,reasoning:5,cache:{read:15,write:5},total:120}},parts:[{type:"text",text:"reply:"+b.parts[0].text}]};
  if(b.parts[0].text==="authentication-error"){
   reply.info.error={name:"ProviderAuthError",data:{message:"fixtureSecret-auth"}};return send(200,reply);
  }
  if(b.parts[0].text==="upstream-timeout"){
   reply.info.error={name:"APIError",data:{metadata:{code:"HeaderTimeoutError"},responseBody:"fixtureSecret-timeout"}};return send(200,reply);
  }
  if(b.parts[0].text==="local-http-error")return send(502,{name:"fixtureSecret",data:"fixtureSecret-body"});
  if(b.parts[0].text==="invalid-json"){res.writeHead(200);res.end("fixtureSecret-invalid");return;}
  if(b.parts[0].text==="hold"){
   pendingAbort=()=>{reply.info.error={name:"MessageAbortedError"};all.push(reply);fs.writeFileSync(file,JSON.stringify(all));send(200,reply)};
   return;
  }
  all.push(reply);fs.writeFileSync(file,JSON.stringify(all));return send(200,reply);
 }
 send(404,{});
});
const ports=process.env.ALINK_FIXTURE_BLOCKED_PORT?[6000,6667,10080]:[0];
server.on("error",error=>{
 if(error.code!=="EADDRINUSE"||!ports.length)throw error;
 server.listen(ports.shift(),"127.0.0.1");
});
server.on("listening",()=>console.log("opencode server listening on http://127.0.0.1:"+server.address().port));
server.listen(ports.shift(),"127.0.0.1");
`);
  const command=join(root,process.platform==="win32"?"fake-opencode.cmd":"fake-opencode");
  await writeFile(command,process.platform==="win32"?`@"${process.execPath}" "${script}" %*\r\n`:`#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,{mode:0o755});
  // All fixture ports here are denied by Fetch, but valid for a direct
  // connection to the OpenCode process listening on loopback.
  const driver=new OpencodeCliDriver({...process.env,OPENCODE_COMMAND:command,ALINK_FIXTURE_BLOCKED_PORT:"1"},state);
  const context={agentId:"agent-fixture",provider:"opencode" as const,workspaceRoot:workspace,writeMode:"read_only" as const};
  const firstRuntime=await driver.createRuntime(context);assert.ok(firstRuntime.isOk());
  const usage:AgentUsageObservation[]=[];let id="";
  const callbacks={onSessionId:(v:string)=>{id=v},onUsage:(v:AgentUsageObservation)=>{usage.push(v)}};
  const input={workspaceRoot:workspace,writeMode:"read_only" as const,prompt:"hello"};
  const first=await firstRuntime.value.run(input,callbacks);assert.ok(first.isOk(),JSON.stringify(first));
  assert.equal(first.value.finalResponse,"reply:hello");assert.equal(id,"ses_fixture");
  assert.equal(usage[0]?.total.totalTokens,120);assert.equal(usage[0]?.total.reasoningOutputTokens,5);
  await firstRuntime.value.close();
  const secondRuntime=await driver.createRuntime(context);assert.ok(secondRuntime.isOk());
  const next=await secondRuntime.value.run({...input,prompt:"again",providerSessionId:id},callbacks);
  assert.ok(next.isOk(),JSON.stringify(next));assert.equal(next.value.finalResponse,"reply:again");
  assert.equal(usage[1]?.total.totalTokens,240);assert.equal(usage[1]?.newThread,false);
  let requested=false;
  const missing=await secondRuntime.value.run({...input,model:"offline/model"},{onRequest:()=>{requested=true}});
  assert.ok(missing.isErr());assert.equal(requested,false);
  assert.match(missing.error.message,/provider is not connected/);
  const unlisted=await secondRuntime.value.run({...input,model:"fixture/missing"},{onRequest:()=>{requested=true}});
  assert.ok(unlisted.isErr());assert.equal(requested,false);
  assert.match(unlisted.error.message,/missing from the connected provider's model catalog/);
  const invalid=await secondRuntime.value.run({...input,providerSessionId:"ses_missing"},{onRequest:()=>{requested=true}});
  assert.ok(invalid.isErr());assert.equal(requested,false);
  const failures = [
    { prompt: "authentication-error", message: /model provider could not authenticate/, code: "PROVIDER_EXECUTION_ERROR" },
    { prompt: "upstream-timeout", message: /model provider timed out/, code: "PROVIDER_EXECUTION_ERROR" },
    { prompt: "local-http-error", message: /local OpenCode message API returned HTTP 502/, code: "PROVIDER_EXECUTION_ERROR" },
    { prompt: "invalid-json", message: /local OpenCode message response contained invalid JSON/, code: "PROVIDER_PROTOCOL_ERROR" },
  ];
  for (const { prompt, message, code } of failures) {
    const failure = await secondRuntime.value.run({ ...input, prompt, providerSessionId: id });
    assert.ok(failure.isErr());
    assert.match(failure.error.message, message);
    assert.equal(failure.error.code, code);
    assert.equal(failure.error.retryable, false);
    assert.doesNotMatch(JSON.stringify(failure.error), /fixtureSecret/);
  }
  let control:LocalAgentTurnControl|undefined;
  const hold=secondRuntime.value.run({...input,prompt:"hold",providerSessionId:id},{onControlReady:c=>{control=c;}});
  for(let i=0;!control&&i<100;i++)await delay(50);
  assert.ok(control);
  assert.equal(control.providerThreadId,id);
  // Wait for the fixture server's actual busy state, not merely creation of
  // the client request. A rejected early abort must never cancel another turn.
  let accepted=false;
  for(let i=0;!accepted&&i<40;i++){
    try{await control.interrupt();accepted=true;}catch{await delay(50);}
  }
  assert.equal(accepted,true);
  const cancelled = await hold;
  assert.ok(cancelled.isErr());
  assert.equal(cancelled.error.code, "PROVIDER_CANCELLED");
  await secondRuntime.value.close();
  const stateDir=join(root,"mcp-state");
  const config={stateDir,allowedRoots:[workspace],toolMode:"lite",subagents:{enabled:true,instructions:"on-demand",providers:[{id:"opencode",enabled:true,writeMode:"read_only"}]}} as ServerConfig;
  const store=new LocalAgentStore(stateDir);
  const processSessions=new ProcessSessionManager({stateDir});
  const manager=new LocalAgentManager({store,drivers:[new OpencodeCliDriver({...process.env,OPENCODE_COMMAND:command},stateDir)],pool:new LocalAgentRuntimePool(),loadProfiles:async()=>[],allowedRoots:[workspace],subagents:config.subagents});
  const server=new McpServer({name:"opencode-fixture",version:"1"});
  registerLiteAgentTool({server,config,processSessions},{
    start:i=>manager.start(i),continue:(id,prompt,overrides,scope)=>manager.continue(id,prompt,overrides,scope),
    get:async(id,scope)=>manager.get(id,scope),list:async scope=>manager.list(scope),
    wait:(ids,scope,timeout,options)=>manager.wait(ids,scope,timeout,options?.signal),
    control:i=>manager.control(i),cancelQueued:async(id,scope)=>manager.cancelQueued(id,scope)
  });
  const client=new Client({name:"fixture",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();
  try{
    await Promise.all([client.connect(a),server.connect(b)]);
    const call=async(args:Record<string,unknown>)=>{
      const reply=await client.callTool({name:"agent_task",arguments:{cwd:workspace,...args}});
      const body=(reply.content as Array<{text:string}>)[0]!.text;
      assert.ok(!reply.isError,body);return JSON.parse(body);
    };
    const started=await call({action:"start",provider:"opencode",prompt:"hello",request_key:"oc-first"});
    const agent_id=started.agent_id;
    const done=await call({action:"observe",agent_id,wait_ms:5000});
    assert.equal(done.status,"completed",JSON.stringify(done));
    assert.equal(done.response,"reply:hello");
    assert.equal(done.usage.provider,"opencode");
    assert.equal(done.usage.current_turn.growth.totalTokens,120);
    await call({action:"continue",agent_id,prompt:"again",request_key:"oc-next"});
    const next=await call({action:"observe",agent_id,wait_ms:5000});
    assert.equal(next.response,"reply:again");
    assert.equal(next.usage.current_turn.growth.totalTokens,120);
    assert.equal(next.usage.threads[0].totals.totalTokens,240);
    assert.equal(processSessions.executionCoordinator?.inspect(workspace).length,0);
  }finally{await client.close();await server.close();await manager.close();processSessions.shutdown();}
});
