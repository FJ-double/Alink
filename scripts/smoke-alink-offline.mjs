import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { testPackagedRecovery } from "./test-alink-packaged-recovery.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm, access, realpath, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
const zip=resolve(import.meta.dirname,"../releases/alink-windows-x64-offline.zip");
// Derive all fixture paths from the same canonical root as the real installed launcher.
const root=await realpath(await mkdtemp(join(tmpdir(),"alink-offline-test-")));
const physical=join(root,"physical"), alias=join(root,"junction");
const dest=join(physical,"installed"), home=join(physical,"data"), fixture=join(root,"taskquay"), allowed=join(root,"allowed");
const aliasDestination=join(alias,"installed"), aliasHome=join(alias,"data");
const env={...process.env,DEVSPACE_CONFIG_DIR:fixture,DEVSPACE_OAUTH_OWNER_TOKEN:"unrelated-test-secret"};
const ps=(file,args=[])=>spawnSync("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",file,...args],{env,cwd:root,encoding:"utf8",windowsHide:true,timeout:120000});
const checked=r=>{assert.equal(r.status,0,r.error?.message??r.stdout+"\n"+r.stderr);return r.stdout};
const exists=path=>access(path).then(()=>true,()=>false);
const reserve=async()=>{const s=createServer().listen(0,"127.0.0.1");await once(s,"listening");return s};
let child, receipt;
try {
  await mkdir(fixture);await mkdir(allowed);await mkdir(physical);await symlink(physical,alias,"junction");
  await writeFile(join(fixture,"config.jsonc"),"UNCHANGED_TASKQUAY_FIXTURE");
  const sidecar=JSON.parse(await readFile(zip+".json","utf8"));
  const hash=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(zip)){ hash.update(chunk);bytes+=chunk.length; }
  assert.equal(sidecar.sha256,hash.digest("hex"));
  assert.equal(sidecar.bytes,bytes);
  assert.equal(sidecar.artifact,"alink-windows-x64-offline.zip");
  execFileSync("tar.exe",["-xf",zip,"-C",root],{windowsHide:true,stdio:"inherit",timeout:120000});
  const source=join(root,"alink-windows-x64");
  const build=JSON.parse(await readFile(join(source,"app","build-info.json"),"utf8"));
  assert.equal(build.sourceSha,sidecar.sourceSha);
  if(process.env.GITHUB_SHA) {assert.equal(build.sourceSha,process.env.GITHUB_SHA);assert.equal(build.dirty,false);}
  assert.equal(build.platform,"win32");assert.equal(build.arch,"x64");
  testPackagedRecovery(source);
  const installer=join(source,"alink-install-windows.ps1"), uninstaller=join(dest,"alink-uninstall-windows.ps1");
  checked(ps(installer,["-Destination",aliasDestination,"-DataDirectory",aliasHome,"-AutoStart"]));
  receipt=JSON.parse((await readFile(join(dest,"alink-install.json"),"utf8")).replace(/^\uFEFF/,""));
  assert.equal(receipt.product,"Alink");
  const manifest=JSON.parse(await readFile(join(dest,"app","package.json"),"utf8"));
  assert.equal(receipt.version,manifest.version);
  // RUNNER_TEMP can use the 8.3 alias while PowerShell records the long path.
  assert.equal(receipt.destination,await realpath(dest));
  assert.equal(receipt.dataDirectory,await realpath(home));
  assert.ok(await exists(receipt.startupShortcut));
  assert.notEqual(ps(installer,["-Destination",aliasDestination,"-DataDirectory",aliasHome]).status,0);
  assert.notEqual(ps(installer,["-Destination",join(alias,"must-not-install"),"-DataDirectory",join(physical,"must-not-install","inside")]).status,0);
  const node=join(dest,"runtime","node.exe"), cli=join(dest,"app","dist","alink-cli.js");
  const childEnv={...env,ALINK_HOME:receipt.dataDirectory};
  assert.equal(sidecar.node,process.versions.node,"Test must use the same pinned Node release as the built archive");
  assert.equal(execFileSync(node,["-v"],{encoding:"utf8"}).trim(),"v"+sidecar.node);
  assert.equal(execFileSync(node,[cli,"version"],{encoding:"utf8",env:childEnv}).trim(),manifest.version);
  const owner=checked(ps(join(aliasDestination,"alink.ps1"),["owner-token"])).trim();
  assert.ok(owner.length>=32);
  const [a,b]=await Promise.all([reserve(),reserve()]);
  const mcpPort=a.address().port,adminPort=b.address().port;
  await Promise.all([a,b].map(s=>new Promise((yes,no)=>s.close(e=>e?no(e):yes()))));
  const configPath=join(home,"config.jsonc");
  const {createRequire}=await import("node:module");
  const require=createRequire(join(dest,"app","package.json"));
  const {parse}=require("jsonc-parser");
  const config=parse(await readFile(configPath,"utf8"));
  config.server.port=mcpPort;config.ui.liteAdminPort=adminPort;config.logging.level="silent";
  // This fixture intentionally tests Windows commands; fresh N29 users stay read-only.
  config.tools.liteAllowedTools=["exec_command","write_stdin"];
  config.workspaces.allowedRoots=[allowed];config.workspaces.liteRootRules=[{path:allowed,read:true,write:true,delete:false,shell:true,agent:false}];
  await writeFile(configPath,JSON.stringify(config));
  const retained=async()=>{
    assert.ok(await exists(dest));
    assert.ok(await exists(receipt.startupShortcut));
    assert.ok(await exists(join(home,".alink-home")));
  };
  // Acquire the actual cross-runtime lease without loading a native addon
  // from the installed app or extracted fixture (Windows maps it until exit).
  console.log("ALINK_OFFLINE_INSTALL: junction install and owner CLI verified");
  await mkdir(join(home,"state"),{recursive:true});
  const lease=new DatabaseSync(join(home,"state","alink-lifecycle.sqlite"));
  lease.exec("BEGIN IMMEDIATE");
  try {
    const blocked=ps(uninstaller);
    assert.notEqual(blocked.status,0,blocked.stdout);
    assert.match(blocked.stdout+blocked.stderr,/Another Alink host or maintenance operation/);
    await retained();
  } finally {lease.close();}
  console.log("ALINK_OFFLINE_INSTALL: external lifecycle lease blocked uninstall");
  const legacyPort=createServer().listen({host:"127.0.0.1",port:adminPort});
  await once(legacyPort,"listening");
  try {
    const blocked=ps(uninstaller);
    assert.notEqual(blocked.status,0,blocked.stdout);
    assert.match(blocked.stdout+blocked.stderr,/Cannot reserve the Alink management port/);
    await retained();
  } finally {await new Promise((yes,no)=>legacyPort.close(e=>e?no(e):yes()));}
  console.log("ALINK_OFFLINE_INSTALL: occupied legacy management port blocked uninstall");
  child=spawn(node,[cli,"serve"],{env:childEnv,cwd:dest,stdio:["ignore","pipe","pipe"],windowsHide:true});
  let output="";
  child.stdout.on("data",x=>output+=x);child.stderr.on("data",x=>output+=x);
  const mcpBase="http://127.0.0.1:"+mcpPort,adminBase="http://127.0.0.1:"+adminPort;
  const fetchSafe=(url,init={})=>fetch(url,{...init,signal:AbortSignal.timeout(5000)});
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw Error("Installed service exited: "+output);
    if(await fetchSafe(mcpBase+"/healthz").then(r=>r.ok).catch(()=>false))break;
    await delay(100);
  }
  assert.equal((await fetchSafe(mcpBase+"/healthz")).status,200);
  const issued=await fetchSafe(adminBase+"/api/tokens",{method:"POST",headers:{Authorization:"Bearer "+owner,"Content-Type":"application/json"},body:JSON.stringify({name:"offline-test",allowedTools:["exec_command","write_stdin"]})});
  assert.equal(issued.status,201);const {token}=await issued.json();
  const call=async(name,args)=>{
    const r=await fetchSafe(mcpBase+"/mcp",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{cwd:allowed,...args}}})});
    const text=await r.text();const body=JSON.parse(text.startsWith("event:")?text.split("\n").find(l=>l.startsWith("data: ")).slice(6):text);
    assert.ok(!body.result.isError,JSON.stringify(body.result));return JSON.parse(body.result.content[0].text);
  };
  let run=await call("exec_command",{cmd:'powershell.exe -NoProfile -Command "Start-Sleep -Seconds 12; Write-Output OFFLINE_OK"',request_key:"offline-busy",yield_time_ms:100});
  let commandOutput=run.output??"";
  assert.ok(run.running);
  const denied=ps(uninstaller);
  assert.notEqual(denied.status,0,denied.stdout);
  assert.ok(await exists(dest));
  assert.ok(await exists(receipt.startupShortcut));
  for(let i=0;run.running&&i<30;i++){
    run=await call("write_stdin",{session_id:run.session_id,execution_id:run.execution_id,chars:"",yield_time_ms:1000});
    commandOutput+=run.output??"";
  }
  assert.equal(run.exit_code,0);
  assert.match(commandOutput,/OFFLINE_OK/);
  console.log("ALINK_OFFLINE_INSTALL: active command finished; verifying idle uninstall");
  checked(ps(uninstaller));
  for(let i=0;child.exitCode===null&&i<20;i++) await delay(100);
  assert.equal(child.exitCode,0,"Installed host must exit gracefully before uninstall completes");
  assert.equal(await exists(dest),false);
  assert.equal(await exists(receipt.startupShortcut),false);
  assert.equal(await exists(join(home,".alink-home")),true);
  assert.equal(await readFile(join(fixture,"config.jsonc"),"utf8"),"UNCHANGED_TASKQUAY_FIXTURE");
  assert.equal(await exists(configPath),true);
  await assert.rejects(fetchSafe(mcpBase+"/healthz"));
  await assert.rejects(fetchSafe(adminBase+"/"));
  console.log("ALINK_OFFLINE_INSTALL_OK: ZIP extraction, bundled Node/native dependencies, install, unique logon shortcut, duplicate-install refusal, real MCP command, busy/leased/legacy-port uninstall refused, junction-safe install, idle uninstall, data retained");
} finally {
  if(child&&child.exitCode===null){child.kill();await Promise.race([once(child,"exit"),delay(3000)]);}
  if(receipt?.startupShortcut&&await exists(receipt.startupShortcut))await rm(receipt.startupShortcut,{force:true});
  await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
