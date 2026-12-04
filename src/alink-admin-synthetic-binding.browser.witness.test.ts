import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { Agent, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAlinkAdmin } from "./alink-admin.js";
import { localUiLaunchUrl } from "./alink-local-ui.js";
import { loadConfig } from "./config.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";

const browser = process.env.ALINK_TEST_CHROMIUM;
const code = "ALINK-TEST-0123456789ABCDEF", other = "ALINK-TEST-AAAAAAAAAAAAAAAA";
const endpoint = "/api/experiments/synthetic-device-binding";
const initial = "重新打开页面不会显示之前的测试绑定结果。";

test("private synthetic stock form is absent by default and binds only in an isolated paired browser", {
  skip: process.env.ALINK_RUN_SYNTHETIC_BINDING_WITNESS !== "1" || !browser,
  timeout: 55_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-binding-browser-")));
  const active: { server: Server; admin: ReturnType<typeof createAlinkAdmin> }[] = [];
  const agent = new Agent();
  const bindings = new Map<string, string>();
  const requestIds: string[] = [];
  let calls = 0, candidate: ReturnType<typeof spawn> | undefined, socket: WebSocket | undefined;
  const processExited = () => candidate === undefined || candidate.exitCode !== null || candidate.signalCode !== null;
  t.after(async () => {
    try {
      if (socket?.readyState === WebSocket.OPEN) {
        for (const requestId of requestIds) socket.send(JSON.stringify({ id: ++sequence, method: "Fetch.failRequest",
          params: { requestId, errorReason: "Aborted" } }));
        socket.send(JSON.stringify({ id: ++sequence, method: "Browser.close" }));
      }
    } finally {
      socket?.close();
      if (!processExited()) await delay(350);
      if (!processExited()) {
        const owned = candidate!;
        const exited = once(owned, "exit").catch(() => undefined);
        owned.kill();
        await Promise.race([exited, delay(2500)]);
      }
      agent.destroy();
      await Promise.all(active.map(async ({ server, admin }) => {
        try {
          if (server.listening) await new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections();
          });
        } finally { admin.close(); }
      }));
      assert.ok(processExited(), "Owned Chromium exit unconfirmed; fixture directory intentionally retained");
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    }
  });

  const adapter = {
    bindSyntheticFixture(input: string): "bound" | "already-bound" | "rejected" {
      calls++;
      if (input !== code) return "rejected";
      if (bindings.has("synthetic-device-A")) return "already-bound";
      bindings.set("synthetic-device-A", "synthetic-binding-A");
      return "bound";
    },
  };
  const open = async (mode: "fixture" | "default") => {
    const base = join(root, mode), sample = join(base, "sample");
    await mkdir(sample, { recursive: true });
    const config = loadConfig(writeTestDevspaceConfig(join(base, "config"), {
      storage: { stateDir: join(base, "state") },
      workspaces: { allowedRoots: [sample] }, tools: { mode: "lite" }, logging: { level: "silent" },
    }));
    const admin = mode === "default" ? createAlinkAdmin(config) :
      createAlinkAdmin(config, undefined, undefined, undefined, undefined, adapter);
    const server = admin.app.listen(0, "127.0.0.1");
    active.push({ server, admin });
    await once(server, "listening");
    const adr = server.address();
    assert.ok(adr && typeof adr !== "string" && adr.address === "127.0.0.1");
    return { origin: "http://127.0.0.1:" + adr.port, grant: () => localUiLaunchUrl(adr.port, config.oauth.ownerToken) };
  };
  const [stock, fixture] = await Promise.all([open("default"), open("fixture")]);
  const profile = join(root, "browser");
  let launchFailed = false, devtoolsPort = "", sequence = 0;
  candidate = spawn(browser!, ["--headless=new", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
    "--user-data-dir=" + profile, "--disable-background-networking", "--disable-sync", "--no-first-run",
    "--no-default-browser-check", "about:blank"], { stdio: "ignore", windowsHide: true });
  candidate.on("error", () => { launchFailed = true; });
  for (let i = 0; i < 80 && !devtoolsPort && !launchFailed; i++) {
    devtoolsPort = ((await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split(/\r?\n/)[0] ?? "");
    if (!devtoolsPort) await delay(100);
  }
  assert.ok(!launchFailed && /^\d+$/.test(devtoolsPort), "Isolated Chromium did not start");
  const targetList = await new Promise<{ type: string; url: string; webSocketDebuggerUrl: string }[]>((resolve, reject) => {
    const req = request("http://127.0.0.1:" + devtoolsPort + "/json/list", { agent, signal: AbortSignal.timeout(2500) }, async res => {
      try {
        assert.equal(res.statusCode, 200);
        let raw = "";
        for await (const chunk of res.setEncoding("utf8")) {
          raw += chunk;
          if (raw.length > 65536) throw new Error("Fixture browser target data exceeded bound");
        }
        resolve(JSON.parse(raw));
      } catch (err) { reject(err); }
    });
    req.once("error", reject);
    req.end();
  });
  const pages = targetList.filter(x => x.type === "page" && x.url === "about:blank");
  assert.equal(pages.length, 1);
  const socketUrl = new URL(pages[0]!.webSocketDebuggerUrl);
  assert.equal(socketUrl.origin, "ws://127.0.0.1:" + devtoolsPort);
  socket = new WebSocket(socketUrl);
  const callbacks = new Map<number, (msg: Record<string, any>) => void>();
  socket.addEventListener("message", event => {
    const message = JSON.parse(String(event.data));
    if (message.method === "Fetch.requestPaused") {
      if (message.params.request.url === fixture.origin + endpoint) requestIds.push(message.params.requestId);
      return;
    }
    if (typeof message.id === "number") callbacks.get(message.id)?.(message);
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Fixture browser debugger timed out")), 2500);
    socket!.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket!.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Fixture browser debugger unavailable")); }, { once: true });
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { callbacks.delete(id); reject(new Error("Fixture browser debugger command timed out")); }, 3500);
    callbacks.set(id, message => {
      clearTimeout(timer); callbacks.delete(id);
      if (message.error) reject(new Error("Fixture browser debugger command failed: " + method));
      else resolve(message.result);
    });
    socket!.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression: string) => {
    const result = await rpc("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!result.exceptionDetails, "Fixture browser expression raised an exception");
    return result.result.value;
  };
  const wait = async (expression: string) => {
    for (let i = 0; i < 80; i++) { if (await evaluate(expression)) return; await delay(50); }
    throw new Error("Fixture browser condition did not settle");
  };
  const openPaired = async (app: typeof stock) => {
    await rpc("Page.navigate", { url: "about:blank" });
    await wait("location.href==='about:blank'");
    await rpc("Page.navigate", { url: await app.grant() });
    await wait("location.origin===" + JSON.stringify(app.origin) + "&&location.hash===''&&document.getElementById('panel')?.hidden===false");
  };
  const click = async (id: string) => {
    const xy = await evaluate("(()=>{const e=document.getElementById(" + JSON.stringify(id) +
      ");if(!e||!e.getClientRects().length)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();" +
      "const x=r.left+r.width/2,y=r.top+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()");
    assert.ok(xy, "Visible fixture control was not reachable");
    await rpc("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...xy });
    await rpc("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...xy });
  };
  const noStoredInput = () => evaluate("localStorage.length+sessionStorage.length===0&&document.cookie===''");
  await openPaired(stock);
  assert.equal(await evaluate("!document.getElementById('syntheticBindingForm')"), true);
  await openPaired(fixture);
  await wait("document.getElementById('syntheticBindingFixture')?.hidden===false");
  assert.equal(await evaluate("document.getElementById('syntheticBindingStatus').textContent"), initial);
  assert.equal(await noStoredInput(), true);
  assert.equal(await evaluate("document.documentElement.outerHTML.includes(" + JSON.stringify(code) + ")"), false);

  await rpc("Fetch.enable", { patterns: [{ urlPattern: fixture.origin + endpoint, requestStage: "Request" }] });
  await click("syntheticBindingCode");
  await rpc("Input.insertText", { text: code });
  await click("syntheticBindingSubmit");
  await wait("document.getElementById('syntheticBindingSubmit').disabled&&document.getElementById('syntheticBindingCode').value===''");
  for (let i = 0; i < 20 && !requestIds.length; i++) await delay(25);
  assert.equal(requestIds.length, 1);
  await click("syntheticBindingSubmit");
  assert.equal(requestIds.length, 1);
  assert.equal(calls, 0);
  await rpc("Fetch.continueRequest", { requestId: requestIds.shift()! });
  await rpc("Fetch.disable");
  await wait("document.getElementById('syntheticBindingStatus').textContent==='测试设备已绑定。未创建隧道，未验证公网连接。'");
  assert.equal(calls, 1);

  await click("syntheticBindingCode");
  await rpc("Input.insertText", { text: code });
  await click("syntheticBindingSubmit");
  await wait("!document.getElementById('syntheticBindingSubmit').disabled");
  assert.equal(calls, 2);
  assert.deepEqual([...bindings], [["synthetic-device-A", "synthetic-binding-A"]]);

  await click("syntheticBindingCode");
  await rpc("Input.insertText", { text: other });
  await click("syntheticBindingSubmit");
  await wait("document.getElementById('syntheticBindingStatus').textContent==='测试绑定码未被接受。未验证公网连接。'");
  assert.equal(calls, 3);
  assert.equal(await evaluate("document.getElementById('syntheticBindingCode').value"), "");
  assert.equal(await noStoredInput(), true);
  await click("logout");
  await wait("document.getElementById('panel').hidden&&document.getElementById('syntheticBindingFixture').hidden");
  await openPaired(fixture);
  assert.equal(await evaluate("document.getElementById('syntheticBindingCode').value"), "");
  assert.equal(await evaluate("document.getElementById('syntheticBindingStatus').textContent"), initial);
  assert.equal(calls, 3);
  assert.equal(await noStoredInput(), true);
});
