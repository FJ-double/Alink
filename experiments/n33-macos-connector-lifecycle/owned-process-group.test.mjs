import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startOwnedDarwinGroup } from "./owned-process-group.mjs";
const darwin = process.platform === "darwin";
const local = dirname(fileURLToPath(import.meta.url));
const marker = "descendant.json";
const enableIdle = "process.on('SIGTERM',()=>{});setInterval(()=>{},500);setTimeout(()=>process.exit(0),6500);";
const descending = `
const cp=require("node:child_process");
const fs=require("node:fs");
const child=cp.spawn(process.execPath, ["-e",
  'process.on("SIGTERM",()=>{});setInterval(()=>{},500);setTimeout(()=>process.exit(0),6500);'+
  'require("node:fs").writeFileSync("descendant.json",JSON.stringify({pid:process.pid,ppid:process.ppid}))'
],{stdio:"ignore"});
`;
const envFor = cwd => ({ HOME: cwd, TMPDIR: cwd, LANG: "C" });
const absent = p => assert.throws(() => process.kill(p, 0), { code: "ESRCH" });

async function ready(cwd) {
  const end = performance.now()+5000;
  while (performance.now()<end) {
    try { return JSON.parse(await readFile(join(cwd, marker), "utf8")); }
    catch (err) { if (!["ENOENT"].includes(err.code) && !(err instanceof SyntaxError)) throw err; }
    await delay(20);
  }
  throw Error("No owned fixture marker.");
}

async function fixture(t) {
  const cwd = await mkdtemp(join(local, "sandbox-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

test("Explicit stop clears TERM-resistant owned descendants but leaves unrelated fixture alive",
  { skip: !darwin, timeout: 10_000 }, async t => {
    const cwd = await fixture(t);
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(()=>process.exit(0),6500)"], { stdio:"ignore" });
    const unrelatedDone = once(unrelated, "close");
    t.after(async () => { if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill(); await unrelatedDone; });
    const handle = startOwnedDarwinGroup({ executable:process.execPath,
      args:["-e", descending + enableIdle], cwd, env:envFor(cwd), graceMs:250 });
    t.after(async () => { await handle.stop(); await handle.closed; });
    await handle.started;
    const { pid, ppid } = await ready(cwd);
    process.kill(pid, 0); process.kill(ppid, 0); process.kill(unrelated.pid, 0);
    await Promise.all([handle.stop(), handle.stop()]);
    await handle.closed;
    absent(pid); absent(ppid); process.kill(unrelated.pid, 0);
  });

test("Naturally exited root still empties its group", { skip: !darwin, timeout: 10_000 }, async t => {
  const cwd = await fixture(t);
  const handle = startOwnedDarwinGroup({ executable:process.execPath, args:["-e",
    descending + `const check=setInterval(()=>{if(fs.existsSync("descendant.json"))process.exit(0)},20);`],
    cwd, env:envFor(cwd), graceMs:350 });
  t.after(async () => { await handle.stop(); await handle.closed; });
  await handle.started;
  const { pid } = await ready(cwd);
  assert.equal((await handle.rootResult)?.code, 0);
  await handle.closed;
  absent(pid);
});

test("Unexpected loss of owner IPC cleans the owned group", { skip: !darwin, timeout:10_000 }, async t => {
  const cwd = await fixture(t);
  const owner = spawn(process.execPath, ["--input-type=module", "-e",
    `import {startOwnedDarwinGroup} from ${JSON.stringify(new URL("./owned-process-group.mjs", import.meta.url).href)};
     const d=${JSON.stringify(cwd)};
     const h=startOwnedDarwinGroup({executable:process.execPath,args:["-e",${JSON.stringify(descending + enableIdle)}],
       cwd:d,env:{HOME:d,LANG:"C"},graceMs:250});
     await h.started;`], { stdio:"ignore" });
  const ownerDone = once(owner,"close");
  t.after(async () => { if (owner.exitCode===null && owner.signalCode===null) owner.kill("SIGKILL"); await ownerDone; });
  const { pid, ppid } = await ready(cwd);
  process.kill(pid,0); process.kill(ppid,0);
  owner.kill("SIGKILL"); // Known ChildProcess owned by this test only.
  await ownerDone;
  const end = performance.now()+5000;
  while (performance.now()<end) {
    try { absent(pid); absent(ppid); return; } catch { await delay(25); }
  }
  absent(pid); absent(ppid);
});

test("Immediate stop does not arm an executable", { skip:!darwin, timeout:10_000 }, async t => {
  const cwd = await fixture(t);
  const handle = startOwnedDarwinGroup({ executable:process.execPath,
    args:["-e", "require('node:fs').writeFileSync('descendant.json','unexpected')"], cwd, env:envFor(cwd) });
  await handle.stop();
  await assert.rejects(handle.started, /failed to start/);
  await handle.closed;
  await assert.rejects(readFile(join(cwd,marker)), { code:"ENOENT" });
});

const pin = process.env.ALINK_N33_OFFLINE_CLOUDFLARED;
test("Official pinned Darwin binary starts and exits using only --version",
  { skip: !darwin || !pin, timeout: 10_000 }, async t => {
    const cwd = await fixture(t);
    assert.equal(createHash("sha256").update(await readFile(pin)).digest("hex"),
      "8654fbdc9057f3e13e95f7892f417f8643113bee1b91ee2388fd0acb05210d55");
    let output="";
    const handle = startOwnedDarwinGroup({ executable:pin, args:["--version"], cwd, env:envFor(cwd),
      onFixtureOutput: chunk => { output+=chunk; } });
    t.after(async () => { await handle.stop(); await handle.closed; });
    await handle.started;
    assert.deepEqual(await handle.rootResult, { code:0, signal:null });
    assert.match(output, /^cloudflared version 2026\.11\.2 /m);
    await handle.closed;
  });
