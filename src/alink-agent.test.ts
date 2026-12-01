import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Result } from "better-result";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerLiteAgentTool } from "./tool-surfaces/lite-agent.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { ClaudeCliDriver, claudePrintResult } from "./local-agent-claude-cli.js";
import { CodexAppServerRuntime } from "./local-agent-codex.js";
import { AgentProviderCancelledError, AgentProviderExecutionError } from "./local-agent-errors.js";
import { isolatedProviderError } from "./provider-managed-dispatch.js";
import type { LocalAgentDriver, LocalAgentRuntime } from "./local-agent-runtime.js";
import type { ServerConfig } from "./config.js";
import type { WorkspaceRegistry } from "./workspaces.js";

test("Isolated Agent receipts preserve provider errors without allowing replay", () => {
  const context = { provider: "pi", agentId: "fixture" } as const;
  for (const code of ["PROVIDER_CANCELLED", "PROVIDER_PROTOCOL_ERROR", "PROVIDER_UNAVAILABLE", "PROVIDER_EXECUTION_ERROR"]) {
    const error = isolatedProviderError(context, { code, message: "Known provider result", retryable: true });
    assert.equal(error.code, code);
    assert.equal(error.provider, context.provider);
    assert.equal(error.agentId, context.agentId);
    assert.equal(error.message, "Known provider result");
    assert.equal(error.retryable, false);
  }
  for (const code of ["DAEMON_TIMEOUT", "PROVIDER_ISOLATED_ERROR"]) {
    const error = isolatedProviderError(context, { code, message: "private-fixture-details" });
    assert.equal(error.code, "PROVIDER_EXECUTION_ERROR");
    assert.doesNotMatch(JSON.stringify(error), /private-fixture-details/);
  }
});

test("Codex settles only the exact turn and reports a confirmed interruption as cancellation", { timeout: 10_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-codex-turn-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = join(root, "codex-fixture.cjs");
  await writeFile(fixture, `#!${process.execPath}
const assert = require("node:assert/strict");
const { createInterface } = require("node:readline");
const threadId = "fixture-thread";
let number = 0;
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
const receipt = (id, status, items = []) => ({ method: "turn/completed", params: { threadId, turn: { id, status, items } } });
const item = text => ({ type: "agentMessage", text });
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (!id) return;
  const respond = result => send({ id, result });
  if (method === "thread/start" || method === "thread/resume" || method === "thread/read") {
    if (method !== "thread/start") assert.equal(params.threadId, threadId);
    respond({ thread: { id: threadId } });
  } else if (method === "turn/start") {
    assert.equal(params.threadId, threadId);
    number++;
    if (number === 4) process.exit(1);
    if (number === 2) send(receipt("fixture-turn-1", "completed", [item("stale receipt")]));
    const turnId = "fixture-turn-" + number;
    respond({ turn: { id: turnId } });
    if (number === 1) send(receipt(turnId, "completed", [item("first")]));
    if (number === 2) {
      send({ method: "item/completed", params: { threadId, turnId, item: item("second") } });
      send({ method: "item/completed", params: { threadId, turnId: "fixture-turn-1", item: item("stale item") } });
      send(receipt(turnId, "completed"));
    }
  } else if (method === "turn/interrupt") {
    assert.deepEqual(params, { threadId, turnId: "fixture-turn-3" });
    respond({});
    send(receipt(params.turnId, "interrupted", [item("partial reply")]));
  } else respond({});
});
`, { mode: 0o700 });
  const command = process.platform === "win32" ? join(root, "codex-fixture.cmd") : fixture;
  if (process.platform === "win32") await writeFile(command, `@"${process.execPath}" "${fixture}" %*\r\n`);
  const runtime = new CodexAppServerRuntime({ command, env: process.env });
  try {
    await runtime.initialize();
    const first = await runtime.run({ workspaceRoot: root, prompt: "first" });
    assert.ok(first.isOk());
    assert.equal(first.value.finalResponse, "first");
    const resumed = { workspaceRoot: root, providerSessionId: first.value.providerSessionId!, prompt: "continue" };
    const second = await runtime.run(resumed);
    assert.ok(second.isOk());
    assert.equal(second.value.finalResponse, "second");
    assert.equal(second.value.providerSessionId, first.value.providerSessionId);
    let settled = 0;
    const cancelled = await runtime.run(resumed, {
      onControlReady: async control => { await control.interrupt(); },
      onProviderFinished: () => { settled++; },
    });
    assert.ok(cancelled.isErr());
    assert.equal(cancelled.error.code, "PROVIDER_CANCELLED");
    assert.equal(settled, 1);
    const disconnected = await runtime.run(resumed, { onProviderFinished: () => { settled++; } });
    assert.ok(disconnected.isErr());
    assert.equal(settled, 1);
  } finally {
    await runtime.close();
  }
});

