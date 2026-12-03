import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { openSync, closeSync, ftruncateSync, unlinkSync, existsSync, writeFileSync } from "node:fs";
import { AlinkPublicConnector } from "../../src/alink-public-connector.ts";
import { startInertWindowsJob } from "./n35-windows-controller-adapter.mjs";

const executable=process.env.ALINK_N35_HELPER?resolve(process.env.ALINK_N35_HELPER):"";
const skip=process.platform!=="win32"||!executable;
const host="alink-fixture.invalid", device="n35-windows-inert";
const lease=generation=>({version:1,deviceId:device,generation,publicHost:host,gateway:"local-mcp-gateway",
  expiresAt:Date.now()+30000,token:"explicit-inert-not-a-credential"});
const ownArgs={cwd:exeDir(),shell:false,windowsHide:true,timeout:13000,encoding:"utf8"};
function exeDir(){return executable?dirname(executable):process.cwd();}
function native(args,env=process.env){return spawnSync(executable,args,{...ownArgs,env});}

test("exact N32 controller runs an inert Windows-owned Job, waits for close, then permits a new generation",{skip,timeout:30000},async()=>{
  const handles=[];
  const connector=new AlinkPublicConnector({deviceId:device,expectedPublicHost:host,stopTimeoutMs:6000,
    async validateLease(value){return value;},
    async startOwned(){const h=await startInertWindowsJob(executable);handles.push(h);return h;}});
  const expectedRunning={phase:"running",publicReady:false};
  const expectedIdle={phase:"idle",publicReady:false};
  for(let generation=1;generation<=2;generation++){
    assert.deepEqual(await connector.connect(lease(generation)),expectedRunning);
    assert.deepEqual(await connector.connect(lease(generation+1)),expectedRunning);
    assert.equal(handles.length,generation,"concurrent connect must not start another Job");
    const complete=Promise.all([connector.disconnect(),connector.disconnect()]);
    const close=await handles.at(-1).closed;
    assert.deepEqual(close.trace,["READY","STOP-ACCEPTED","CLOSED"]);
    assert.deepEqual(await complete,[expectedIdle,expectedIdle]);
  }
  assert.deepEqual(await connector.connect(lease(2)),{phase:"failed",publicReady:false,reason:"invalid-lease"});
  assert.equal(handles.length,2);
});

test("normal helper exit after parent pipe EOF reports positive tree closure",{skip,timeout:16000},async()=>{
  const proc=spawn(executable,["--adapter-fixture"],{cwd:exeDir(),shell:false,windowsHide:true,
    stdio:["pipe","pipe","ignore"],env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}});
  const exit=once(proc,"close");
  const trace=[];
  createInterface({input:proc.stdout,crlfDelay:Infinity}).on("line",line=>{
    trace.push(line);
    if(line==="READY")proc.stdin.end();
  });
  try { assert.deepEqual(await exit,[0,null]);assert.deepEqual(trace,["READY","CLOSED"]); }
  finally { proc.stdin.end(); }
});

test("inert offline version path isolates child env/stdin, captures stdout and verifies Job closure",{skip,timeout:16000},()=>{
  const r=native(["--fixture-version-probe"],{...process.env,
    ALINK_N35_PARENT_SENTINEL:"inert-parent-fixture-marker",TUNNEL_TOKEN:"inert-parent-fixture-marker"});
  assert.equal(r.status,0,r.stderr||String(r.error||""));
  assert.deepEqual(r.stdout.trim().split(/\r?\n/),["EXPLICIT-INERT-FIXTURE-VERSION","CLOSED"]);
});

test("official recipe rejects short and same-size wrong bytes and arbitrary additional argv",{skip,timeout:16000},()=>{
  const asset=join(exeDir(),"cloudflared-windows-amd64.exe");
  // Intentionally never overwrite an operator-supplied asset.
  if(existsSync(asset))throw new Error("use a fresh lab without any binary for negative tests");
  try{
    writeFileSync(asset,"isolated fake asset",{flag:"wx"});
    let r=native(["--offline-version"]);
    assert.equal(r.status,1);
    assert.match(r.stderr,/official asset length mismatch/);
    assert.equal(r.stdout,"");
    const fd=openSync(asset,"r+");
    try{ftruncateSync(fd,55470800);}finally{closeSync(fd);}
    r=native(["--offline-version"]);
    assert.equal(r.status,1);
    assert.match(r.stderr,/official asset SHA-256 mismatch/);
    assert.equal(r.stdout,"");
    r=native(["--offline-version","arbitrary-extra"]);
    assert.equal(r.status,1);
    assert.match(r.stderr,/unrecognized fixed experiment mode/);
    assert.equal(r.stdout,"");
  }finally{if(existsSync(asset))unlinkSync(asset);}
});
