import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openHostMemorySampler } from "./host-memory.mjs";

const pack = resolve(process.argv[2]);
const host = process.argv[3];
const idleOnly = process.argv[4] === "--idle-only";
const switchMode = process.argv[4] === "--switch";
const dispatchOnly = process.argv[4] === "--dispatch-only";
const autoIdle = process.argv[4] === "--auto-idle";
const inline = process.env.ALINK_TEST_AGENT_INLINE === "1";
const embeddedPackage = process.env.ALINK_TEST_AGENT_EMBEDDED_PACKAGE;
assert.ok(!switchMode || host && host !== "node", "Switch verification requires a Go host");
const adapter = fileURLToPath(new URL("./agent-stdio.mjs", import.meta.url));
const load = name => import(pathToFileURL(join(pack, "dist", name + ".js")));
const [{ initAlink, loadAlinkConfig }, { devspaceConfigPath, setDevspaceConfigValues }, { createLocalAgentClient },
  { localAgentDaemonPaths }, { StaticTokenStore }, { ExecutionCoordinator }] = await Promise.all(
  ["alink-home", "user-config", "local-agent-client", "local-agent-daemon-lifecycle", "static-token-store", "execution-coordinator"].map(load),
);
const root = await realpath(await mkdtemp(join(tmpdir(), "alink-agent-stdio-")));
const cwd = join(root, "workspace"), home = join(root, "data");
const blocked = join(cwd, "blocked"), escape = join(cwd, "escape");
const env = { ...process.env, ALINK_HOME: home, DEVSPACE_CONFIG_DIR: home, ALINK_RUNTIME: "1" };
delete env.NODE_OPTIONS;
assert.equal(devspaceConfigPath(env), join(home, "config.jsonc"));
const windows = process.platform === "win32";
const marker = join(root, "invocations");
const program = join(root, windows ? "fake-pi.cjs" : "fake-pi");
const command = windows ? join(root, "fake-pi.cmd") : program;
const configEdits = [
  { path: ["workspaces", "allowedRoots"], value: [cwd] },
  { path: ["workspaces", "liteRootRules"], value: [{ path: cwd, read: true, agent: true }, { path: blocked, read: true, agent: false }] },
  { path: ["tools", "liteAllowedTools"], value: ["agent_task"] },
  { path: ["subagents"], value: { enabled: true, instructions: "on-demand", maxConcurrentAgents: 1,
    queueWaitMs: 15_000, providers: [
      { id: "pi", enabled: true, model: "fixture-model", effort: "medium", writeMode: "read_only", env: { PI_COMMAND: command } },
      { id: "opencode", enabled: false },
    ] } },
  { path: ["logging", "level"], value: "silent" },
];
const starts = {};
const memory = {};
const sampler = host ? openHostMemorySampler() : undefined;
let localAgent, paths, id, other;
let hostChild, hostExit, mcpPort, adminPort, owner, credentials, hostLog = "";
let rpcID = 0;
const connection = new http.Agent({ keepAlive: true });

async function send(port, route, credential, body) {
  const data = body && JSON.stringify(body);
  return new Promise((done, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method: body ? "POST" : "GET",
      agent: connection, signal: AbortSignal.timeout(35_000),
      headers: { accept: "application/json, text/event-stream", ...(credential && { authorization: "Bearer " + credential }),
        ...(body && { "content-type": "application/json", "content-length": Buffer.byteLength(data) }) },
    }, response => {
      let text = "";
      response.setEncoding("utf8").on("data", chunk => { text += chunk; });
      response.on("error", reject).on("end", () => done({ status: response.statusCode, text }));
    });
    req.on("error", reject).end(data);
  });
}

async function mcp(method, params, clientId = id, allowError = false) {
  const response = await send(mcpPort, "/mcp", credentials.get(clientId), {
    jsonrpc: "2.0", id: ++rpcID, method, params,
  });
  assert.equal(response.status, 200, response.text + "\n" + hostLog);
  const event = response.text.split(/\r?\n/).find(line => line.startsWith("data: "));
  const reply = JSON.parse(event ? event.slice(6) : response.text);
  if (allowError) return reply;
  assert.ok(reply.result, response.text);
  return reply.result;
}

