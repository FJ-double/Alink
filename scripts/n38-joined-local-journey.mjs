/** Maintainer acceptance only. Not imported by the runtime or included in a package. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, readFile, realpath, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mockActivation } from "../experiments/n38-mock-activation/ledger.mjs";

const binding = "__alinkN38Action";
const actions = new Set(["activate", "grant", "online", "probe", "revoke"]);
const origin = (value, protocol = "http:") => {
  const u = new URL(value);
  assert.ok(u.protocol === protocol && u.hostname === "127.0.0.1" && u.port && !u.username && !u.password);
  return u.origin;
};
const wait = async (predicate, label) => {
  for (let i = 0; i < 120; i++) { if (await predicate()) return; await sleep(75); }
  throw Error("N38 condition not reached: " + label);
};
function overlay(body, style, bindingName) {
  for (const el of [...document.body.children]) el.hidden = true;
  const host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = body;
  const css = root.appendChild(document.createElement("style"));
  css.textContent = style + ":host{display:block} [hidden]{display:none!important}";
  document.body.appendChild(host);
  const get = id => root.getElementById(id);
  get("code").maxLength = 64;
  get("buy-hint").textContent = "接受本次测试生成的一次性代码。不要输入真实凭据。";
  get("byo-form").hidden = true;
  root.querySelector("input[value=byo]").disabled = true;
  get("simulate-probe").textContent = "验证本机样例读取";
  for (const id of ["simulate-probe-fail","simulate-offline","reset"]) get(id).hidden = true;
  root.querySelector("header .badge").textContent = "安装验收叠层 · 不连接公网";
  root.querySelector("footer").textContent = "只验证这次独立测试安装与合成文件，不连接真实公网。";
  root.querySelector(".folder small").textContent = "Alink 生成的本机样例，不包含个人数据";
  let current = {};
  const send = (action, code) => globalThis[bindingName](JSON.stringify({action, ...(code === undefined ? {} : {code})}));
  get("bought-form").addEventListener("submit", e => {
    e.preventDefault();
    const code = get("code").value.trim();
    get("code").value = "";
    send("activate", code);
  });
  get("grant").onclick = () => send(current.granted ? "revoke" : "grant");
  get("simulate-online").onclick = () => send("online");
  get("simulate-probe").onclick = () => send("probe");
  globalThis.__n38Draw = state => {
    current = state;
    get("stage-device").dataset.good = state.bound;
    get("stage-tunnel").dataset.good = state.online;
    get("stage-mcp").dataset.good = state.proved;
    get("device-state").textContent = state.bound ? "设备已绑定（模拟）" : "未绑定";
    get("tunnel-state").textContent = state.online ? "模拟隧道在线" : "未上线";
    get("mcp-state").textContent = state.proved ? "本机样例读取已验证" : "未验证";
    get("activate").disabled = state.bound;
    get("grant").disabled = !state.bound || state.revoked;
    get("grant").textContent = state.granted ? "撤销文件夹授权" : "确认授权此文件夹";
    get("access-note").textContent = state.granted ? "已确认这个只读样例目录。" : state.revoked ? "本机客户端已撤销。" : "尚未确认只读范围。";
    get("simulate-online").disabled = !state.bound || state.online;
    get("simulate-probe").disabled = !state.online || !state.granted || state.proved;
    get("endpoint").hidden = !state.address;
    get("mcp-address").textContent = state.address ?? "";
    get("message").textContent = state.message;
  };
  // Harness-only hooks within the owned headless tab; never part of stock WebUI.
  globalThis.__n38Click = (id, value) => {
    if (value !== undefined) get("code").value = value;
    get(id).click();
  };
  globalThis.__n38State = () => ({
    ...current, addressVisible: !get("endpoint").hidden,
    boundText: get("device-state").textContent, mcpText: get("mcp-state").textContent,
  });
}

export async function runN38JoinedLocalJourney({ lab, profile, admin, mcp, grantUrl, chromium = process.env.ALINK_TEST_CHROMIUM }) {
  assert.ok(chromium, "Set ALINK_TEST_CHROMIUM for the disposable N38 acceptance browser");
  lab = await realpath(lab);
  profile = await realpath(profile);
  const childPath = relative(lab, profile);
  assert.ok(childPath && !childPath.startsWith("..") && !isAbsolute(childPath), "N38 requires a profile inside its disposable harness lab");
  await access(join(profile, ".alink-home"));
  assert.equal(origin(admin), admin);
  assert.equal(origin(mcp), mcp);
  assert.notEqual(admin, mcp);
  assert.equal(origin(grantUrl), admin);
  assert.match(new URL(grantUrl).hash, /^#pair=[A-Za-z0-9_-]{24,256}$/);
  const boundedFetch = (u, options) => fetch(u, { ...options, redirect: "error", signal: AbortSignal.timeout(5000) });
  assert.equal((await boundedFetch(admin + "/api/settings")).status, 401);
  const browserProfile = join(lab, "n38-headless");
  const proc = spawn(chromium, ["--headless=new", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1",
    "--user-data-dir=" + browserProfile, "--disable-background-networking", "--disable-sync", "--no-first-run",
    "--no-default-browser-check", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"],
  { stdio:"ignore", windowsHide:true });
  let browserError;
  proc.on("error", e => { browserError = e; });
  let socket, db, sdk, idForToken, api;
  let queue = Promise.resolve(), failed, sequence = 0;
  let dispatch = () => { throw Error("N38 overlay is not ready"); };
  const pending = new Map();
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(Error("N38 browser operation timed out: " + method)); }, 8000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(Error("N38 browser operation failed: " + method));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async (expression) => {
    const r = await rpc("Runtime.evaluate", { expression, awaitPromise:true, returnByValue:true });
    assert.ok(!r.exceptionDetails, "N38 stock/fixture browser expression failed");
    return r.result.value;
  };
  try {
    let port;
    await wait(async () => {
      if (browserError) throw Error("N38 test browser could not start");
      const address = await readFile(join(browserProfile, "DevToolsActivePort"), "utf8").catch(() => "");
      if (/^\d+$/.test(address.split(/\r?\n/)[0])) port = address.split(/\r?\n/)[0];
      return port;
    }, "disposable Chromium");
    const page = (await (await boundedFetch("http://127.0.0.1:" + port + "/json/list")).json()).find(t => t.type === "page");
    assert.ok(page && origin(page.webSocketDebuggerUrl, "ws:") === "ws://127.0.0.1:" + port);
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await Promise.race([once(socket,"open"),sleep(5000).then(() => { throw Error("N38 headless websocket did not open"); })]);
    socket.addEventListener("message", ({ data }) => {
      const m = JSON.parse(String(data));
      if (typeof m.id === "number") { const take = pending.get(m.id); pending.delete(m.id); take?.(m); }
      if (m.method === "Runtime.bindingCalled" && m.params.name === binding) {
        queue = queue.then(async () => dispatch(JSON.parse(m.params.payload))).catch(error => { failed = error; });
      }
    });
    await rpc("Runtime.enable");
    await rpc("Page.navigate", {url:grantUrl});
    await wait(() => evaluate("document.getElementById('panel')!==null && !document.getElementById('panel').hidden"), "stock WebUI paired");
    assert.equal(await evaluate("location.origin"), admin);
    assert.equal(await evaluate("location.hash"), "");
    assert.equal(await evaluate("localStorage.length+sessionStorage.length"), 0);
    api = async (path, method, body) => {
      const args = JSON.stringify(body === undefined ? [path,method ?? "GET"] : [path,method ?? "GET",body]);
      const r = await evaluate("api(..." + args + ").then(v=>({ok:true,value:v}),e=>({ok:false,code:e.code,review:e.review}))");
      if (!r.ok) throw Object.assign(Error("N38 installed admin rejected " + path), { code:r.code, review:r.review });
      return r.value;
    };
    const start = await api("/settings");
    assert.deepEqual(start.active.roots, []);
    assert.equal(start.agentsEnabled, false);
    assert.ok(start.setupAvailable, "N38 requires a fresh isolated first-run profile");

    db = new DatabaseSync(join(profile, "n38-acceptance-mock.sqlite"));
    const random = n => randomBytes(n).toString("hex");
    const device = random(16), hostname = "d-" + random(16) + ".connect.alink.invalid";
    const seller = {}, buyer = {}, native = {}, observer = {}, anotherDevice = {};
    const customer = "fixture-n38-buyer", tunnelRef = "fixture-n38-tunnel";
    const ledger = mockActivation({db, actors:new Map([
      [seller,{role:"seller"}], [buyer,{role:"buyer",customer}], [observer,{role:"observer"}],
      [native,{role:"native",customer,device}], [anotherDevice,{role:"native",customer,device:random(16)}],
    ])});
    const purchase = ledger.preprovision(seller,{customer,tunnelRef,dnsRef:"fixture-n38-dns",routeRef:"fixture-n38-route",
      hostname,connectorCredential:"MOCK_CONNECTOR_"+random(32)});
    assert.ok(purchase && purchase.mode === "mock");
    const id = purchase.entitlementId;
    const resource = "https://" + hostname + "/mcp";
    const outside = join(lab,"not-approved.txt"), sentinel = "N38-UNAPPROVED-" + random(12);
    await writeFile(outside, sentinel, {flag:"wx"});
    let granted=false, revoked=false, proved=false, sample, responses=[];
    let message="本机安装验收已配对。购买和隧道是模拟。";
    const draw = async () => {
      const status = ledger.getStatus(buyer,id);
      assert.ok(status && status.mode === "mock");
      await evaluate("__n38Draw(" + JSON.stringify({bound:status.activation==="device_bound", online:status.tunnel==="online",
        granted, revoked, proved, address:granted&&proved?status.mcpUrl:undefined, message}) + ")");
    };
    const doAction = async ({action,code}) => {
      assert.ok(actions.has(action));
      const state = ledger.getStatus(buyer,id);
      if (action === "activate") {
        assert.equal(state.activation, "unactivated");
        const result = ledger.activate(native,{id,code});
        if (!result) { message="本次模拟激活码无效。"; return draw(); }
        assert.equal(result.status.activation,"device_bound");
        assert.equal(ledger.activate(anotherDevice,{id,code}),false);
        message="本机已绑定（模拟）。未声称隧道或公网可用。";
      } else {
        assert.equal(state.activation, "device_bound");
        if (action === "grant") {
          assert.ok(!granted && !revoked);
          const settings = await api("/settings");
          const authorization = {revision:settings.revision};
          let reviewed;
          try { await api("/setup","POST",authorization); } catch (e) {
            assert.equal(e.code,"ROOT_ACCESS_REVIEW_REQUIRED");
            reviewed=e.review.id;
          }
          assert.ok(reviewed, "Installed app did not offer explicit sample scope review");
          sample=await api("/setup","POST",{...authorization,accessReview:reviewed});
          assert.ok(sample.restartRequired && sample.sample?.path && sample.sample?.text);
          await api("/service","POST",{action:"restart"});
          const active=await api("/settings");
          assert.deepEqual(active.active.roots,[sample.root]);
          assert.equal(active.agentsEnabled,false);
          granted=true;
          message="已在这个已安装的 Alink 进程中确认只读样例。";
        } else if (action === "online") {
          assert.ok(ledger.reportTunnel(observer,{id,device,hostname,tunnelRef,outcome:"online",observationSeq:1}));
          assert.equal(ledger.getStatus(buyer,id).mcpUrl, undefined);
          message="模拟隧道上线；仍需要真正的本机 SDK 读取。";
        } else if (action === "probe") {
          assert.ok(granted && !proved && state.tunnel === "online");
          const token=await api("/tokens","POST",{name:"N38 independent disposable SDK",allowedTools:["read"]});
          idForToken=token.id;
          assert.ok(idForToken && token.token);
          sdk=new Client({name:"N38 independent local SDK",version:"1.0.0"});
          const localFetch=async(input,init)=>{
            const url=new URL(input instanceof Request?input.url:input);
            assert.equal(origin(url),mcp);
            const r=await boundedFetch(input,init);
            responses.push(r.status);
            return r;
          };
          await sdk.connect(new StreamableHTTPClientTransport(new URL(mcp+"/mcp"),{
            fetch:localFetch,requestInit:{headers:{Authorization:"Bearer "+token.token}},
          }));
          assert.deepEqual((await sdk.listTools()).tools.map(t=>t.name),["read"]);
          const allowed=await sdk.callTool({name:"read",arguments:{path:sample.sample.path}});
          assert.equal(allowed.isError??false,false);
          assert.ok(JSON.stringify(allowed).includes(sample.sample.text.split("\n")[1]),"Exact installed MCP did not return the generated sample");
          const denied=await sdk.callTool({name:"read",arguments:{path:outside}});
          assert.equal(denied.isError,true);
          assert.ok(!JSON.stringify(denied).includes(sentinel));
          assert.ok(ledger.reportMcp(observer,{id,device,hostname,tunnelRef,resource,observationEpoch:1,probeSeq:1,outcome:"passed"}));
          proved=true;
          message="独立 SDK 已验证本机样例与范围拒绝；地址仍仅为演示。";
        } else {
          assert.ok(granted && proved && sdk && idForToken);
          await api("/tokens/"+idForToken,"DELETE");
          idForToken=undefined;
          responses=[];
          await assert.rejects(sdk.callTool({name:"read",arguments:{path:sample.sample.path}}));
          await assert.rejects(sdk.listTools());
          assert.ok(responses.filter(code=>code===401||code===403).length>=2,"Same installed SDK requests lacked HTTP revocation proof");
          assert.ok(ledger.reportMcp(observer,{id,device,hostname,tunnelRef,resource,observationEpoch:1,probeSeq:2,outcome:"failed"}));
          granted=false; proved=false; revoked=true;
          message="已撤销；同一个客户端下一次读取和列表都被拒绝。";
        }
      }
      await draw();
    };
    dispatch = doAction;
    await rpc("Runtime.addBinding",{name:binding});
    const html=await readFile(new URL("../experiments/n38-install-handoff-prototype/index.html",import.meta.url),"utf8");
    const body=html.match(/<body>([\s\S]+)<\/body>/)?.[1];
    const css=await readFile(new URL("../experiments/n38-install-handoff-prototype/style.css",import.meta.url),"utf8");
    assert.ok(body && !/<script|<iframe/i.test(body));
    await evaluate("(" + overlay.toString() + ")(" + [body,css,binding].map(v=>JSON.stringify(v)).join(",") + ")");
    await draw();
    const click = async (element, value, condition) => {
      await evaluate("__n38Click(" + JSON.stringify(element) + "," + JSON.stringify(value??null).replace(/^null$/,"undefined") + ")");
      await wait(async () => {
        if (failed) throw failed;
        return condition(await evaluate("__n38State()"));
      }, element);
    };
    await click("activate","0".repeat(64),s=>!s.bound && s.message.includes("无效"));
    await click("activate",purchase.activationCode,s=>s.bound && !s.online && !s.addressVisible);
    await click("grant",undefined,s=>s.granted && !s.proved && !s.addressVisible);
    await click("simulate-online",undefined,s=>s.online && !s.proved && !s.addressVisible);
    await click("simulate-probe",undefined,s=>s.proved && s.addressVisible && s.address===resource);
    await click("grant",undefined,s=>s.revoked && !s.addressVisible);
    assert.equal(await readFile(outside,"utf8"),sentinel);
    assert.equal(await evaluate("location.origin"),admin);
    console.log("ALINK_N38_JOINED_LOCAL_OK: stock paired WebUI + test-only purchase overlay, exact scoped read, outside denial and same SDK denied after revoke; no public route");
  } finally {
    if (idForToken && api) await api("/tokens/"+idForToken,"DELETE").catch(()=>{});
    if (sdk) await sdk.close().catch(()=>{});
    if (db) db.close();
    if (socket?.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify({id:++sequence,method:"Browser.close"})); } catch {}
      socket.close();
    }
    if (proc.exitCode === null && proc.signalCode === null && !browserError) {
      await Promise.race([once(proc,"exit").catch(()=>{}),sleep(2000)]);
      if (proc.exitCode === null && proc.signalCode === null) { proc.kill(); await Promise.race([once(proc,"exit").catch(()=>{}),sleep(2000)]); }
    }
  }
}
