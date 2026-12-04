import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAlinkAdmin } from "./alink-admin.js";
import { loadConfig } from "./config.js";
import { initAlink } from "./alink-home.js";
import { localUiLaunchUrl } from "./alink-local-ui.js";
import { loadDevspaceFiles, setDevspaceConfigValues } from "./user-config.js";
import { createServer as netServer } from "node:net";
import { AlinkService } from "./alink-service.js";

import { isRestrictedSetupDirectory } from "./alink-first-run.js";

const browser = process.env.ALINK_TEST_CHROMIUM;
for (const resumeOnly of [false, true]) test(resumeOnly ? "saved sample remains pending after closing and reopening a freshly paired tab until explicit directory apply" : "Alink real browser pairs, tries a read-only sample, then edits advanced settings", { skip: !browser, timeout: 60000 }, async t => {
  const parent = await realpath(process.env.ALINK_TEST_TEMP_PARENT || (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) || tmpdir());
  assert.ok(!isRestrictedSetupDirectory(join(parent, "alink-fixture")), "Set ALINK_TEST_TEMP_PARENT to an approved disposable directory outside protected locations");
  const root = await realpath(await mkdtemp(join(parent, "alink-browser-")));
  const samples = join(root, "samples");
  await mkdir(samples);
  const allowed = join(root, "allowed");
  await mkdir(allowed);
  const reservation = netServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const reserved = reservation.address();
  assert.ok(reserved && typeof reserved !== "string");
  const mcpPort = reserved.port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const env = { ALINK_HOME: join(root, "config"), DEVSPACE_CONFIG_DIR: join(root, "config") };
  initAlink(env);
  setDevspaceConfigValues([{ path: ["server", "port"], value: mcpPort }, { path: ["logging", "level"], value: "silent" }], env);
  const config = loadConfig(env);
  const service = new AlinkService(config, env);
  await service.change("start");
  const admin = createAlinkAdmin(config, service, undefined, undefined, samples);
  const server = admin.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const profile = join(root, "browser");
  const grantUrl = await localUiLaunchUrl(address.port, config.oauth.ownerToken);
  const proc = spawn(browser!, ["--headless=new", "--remote-debugging-port=0",
    "--user-data-dir=" + profile, "--disable-background-networking", "--disable-sync",
    "--no-first-run", "--no-default-browser-check", grantUrl],
  { stdio: "ignore", windowsHide: true });
  let socket: WebSocket | undefined;
  let sequence = 0;
  const requests = new Map<number, (message: Record<string, any>) => void>();
  const rpc = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { requests.delete(id); reject(new Error("Browser RPC timed out: " + method)); }, 5000);
    requests.set(id, msg => { clearTimeout(timer); if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result); });
    socket!.send(JSON.stringify({ id, method, params }));
  });
  t.after(async () => {
    if (socket?.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify({ id: ++sequence, method: "Browser.close" })); } catch { /* close below */ }
      socket.close();
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([once(proc, "exit").catch(() => undefined), delay(3000)]);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await service.change("stop");
    admin.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });
  let port = "";
  for (let i = 0; i < 100 && !port; i++) {
    port = (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split(/\r?\n/)[0]!;
    if (!port) await delay(100);
  }
  assert.match(port, /^\d+$/);
  const listTargets = async () => await (await fetch("http://127.0.0.1:" + port + "/json/list")).json() as Array<{ id: string; type: string; webSocketDebuggerUrl: string }>;
  const targets = await listTargets();
  const page = targets.find(target => target.type === "page");
  assert.ok(page);
  const attachPage = async (wsUrl: string) => {
    socket = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => { socket!.addEventListener("open", () => resolve(), { once: true }); socket!.addEventListener("error", reject, { once: true }); });
    socket.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (typeof msg.id === "number") { const cb = requests.get(msg.id); requests.delete(msg.id); cb?.(msg); }
    });
  };
  await attachPage(page.webSocketDebuggerUrl);
  const evaluate = async (expression: string) => {
    const result = await rpc("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async (expression: string) => {
    for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await delay(100); }
    throw new Error("Browser condition failed: " + expression);
  };
  await waitFor("!!document.getElementById('panel')&&!document.getElementById('panel').hidden");
  assert.equal(await evaluate("location.hash"), "");
  assert.equal(await evaluate("localStorage.length+sessionStorage.length"), 0);
  assert.equal(await evaluate("document.cookie"), "");
  assert.equal(await evaluate("document.getElementById('owner').value"), "");
  assert.equal(await evaluate("document.getElementById('setupWizard').hidden"), false);
  if (resumeOnly) {
    const clickVisible = async (id: string) => {
      const elem = "document.getElementById(" + JSON.stringify(id) + ")";
      await evaluate(elem + ".scrollIntoView({block:'center'})");
      const point = await evaluate(`(async()=>{await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
        const e=${elem},r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
        return !e.disabled&&r.width>0&&r.height>0&&e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`);
      assert.ok(point, "button not clickable: " + id);
      await rpc("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await rpc("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
      await rpc("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 });
    };
    const state = () => evaluate("api('/settings').then(s=>({saved:s.rootRules.map(r=>r.path),active:s.active.roots,readOnly:s.rootRules.every(r=>!r.write&&!r.shell)}))");
    await evaluate("window.confirm=()=>true");
    await clickVisible("setupSample");
    await waitFor("!document.getElementById('setupPreview').hidden&&document.getElementById('setupApply').disabled===false");
    const before = await state();
    assert.equal(before.saved.length, 1);
    assert.equal(dirname(before.saved[0]), samples);
    assert.deepEqual(before.active, []);
    assert.equal(before.readOnly, true);
    assert.equal(await evaluate("document.getElementById('pendingDirectoryResume').hidden"), true);
    const { targetId } = await rpc("Target.createTarget", { url: "about:blank" });
    assert.ok(typeof targetId === "string" && targetId !== page.id);
    const newPage = (await listTargets()).find(p => p.type === "page" && p.id === targetId);
    assert.ok(newPage);
    await attachPage(newPage.webSocketDebuggerUrl);
    assert.equal((await rpc("Target.closeTarget", { targetId: page.id })).success, true);
    for (let i = 0; i < 50 && (await listTargets()).some(p=>p.id===page.id); i++) await delay(50);
    assert.ok(!(await listTargets()).some(p=>p.id===page.id));
    const freshUrl = await localUiLaunchUrl(address.port, config.oauth.ownerToken);
    assert.ok(freshUrl !== grantUrl);
    await rpc("Page.navigate", { url: freshUrl });
    await waitFor("!!document.getElementById('panel')&&!document.getElementById('panel').hidden&&!document.getElementById('pendingDirectoryResume').hidden");
    assert.equal(await evaluate("location.hash"), "");
    assert.equal(await evaluate("document.getElementById('setupWizard').hidden"), true);
    assert.deepEqual(await state(), before);
    await evaluate("window.confirm=()=>true");
    await clickVisible("applyRoots");
    await waitFor("document.getElementById('rootApplyResult').textContent.includes('立即生效')&&document.getElementById('pendingDirectoryResume').hidden");
    assert.deepEqual(await state(), { saved: before.saved, active: before.saved, readOnly: true });
    return;
  }
  await t.test("cloud guidance links are clickable and headings remain visible at desktop and narrow widths", async () => {
    for (const width of [1000, 375]) {
      await rpc("Emulation.setDeviceMetricsOverride", { width, height: 720, deviceScaleFactor: 1, mobile: false });
      await waitFor("innerWidth===" + width);
      for (const [selector, target] of [
        ["#setupCloudLink", "#cloudOnboarding"],
        ["#cloudOnboarding a[href='#overview']", "#overview"],
      ] as const) {
        assert.notEqual(await evaluate("location.hash"), target);
        const link = "document.querySelector(" + JSON.stringify(selector) + ")";
        await evaluate(link + ".scrollIntoView({block:'center',inline:'nearest'})");
        const point = await evaluate(`(async()=>{
          await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
          const link=${link};
          for (const r of link.getClientRects()) {
            const x=r.left+r.width/2,y=r.top+r.height/2;
            if(r.width>0&&r.height>0&&link.contains(document.elementFromPoint(x,y)))return {x,y};
          }
          return null;
        })()`);
        assert.ok(point, "link is not reachable at " + width + "px: " + selector);
        await rpc("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
        await rpc("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
        await rpc("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 });
        await waitFor("location.hash===" + JSON.stringify(target));
        const heading = "document.querySelector(" + JSON.stringify(target + " > h2") + ")";
        await waitFor(`(()=>{const h=${heading},r=h.getBoundingClientRect(),bar=document.querySelector('header');
          return r.height>0&&r.width>8&&r.top>=bar.getBoundingClientRect().bottom-1&&r.bottom<=innerHeight
            &&h.contains(document.elementFromPoint(r.left+4,r.top+r.height/2));})()`);
      }
    }
    assert.match(await evaluate("document.getElementById('cloudReachability').textContent"), /未验证公网可达性/);
    await rpc("Emulation.clearDeviceMetricsOverride");
    await evaluate("history.replaceState(history.state,'',location.pathname+location.search);scrollTo(0,0)");
  });
  await evaluate("window.acknowledgedRootReviews=[];window.confirm=text=>{window.acknowledgedRootReviews.push(text);return true};document.getElementById('setupSample').click()");
  await waitFor("!document.getElementById('setupPreview').hidden");
  assert.match(await evaluate("document.getElementById('setupPreview').textContent"), /不包含任何个人数据/);
  assert.match(await evaluate("window.acknowledgedRootReviews[0]"), /OAuth/);
  const readOnly = loadDevspaceFiles(env).config;
  assert.deepEqual(readOnly.tools.liteAllowedTools, ["list_roots", "list_directory", "read", "search"]);
  assert.equal(readOnly.workspaces.liteRootRules?.[0]?.shell, false);
  assert.equal(readOnly.workspaces.liteRootRules?.[0]?.write, false);
  assert.equal(readOnly.subagents.enabled, false);
  await evaluate("document.getElementById('setupApply').click()");
  await waitFor("document.getElementById('setupApply').hidden&&document.getElementById('setupFeedback').textContent.includes('已应用')");
  const token = await evaluate("api('/tokens','POST',{name:'isolated-browser-reader',allowedTools:['read']})");
  const read = await fetch("http://127.0.0.1:" + mcpPort + "/mcp", { method: "POST", headers: {
    Authorization: "Bearer " + token.token, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "read", arguments: { path: join(readOnly.workspaces.allowedRoots[0]!, "welcome.txt") },
  } }) });
  assert.equal(read.status, 200);
  assert.match(await read.text(), /不包含任何个人数据/);
  await evaluate("api('/tokens/'+" + JSON.stringify(token.id) + ",'DELETE')");
  await evaluate("document.getElementById('setupDone').click(); document.querySelector('#roots button').click()");
  await waitFor("document.getElementById('installedVersion').textContent.length>0");
  assert.match(await evaluate("document.getElementById('mcpListener').textContent"), new RegExp(":" + mcpPort + "$"));
  assert.match(await evaluate("document.getElementById('adminListener').textContent"), new RegExp(":" + address.port + "$"));
  assert.equal(await evaluate("document.getElementById('macRecovery').hidden"), process.platform !== "darwin");
  await evaluate("document.getElementById('addRoot').click();document.querySelector('[data-root-path]').value=" + JSON.stringify(allowed));
  await evaluate("window.confirm=()=>true;document.querySelector('#roots input[value=write]').checked=true;document.getElementById('applyRoots').click()");
  await waitFor("document.getElementById('rootApplyResult').textContent.includes('立即生效')");
  await evaluate("document.querySelector('#tools input[value=exec_command]').checked=false");
  await evaluate("document.querySelector('[data-id=codex] details button').click();document.querySelector('[data-id=codex] [data-env-name]').value='BROWSER_FIXTURE';document.querySelector('[data-id=codex] [data-env-value]').value='test-only';document.getElementById('save').click()");
  await waitFor("!document.getElementById('save').disabled && document.getElementById('pendingState').textContent.includes('等待')");
  const saved = loadDevspaceFiles(env).config;
  assert.equal(saved.workspaces.liteRootRules?.[0]?.write, true);
  assert.equal(saved.workspaces.liteRootRules?.[0]?.shell, false);
  assert.ok(!saved.tools.liteAllowedTools?.includes("exec_command"));
  assert.equal(saved.subagents.providers.find(p => p.id === "codex")?.env?.BROWSER_FIXTURE, "test-only");
  assert.equal(await evaluate("document.querySelector('[data-id=codex] [data-env-value]').value"), "");
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  await rpc("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await waitFor("window.innerWidth===390");
  assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true);
  await evaluate("window.confirm=()=>true;document.getElementById('serviceRestart').click()");
  await waitFor("!document.getElementById('serviceRestart').disabled && document.getElementById('pendingState').textContent.includes('已应用')");
  assert.equal((await fetch("http://127.0.0.1:" + mcpPort + "/healthz")).status, 200);
  await evaluate("document.getElementById('serviceStop').click()");
  await waitFor("!document.getElementById('serviceStart').disabled");
  await assert.rejects(fetch("http://127.0.0.1:" + mcpPort + "/healthz"));
  await evaluate("document.getElementById('serviceStart').click()");
  await waitFor("!document.getElementById('serviceStop').disabled");
  assert.equal((await fetch("http://127.0.0.1:" + mcpPort + "/healthz")).status, 200);
});