async function startHost(runtime = host) {
  const listeners = [createServer(), createServer()];
  await Promise.all(listeners.map(server => once(server.listen(0, "127.0.0.1"), "listening")));
  [mcpPort, adminPort] = listeners.map(server => server.address().port);
  await Promise.all(listeners.map(server => new Promise(done => server.close(done))));
  setDevspaceConfigValues([
    { path: ["server", "port"], value: mcpPort }, { path: ["ui", "liteAdminPort"], value: adminPort },
  ], env);
  const command = runtime === "node" ? process.execPath : resolve(runtime);
  const args = runtime === "node" ? [join(pack, "bin", "alink.js"), "serve"] :
    ["serve", inline ? "--agent-inline" : "--agent", process.execPath, embeddedPackage ? resolve(embeddedPackage) : pack];
  hostChild = spawn(command, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  hostExit = once(hostChild, "exit");
  for (const stream of [hostChild.stdout, hostChild.stderr]) {
    stream.on("data", chunk => { hostLog = (hostLog + chunk).slice(-4000); });
  }
  const start = performance.now();
  await waitFor(() => send(mcpPort, "/healthz").then(r => r.status === 200, () => false), "Host did not start", 10, 1000);
  starts.ready ??= performance.now() - start;
}

function shutdown() {
  return send(adminPort, "/api/shutdown", owner, {});
}

async function stopHost() {
  assert.equal((await shutdown()).status, 200);
  assert.equal((await hostExit)[0], 0, hostLog);
}

async function waitUntilProcessExits(pid) {
  await waitFor(() => {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") return true; throw error; }
    return false;
  }, "The Agent daemon did not exit", 250, 1500);
}

async function run(input, clientId) {
  const start = performance.now();
  // A separate child on every call also verifies that the results are durable.
  const fromPackage = createRequire(join(pack, "package.json"));
  const { Client } = fromPackage("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = fromPackage("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "Alink stdio fixture", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [adapter, pack, "--mcp"], env });
  const options = { signal: AbortSignal.timeout(40_000) };
  try {
    await client.connect(transport, options);
    const snapshot = (await readFile(devspaceConfigPath(env))).toString("base64");
    const bound = await client.callTool({ name: "alink_bridge_bind", arguments: { snapshot } }, undefined, options);
    assert.equal(bound.isError, undefined, JSON.stringify(bound));
    const result = await client.callTool({ name: "agent_task", arguments: { arguments: input },
      _meta: { "alink.internal/clientId": clientId } }, undefined, options);
    return { result, ms: performance.now() - start };
  } finally { await client.close(); }
}

async function call(args, clientId = id, meta) {
  const input = { cwd, ...args };
  if (!host) return run(input, clientId);
  const start = performance.now();
  const result = await mcp("tools/call", { name: "agent_task", arguments: input, ...(meta && { _meta: meta }) }, clientId);
  return { result, ms: performance.now() - start };
}
async function good(args) {
  const { result, ms } = await call(args);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(result.content[0].type, "text");
  return { body: JSON.parse(result.content[0].text), ms };
}

async function observed(agent, expected) {
  const receipt = (await good({ action: "observe", agent_id: agent, wait_ms: 5_000 })).body;
  assert.equal(receipt.status, "completed", JSON.stringify(receipt));
  assert.equal(receipt.response, "reply:" + expected);
}

async function waitFor(predicate, label, period = 50, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await predicate()) return;
    await delay(period);
  }
  throw new Error(label + "\n" + hostLog);
}