test("Claude CLI maps authentication failures without retaining provider error bodies", () => {
  const fixture = "private-provider-failure-fixture";
  assert.throws(() => claudePrintResult(JSON.stringify({ is_error: true, errors: ["Authentication failed " + fixture] }), 1),
    (error: Error) => error.message === "Claude Code authentication was rejected." &&
      !JSON.stringify(error).includes(fixture));
  assert.throws(() => claudePrintResult("unexpected payload"), /did not return a valid result/);
  assert.deepEqual(claudePrintResult(JSON.stringify({ type: "result", result: "ALINK_OK", session_id: "fixture" })),
    { response: "ALINK_OK", sessionId: "fixture" });
});

test("macOS Claude CLI waits for the known child after rejecting an oversized response", {
  skip: process.platform !== "darwin",
  timeout: 10_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-claude-close-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const executable = join(root, "claude-fixture");
  const closed = join(root, "closed");
  await writeFile(executable, `#!${process.execPath}
const { writeFileSync } = require("node:fs");
process.once("SIGTERM", () => setTimeout(() => {
  writeFileSync(${JSON.stringify(closed)}, "closed");
  process.exit(0);
}, 250));
setTimeout(() => process.exit(1), 3000).unref();
setInterval(() => {}, 1000);
process.stdout.write("x".repeat(8_000_500));
`, {mode: 0o700});
  const driver = new ClaudeCliDriver({...process.env, CLAUDE_COMMAND: executable});
  const ready = await driver.createRuntime({agentId: "fixture", provider: "claude", workspaceRoot: root});
  assert.ok(ready.isOk());
  try {
    const result = await ready.value.run({prompt: "fixture", workspaceRoot: root});
    assert.ok(result.isErr());
    assert.equal(await readFile(closed, "utf8"), "closed");
  } finally {
    await ready.value.close();
  }
});

