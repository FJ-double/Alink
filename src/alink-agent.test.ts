import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Result } from "better-result";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerLiteAgentTool } from "./tool-surfaces/lite-agent.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { ProcessSessionManager } from "./process-sessions.js";
import type { LocalAgentDriver, LocalAgentRuntime } from "./local-agent-runtime.js";
import type { ServerConfig } from "./config.js";
import type { WorkspaceRegistry } from "./workspaces.js";

test("Alink direct Agent lifecycle, scoped receipts, continuation and observed usage", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-agent-"));
  const cwd = join(root, "allowed"), other = join(cwd, "other"), stateDir = join(root, "state");
  await mkdir(other, { recursive: true });
  const store = new LocalAgentStore(stateDir);
  const processSessions = new ProcessSessionManager({ stateDir });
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
      await callbacks?.onSessionId?.(threadId);
      await callbacks?.onTurnStarted?.(turnId);
      await callbacks?.onControlReady?.({ providerThreadId: threadId, providerTurnId: turnId,
        steer: async () => ({ turnId }), interrupt: async () => { interrupts++; release?.(); }, isAlive: () => true });
      if (input.prompt === "hold") await new Promise<void>(resolve => { release = resolve; });
      callbacks?.onUsage?.({ threadId, turnId, newThread: !input.providerSessionId,
        total: { inputTokens: turn * 100, outputTokens: turn * 20, totalTokens: turn * 120 } });
      return Result.ok({ provider: "codex", providerSessionId: threadId, finalResponse: "reply:" + input.prompt, items: [] });
    },
    releaseSession: async () => {}, close: async () => { release?.(); }, isAlive: () => true,
  };
  const driver: LocalAgentDriver = { provider: "codex", runtimeKey: c => c.agentId,
    createRuntime: async () => Result.ok(runtime) };
  const manager = new LocalAgentManager({ store, drivers: [driver], pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => [], allowedRoots: [cwd], subagents: config.subagents });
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
  assert.equal((await call({ action: "observe", agent_id, wait_ms: 5000 })).status === "running", false);
  assert.equal(processSessions.executionCoordinator?.inspect(cwd).length, 0);
});
