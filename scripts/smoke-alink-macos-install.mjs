import assert from "node:assert/strict";
import {mkdtemp,mkdir,readFile,realpath,rm,access} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir,homedir} from "node:os";
import {execFileSync,spawn,spawnSync} from "node:child_process";
import {createServer} from "node:net";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {testPackagedRecovery} from "./test-alink-packaged-recovery.mjs";
const root=await realpath(await mkdtemp(join(tmpdir(),"alink-install-test-"))),dest=join(root,"app"),home=join(root,"data"),cwd=join(root,"work");
await mkdir(cwd);
const installer=resolve(process.argv[2]??"releases/alink-package/install-macos.mjs");
const installed=join(dest,"install-macos.mjs");
const run=(file,args)=>spawnSync(process.execPath,[file,...args],{cwd:root,encoding:"utf8",timeout:90000});
const check=r=>{assert.equal(r.status,0,r.error?.message??r.stdout+"\n"+r.stderr);return r.stdout};
const exists=p=>access(p).then(()=>true,()=>false);
let receipt;
let manualHost;
let manualExit;
try{
check(run(installer,["install","--destination",dest,"--data",home,"--offline"]));
receipt=JSON.parse(await readFile(join(dest,"alink-install.json"),"utf8"));
const manifest=JSON.parse(await readFile(join(dest,"package.json"),"utf8"));
assert.equal(receipt.version,manifest.version);
assert.equal(execFileSync(receipt.node,[join(dest,"bin","alink.js"),"version"],{cwd:dest,encoding:"utf8",timeout:10000}).trim(),manifest.version);
assert.equal(receipt.destination,dest);assert.equal(receipt.home,home);
testPackagedRecovery(dest);
const lib=file=>import(pathToFileURL(join(dest,"dist",file)).href);
const {setDevspaceConfigValues}=await lib("user-config.js");
const {loadAlinkConfig,alinkEnvironment}=await lib("alink-home.js");
const {StaticTokenStore}=await lib("static-token-store.js");
const {ExecutionCoordinator}=await lib("execution-coordinator.js");
assert.notEqual(run(installer,["install","--destination",dest,"--data",home]).status,0);
const reserve=async()=>{const s=createServer().listen(0,"127.0.0.1");await once(s,"listening");return s};
const [a,b]=await Promise.all([reserve(),reserve()]);const port=a.address().port,admin=b.address().port;
await Promise.all([a,b].map(s=>new Promise((yes,no)=>s.close(e=>e?no(e):yes()))));
const env=alinkEnvironment({...process.env,ALINK_HOME:home});
setDevspaceConfigValues([{path:["server","port"],value:port},{path:["ui","liteAdminPort"],value:admin},{path:["tools","liteAllowedTools"],value:["exec_command","write_stdin"]},{path:["workspaces","allowedRoots"],value:[cwd]},{path:["workspaces","liteRootRules"],value:[{path:cwd,read:true,write:true,delete:false,shell:true,agent:false}]}],env);
const cfg=loadAlinkConfig(env),tokens=new StaticTokenStore(cfg.stateDir);const {token}=tokens.create({name:"install-test",allowedTools:["exec_command","write_stdin"]});tokens.close();
const plist=join(homedir(),"Library","LaunchAgents",receipt.label+".plist");
const base="http://127.0.0.1:"+port;
const waitReady=async()=>{
  for(let i=0;i<100;i++){
    if(await fetch(base+"/healthz",{signal:AbortSignal.timeout(500)}).then(r=>r.ok).catch(()=>false))return;
    await delay(100);
  }
  assert.fail("Alink service did not start");
};
manualHost=spawn(receipt.node,["bin/alink.js","serve"],{cwd:dest,env,stdio:"ignore"});
manualExit=once(manualHost,"exit");
void manualExit.catch(()=>undefined);
await waitReady();
const manualBlocked=run(installed,["uninstall"]);
assert.notEqual(manualBlocked.status,0,"Uninstall removed a running manual installation");
assert.match(manualBlocked.stderr,/Another Alink host or maintenance operation/);
assert.ok(await exists(dest));
check(run(installed,["shutdown"]));
assert.deepEqual(await manualExit,[0,null]);

const coordinator=new ExecutionCoordinator(cfg.stateDir);
const claim=coordinator.acquire({workspaceRoot:cwd,kind:"mutation"});
try{
  const unresolved=run(installed,["uninstall"]);
  assert.notEqual(unresolved.status,0);
  assert.match(unresolved.stderr,/active work or unresolved claims/);
  assert.ok(await exists(dest));
}finally{claim.release();coordinator.close();}

check(run(installed,["enable-autostart"]));assert.ok(await exists(plist));
await waitReady();
const call=async(name,args)=>{
const r=await fetch(base+"/mcp",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{cwd,...args}}}),signal:AbortSignal.timeout(10000)});
assert.equal(r.status,200);const raw=await r.text(),v=JSON.parse(raw.startsWith("event:")?raw.split("\n").find(l=>l.startsWith("data: ")).slice(6):raw).result;
assert.ok(!v.isError,JSON.stringify(v));return JSON.parse(v.content[0].text);
};
let result=await call("exec_command",{cmd:"sleep 8; echo MAC_INSTALLED_OK",request_key:"busy",yield_time_ms:100});assert.equal(result.running,true);
const blocked=run(installed,["uninstall"]);assert.notEqual(blocked.status,0);assert.ok(await exists(dest));assert.ok(await exists(plist));
let output=result.output??"";for(let i=0;i<30&&result.running;i++){result=await call("write_stdin",{session_id:result.session_id,execution_id:result.execution_id,chars:"",yield_time_ms:1000});output+=result.output??"";}
assert.equal(result.exit_code,0);assert.match(output,/MAC_INSTALLED_OK/);
check(run(installed,["uninstall"]));
assert.equal(await exists(dest),false);assert.equal(await exists(plist),false);assert.equal(await exists(join(home,".alink-home")),true);
assert.equal(spawnSync("/bin/launchctl",["print","gui/"+process.getuid()+"/"+receipt.label],{encoding:"utf8"}).status!==0,true);
console.log("MAC_LAUNCHAGENT_INSTALL_OK: duplicate refusal, manual host and unresolved claim uninstall refusal, actual launchctl startup, MCP command, busy uninstall refusal, idle safe uninstall, data retained");
}finally{
if(manualHost&&manualHost.exitCode===null&&manualHost.signalCode===null){manualHost.kill("SIGTERM");await manualExit;}
if(await exists(installed)&&receipt){const cleanup=run(installed,["uninstall"]);if(cleanup.status!==0)console.log("CLEANUP_REQUIRES_RECONCILIATION "+root);}
if(!receipt||!await exists(dest))await rm(root,{recursive:true,force:true});
}
