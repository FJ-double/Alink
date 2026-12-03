import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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

test("The separate native Agent daemon executes in a hot-added directory without restarting", {
  skip: !((process.platform === "darwin" && process.arch === "arm64") ||
    (process.platform === "win32" && process.arch === "x64")), timeout: 35_000,
}, async t => {
  const { createActiveLiteRoots, writeActiveLiteRoots } = await import("./alink-active-roots.js");
  const { alinkEnvironment, initAlink, loadAlinkConfig } = await import("./alink-home.js");
  const { localAgentDaemonPaths } = await import("./local-agent-daemon-lifecycle.js");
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
  setDevspaceConfigValues([
    { path: ["workspaces", "allowedRoots"], value: [a] },
    { path: ["workspaces", "liteRootRules"], value: rules([a]).liteRootRules },
    { path: ["subagents"], value: { enabled: true, instructions: "on-demand",
      providers: [{ id: "pi", enabled: true, writeMode: "read_only", env: { PI_COMMAND: shim } }] } },
  ], env);
  const config = loadAlinkConfig(env);
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  let applied = createActiveLiteRoots(rules([a]));
  const publish = (roots: string[]) => {
    applied = createActiveLiteRoots(rules(roots), applied.generation);
    writeActiveLiteRoots(config.stateDir, applied);
  };
  publish([a]);
  const client = createLocalAgentClient(config, () => applied.revision);
  const hasLock = () => access(localAgentDaemonPaths(config.stateDir).lockPath).then(() => true, () => false);
  t.after(async () => {
    if (await hasLock()) {
      const stopped = await client.stop(true);
      assert.ok(stopped.isOk(), "isolated Agent daemon refused an idle stop");
      for (let i = 0; i < 100 && await hasLock(); i++) await delay(30);
    }
    assert.equal(await hasLock(), false, "isolated Agent daemon left its dedicated lock");
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const ready = await client.ensureReady();
  assert.ok(ready.isOk() && ready.value.pid !== process.pid, ready.isErr() ? ready.error.message : "not a separate process");
  const run = (taskKey: string) => client.start({ workspaceRoot: b, target: "pi", prompt: "fixture",
    taskKey, writeMode: "read_only", freshContext: true });
  const before = await run("before");
  assert.ok(before.isErr() && before.error.code === "WORKSPACE_NOT_ALLOWED");
  publish([a, b]);
  const after = await run("after");
  assert.ok(after.isOk(), after.isErr() ? after.error.message : "");
  const done = await client.wait([after.value.id], { workspaceRoot: b }, 10_000);
  assert.ok(done.isOk(), done.isErr() ? done.error.message : "");
  assert.deepEqual(done.value, [{ id: after.value.id, status: "completed", response: "added:fixture" }]);
  publish([a]);
  const removed = await run("removed");
  assert.ok(removed.isErr() && removed.error.code === "WORKSPACE_NOT_ALLOWED");
  const reused = await client.status();
  assert.ok(reused.isOk() && reused.value.pid === ready.value.pid && reused.value.startedAt === ready.value.startedAt);
});
