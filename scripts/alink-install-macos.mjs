#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, writeFile, rm, lstat, realpath } from "node:fs/promises";
import { join, resolve, dirname, basename, relative, isAbsolute } from "node:path";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { getSystemErrorMessage } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

if(process.platform!=="darwin"||process.arch!=="arm64"||process.getuid()===0)throw Error("Run as a regular macOS arm64 user.");
const source=await realpath(import.meta.dirname);
const receiptFile="alink-install.json", ownFiles=["bin","dist","package.json","pnpm-lock.yaml","pnpm-workspace.yaml","patches","LICENSE","NOTICE","THIRD_PARTY_NOTICES.md","licenses","README.md","build-info.json","install-macos.mjs"];
const exists=async path=>lstat(path).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;});
const inside=(parent,child)=>{const rel=relative(parent,child);return rel===""||(rel!==".."&&!rel.startsWith("../")&&!isAbsolute(rel));};
async function canonicalFuture(path){
  try{return await realpath(path);}
  catch(e){if(e.code!=="ENOENT"||dirname(path)===path)throw e;return join(await canonicalFuture(dirname(path)),basename(path));}
}
const labelFor=path=>"com.alink.local."+createHash("sha256").update(path).digest("hex").slice(0,20);
const uid=process.getuid(),domain="gui/"+uid;
const startup=join(homedir(),"Library","LaunchAgents");
const xml=s=>s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const nativeHost=directory=>join(directory,"bin","alink-native-host");
const program=r=>r.runtime==="go" ? [nativeHost(r.destination),"serve-installed"] :
  [r.node,join(r.destination,"bin","alink.js"),"serve"];