test("Claude CLI keeps exact session identity, records observed usage and settles cancellation", {
  skip: process.platform !== "darwin" && !(process.platform === "win32" && process.arch === "x64"),
  timeout: 10_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-claude-lifecycle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const windows = process.platform === "win32";
  const fixture = join(root, windows ? "claude-fixture.cjs" : "claude-fixture");
  const executable = windows ? join(root, "claude-fixture.cmd") : fixture;
  const started = join(root, "started");
  await writeFile(fixture, `${windows ? "" : `#!${process.execPath}\n`}
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
const prompt = args.at(-1);
const id = value(args.includes("--resume") ? "--resume" : "--session-id");
if (prompt === "wait") {
  require("node:fs").writeFileSync(${JSON.stringify(started)}, String(process.pid));
  setTimeout(() => process.exit(1), 5000);
}
else console.log(JSON.stringify({ type: "result", result: "继续", session_id: id,
  usage: { input_tokens: 12, output_tokens: 3, cache_creation_input_tokens: 2, cache_read_input_tokens: 4 } }));
`, { mode: 0o700 });
  if (windows) await writeFile(executable, `@"${process.execPath}" "${fixture}" %*\r\n`);
  const driver = new ClaudeCliDriver({ ...process.env, CLAUDE_COMMAND: executable });
  const ready = await driver.createRuntime({ agentId: "fixture", provider: "claude", workspaceRoot: root });
  assert.ok(ready.isOk());
  const runtime = ready.value;
  const store = new LocalAgentStore(join(root, "state"));
  try {
    const agent = store.create({ workspaceRoot: root, profileName: "claude", provider: "claude" });
    const input = { prompt: "start", workspaceRoot: root, writeMode: "read_only" as const };
    let session: string | undefined;
    const totals: number[] = [];
    const observe = { onUsage: (event: { total: { totalTokens: number } }) => { totals.push(event.total.totalTokens); } };
    const first = await runtime.run(input, { ...observe, onSessionId: id => {
      session = id;
      store.update(agent.id, { providerSessionId: id, providerSessionWriteMode: input.writeMode });
    } });
    assert.ok(first.isOk());
    assert.equal(first.value.finalResponse, "继续");
    assert.ok(session);
    assert.equal(first.value.providerSessionId, session);
    const resumed = { ...input, providerSessionId: session };
    const second = await runtime.run(resumed, observe);
    assert.ok(second.isOk());
    assert.equal(second.value.providerSessionId, session);
    assert.deepEqual(totals, [21, 42]);
    let settled = false;
    const cancelled = await runtime.run({ ...resumed, prompt: "wait" }, {
      ...observe,
      onControlReady: async control => {
        assert.equal(control.providerThreadId, session);
        let childPid = 0;
        for (let attempt = 0; childPid === 0 && attempt < 120; attempt++) {
          childPid = Number(await readFile(started, "utf8").catch(() => ""));
          if (!childPid) await delay(25);
        }
        assert.ok(childPid > 0);
        await control.interrupt();
        assert.equal(control.isAlive(), false);
        assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
      },
      onProviderFinished: () => { settled = true; },
    });
    assert.ok(cancelled.isErr());
    assert.equal(cancelled.error.code, "PROVIDER_CANCELLED");
    assert.equal(settled, true);
    assert.ok((await runtime.run(resumed, observe)).isOk());
    assert.deepEqual(totals, [21, 42]);

    await runtime.close();
    const reloaded = store.getById(agent.id);
    assert.equal(reloaded?.providerSessionId, session);
    assert.equal(reloaded?.providerSessionWriteMode, "read_only");
    const replacement = await driver.createRuntime({ agentId: agent.id, provider: "claude", workspaceRoot: root });
    assert.ok(replacement.isOk());
    try {
      const unverified = await replacement.value.run(resumed, { onRequest: () => assert.fail("unverified mode dispatched") });
      assert.ok(unverified.isErr());
      const verified = { ...resumed, providerSessionWriteMode: reloaded?.providerSessionWriteMode };
      const widened = await replacement.value.run({ ...verified, writeMode: "allowed" }, {
        onRequest: () => assert.fail("changed mode dispatched"),
      });
      assert.ok(widened.isErr());
      const continued = await replacement.value.run(verified, observe);
      assert.ok(continued.isOk());
      assert.equal(continued.value.providerSessionId, session);
      assert.deepEqual(totals, [21, 42]);
    } finally {
      await replacement.value.close();
    }
  } finally {
    try { await runtime.close(); }
    finally { store.close(); }
  }
});

test("Alink direct Agent lifecycle, scoped receipts, continuation and observed usage", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-agent-"));
  const cwd = join(root, "allowed"), other = join(cwd, "other"), stateDir = join(root, "state");
  await mkdir(other, { recursive: true });
  const store = new LocalAgentStore(stateDir);
  const posixAgentRecovery = process.platform === "darwin";
  const processSessions = new ProcessSessionManager({ stateDir, posixAgentRecovery });
  const config = { stateDir, allowedRoots: [cwd], toolMode: "lite",
    subagents: { enabled: true, instructions: "on-demand", providers: [
      { id: "codex", enabled: true, writeMode: "allowed" },
      { id: "claude", enabled: false },
    ] } } as ServerConfig;
  let turns = 0;
  let interrupts = 0;
  let release: (() => void) | undefined;
  const runtime: LocalAgentRuntime = {
    provider: "codex",
    async run(input, callbacks) {
      const turn = ++turns;
      const threadId = input.providerSessionId ?? "thread_alink";
      const turnId = "turn_" + turn;
      await callbacks?.onRequest?.();
      await callbacks?.onSessionId?.(threadId);
      await callbacks?.onTurnStarted?.(turnId);
      await callbacks?.onControlReady?.({ providerThreadId: threadId, providerTurnId: turnId,
        steer: async () => ({ turnId }), interrupt: async () => { interrupts++; release?.(); }, isAlive: () => true });
      if (input.prompt === "hold") await new Promise<void>(resolve => { release = resolve; });
      if (input.prompt === "unverified") return Result.err(new AgentProviderExecutionError({
        provider: "codex", operation: "run", retryable: false,
        code: "PROVIDER_EXECUTION_ERROR", message: "Provider connection dropped before settlement.",
      }));
      callbacks?.onProviderFinished?.();
      if (input.prompt === "hold") return Result.err(new AgentProviderCancelledError({
        provider: "codex", operation: "run", retryable: false,
        code: "PROVIDER_CANCELLED", message: "Codex confirmed the turn was interrupted.",
      }));
      callbacks?.onUsage?.({ threadId, turnId, newThread: !input.providerSessionId,
        total: { inputTokens: turn * 100, outputTokens: turn * 20, totalTokens: turn * 120 } });
      return Result.ok({ provider: "codex", providerSessionId: threadId, finalResponse: "reply:" + input.prompt, items: [] });
    },
    releaseSession: async () => {}, close: async () => { release?.(); }, isAlive: () => true,
  };
  const driver: LocalAgentDriver = { provider: "codex", reportsWorkLifecycle: true, runtimeKey: c => c.agentId,
    createRuntime: async () => Result.ok(runtime) };
  const manager = new LocalAgentManager({ store, drivers: [driver], pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => [], allowedRoots: [cwd], subagents: config.subagents, posixAgentRecovery });
  const server = new McpServer({ name: "alink-test", version: "1" });
  registerLiteAgentTool({ server, config, processSessions }, {
    start: input => manager.start(input),
    continue: (id, prompt, overrides, scope) => manager.continue(id, prompt, overrides, scope),
    get: async (id, scope) => manager.get(id, scope), list: async scope => manager.list(scope),
    control: input => manager.control(input), cancelQueued: async (id, scope) => manager.cancelQueued(id, scope),
  });
  const client = new Client({ name: "fixture", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { release?.(); await client.close(); await server.close(); await manager.close();
    processSessions.shutdown(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await Promise.all([client.connect(a), server.connect(b)]);
  const call = async (args: Record<string, unknown>) => {
    const reply = await client.callTool({ name: "agent_task", arguments: { cwd, ...args } });
    const body = (reply.content as Array<{ text: string }>)[0]!.text;
    if (reply.isError && !body.startsWith("{")) return { message: body, isError: true };
    return { ...JSON.parse(body), isError: reply.isError };
  };
  const providers = await call({ action: "providers" });
  assert.deepEqual(providers.providers.map((p: { id: string }) => p.id), ["codex"]);
  assert.equal((await call({ action: "start", provider: "claude", prompt: "disabled", request_key: "no" })).isError, true);
  const args = { action: "start", provider: "codex", prompt: "hello", request_key: "once" };
  const started = await call(args);
  assert.ok(!started.isError, JSON.stringify(started));
  const agent_id = started.agent_id;
  assert.ok(agent_id);
  assert.equal(started.workRunId, undefined);
  const done = await call({ action: "observe", agent_id, wait_ms: 5000 });
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal(done.response, "reply:hello");
  assert.equal(done.usage.status, "observed");
  assert.equal(done.usage.latest_observation.growth.totalTokens, 120);
  assert.equal(done.usage.current_turn.growth.totalTokens, 120);
  assert.equal((await call(args)).agent_id, agent_id);
  assert.equal(turns, 1);
  assert.equal((await call({ ...args, prompt: "different" })).isError, true);
  assert.equal((await call({ action: "usage", cwd: other, agent_id })).isError, true);
  assert.deepEqual((await call({ action: "list", cwd: other })).agents, []);
  assert.equal((await call({ action: "observe", cwd: root, agent_id })).isError, true);
  const next = { action: "continue", agent_id, prompt: "again", request_key: "next" };
  assert.ok(!(await call(next)).isError);
  const second = await call({ action: "observe", agent_id, wait_ms: 5000 });
  assert.equal(second.response, "reply:again");
  assert.equal(second.usage.latest_observation.growth.totalTokens, 120);
  assert.equal(second.usage.threads[0].totals.totalTokens, 240);
  assert.equal(second.usage.current_turn.growth.totalTokens, 120);
  assert.ok(!(await call(next)).isError);
  assert.equal(turns, 2);
  assert.ok(!(await call({ action: "continue", agent_id, prompt: "hold", request_key: "hold" })).isError);
  let running = await call({ action: "observe", agent_id });
  for (let i = 0; !running.provider_turn_id && i < 50; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    running = await call({ action: "observe", agent_id });
  }
  assert.equal(running.status, "running");
  assert.ok(running.provider_turn_id);
  assert.equal(running.usage.current_turn.status, "unknown");
  const cancelled = await call({ action: "cancel", agent_id, request_key: "cancel", expected_turn_id: running.provider_turn_id });
  assert.ok(!cancelled.isError, JSON.stringify(cancelled));
  assert.equal(interrupts, 1);
  const stopped = await call({ action: "observe", agent_id, wait_ms: 5000 });
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.error_code, "PROVIDER_CANCELLED");
  assert.equal(processSessions.executionCoordinator?.inspect(cwd).length, 0);
  if (posixAgentRecovery) {
    assert.ok(!(await call({ action: "continue", agent_id, prompt: "unverified", request_key: "unverified" })).isError);
    assert.equal((await call({ action: "observe", agent_id, wait_ms: 5000 })).status, "failed");
    const claims = processSessions.recoverTasks(cwd, "inspect").items;
    assert.equal(claims.length, 1);
    assert.equal(claims[0]?.reason, "POSIX_AGENT_SAME_BOOT_REQUIRES_RECONCILIATION");
    assert.ok((await call({ action: "continue", agent_id, prompt: "again", request_key: "after-unverified" })).isError);
  }
});
