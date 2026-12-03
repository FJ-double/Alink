import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startOwnedDarwinGroup } from "./owned-process-group.mjs";

const base = dirname(fileURLToPath(import.meta.url));
const ttl = "process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),6500);";
const childBody = ttl + "require('node:fs').writeFileSync('ready.json',JSON.stringify({pid:process.pid, root:process.ppid}));";
const rootBody = "require('node:child_process').spawn(process.execPath,['-e'," +
  JSON.stringify(childBody) + "],{stdio:'ignore'});" + ttl;
function isAbsent(pid) {
  try { process.kill(pid, 0); return false; } catch (err) {
    if (err?.code === "ESRCH") return true;
    throw err;
  }
}
async function marker(cwd) {
  for (let i = 0; i < 150; i++) {
    try { return JSON.parse(await readFile(join(cwd, "ready.json"), "utf8")); }
    catch (err) { if (err?.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err; }
    await delay(20);
  }
  throw Error("No local fixture readiness marker.");
}

test("A single hard supervisor crash still empties only its verified group",
  { skip: process.platform !== "darwin", timeout: 12_000 }, async t => {
    const cwd = await mkdtemp(join(base, "hard-crash-"));
    let fault, owned;
    const other = spawn(process.execPath, ["-e", "setTimeout(()=>process.exit(0),6500)"], { stdio:"ignore" });
    const otherExit = once(other, "exit");
    const handle = startOwnedDarwinGroup({
      executable: process.execPath, args: ["-e", rootBody], cwd,
      env: { HOME:cwd, TMPDIR:cwd, LANG:"C" }, graceMs: 240,
      onFixtureCrash: signalExactSupervisor => { fault = signalExactSupervisor; },
    });
    t.after(async () => {
      // Even an older candidate lacking recovery cannot leave fixture work
      // behind: both fixture processes have independent bounded lifetimes.
      await handle.stop();
      await Promise.allSettled([handle.closed]);
      for (let i=0; i<150 && owned && (!isAbsent(owned.pid) || !isAbsent(owned.root)); i++) await delay(40);
      if (other.exitCode === null && other.signalCode === null) other.kill();
      await otherExit;
      await rm(cwd, { recursive:true, force:true });
      if (owned) {
        assert.equal(isAbsent(owned.pid), true, "descendant watchdog cleanup");
        assert.equal(isAbsent(owned.root), true, "root watchdog cleanup");
      }
    });
    await handle.started;
    owned = await marker(cwd);
    assert.equal(isAbsent(owned.pid), false);
    assert.equal(isAbsent(owned.root), false);
    assert.equal(isAbsent(other.pid), false);
    assert.equal(typeof fault, "function");
    fault(); // This armed supervisor signals itself through the private fixture channel.
    await handle.closed;
    assert.equal(isAbsent(owned.pid), true);
    assert.equal(isAbsent(owned.root), true);
    assert.equal(isAbsent(other.pid), false);
  });