const plistFor=r=>`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(r.label)}</string>
<key>ProgramArguments</key><array>${program(r).map(arg=>"<string>"+xml(arg)+"</string>").join("")}</array>
<key>WorkingDirectory</key><string>${xml(r.destination)}</string>
<key>EnvironmentVariables</key><dict><key>ALINK_HOME</key><string>${xml(r.home)}</string><key>PATH</key><string>${xml(r.path)}</string></dict>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${xml(join(r.home,"launch-agent.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(r.home,"launch-agent-error.log"))}</string>
</dict></plist>
`;
const launch=(...args)=>spawnSync("/bin/launchctl",args,{encoding:"utf8",timeout:10000});
const mustLaunch=(...args)=>{const r=launch(...args);if(r.status!==0)throw Error("launchctl "+args[0]+" failed: "+(r.stderr||r.error?.message||r.status));return r.stdout;};
const inspect=r=>{const result=launch("print",domain+"/"+r.label);if(result.status===0)return {loaded:true,pid:Number(/^\s*pid = (\d+)\s*$/m.exec(result.stdout)?.[1]??0)};if(!/could not find service|could not find specified service/i.test(result.stderr??""))throw Error("Cannot establish LaunchAgent state: "+(result.stderr||result.error?.message||result.status));return {loaded:false,pid:0};};
const cli=(r,...args)=>execFileSync(r.node,[join(r.destination,"bin","alink.js"),...args],{cwd:r.destination,env:{...process.env,ALINK_HOME:r.home},stdio:"inherit",timeout:30000});
async function receipt(){
  const r=JSON.parse(await readFile(join(source,receiptFile),"utf8"));
  if(r.product!=="Alink"||r.schema!==1||r.destination!==source||r.label!==labelFor(source)||!isAbsolute(r.home)||!isAbsolute(r.node)||
    inside(source,r.home)||inside(r.home,source)||(r.runtime!==undefined&&r.runtime!=="node"&&r.runtime!=="go"))
    throw Error("Installation identity mismatch.");
  return r;
}
async function verifyPlist(r){
  const path=join(startup,r.label+".plist");
  if(await exists(path)){
    const info=await lstat(path);
    if(!info.isFile()||info.uid!==uid||await readFile(path,"utf8")!==plistFor(r))throw Error("LaunchAgent identity mismatch.");
  }
  return path;
}
async function stopLaunchAgent(r){
  const path=await verifyPlist(r);
  const state=inspect(r);
  if(state.loaded){
    if(!await exists(path))throw Error("Loaded job has no matching installation plist.");
    if(state.pid){
      cli(r,"shutdown");
      for(let i=0;i<100&&inspect(r).pid;i++)await delay(100);
      if(inspect(r).pid)throw Error("Alink still running; not unloading.");
    }
  }
  return {path, loaded: state.loaded};
}
async function removeLaunchAgent(r,{path,loaded}){
  if(loaded)mustLaunch("bootout",domain+"/"+r.label);
  if(await exists(path))await rm(path);
}
async function disable(r){await removeLaunchAgent(r,await stopLaunchAgent(r));}
const [action="help",...args]=process.argv.slice(2);
if(action==="install"){
  if(await exists(join(source,receiptFile)))throw Error("Run install from the extracted archive, not an installed instance.");
  const manifest=JSON.parse(await readFile(join(source,"package.json"),"utf8"));
  const build=JSON.parse(await readFile(join(source,"build-info.json"),"utf8"));
  if(manifest.name!=="alink-local"||typeof manifest.version!=="string"||!manifest.version||
    build.product!=="Alink"||build.version!==manifest.version||build.platform!=="darwin"||build.arch!=="arm64")
    throw Error("Alink package version or platform is inconsistent.");
  const native=nativeHost(source);
  if(build.nativeHost&&(!await exists(native)||!(await lstat(native)).isFile()))
    throw Error("The declared Alink native host is missing from the package.");
  const worker=join(source,"dist","alink-mutation-worker.js");
  if(build.nativeHost?.mutationWorker&&(!await exists(worker)||!(await lstat(worker)).isFile()))
    throw Error("The declared Alink mutation worker is missing from the package.");
  const options={destination:join(homedir(),"Library","Application Support","Alink","app"),home:join(homedir(),".alink"),offline:false,runtime:"node"};
  while(args.length){
    const flag=args.shift();
    if(flag==="--offline")options.offline=true;
    else if(flag==="--runtime"){
      const runtime=args.shift();
      if(runtime!=="node"&&runtime!=="go")throw Error("Choose node or go for --runtime.");
      options.runtime=runtime;
    }else if(flag==="--destination"||flag==="--data"){
      const value=args.shift();
      if(!value)throw Error("Missing option value.");
      options[flag==="--destination"?"destination":"home"]=resolve(value);
    }else throw Error("Unknown install option: "+flag);
  }
  if(options.runtime==="go"&&!build.nativeHost)throw Error("The Go runtime requires an Alink hybrid package.");
  const destination=await canonicalFuture(resolve(options.destination)),home=await canonicalFuture(resolve(options.home));
  if(inside(destination,home)||inside(home,destination)||inside(source,destination)||inside(destination,source)||await exists(destination))throw Error("Use a new installation directory separate from the archive and data.");
  await mkdir(dirname(destination),{recursive:true});
  const stage=await mkdtemp(join(dirname(destination),".alink-install-"));
  let published=false;
  try{
    const r={product:"Alink",schema:1,version:manifest.version,destination,home,node:await realpath(process.execPath),path:process.env.PATH??"/usr/bin:/bin:/usr/sbin:/sbin",label:labelFor(destination),
      ...(options.runtime==="go"&&{runtime:options.runtime})};
    for(const file of ownFiles)await cp(join(source,file),join(stage,file),{recursive:true});
    execFileSync("pnpm",["install","--prod","--frozen-lockfile",...(options.offline?["--offline"]:[])],{cwd:stage,stdio:"inherit"});
    // Ordinary rename() can replace a destination created concurrently, even if empty.
    const ffi=createRequire(join(stage,"package.json"))("koffi");
    const renameExclusive=ffi.load("/usr/lib/libSystem.B.dylib")
      .func("int renamex_np(const char* from, const char* to, unsigned int flags)");
    cli({...r,destination:stage},"init",...(options.runtime==="go"?["--runtime","go"]:[]));
    await writeFile(join(stage,receiptFile),JSON.stringify(r,null,2)+"\n",{flag:"wx",mode:0o600});
    if(renameExclusive(stage,destination,0x00000004 /* RENAME_EXCL */)!==0)
      throw Error("Unable to publish the installation: "+getSystemErrorMessage(-ffi.errno()));
    published=true;
  }finally{
    if(!published)await rm(stage,{recursive:true,force:true});
  }
  console.log("Installed: "+destination+"\nData: "+home+"\nRun the installed install-macos.mjs enable-autostart to register the user LaunchAgent.");
}else if(action==="enable-autostart"){
  const r=await receipt(),path=await verifyPlist(r);
  if(inspect(r).loaded)throw Error("Alink LaunchAgent is already loaded.");
  if(r.runtime==="go"&&(!await exists(nativeHost(source))||!(await lstat(nativeHost(source))).isFile()))
    throw Error("The selected Alink native host is missing from the installation.");
  await mkdir(startup,{recursive:true});
  if(!await exists(path))await writeFile(path,plistFor(r),{flag:"wx",mode:0o600});
  mustLaunch("bootstrap",domain,path);
  console.log("Alink LaunchAgent registered: "+r.label);
}else if(action==="disable-autostart"){await disable(await receipt());console.log("Alink LaunchAgent removed.");}
else if(action==="uninstall"){
  const r=await receipt();
  const {loadAlinkConfig}=await import("./dist/alink-home.js");
  const {withAlinkIdleState}=await import("./dist/alink-maintenance.js");
  const {assertAlinkInstallationSettled}=await import("./dist/alink-installation-journal.js");
  const {stateDir}=loadAlinkConfig({ALINK_HOME:r.home});
  const launchAgent=await stopLaunchAgent(r);
  await withAlinkIdleState(stateDir,async ()=>{
    await assertAlinkInstallationSettled(stateDir);
    await removeLaunchAgent(r,launchAgent);
    await rm(r.destination,{recursive:true});
  });
  console.log("Alink removed; data retained: "+r.home);
}else if(action==="owner-token"||action==="shutdown"){cli(await receipt(),action);}
else if(action==="help"){console.log("node install-macos.mjs install [--destination PATH] [--data PATH] [--offline] [--runtime node|go]\nFrom the installed app: enable-autostart | disable-autostart | owner-token | shutdown | uninstall");}
else throw Error("Unknown command: "+action);
