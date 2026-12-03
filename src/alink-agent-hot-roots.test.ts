import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Result } from "better-result";
import type { ActiveLiteRoots } from "./alink-active-roots.js";
import { LocalAgentActiveRoots } from "./local-agent-active-roots.js";
import { createLocalAgentClient, LocalAgentClient } from "./local-agent-client.js";
import { LocalAgentDaemon } from "./local-agent-daemon.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { LocalAgentStore } from "./local-agent-store.js";
import type { LocalAgentDriver } from "./local-agent-runtime.js";

test("The Agent daemon admits only exact hot root revisions without replacing or expanding running work", { timeout: 15_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-hot-agent-")));
  const a = join(root, "before"), b = join(root, "added"), stateDir = join(root, "state");
  await Promise.all([mkdir(a), mkdir(b)]);
  const snapshot = (version: string, allowedRoots: string[], denied?: string): ActiveLiteRoots => ({
    schema: 1, generation: "test-generation", revision: version.repeat(64), allowedRoots,
    liteRootRules: allowedRoots.map(path => ({ path, read: true, write: false, delete: false, shell: false, agent: path !== denied })),
  });
  let applied = snapshot("a", [a]), lost = false;
  const policy = new LocalAgentActiveRoots(() => {
    if (lost) throw new Error("disposable missing policy fixture");
    return applied;
  });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const admitting = Promise.withResolvers<void>(), admit = Promise.withResolvers<void>();
  let firstProfileRead = true;
  const dispatched: Array<{ root: string; prompt: string }> = [];
  const driver: LocalAgentDriver = {
    provider: "pi", reportsWorkLifecycle: true, runtimeKey: context => context.agentId,
    createRuntime: async context => Result.ok({
      provider: "pi", isAlive: () => true, releaseSession: async () => undefined, close: async () => undefined,
      async run(input, callbacks) {
        dispatched.push({ root: context.workspaceRoot, prompt: input.prompt });
        const session = "fixture-" + context.agentId;
        await callbacks?.onRequest?.();
        await callbacks?.onSessionId?.(session);
        await callbacks?.onTurnStarted?.("turn-" + context.agentId);
        if (input.prompt === "hold") { entered.resolve(); await release.promise; }
        await callbacks?.onProviderFinished?.();
        return Result.ok({ provider: "pi", providerSessionId: session, finalResponse: "done:" + input.prompt });
      },
    }),
  };
  const manager = new LocalAgentManager({
    store: new LocalAgentStore(stateDir), drivers: [driver], pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => {
      if (firstProfileRead) {
        firstProfileRead = false;
        admitting.resolve();
        await admit.promise;
      }
      return [];
    },
    // Ensure a hot workspace may be admitted even if absent from the
    // daemon's startup roots, and cannot be inherited just from those roots.
    allowedRoots: [a], authorizeWorkspacePath: (path, operation) => policy.authorize(path, operation),
    subagents: { enabled: true, instructions: "on-demand", maxConcurrentAgents: 1, providers: [{ id: "pi", enabled: true }] },
  });
  const configRevision = "hot-root-test";
  const daemon = new LocalAgentDaemon({ stateDir, manager, configRevision, activeRoots: policy });
  const client = new LocalAgentClient({
    stateDir, configRevision, rootPolicyRevision: () => applied.revision,
    spawnDaemon: () => assert.fail("a hot root revision must not restart the running Agent daemon"),
  });
  const stale = new LocalAgentClient({ stateDir, configRevision, rootPolicyRevision: () => "a".repeat(64) });
  const noPolicy = new LocalAgentClient({ stateDir, configRevision });
  const scope = (workspaceRoot: string) => ({ workspaceRoot });
  const start = (workspaceRoot: string, taskKey: string, prompt: string) => client.start({
    workspaceRoot, target: "pi", taskKey, prompt, freshContext: true,
  });
  t.after(async () => {
    admit.resolve();
    release.resolve();
    await daemon.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const ready = await daemon.start();
  const unbound = await noPolicy.list(scope(a));
  assert.ok(unbound.isErr() && unbound.error.code === "DAEMON_CONFIG_CHANGED");
  const denied = await start(b, "before-add", "never");
  assert.ok(denied.isErr() && denied.error.code === "WORKSPACE_NOT_ALLOWED");
  const preparing = start(a, "start", "hold");
  await admitting.promise;
  const preparingStatus = await client.status();
  assert.ok(preparingStatus.isOk() && preparingStatus.value.activeTurns === 0 && preparingStatus.value.activeAdmissions === 1);
  admit.resolve();
  const running = await preparing;
  assert.ok(running.isOk(), running.isErr() ? running.error.message : "");
  await entered.promise;
  applied = snapshot("b", [a, b]);
  const outdated = await stale.list(scope(a));
  assert.ok(outdated.isErr() && outdated.error.code === "DAEMON_CONFIG_CHANGED" && outdated.error.retryable);
  const held = await client.get(running.value.id, scope(a));
  assert.ok(held.isOk() && held.value.status === "running");
  const queued = await start(b, "queued", "never");
  assert.ok(queued.isOk() && queued.value.status === "queued", queued.isErr() ? queued.error.message : "not queued");
  assert.deepEqual(dispatched, [{ root: a, prompt: "hold" }]);
  // The normal WebUI refuses affected revocations while work is queued.
  // Simulate an out-of-band snapshot change to exercise dispatch fail-closed.
  applied = snapshot("c", [a, b], b);
  release.resolve();
  const oldTurn = await client.wait([running.value.id], scope(a), 5000);
  assert.ok(oldTurn.isOk());
  const updated = await client.get(running.value.id, scope(a));
  assert.ok(updated.isOk() && updated.value.latestResponse === "done:hold");
  // Waiting for the old turn does not guarantee the queue has had its next
  // tick. Keep B denied until the durable result shows the rejection.
  const check = new LocalAgentStore(stateDir);
  try {
    for (let i = 0; i < 100 && check.getById(queued.value.id, true)?.status === "queued"; i++) await delay(20);
    const rejected = check.getById(queued.value.id, true);
    assert.equal(rejected?.status, "error");
    assert.equal(rejected?.errorCode, "WORKSPACE_NOT_ALLOWED");
  } finally { check.close(); }
  assert.deepEqual(dispatched, [{ root: a, prompt: "hold" }]);
  applied = snapshot("d", [a, b]);
  const fresh = await start(b, "fresh", "allowed");
  assert.ok(fresh.isOk(), fresh.isErr() ? fresh.error.message : "");
  const completed = await client.wait([fresh.value.id], scope(b), 5000);
  assert.ok(completed.isOk());
  assert.deepEqual(completed.value, [{ id: fresh.value.id, status: "completed", response: "done:allowed" }]);
  assert.deepEqual(dispatched, [{ root: a, prompt: "hold" }, { root: b, prompt: "allowed" }]);
  const sameDaemon = await client.status();
  assert.ok(sameDaemon.isOk() && sameDaemon.value.pid === ready.pid && sameDaemon.value.startedAt === ready.startedAt);
  lost = true;
  const unavailable = await client.list(scope(a));
  assert.ok(unavailable.isErr() && unavailable.error.code === "DAEMON_CONFIG_CHANGED");
});

test("A reviewed WebUI folder change reaches the separate native Agent daemon immediately", {
  skip: !((process.platform === "darwin" && process.arch === "arm64") ||
    (process.platform === "win32" && process.arch === "x64")), timeout: 35_000,
}, async t => {
  const { createServer } = await import("node:net");
  const { once } = await import("node:events");
  const { alinkEnvironment, initAlink, loadAlinkConfigSnapshot } = await import("./alink-home.js");
  const { AlinkService } = await import("./alink-service.js");
  const { createAlinkAdmin } = await import("./alink-admin.js");
  const { setDevspaceConfigValues } = await import("./user-config.js");
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-native-hot-")));
  const a = join(root, "original"), b = join(root, "added"), home = join(root, "data");
  const env = alinkEnvironment({ ...process.env, ALINK_HOME: home });
  const shim = join(root, process.platform === "win32" ? "pi-fixture.cmd" : "pi-fixture"), worker = join(root, "fixture.cjs");
  await Promise.all([mkdir(a), mkdir(b)]);
  initAlink(env);
  await writeFile(worker, String.raw`
const sessionId = process.argv[process.argv.indexOf("--session-id") + 1];
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const q = JSON.parse(line);
  const reply = data => send({ id: q.id, type: "response", success: true, data });
  if (q.type === "get_state") reply({ sessionId, isStreaming: false });
  if (q.type === "prompt") {
    reply({ disposition: "started" });
    send({ type: "message_end", message: { role: "assistant", content: [
      { type: "text", text: require("node:path").basename(process.cwd()) + ":" + q.message }
    ], stopReason: "stop" } });
    send({ type: "agent_settled", aborted: false });
  }
  if (q.type === "get_session_stats") reply({ sessionId, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 } });
});
`);
  await writeFile(shim, process.platform === "win32"
    ? '@"' + process.execPath + '" "' + worker + '" %*\r\n'
    : '#!/bin/sh\nexec "' + process.execPath + '" "' + worker + '" "$@"\n', { mode: 0o755 });
  const rules = (allowedRoots: string[]) => ({ allowedRoots,
    liteRootRules: allowedRoots.map(path => ({ path, read: true, write: false, delete: false, shell: false, agent: true })) });
  const reserve = createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const socket = reserve.address();
  assert.ok(socket && typeof socket !== "string");
  await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
  setDevspaceConfigValues([
    { path: ["server", "port"], value: socket.port },
    { path: ["tools", "liteAllowedTools"], value: ["agent_task"] },
    { path: ["logging", "level"], value: "silent" },
    { path: ["workspaces", "allowedRoots"], value: [a] },
    { path: ["workspaces", "liteRootRules"], value: rules([a]).liteRootRules },
    { path: ["subagents"], value: { enabled: true, instructions: "on-demand",
      providers: [{ id: "pi", enabled: true, writeMode: "read_only", env: { PI_COMMAND: shim } }] } },
  ], env);
  const { config } = loadAlinkConfigSnapshot(env);
  const service = new AlinkService(config, env, loadAlinkConfigSnapshot);
  const admin = createAlinkAdmin(config, service);
  const listener = admin.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  t.after(async () => {
    let stopped = false;
    try { await service.change("stop"); stopped = true; }
    finally {
      listener.closeAllConnections();
      await new Promise<void>(resolve => listener.close(() => resolve()));
      admin.close();
      if (stopped) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
  await service.change("start");
  const api = (path: string, method = "GET", body?: unknown) =>
    fetch("http://127.0.0.1:" + address.port + "/api/" + path, { method, signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + config.oauth.ownerToken, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
  const issued = await api("tokens", "POST", { name: "native-fixture", allowedTools: ["agent_task"] });
  assert.equal(issued.status, 201);
  const { token } = await issued.json();
  const tool = async (args: Record<string, unknown>) => {
    const response = await fetch("http://127.0.0.1:" + socket.port + "/mcp", { method: "POST", signal: AbortSignal.timeout(12_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_task", arguments: args } }) });
    assert.equal(response.status, 200);
    const raw = await response.text();
    return JSON.parse(raw.startsWith("event:") ? raw.split("\n").find(line => line.startsWith("data: "))!.slice(6) : raw).result;
  };
  const run = (cwd: string, key: string) => tool({ cwd, request_key: key, action: "start",
    provider: "pi", prompt: "fixture", read_only: true });
  const alive = createLocalAgentClient(config);
  const old = await run(a, "baseline");
  assert.ok(!old.isError, JSON.stringify(old));
  const first = await tool({ cwd: a, action: "observe", agent_id: JSON.parse(old.content[0].text).agent_id, wait_ms: 8000 });
  assert.equal(JSON.parse(first.content[0].text).response, "original:fixture");
  const ready = await alive.status();
  assert.ok(ready.isOk() && ready.value.pid !== process.pid);
  assert.equal((await run(b, "before")).isError, true);
  const before = await (await api("settings")).json();
  const proposal = { revision: before.revision, activeRootsRevision: before.activeRootsRevision, rules: rules([a,b]).liteRootRules };
  const unreviewed = await api("roots", "PUT", proposal);
  assert.equal(unreviewed.status, 409);
  const preflight = await unreviewed.json();
  assert.equal(preflight.code, "ROOT_ACCESS_REVIEW_REQUIRED");
  assert.deepEqual(preflight.review.tokenNames, ["native-fixture"]);
  assert.equal((await run(b, "still-denied")).isError, true);
  const approved = await api("roots", "PUT", { ...proposal, accessReview: preflight.review.id });
  assert.equal(approved.status, 200, approved.ok ? undefined : await approved.clone().text());
  const applied = await approved.json();
  assert.equal(applied.applied, true);
  assert.equal(applied.restartRequired, false);
  const added = await run(b, "after");
  assert.ok(!added.isError, JSON.stringify(added));
  const completed = await tool({ cwd: b, action: "observe", agent_id: JSON.parse(added.content[0].text).agent_id, wait_ms: 8000 });
  assert.equal(JSON.parse(completed.content[0].text).response, "added:fixture");
  const after = await alive.status();
  assert.ok(after.isOk() && after.value.pid === ready.value.pid && after.value.startedAt === ready.value.startedAt);
  for (let i = 0; i < 100; i++) {
    const status = await alive.status();
    if (status.isOk() && status.value.activeTurns === 0 && (status.value.activeAdmissions ?? 0) === 0) break;
    await delay(20);
  }
  const revoked = await api("roots", "PUT", { revision: applied.revision, activeRootsRevision: applied.activeRootsRevision,
    rules: rules([a]).liteRootRules });
  assert.equal(revoked.status, 200, revoked.ok ? undefined : await revoked.clone().text());
  assert.equal((await run(b, "removed")).isError, true);
});
