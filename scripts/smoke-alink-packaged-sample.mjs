/** Package smoke only; no runtime dependency. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const identity = path => process.platform === "linux" ? resolve(path) : resolve(path).toLowerCase();
const isInside = (dir, path) => {
  const rel = relative(identity(dir), identity(path));
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};
const overlaps = (a, b) => isInside(a, b) || isInside(b, a);

// Stage boundaries carry only fixed labels and classifications. Never print a path or entry name.
export async function assertSampleHomeEmpty(home, stage) {
  const physical = await Promise.all([lstat(home), realpath(home)]).catch(() => undefined);
  assert.ok(physical?.[0].isDirectory() && identity(physical[1]) === identity(home), "Sample home is not physical at " + stage);
  const entries = await readdir(home, { withFileTypes: true }).catch(() => undefined);
  assert.ok(entries, "Cannot classify sample home at " + stage);
  if (entries.length === 0) return;
  const known = new Map([["documents", "documents"], ["appdata", "appdata"], ["windowspowershell", "powershell"],
    [".alink", "alink"], [".dotnet", "dotnet"], [".cache", "cache"], [".config", "config"]]);
  const classes = [...new Set(entries.map(entry => {
    const key = entry.name.toLowerCase();
    const label = key.startsWith("alink-sample-") ? "sample-prefix" : known.get(key) ?? "other";
    const kind = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other";
    return label + "/" + kind;
  }))].sort().join(",");
  assert.fail("Sample home changed at " + stage + " (" + entries.length + " entries; classes: " + classes + ")");
}

export async function packagedSampleEnvironment({ lab, profile, app, node, env }) {
  assert.ok(["win32", "darwin"].includes(process.platform), "Packaged sample witness is native only");
  assert.ok(isAbsolute(lab) && isAbsolute(profile) && identity(await realpath(lab)) === identity(lab)
    && identity(await realpath(profile)) === identity(profile) && identity(dirname(profile)) === identity(lab)
    && (await lstat(profile)).isDirectory(), "Sample requires a disposable physical sibling of package state");
  const home = join(lab, "sample-home");
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const originals = [homedir(), ...Object.entries(process.env).filter(([k]) => /^(HOME|USERPROFILE)$/i.test(k)).map(([, v]) => v)];
  for (const original of originals.filter(p => p && isAbsolute(p))) {
    assert.ok(!overlaps(home, original) && !overlaps(home, await realpath(original).catch(() => original)), "Sample home overlaps a real profile");
  }
  assert.ok(!overlaps(home, profile), "Sample home overlaps package state");
  await mkdir(home, { mode: 0o700 });
  await assertSampleHomeEmpty(home, "after-empty-fixture-creation");
  const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== key));
  childEnv[key] = home;
  const check = "const [home,profile]=process.argv.slice(1);"
    + "const fs=await import('node:fs'), os=await import('node:os'), path=await import('node:path');"
    + "const eq=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();"
    + "const t=await import('./dist/alink-first-run.js');"
    + "if(!eq(fs.realpathSync(os.homedir()),home)||t.isRestrictedSetupDirectory(path.join(home,'Alink-Sample-preflight')))process.exit(2);"
    + "let denied=false;try{t.firstRunSelectedDirectory(profile,{configDir:profile})}catch(e){denied=e instanceof t.SetupDirectoryError}"
    + "if(!denied)process.exit(3);";
  try {
    execFileSync(node, ["--input-type=module", "-e", check, home, profile], {
      cwd: app, env: childEnv, stdio: "ignore", windowsHide: true, timeout: 10000,
    });
  } catch { throw Error("Bundled Node did not prove the isolated sample home and private-state denial"); }
  await assertSampleHomeEmpty(home, "after-bundled-node-preflight");
  return { home, childEnv };
}

const wait = async (check, label) => {
  for (let i = 0; i < 120; i++) { const result = await check(); if (result) return result; await delay(75); }
  throw Error("Packaged sample condition not reached: " + label);
};

export async function witnessPackagedSample({ lab, home, admin, newGrant }) {
  const chromium = process.env.ALINK_TEST_CHROMIUM;
  assert.ok(chromium, "Set ALINK_TEST_CHROMIUM for the packaged sample witness");
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(admin), "Only the disposable loopback WebUI is allowed");
  await assertSampleHomeEmpty(home, "before-stock-setup-browser");
  const browserProfile = join(lab, "packaged-sample-headless");
  const proc = spawn(chromium, ["--headless=new", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
    "--user-data-dir=" + browserProfile, "--disable-background-networking", "--disable-sync", "--no-first-run",
    "--no-default-browser-check", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"],
  { stdio: "ignore", windowsHide: true });
  let browserError = false;
  proc.on("error", () => { browserError = true; });
  let sequence = 0, activeSocket;
  const sockets = [];
  const timers = new Set();
  try {
    const port = await wait(async () => {
      if (browserError) throw Error("Disposable Chromium did not start");
      const number = (await readFile(join(browserProfile, "DevToolsActivePort"), "utf8").catch(() => "")).split(/\r?\n/)[0];
      return /^\d{1,5}$/.test(number) && Number(number) > 0 && Number(number) < 65536 && number;
    }, "Chromium loopback listener");
    const targets = async () => {
      const response = await fetch("http://127.0.0.1:" + port + "/json/list", { redirect: "error", signal: AbortSignal.timeout(3000) });
      assert.ok(response.ok, "Could not list disposable browser targets");
      return response.json();
    };
    const attach = async target => {
      assert.ok(target && target.type === "page", "Expected a disposable page target");
      const { origin, pathname, search, hash } = new URL(target.webSocketDebuggerUrl);
      assert.ok(origin === "ws://127.0.0.1:" + port && pathname === "/devtools/page/" + target.id && !search && !hash,
        "CDP page must belong to the disposable loopback browser");
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      sockets.push(ws);
      await wait(() => ws.readyState === WebSocket.OPEN, "disposable page socket");
      const pending = new Map();
      ws.addEventListener("message", event => {
        const message = JSON.parse(String(event.data));
        const callback = pending.get(message.id);
        if (callback) { pending.delete(message.id); callback(message); }
      });
      activeSocket = ws;
      return (method, params = {}) => new Promise((yes, no) => {
        const id = ++sequence;
        const timer = setTimeout(() => { timers.delete(timer); pending.delete(id); no(Error("CDP timed out: " + method)); }, 8000);
        timers.add(timer);
        pending.set(id, reply => {
          clearTimeout(timer);
          timers.delete(timer);
          if (reply.error) no(Error("CDP rejected: " + method));
          else yes(reply.result);
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    };
    const target = (await targets()).find(p => p.type === "page");
    let rpc = await attach(target);
    const evaluate = async expression => {
      const result = await rpc("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      assert.ok(!result.exceptionDetails, "Stock WebUI browser expression failed");
      return result.result.value;
    };
    const navigate = async previous => {
      let url;
      try { url = new URL(newGrant()); } catch { throw Error("Packaged CLI did not issue a valid local grant"); }
      assert.ok(url.origin === admin && url.pathname === "/" && !url.search && !url.username && !url.password
        && /^#pair=[A-Za-z0-9_-]{24,256}$/.test(url.hash) && url.href !== previous, "Expected a new one-time packaged launcher grant");
      await rpc("Page.navigate", { url: url.href });
      await wait(() => evaluate("!!document.getElementById('panel')&&!document.getElementById('panel').hidden"), "paired stock WebUI");
      assert.ok(await evaluate("location.origin===" + JSON.stringify(admin) + "&&!location.hash&&localStorage.length+sessionStorage.length===0"),
        "Pairing left credentials in ordinary browser storage or navigation");
      return url.href;
    };
    const click = async id => {
      const el = "document.getElementById(" + JSON.stringify(id) + ")";
      await evaluate(el + ".scrollIntoView({block:'center'})");
      const point = await evaluate("(async()=>{await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);const e="
        + el + ",r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;"
        + "return !e.disabled&&r.width>0&&r.height>0&&e.contains(document.elementFromPoint(x,y))?{x,y}:null})()");
      assert.ok(point, "Stock button was not clickable: " + id);
      await rpc("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
      await rpc("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 });
    };
    const state = () => evaluate("api('/settings').then(s=>({saved:s.rootRules.map(r=>r.path),active:s.active.roots,readOnly:s.rootRules.every(r=>r.read&&!r.write&&!r.delete&&!r.shell&&!r.agent)}))");
    const firstGrant = await navigate();
    const initial = await state();
    assert.ok(initial.saved.length === 0 && initial.active.length === 0, "Expected an unconfigured packaged profile");
    await evaluate("window.confirm=()=>true"); // Synthetic scope only; follow stock consent logic.
    await click("setupSample");
    await wait(() => evaluate("!document.getElementById('setupPreview').hidden&&!document.getElementById('setupApply').disabled"), "sample is staged");
    const staged = await state();
    const root = staged.saved[0];
    assert.ok(staged.saved.length === 1 && staged.active.length === 0 && staged.readOnly && typeof root === "string"
      && identity(dirname(root)) === identity(home), "Stock sample was not staged as the sole read-only fixture");
    const folders = await readdir(home);
    assert.ok(folders.length === 1 && /^Alink-Sample-/.test(folders[0]) && identity(join(home, folders[0])) === identity(root)
      && identity(await realpath(root)) === identity(root) && (await lstat(root)).isDirectory(), "Expected one physical generated sample folder");
    const welcome = join(root, "welcome.txt");
    assert.ok((await readdir(root)).join() === "welcome.txt" && (await lstat(welcome)).isFile()
      && (await readFile(welcome, "utf8")).includes("不包含任何个人数据"), "Expected only the generated welcome file");
    const { targetId } = await rpc("Target.createTarget", { url: "about:blank" });
    assert.ok(targetId && targetId !== target.id, "Reopen requires a fresh browser target");
    rpc = await attach(await wait(async () => (await targets()).find(t => t.id === targetId), "fresh page target"));
    assert.ok((await rpc("Target.closeTarget", { targetId: target.id })).success, "Old target did not close");
    await wait(async () => !(await targets()).some(t => t.id === target.id), "old page removed");
    await navigate(firstGrant);
    await wait(() => evaluate("!document.getElementById('pendingDirectoryResume').hidden"), "pending state restored");
    const reopened = await state();
    assert.ok(reopened.saved.length === 1 && reopened.saved[0] === root && reopened.active.length === 0 && reopened.readOnly,
      "Opening the saved setup did not preserve the inactive read-only fixture");
    await evaluate("window.confirm=()=>true");
    await click("applyRoots");
    await wait(() => evaluate("document.getElementById('rootApplyResult').textContent.includes('立即生效')&&document.getElementById('pendingDirectoryResume').hidden"), "explicit apply succeeded");
    const applied = await state();
    assert.ok(applied.saved.length === 1 && applied.saved[0] === root && applied.active.length === 1
      && applied.active[0] === root && applied.readOnly, "Explicit apply did not activate exactly the read-only sample");
    console.log("ALINK_PACKAGED_STOCK_SAMPLE_RESUME_OK: generated fixture only, fresh pairing, pending restored, explicit read-only apply");
  } finally {
    for (const timer of timers) clearTimeout(timer);
    if (activeSocket?.readyState === WebSocket.OPEN) {
      try { activeSocket.send(JSON.stringify({ id: ++sequence, method: "Browser.close" })); } catch {}
    }
    for (const ws of sockets) ws.close();
    for (let i = 0; i < 20 && proc.exitCode === null && proc.signalCode === null && !browserError; i++) await delay(100);
    if (proc.exitCode === null && proc.signalCode === null && !browserError) {
      proc.kill();
      for (let i = 0; i < 20 && proc.exitCode === null && proc.signalCode === null; i++) await delay(100);
      assert.ok(proc.exitCode !== null || proc.signalCode !== null, "Disposable Chromium did not stop");
    }
  }
}
