/** Source-built isolated replay; not a native installation or an installer distribution gate. */
import { parse } from "jsonc-parser";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runN38JoinedLocalJourney } from "./n38-joined-local-journey.mjs";

assert.equal(process.platform,"linux","Use the opt-in native package smoke on Mac/Windows");
const repo=resolve(import.meta.dirname,"..");
const lab=await realpath(await mkdtemp(join(tmpdir(),"alink-n38-built-")));
const artifact=join(lab,"compiled-runtime"), profile=join(lab,"profile");
let service, healthy=false;
const env={ ALINK_HOME:profile, HOME:lab, TMPDIR:lab, PATH:process.env.PATH };
const cli=(...args)=>execFileSync(process.execPath,[join(artifact,"bin","alink.js"),...args],{
  cwd:artifact,env,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:12000,
});
const reserve=async()=>{const s=createServer().listen(0,"127.0.0.1");await once(s,"listening");return s;};
try {
  await mkdir(artifact);
  await cp(join(repo,"bin"),join(artifact,"bin"),{recursive:true});
  await cp(join(repo,"package.json"),join(artifact,"package.json"));
  await symlink(join(repo,"node_modules"),join(artifact,"node_modules"),"dir");
  execFileSync(process.execPath,[join(repo,"node_modules","typescript","bin","tsc"),"-p",join(repo,"tsconfig.build.json"),"--outDir",join(artifact,"dist")],{
    cwd:repo,stdio:"inherit",timeout:90000,
  });
  cli("init");
  const pair=await Promise.all([reserve(),reserve()]);
  const [mcpPort,adminPort]=pair.map(s=>s.address().port);
  const configFile=join(profile,"config.jsonc");
  const config=parse(await readFile(configFile,"utf8"));
  config.server.port=mcpPort;config.ui.liteAdminPort=adminPort;config.logging.level="silent";
  await writeFile(configFile,JSON.stringify(config));
  await Promise.all(pair.map(s=>new Promise((resolve,reject)=>s.close(e=>e?reject(e):resolve()))));
  const mcp="http://127.0.0.1:"+mcpPort,admin="http://127.0.0.1:"+adminPort;
  const f=url=>fetch(url,{redirect:"error",signal:AbortSignal.timeout(1500)});
  service=spawn(process.execPath,[join(artifact,"bin","alink.js"),"serve"],{cwd:artifact,env,stdio:"ignore"});
  for(let i=0;i<90;i++){
    if(await f(mcp+"/healthz").then(r=>r.ok,()=>false)&&await f(admin+"/").then(r=>r.ok,()=>false)){healthy=true;break;}
    await sleep(100);
  }
  assert.ok(healthy,"Compiled isolated Alink runtime not ready (native installers not exercised here)");
  await runN38JoinedLocalJourney({lab,profile,admin,mcp,grantUrl:cli("local-ui-url").trim()});
  const exit=once(service,"exit");
  cli("shutdown");
  assert.deepEqual(await exit,[0,null]);
  await assert.rejects(f(mcp+"/healthz"));
  await assert.rejects(f(admin+"/"));
  assert.ok((await readFile(join(profile,".alink-home"),"utf8")).length>=0);
  console.log("ALINK_N38_BUILT_REHEARSAL_OK: compiled runtime subprocess stopped; no native installer or desktop gesture claimed");
} finally {
  if (service && service.exitCode===null && service.signalCode===null) {
    if (healthy) {try { cli("shutdown"); } catch {}}
    await Promise.race([once(service,"exit").catch(()=>{}),sleep(2000)]);
    if(service.exitCode===null&&service.signalCode===null){service.kill();await Promise.race([once(service,"exit").catch(()=>{}),sleep(2000)]);}
  }
  if(!service || service.exitCode!==null || service.signalCode!==null)await rm(lab,{recursive:true,force:true});
}
