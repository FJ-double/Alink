import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Result } from "better-result";
import type { ActiveLiteRoots } from "./alink-active-roots.js";
import { LocalAgentActiveRoots } from "./local-agent-active-roots.js";
import { LocalAgentClient } from "./local-agent-client.js";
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
    loadProfiles: async () => [],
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
    release.resolve();
    await daemon.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const ready = await daemon.start();
  const unbound = await noPolicy.list(scope(a));
  assert.ok(unbound.isErr() && unbound.error.code === "DAEMON_CONFIG_CHANGED");
  const denied = await start(b, "before-add", "never");
  assert.ok(denied.isErr() && denied.error.code === "WORKSPACE_NOT_ALLOWED");
  const running = await start(a, "start", "hold");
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
