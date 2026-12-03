import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const browser = process.env.ALINK_TEST_CHROMIUM;
test("N31 prototype real browser grants only selected mock access and never shows live connectivity", { skip: !browser, timeout: 20000 }, async t => {
  const profile = await mkdtemp(join(tmpdir(), "alink-n31-ui-"));
  const files = new Map([["/", ["index.html", "text/html"]], ["/styles.css", ["styles.css", "text/css"]],
    ["/app.mjs", ["app.mjs", "text/javascript"]], ["/model.mjs", ["model.mjs", "text/javascript"]]]);
  const server = createServer(async (req, res) => {
    const match = files.get(req.url);
    if (!match) { res.writeHead(404).end(); return; }
    res.setHeader("Content-Type", match[1]);
    res.end(await readFile(new URL(match[0], import.meta.url)));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const id = server.address();
  assert.ok(id && typeof id !== "string");
  const chrome = spawn(browser, ["--headless=new", "--remote-debugging-port=0", "--disable-background-networking",
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--user-data-dir=" + profile, "http://127.0.0.1:" + id.port], { stdio: "ignore" });
  let socket, seq = 0, pending = new Map();
  t.after(async () => {
    socket?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) { const exited = once(chrome, "exit"); chrome.kill(); await exited; }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  let port;
  for (let i = 0; !port && i < 80; i++) {
    port = (await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "")).split(/\r?\n/)[0];
    if (!port) await delay(100);
  }
  assert.match(port, /^\d+$/);
  const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  socket = new WebSocket(pages.find(page => page.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  socket.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (entry) { pending.delete(message.id); entry(message); }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const request = ++seq;
    const timer = setTimeout(() => { pending.delete(request); reject(Error("CDP timed out: " + method)); }, 3000);
    pending.set(request, event => { clearTimeout(timer); if (event.error) reject(Error(event.error.message)); else resolve(event.result); });
    socket.send(JSON.stringify({ id: request, method, params }));
  });
  const run = async expression => {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true });
    assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = async expression => {
    for (let n = 0; n < 80; n++) { if (await run(expression)) return; await delay(100); }
    assert.fail("UI condition did not become true: " + expression);
  };
  await waitFor("document.querySelector('#grants')?.textContent.includes('没有已批准')");
  assert.equal(await run("document.querySelector('#copy-url').disabled"), true);
  await run("document.querySelector('#allocate').click();document.querySelector('#connector').click()");
  assert.equal(await run("document.querySelector('#copy-url').disabled"), true);
  await run("document.querySelector('#probe').click();document.querySelector('#request').click()");
  await waitFor("!document.querySelector('#request-panel').hidden");
  assert.match(await run("document.querySelector('#endpoint-url').value"), /^https:\/\/[^/]+\.invalid\/mcp$/);
  await run("Object.defineProperty(navigator,'clipboard',{value:{writeText(value){window.copiedForTest=value;return Promise.resolve()}}});document.querySelector('#copy-url').click()");
  await waitFor("typeof window.copiedForTest==='string'");
  assert.equal(await run("window.copiedForTest"), await run("document.querySelector('#endpoint-url').value"));
  assert.equal(await run("document.querySelectorAll('#scopes input:checked').length"), 0);
  await run("document.querySelector('#verification').value=document.querySelector('#remote-code').textContent;document.querySelector('#scopes input[name=sample-project][value=read]').checked=true;document.querySelector('#approve').click()");
  await waitFor("document.querySelector('#grants').textContent.includes('未连接真实客户端')");
  assert.match(await run("document.querySelector('#grants').textContent"), /示例项目：读取文件/);
  assert.equal(await run("document.querySelector('#grants').textContent.includes('示例笔记')"), false);
  await run("document.querySelector('#grants button').click()");
  assert.match(await run("document.querySelector('#feedback').textContent"), /未读取真实文件/);
  await run("window.confirm=()=>true;document.querySelectorAll('#grants button')[1].click()");
  await waitFor("document.querySelector('#grants').textContent.includes('权限已撤销')");
  await call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await waitFor("innerWidth===390");
  assert.equal(await run("document.documentElement.scrollWidth <= innerWidth"), true);
});