try {
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(blocked);
  await symlink(blocked, escape, windows ? "junction" : "dir");
  initAlink(env);
  await writeFile(program, (windows ? "" : "#!" + process.execPath + "\n") + `
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), get = name => args[args.indexOf(name) + 1];
const existing = args.includes("--session") ? get("--session") : undefined;
const id = existing ? path.basename(existing).slice(8, -6) : get("--session-id");
const file = existing ?? path.join(get("--session-dir"), "fixture_" + id + ".jsonl");
const send = body => process.stdout.write(JSON.stringify(body) + "\\n");
let active = false;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  const reply = data => send({ id: request.id, type: "response", success: true, data });
  if (request.type === "get_state") reply({ sessionId: id, isStreaming: active });
  if (request.type === "get_session_stats") reply({});
  if (request.type === "abort") {
    active = false;
    reply({});
    send({ type: "agent_settled", aborted: true });
  }
  if (request.type !== "prompt") return;
  active = true;
  fs.appendFileSync(file, "fixture turn\\n");
  fs.appendFileSync(${JSON.stringify(marker)}, request.message + "\\n");
  reply({ disposition: "started" });
  if (request.message === "hold") return;
  active = false;
  send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "reply:" + request.message }] } });
  send({ type: "agent_settled", aborted: false });
});
`, { mode: 0o700 });
  if (windows) await writeFile(command, '@"' + process.execPath + '" "' + program + '" %*\r\n');
  setDevspaceConfigValues(configEdits, env);
  const config = loadAlinkConfig(env);
  owner = config.oauth.ownerToken;
  localAgent = createLocalAgentClient(config);
  paths = localAgentDaemonPaths(config.stateDir);
  const tokens = new StaticTokenStore(config.stateDir);
  try {
    const primary = tokens.create({ name: "bridge-test", allowedTools: ["agent_task"] });
    const secondary = tokens.create({ name: "bridge-test-other", allowedTools: ["agent_task"] });
    id = "static:" + primary.id;
    other = "static:" + secondary.id;
    credentials = new Map([[id, primary.token], [other, secondary.token]]);
    if (host) {
      const restricted = tokens.create({ name: "bridge-test-restricted", allowedTools: ["read"] });
      credentials.set("restricted", restricted.token);
    }
  } finally { tokens.close(); }

  const { agent: description } = JSON.parse(await readFile(new URL("./legacy-bridge-tools.json", import.meta.url), "utf8"));
  assert.equal(description.name, "agent_task");
  assert.deepEqual(description.inputSchema.required, ["cwd", "action"]);
  if (process.env.ALINK_TEST_NATIVE_PROVIDERS === "1") {
    const { devspaceConfigSchema } = await load("config-schema");
    const zod = createRequire(join(pack, "package.json"))("zod/v4");
    const pinned = JSON.parse(await readFile(new URL("./agent-provider-config.schema.json", import.meta.url), "utf8"));
    assert.deepEqual(pinned, zod.toJSONSchema(devspaceConfigSchema, { io: "input" }));
  }
  if (host) {
    new ExecutionCoordinator(config.stateDir).close();
    await sampler.sample(process.pid);
    await startHost();
    const listed = (await mcp("tools/list")).tools;
    assert.deepEqual(listed, [description]);
    await delay(180);
    memory.idle = await sampler.sample(hostChild.pid);
    await assert.rejects(access(paths.lockPath));
    if (idleOnly) {
      await stopHost();
      console.log(JSON.stringify({ platform: process.platform, host: host === "node" ? "node" : "go", starts, memory }));
      process.exitCode = 0;
    }
  }

  if (autoIdle) {
    const providerList = await good({ action: "providers" });
    assert.equal(providerList.body.providers[0].id, "pi");
    await assert.rejects(access(paths.lockPath));
    await delay(5250);
    memory.after_provider_listing = await sampler.sample(hostChild.pid);
    assert.equal(memory.after_provider_listing.process_count, memory.idle.process_count);
    const sent = await good({ action: "start", provider: "pi", prompt: "quiet", request_key: "auto-idle" });
    await observed(sent.body.agent_id, "quiet");
    const daemon = Number((await readFile(paths.pidPath, "utf8")).trim());
    assert.ok(Number.isSafeInteger(daemon) && daemon > 0);
    memory.after_task = await sampler.sample(hostChild.pid, [daemon]);
    console.error("Agent finished. Waiting for the existing automatic idle policy.");
    const start = performance.now();
    await waitUntilProcessExits(daemon);
    starts.automatic_idle = performance.now() - start;
    await assert.rejects(access(paths.lockPath));
    memory.after_automatic_idle = await sampler.sample(hostChild.pid);
    assert.equal(memory.after_automatic_idle.process_count, memory.idle.process_count);
    await observed(sent.body.agent_id, "quiet");
    assert.notEqual(Number((await readFile(paths.pidPath, "utf8")).trim()), daemon);
    await stopHost();
    console.log(JSON.stringify({ platform: process.platform, host: "go", automatic_idle: "passed", starts, memory }));
  } else if (dispatchOnly) {
    const sent = await good({ action: "start", provider: "pi", prompt: "direct", request_key: "direct" });
    await observed(sent.body.agent_id, "direct");
    await stopHost();
    console.log(JSON.stringify({ platform: process.platform, host: host === "node" ? "node" : "go",
      starts: { ready: starts.ready, direct_dispatch: sent.ms }, completed_turns: 1 }));
  } else if (!idleOnly) {
    if (host) {
      const restricted = await mcp("tools/list", {}, "restricted", true);
      if (host === "node") assert.equal(restricted.error?.code, -32601);
      else assert.deepEqual(restricted.result?.tools, []);
      const denied = await send(mcpPort, "/mcp", credentials.get("restricted"), {
        jsonrpc: "2.0", id: 200, method: "tools/call", params: { name: "agent_task", arguments: { action: "providers", cwd } },
      });
      assert.equal(denied.status, 403);
    }
    const providers = await good({ action: "providers" });
    assert.deepEqual(providers.body.providers, [{ id: "pi", model: "fixture-model", effort: "medium", write_mode: "read_only" }]);
    await assert.rejects(access(paths.lockPath));
    starts.providers = providers.ms;
    if (host && host !== "node" && process.env.ALINK_TEST_NATIVE_PROVIDERS === "1") {
      memory.after_provider_listing = await sampler.sample(hostChild.pid);
      assert.equal(memory.after_provider_listing.process_count, memory.idle.process_count, "Provider listing woke the Node bridge");
    }
    if (host && host !== "node") {
      const path = join(home, "config.jsonc");
      const original = await readFile(path);
      try {
        await writeFile(path, Buffer.concat([original, Buffer.from("\n// changed fixture\n")]));
        const rejected = await call({ action: "providers" });
        assert.equal(rejected.result.isError, true);
        assert.match(rejected.result.content[0].text, /config changed/);
      } finally { await writeFile(path, original); }
    }
    if (host) {
      const warm = [];
      for (let i = 0; i < 100; i++) warm.push((await good({ action: "providers" })).ms);
      starts.warm_providers = warm;
    }

    const initial = { action: "start", provider: "pi", prompt: "hello", request_key: "start" };
    const first = await good(initial);
    const agent = first.body.agent_id;
    starts.dispatch = first.ms;
    await observed(agent, "hello");
    assert.deepEqual((await good({ action: "providers", wait_ms: 0 })).body, providers.body);
    if (host) {
      const warm = [];
      for (let i = 0; i < 100; i++) {
        const { body, ms } = await good({ action: "observe", agent_id: agent });
        assert.equal(body.response, "reply:hello");
        warm.push(ms);
      }
      starts.warm_observe = warm;
    }
    assert.equal((await good(initial)).body.agent_id, agent);
    assert.equal((await call({ action: "observe", agent_id: agent }, other)).result.isError, true);
    if (host) assert.equal((await call({ action: "observe", agent_id: agent }, other, { "alink.internal/clientId": id })).result.isError, true);
    assert.equal((await call({ action: "providers", cwd: root })).result.isError, true);
    assert.equal((await call({ action: "providers", cwd: blocked })).result.isError, true);
    assert.equal((await call({ action: "providers", cwd: escape })).result.isError, true);
    const continuation = { action: "continue", agent_id: agent, prompt: "続接 ✓", request_key: "next" };
    await good(continuation);
    await observed(agent, continuation.prompt);
    assert.equal((await call({ ...continuation, prompt: "different" })).result.isError, true);

    const held = await good({ ...initial, request_key: "running", prompt: "hold" });
    await waitFor(async () => (await readFile(marker, "utf8")).endsWith("hold\n"), "Fake provider never accepted held request");
    if (host) assert.equal((await shutdown()).status, 409);
    if (host) {
      const daemon = Number((await readFile(paths.pidPath, "utf8")).trim());
      assert.ok(Number.isSafeInteger(daemon) && daemon > 0);
      const began = performance.now();
      memory.active_samples = [];
      for (let i = 0; i < 5; i++) {
        memory.active_samples.push(await sampler.sample(hostChild.pid, [daemon]));
        await delay(125);
      }
      if (inline && host !== "node") {
        assert.equal(memory.active_samples[0].extra_roots_directly_spawned, 1, "Agent daemon did not share the direct bridge process");
      }
      await delay(Math.max(0, 5250 - (performance.now() - began)));
      memory.active_after_idle_timer = await sampler.sample(hostChild.pid, [daemon]);
      if (host !== "node" && !inline) assert.ok(memory.active_after_idle_timer.process_count < memory.active_samples[0].process_count, "Idle Agent bridge still running");
    }
    if (switchMode) {
      const heldBefore = (await good({ action: "observe", agent_id: held.body.agent_id })).body;
      assert.ok(heldBefore.provider_turn_id);
      const daemonBefore = await readFile(paths.pidPath, "utf8");
      assert.ok(hostChild.kill("SIGKILL"));
      assert.notEqual((await hostExit)[0], 0);
      await startHost();
      const heldAfter = (await good({ action: "observe", agent_id: held.body.agent_id })).body;
      assert.equal(heldAfter.provider_turn_id, heldBefore.provider_turn_id);
      assert.equal(heldAfter.status, "running");
      assert.equal(await readFile(paths.pidPath, "utf8"), daemonBefore);
    }
    const queued = await good({ ...initial, request_key: "queued", prompt: "queued" });
    assert.equal(queued.body.status, "queued");
    const canceled = await good({ action: "cancel", agent_id: queued.body.agent_id });
    assert.equal(canceled.body.status, "stopped");
    const running = (await good({ action: "observe", agent_id: held.body.agent_id })).body;
    assert.ok(running.provider_turn_id);
    const stopped = await good({ action: "cancel", agent_id: held.body.agent_id, request_key: "interrupt", expected_turn_id: running.provider_turn_id });
    assert.equal(stopped.body.control_accepted, true);
    await waitFor(async () => (await good({ action: "observe", agent_id: held.body.agent_id })).body.status === "stopped",
      "Interrupted agent never stopped");
    assert.equal(await readFile(marker, "utf8"), "hello\n続接 ✓\nhold\n");
    if (host) {
      await stopHost();
      if (switchMode) {
        await startHost("node");
        await observed(agent, continuation.prompt);
        const nodeContinuation = { action: "continue", agent_id: agent, prompt: "Node 回退", request_key: "switch-node" };
        await good(nodeContinuation);
        await observed(agent, nodeContinuation.prompt);
        await stopHost();
        await startHost();
        await observed(agent, nodeContinuation.prompt);
        await stopHost();
        assert.equal(await readFile(marker, "utf8"), "hello\n続接 ✓\nhold\nNode 回退\n");
      }
    } else {
      const idleStop = await localAgent.stop(true);
      assert.equal(idleStop.isOk(), true, JSON.stringify(idleStop.error));
    }
    await waitFor(() => access(paths.lockPath).then(() => false, () => true), "Idle daemon lock was not removed");
    console.log(JSON.stringify({ platform: process.platform, host: host === "node" ? "node" : host ? "go" : "stdio", agent_contract: "passed", starts, memory, providers_ms: starts.providers,
      first_dispatch_ms: starts.dispatch, scoped_rejections: 2, completed_turns: switchMode ? 3 : 2, cancellations: 2,
      host_restart_and_runtime_switch: switchMode, idle_stop: true }));
  }
} finally {
  connection.destroy();
  if (hostChild?.exitCode === null && hostChild?.signalCode === null) {
    hostChild.kill("SIGKILL");
    await hostExit.catch(() => undefined);
  }
  if (localAgent && paths && await access(paths.lockPath).then(() => true, () => false)) {
    await localAgent.stop();
    await waitFor(() => access(paths.lockPath).then(() => false, () => true), "Isolated daemon did not stop");
  }
  await sampler?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
}
