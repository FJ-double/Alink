import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
const { platform, arch } = process;
const isMac = platform === "darwin" && arch === "arm64";
assert.ok(isMac || (platform === "win32" && arch === "x64"), "Run package smoke on Windows x64 or macOS arm64.");
const stage = process.argv[2] ? resolve(process.argv[2]) : resolve(import.meta.dirname, "../releases/alink-package");
const pkg = JSON.parse(await readFile(join(stage, "package.json"), "utf8"));
const buildInfo = JSON.parse(await readFile(join(stage, "build-info.json"), "utf8"));
assert.deepEqual(pkg.os, [platform]);
assert.deepEqual(pkg.cpu, [arch]);
assert.deepEqual(Object.keys(pkg.bin), ["alink"]);
assert.equal(buildInfo.version, pkg.version);
assert.equal(buildInfo.platform, platform);
assert.equal(buildInfo.arch, arch);
const require = createRequire(join(stage, "package.json"));
for (const name of ["better-sqlite3", "koffi", "express", "@modelcontextprotocol/sdk/server/mcp.js"]) {
  assert.ok((await realpath(require.resolve(name))).startsWith(await realpath(join(stage, "node_modules"))), "Dependency resolved outside staged package: " + name);
}
const root = await realpath(await mkdtemp(join(tmpdir(), "alink-package-smoke-")));
// Exercise the private short-socket fallback with the real packaged daemon.
const home = join(root, isMac ? "long-" + "x".repeat(90) : "alink"), full = join(root, "taskquay"), cwd = join(root, "allowed");
await mkdir(full); await mkdir(cwd);
await writeFile(join(full, "config.jsonc"), "fixture must not change");
await writeFile(join(cwd, "probe.txt"), "ALINK_PACKAGED_READ");
const env = { ...process.env, ALINK_HOME: home, DEVSPACE_CONFIG_DIR: full, DEVSPACE_OAUTH_OWNER_TOKEN: "other-product-token-fixture" };
const bin = join(stage, "bin", "alink.js");
const run = arg => execFileSync(process.execPath, [bin, arg], { cwd: stage, env, encoding: "utf8", windowsHide: true }).trim();
const reserve = async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
};
let child, adminBase, mcpBase, owner;
try {
  assert.equal(run("version"), pkg.version);
  run("init");
  owner = run("owner-token");
  assert.notEqual(owner, env.DEVSPACE_OAUTH_OWNER_TOKEN);
  assert.ok(owner.length >= 32);
  const [a,b] = await Promise.all([reserve(),reserve()]);
  const mcpPort = a.address().port, adminPort = b.address().port;
  await Promise.all([a,b].map(s => new Promise((yes,no) => s.close(e=>e?no(e):yes()))));
  const path = join(home,"config.jsonc");
  const { parse } = require("jsonc-parser");
  const config = parse(await readFile(path,"utf8"));
  config.server.port = mcpPort; config.ui.liteAdminPort = adminPort; config.logging.level = "silent";
  await writeFile(path, JSON.stringify(config));
  adminBase = "http://127.0.0.1:" + adminPort;
  mcpBase = "http://127.0.0.1:" + mcpPort;
  child = spawn(process.execPath, [bin,"serve"], { cwd: stage, env, stdio: ["ignore","pipe","pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", chunk => output += chunk);
  child.stderr.on("data", chunk => output += chunk);
  const fetchSafe = (url, init={}) => fetch(url,{ ...init, signal: AbortSignal.timeout(5000) });
  for(let i=0;i<100;i++) {
    if (child.exitCode !== null) throw new Error("Packaged runtime exited: " + output);
    if (await fetchSafe(mcpBase+"/healthz").then(r=>r.ok).catch(()=>false)) break;
    await delay(100);
  }
  assert.equal((await fetchSafe(mcpBase+"/healthz")).status,200);
  const api = async (path,method="GET",body,expected) => {
    const r=await fetchSafe(adminBase+"/api/"+path,{method,headers:{Authorization:"Bearer "+owner,"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
    const reply=await r.json();
    if(expected===undefined) assert.ok(r.ok,JSON.stringify(reply)); else assert.equal(r.status,expected,JSON.stringify(reply));
    return reply;
  };
  const s=await api("settings");
  assert.deepEqual(s.active.roots,[]);
  assert.equal(s.service.state,"running");
  const settings={revision:s.revision,roots:[cwd],rootRules:[{path:cwd,read:true,write:true,delete:false,shell:true,agent:true}],allowedTools:["read","exec_command","write_stdin","list_roots","agent_task"],agentsEnabled:false,providers:s.providers.map(({envKeys,...p})=>p),staticTokensEnabled:true,publicBaseUrl:null,maxConcurrentAgents:1};
  const review=await api("settings","PUT",settings,409);
  assert.equal(review.code,"ROOT_ACCESS_REVIEW_REQUIRED");
  assert.equal(review.review.oauthClients,true);
  assert.deepEqual(review.review.tokenNames,[]);
  await api("settings","PUT",{...settings,accessReview:review.review.id});
  await api("service","POST",{action:"restart"});
  const {token}=await api("tokens","POST",{name:"smoke",allowedTools:["read","exec_command","write_stdin","list_roots","agent_task"]});
  const call=async(name,args)=>{
    const response=await fetchSafe(mcpBase+"/mcp",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
    assert.equal(response.status,200);
    const text=await response.text();
    const body=JSON.parse(text.startsWith("event:")?text.split("\n").find(l=>l.startsWith("data: ")).slice(6):text);
    assert.ok(!body.result.isError,JSON.stringify(body.result));
    return body.result;
  };
  assert.match(JSON.stringify(await call("read",{path:join(cwd,"probe.txt")})),/ALINK_PACKAGED_READ/);
  let result=JSON.parse((await call("exec_command",{cwd,cmd:"echo ALINK_PACKAGED_EXEC",request_key:"package-smoke",yield_time_ms:4000})).content[0].text);
  let commandOutput=result.output??"";
  for(let i=0;result.running&&i<10;i++) {
    result=JSON.parse((await call("write_stdin",{cwd,session_id:result.session_id,execution_id:result.execution_id,chars:"",yield_time_ms:1000})).content[0].text);
    commandOutput+=result.output??"";
  }
  assert.equal(result.exit_code,0);
  assert.match(commandOutput,/ALINK_PACKAGED_EXEC/);
  const agents=JSON.parse((await call("agent_task",{cwd,action:"list"})).content[0].text);
  assert.deepEqual(agents.agents,[]);
  assert.ok((await readFile(join(home,"state","agentd.lock"),"utf8")).trim());
  assert.equal(await readFile(join(full,"config.jsonc"),"utf8"),"fixture must not change");
  await api("service","POST",{action:"stop"});
  await assert.rejects(readFile(join(home,"state","agentd.lock"),"utf8"),{code:"ENOENT"});
  assert.equal((await api("settings")).service.state,"stopped");
  assert.ok(!output.includes(owner));
  console.log("PACKAGED_ALINK_OK: independent init, compiled CLI, dependencies, GUI API, authorization, "+process.platform+" command execution, real Agent daemon startup and safe shutdown (no model inference), safe restart/stop, no Taskquay fixture changes");
} finally {
  // Only the isolated smoke child is terminated, never a production process.
  if(child && child.exitCode===null) { child.kill(); await Promise.race([once(child,"exit"),delay(5000)]); }
  await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
