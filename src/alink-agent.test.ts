import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Result } from "better-result";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { textPage } from "./bounded-reply.js";
import { registerLiteAgentTool } from "./tool-surfaces/lite-agent.js";
import { liteScope } from "./tool-surfaces/lite-scope.js";
import { LocalAgentClient } from "./local-agent-client.js";
import { LocalAgentDaemon, readLocalAgentDaemonLogs } from "./local-agent-daemon.js";
import { LOCAL_AGENT_DAEMON_PROTOCOL_VERSION, localAgentDaemonPaths, readLocalAgentDaemonSecret } from "./local-agent-daemon-lifecycle.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { openDatabase } from "./db/client.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { ClaudeCliDriver, claudePrintResult } from "./local-agent-claude-cli.js";
import { CodexAppServerRuntime } from "./local-agent-codex.js";
import { agentErrorFromPayload, AgentProviderCancelledError, AgentProviderExecutionError, AgentStoreError, isAgentDaemonError, toAgentErrorPayload } from "./local-agent-errors.js";
import { isolatedProviderError } from "./provider-managed-dispatch.js";
import { WorkLedger } from "./work-ledger.js";
import type { LocalAgentDriver, LocalAgentRuntime } from "./local-agent-runtime.js";
import type { ServerConfig } from "./config.js";

test("Agent error wire format preserves tags, defaults and existing optional fields", () => {
  const types = [
    ["DAEMON_UNAVAILABLE", "AgentDaemonUnavailableError", "request"],
    ["DAEMON_STARTUP_FAILURE", "AgentDaemonStartupError", "startup"],
    ["DAEMON_TIMEOUT", "AgentDaemonTimeoutError", "request"],
    ["DAEMON_PROTOCOL_MISMATCH", "AgentDaemonProtocolMismatchError", "hello"],
    ["DAEMON_CONFIG_CHANGED", "AgentDaemonConfigChangedError", "hello"],
    ["DAEMON_UNAUTHORIZED", "AgentDaemonUnauthorizedError", "request"],
    ["DAEMON_INVALID_REQUEST", "AgentDaemonInvalidRequestError", "request"],
    ["DAEMON_INVALID_RESPONSE", "AgentDaemonInvalidResponseError", "request"],
    ["DAEMON_INTERNAL_ERROR", "AgentDaemonInternalError", "request"],
  ] as const;
  for (const [code, tag, fallback] of types) {
    for (const operation of [undefined, "", "custom"]) {
      const retryable = operation === undefined ? undefined : true;
      const error = agentErrorFromPayload({ code, message: "测试🙂", operation, retryable, agentId: "unused" });
      assert.ok(isAgentDaemonError(error));
      assert.equal(error._tag, tag);
      assert.deepEqual(toAgentErrorPayload(error), { code, message: "测试🙂", operation: operation ?? fallback, retryable: retryable ?? false });
    }
  }
  for (const [input, expected] of [
    [{ code: "AGENT_STORE_ERROR", message: "store" }, { operation: "request", retryable: false }],
    [{ code: "AGENT_CONFLICT", message: "conflict", agentId: "agent" }, { operation: "request", retryable: false, agentId: "agent" }],
    [{ code: "WORKSPACE_MISMATCH", message: "scope", workspaceId: "workspace" }, { operation: "request", retryable: false, workspaceId: "workspace" }],
    [{ code: "PROVIDER_UNAVAILABLE", message: "provider", provider: "pi", retryable: true }, { operation: "run", retryable: true, provider: "pi" }],
  ] as const) {
    const error = agentErrorFromPayload(input);
    assert.ok(error);
    assert.deepEqual(toAgentErrorPayload(error), { code: input.code, message: input.message, ...expected });
  }
  assert.equal(agentErrorFromPayload({ code: "PROVIDER_UNAVAILABLE", message: "invalid", provider: "unknown" }), undefined);
  assert.equal(agentErrorFromPayload({ code: "UNKNOWN_WIRE_CODE", message: "unknown" }), undefined);
});

test("Agent client shares an asynchronous daemon start and reports its failure", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-agent-start-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const launchError = new Error("fixture launch failure");
  const spawnDaemon = t.mock.fn(async () => { throw launchError; });
  const client = new LocalAgentClient({ stateDir, configRevision: "fixture", spawnDaemon });
  const first = client.ensureReady();
  const second = client.ensureReady();
  const results = await Promise.all([first, second]);
  assert.equal(spawnDaemon.mock.callCount(), 1);
  for (const result of results) {
    assert.ok(result.isErr());
    assert.equal(result.error.code, "DAEMON_STARTUP_FAILURE");
    assert.equal(result.error.cause, launchError);
  }
});

test("Agent daemon log tails preserve nonempty lines across byte blocks", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-log-tail-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const paths = localAgentDaemonPaths(stateDir);
  assert.equal(readLocalAgentDaemonLogs(paths), "");

  const longLine = "长🙂".repeat(23_411);
  const text = "old\n\r\n" + longLine + "\r\n\n \r\n末尾\r";
  await writeFile(paths.logPath, text);
  for (const lines of [1, 2, 3, 6]) {
    const expected = text.split(/\r?\n/).filter(Boolean).slice(-lines).join("\n");
    assert.equal(readLocalAgentDaemonLogs(paths, lines), expected);
  }
  // The CR in an unterminated final line is data, rather than a delimiter.
  assert.equal(readLocalAgentDaemonLogs(paths, 1), "末尾\r");
});

test("Bounded reply pages preserve Unicode offsets and the UTF-8 JSON budget", () => {
  const input = '首🙂"\\\n\u0000\ud800尾'.repeat(20);
  const points = Array.from(input);
  const budget = 30;
  const pages: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = textPage(input, offset, budget);
    const end = page.nextOffset ?? points.length;
    assert.ok(end > offset);
    assert.equal(page.text, points.slice(offset, end).join(""));
    assert.equal(page.totalCodePoints, points.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page.text)) <= budget);
    if (page.nextOffset !== null) {
      assert.ok(Buffer.byteLength(JSON.stringify(page.text + points[end])) > budget);
    }
    pages.push(page.text);
    offset = page.nextOffset;
  }
  assert.equal(pages.join(""), input);
  assert.equal(textPage(input, points.length).text, "");
  assert.throws(() => textPage(input, points.length + 1), /Invalid response offset/);
  const edges = String.fromCharCode(0, 8, 9, 10, 12, 13, 31, 34, 92, 127, 128, 2047, 2048, 0xd800, 0x61, 0xdc00) + "🙂Z";
  const codePoints = Array.from(edges);
  for (let offset = 0; offset <= codePoints.length; offset++) {
    for (let budget = 0; budget <= 16; budget++) {
      let end = offset;
      while (end < codePoints.length && Buffer.byteLength(JSON.stringify(codePoints.slice(offset, end + 1).join(""))) <= budget) end++;
      assert.deepEqual(textPage(edges, offset, budget),
        { text: codePoints.slice(offset, end).join(""), offset, nextOffset: end < codePoints.length ? end : null, totalCodePoints: codePoints.length });
    }
  }
});

test("Agent daemon accepts a fragmented UTF-8 frame at its byte limit", { timeout: 10_000 }, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-agent-frame-"));
  const paths = localAgentDaemonPaths(stateDir);
  const manager = new LocalAgentManager({ store: new LocalAgentStore(stateDir), drivers: [],
    pool: new LocalAgentRuntimePool(), loadProfiles: async () => [] });
  const daemon = new LocalAgentDaemon({ stateDir, paths, manager, configRevision: "frame-fixture", requestReadTimeoutMs: 1_500 });
  t.after(async () => { await daemon.close(); await rm(stateDir, { recursive: true, force: true }); });
  await daemon.start();

  const first = Buffer.from(JSON.stringify({ requestId: "frame🙂", protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
    authToken: readLocalAgentDaemonSecret(paths), method: "daemon.status", params: {}, padding: "" }).slice(0, -2));
  const split = first.indexOf(Buffer.from("🙂")) + 2;
  const tail = Buffer.from('"}\n');
  const maxBytes = 512 * 1024;
  const padding = Buffer.alloc(maxBytes - first.length - tail.length, "x");

  const exchange = async (start: Buffer, end?: Buffer) => {
    const socket = createConnection(paths.endpoint);
    socket.setEncoding("utf8");
    let response = "";
    const received = new Promise<string>((resolve, reject) => {
      socket.on("data", chunk => { response += chunk; });
      socket.on("close", () => resolve(response));
      socket.on("error", reject);
    });
    try {
      socket.write(start);
      if (end) { await delay(15); socket.write(end); }
      return JSON.parse(await received);
    } finally { socket.destroy(); }
  };
  const accepted = await exchange(first.subarray(0, split), Buffer.concat([first.subarray(split), padding, tail]));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.requestId, "frame🙂");
  const oversized = await exchange(first.subarray(0, split), Buffer.concat([first.subarray(split), padding, Buffer.from("x"), tail]));
  assert.equal(oversized.error?.code, "DAEMON_INVALID_REQUEST");
  const incomplete = await exchange(first.subarray(0, split));
  assert.equal(incomplete.error?.code, "DAEMON_TIMEOUT");
});

test("Agent turn state leaves the prompt in durable history and preserves full replies", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-agent-turn-state-"));
  const store = new LocalAgentStore(stateDir);
  const db = openDatabase(stateDir);
  store.useSharedDatabase(db);
  t.after(async () => { store.close(); db.close(); await rm(stateDir, { recursive: true, force: true }); });

  const created = store.createTaskResult({ workspaceRoot: stateDir, profileName: "fixture", provider: "codex",
    contextKey: "context", contextSignature: "signature", workItemId: "work-fixture" });
  assert.ok(created.isOk());
  const { record } = created.value;
  const saved = store.getById(record.id);
  assert.equal(saved?.contextKey, record.contextKey);
  assert.equal(saved?.contextSignature, record.contextSignature);
  assert.equal(saved?.workItemId, record.workItemId);

  const prompt = "原提示🙂".repeat(20_000);
  const begun = store.beginTurn(record.id, { prompt });
  assert.deepEqual(begun.turn, { id: begun.turn.id, agentId: record.id, status: "running" });
  assert.equal(store.getLatestTurn(record.id, true)?.status, "running");
  const response = "完整回复🙂";
  store.finishTurn(record.id, begun.turn.id, { status: "completed", response });
  assert.equal(store.getLatestTurn(record.id, true)?.response, undefined);
  assert.equal(store.getTurnById(begun.turn.id)?.response, response);
  const history = db.sqlite.prepare("select prompt, response, created_at, completed_at from local_agent_turns where id=?")
    .get(begun.turn.id) as { prompt: string; response: string; created_at: string; completed_at: string };
  assert.equal(history.prompt, prompt);
  assert.equal(history.response, response);
  assert.ok(history.created_at && history.completed_at);
});

test("Existing work and Agent request keys replay while SQLite has another writer", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-request-replay-"));
  const reader = openDatabase(stateDir);
  const writer = openDatabase(stateDir);
  const store = new LocalAgentStore(stateDir);
  store.useSharedDatabase(reader);
  const ledger = new WorkLedger(stateDir, reader);
  t.after(async () => {
    writer.close(); store.close(); reader.close();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  reader.sqlite.pragma("busy_timeout=0");
  const work = { root: stateDir, workspaceId: "fixture", workItemId: "fixture", runKey: "first", title: "Fixture",
    origin: { entryPoint: "other_mcp", evidence: "server_entry" } } as const;
  const run = ledger.begin(work);
  const input = { workspaceRoot: stateDir, workspaceId: "fixture", profileName: "codex", provider: "codex" };
  const task = { key: "first", canonicalRoot: stateDir, hash: "original" };
  const created = store.createTaskResult(input, task);
  assert.ok(created.isOk());
  const agentId = created.value.record.id;
  store.update(agentId, { status: "idle", latestResponse: "完整回复🙂" });
  const continued = store.reserveContinueResult(agentId, "continue", "original");
  assert.ok(continued.isOk() && !continued.value);

  writer.sqlite.exec("begin immediate");
  try {
    assert.equal(ledger.begin(work).id, run.id);
    assert.throws(() => ledger.begin({ ...work, title: "changed" }), /different inputs/);
    assert.throws(() => ledger.begin({ ...work, runKey: "new" }), { code: "SQLITE_BUSY" });

    const repeated = store.createTaskResult(input, task);
    assert.ok(repeated.isOk() && repeated.value.reused);
    assert.equal(repeated.value.record.id, agentId);
    assert.equal(repeated.value.record.latestResponse, "完整回复🙂");
    const differentTask = store.createTaskResult(input, { ...task, hash: "changed" });
    assert.ok(differentTask.isErr() && differentTask.error.code === "AGENT_CONFLICT");
    const uncommittedTask = store.createTaskResult(input, { ...task, key: "new" });
    assert.ok(uncommittedTask.isErr() && uncommittedTask.error.code === "AGENT_STORE_ERROR");

    const replayed = store.reserveContinueResult(agentId, "continue", "original");
    assert.ok(replayed.isOk() && replayed.value);
    const differentContinuation = store.reserveContinueResult(agentId, "continue", "changed");
    assert.ok(differentContinuation.isErr() && differentContinuation.error.code === "AGENT_CONFLICT");
    const uncommittedContinuation = store.reserveContinueResult(agentId, "new", "original");
    assert.ok(uncommittedContinuation.isErr() && uncommittedContinuation.error.code === "AGENT_STORE_ERROR");
  } finally { writer.sqlite.exec("rollback"); }

  assert.notEqual(ledger.begin({ ...work, runKey: "new" }).id, run.id);
  const newTask = store.createTaskResult(input, { ...task, key: "new" });
  assert.ok(newTask.isOk() && !newTask.value.reused);
  store.update(agentId, { status: "idle" });
  const newContinuation = store.reserveContinueResult(agentId, "new", "original");
  assert.ok(newContinuation.isOk() && !newContinuation.value);
});

test("Agent usage ignores duplicate and stale snapshots while preserving the original baseline", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-usage-ingest-"));
  const store = new LocalAgentStore(stateDir);
  const reader = openDatabase(stateDir);
  store.useSharedDatabase(reader);
  t.after(async () => { store.close(); reader.close(); await rm(stateDir, { recursive: true, force: true, maxRetries: 5 }); });
  const agent = store.create({ workspaceRoot: stateDir, profileName: "fixture", provider: "codex" });
  const counts = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
  const record = (turnId: string, total: ReturnType<typeof counts>, lastRequest?: ReturnType<typeof counts>) =>
    assert.ok(store.recordUsageResult(agent.id, { threadId: "thread", turnId, total, lastRequest, newThread: turnId === "first" }).isOk());
  record("first", counts(10, 5), counts(10, 5));
  record("second", counts(20, 8), counts(10, 3));
  const before = store.usage(agent.id);
  const writer = openDatabase(stateDir);
  reader.sqlite.pragma("busy_timeout=0");
  try {
    writer.sqlite.exec("begin immediate");
    record("second", counts(20, 8), counts(1, 1));
    assert.ok(store.recordUsageResult(agent.id, { threadId: "thread", turnId: "second", total: counts(22, 9), newThread: false }).isErr());
  } finally {
    writer.close();
  }
  record("first", counts(11, 5), counts(1, 0));
  record("third", counts(24, 7));
  assert.deepEqual(store.usage(agent.id), before);

  record("second", counts(22, 9), counts(12, 4));
  const after = store.usage(agent.id);
  assert.equal(after.observations.length, 2);
  const second = after.observations.find(row => row.turnId === "second");
  assert.deepEqual(second?.growth, counts(12, 4));
  assert.deepEqual(second?.lastRequest, counts(12, 4));
});

test("Agent usage orders tied snapshots and selects the same prior thread baseline", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-usage-ties-"));
  const store = new LocalAgentStore(stateDir);
  const db = openDatabase(stateDir);
  store.useSharedDatabase(db);
  t.after(async () => { store.close(); db.close(); await rm(stateDir, { recursive: true, force: true, maxRetries: 5 }); });

  const agent = store.create({ workspaceRoot: stateDir, profileName: "fixture", provider: "codex" });
  const insert = db.sqlite.prepare(`insert into agent_usage_snapshots
    (agent_id, thread_id, turn_id, total_tokens, totals, baseline_kind, observed_at)
    values (?, ?, ?, 20, ?, 'unknown_resumed_history', '2000-01-01T00:00:00.000Z')`);
  for (const [thread, turn, inputTokens] of [["b", "other", 15], ["a", "later", 18], ["a", "earlier", 17]] as const) {
    insert.run(agent.id, thread, turn, JSON.stringify({ inputTokens, outputTokens: 20 - inputTokens, totalTokens: 20 }));
  }
  assert.deepEqual(store.usage(agent.id).observations.map(row => row.turnId), ["other", "later", "earlier"]);

  assert.ok(store.recordUsageResult(agent.id, { threadId: "a", turnId: "new", newThread: false,
    total: { inputTokens: 25, outputTokens: 10, totalTokens: 35 } }).isOk());
  const added = store.usage(agent.id).observations.at(-1);
  assert.equal(added?.turnId, "new");
  assert.deepEqual(added?.growth, { inputTokens: 8, outputTokens: 7, totalTokens: 15 });
});

test("Session metadata and activity updates preserve stored replies", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-agent-metadata-"));
  const store = new LocalAgentStore(stateDir);
  const db = openDatabase(stateDir);
  store.useSharedDatabase(db);
  t.after(async () => { store.close(); db.close(); await rm(stateDir, { recursive: true, force: true }); });

  const session = store.create({ workspaceRoot: stateDir, profileName: "fixture", provider: "codex" });
  const response = "历史🙂".repeat(32_768);
  store.update(session.id, { status: "running", latestResponse: response, error: "temporary", errorRetryable: true });
  db.sqlite.exec(`create temp table response_writes(count integer);
    create temp trigger count_response_writes after update of latest_response on local_agent_sessions
    begin insert into response_writes values (1); end`);

  const updated = store.updateResult(session.id, { model: "fixture-model", error: undefined, errorRetryable: undefined }, true);
  assert.ok(updated.isOk());
  assert.equal(updated.value.latestResponse, undefined);
  assert.equal(updated.value.error, undefined);
  assert.equal(updated.value.errorRetryable, undefined);
  assert.ok(store.recordActivityResult(session.id, { phase: "tool", toolCategory: "read" }).isOk());
  const before = store.getById(session.id)!;
  assert.equal(before.latestResponse, response);
  assert.equal(before.model, "fixture-model");
  assert.equal(before.progress?.toolCategory, "read");

  const control = store.setControlState(session.id, "devspace_active", "fixture-turn", "fixture_control");
  assert.deepEqual(control, store.getById(session.id));
  assert.equal(control.latestResponse, response);
  assert.equal(store.controlEvents(session.id)[0]?.providerTurnId, "fixture-turn");
  const writes = () => db.sqlite.prepare("select count(*) from response_writes").pluck().get();
  assert.equal(writes(), 0);

  store.update(session.id, { status: "stopped", latestResponse: undefined });
  assert.ok(store.recordActivityResult(session.id, { phase: "tool", toolCategory: "edit" }).isOk());
  const stopped = store.getById(session.id)!;
  assert.equal(stopped.latestResponse, undefined);
  assert.equal(stopped.progress?.phase, "finished");
  assert.equal(writes(), 1);
});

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

test("Runtime pool cleans up both provider error paths and leaves shutdown cleanup to the runtime", async () => {
  const context = { provider: "codex", agentId: "fixture", workspaceRoot: tmpdir() } as const;
  const input = { workspaceRoot: context.workspaceRoot, prompt: "fixture", providerSessionId: "session-123" };
  const failure = new AgentProviderExecutionError({
    code: "PROVIDER_EXECUTION_ERROR", provider: "codex", operation: "run", retryable: false, message: "Fixture crash",
  });
  for (const mode of ["result-error", "thrown-error", "close-error", "shutdown"] as const) {
    const events: string[] = [];
    const warnings: string[] = [];
    const pool = new LocalAgentRuntimePool({ logger: (level, name) => { if (level === "warn") warnings.push(name); } });
    let alive = true;
    const runtime: LocalAgentRuntime = {
      provider: "codex",
      isAlive: () => alive,
      releaseSession: async id => { events.push("released " + id); },
      close: async () => {
        alive = false;
        events.push("closed");
        if (mode === "close-error") throw new Error("Fixture cleanup failed");
      },
      run: async () => {
        if (mode === "shutdown") return Result.ok({
          provider: "codex", providerSessionId: input.providerSessionId, finalResponse: "fixture",
        });
        alive = false;
        if (mode === "thrown-error") throw failure;
        return Result.err(failure);
      },
    };
    const driver: LocalAgentDriver = { provider: "codex", runtimeKey: () => "fixture", createRuntime: async () => Result.ok(runtime) };
    try {
      if (mode === "thrown-error") await assert.rejects(pool.run(driver, context, input), error => error === failure);
      else {
        const result = await pool.run(driver, context, input);
        if (mode === "shutdown") assert.ok(result.isOk());
        else {
          assert.ok(result.isErr());
          assert.equal(result.error, failure);
        }
      }
      if (mode !== "shutdown") assert.equal(pool.size, 0);
    } finally {
      await pool.close();
    }
    assert.deepEqual(events, mode === "shutdown" ? ["closed"] : ["released session-123", "closed"]);
    if (mode === "shutdown") assert.deepEqual(warnings, []);
    else {
      assert.equal(warnings.at(-1), "harness_runtime_crashed");
      assert.equal(warnings.includes("harness_runtime_close_failed"), mode === "close-error");
    }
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
    if (number === 6) process.exit(1);
    if (number === 2) send(receipt("fixture-turn-1", "completed", [item("stale receipt")]));
    const turnId = "fixture-turn-" + number;
    if (number === 1) send({ method: "item/completed", params: { threadId, turnId, item: item("streamed fallback") } });
    respond({ turn: { id: turnId } });
    if (number === 1) send(receipt(turnId, "completed", [item("first")]));
    if (number === 2) {
      send({ method: "item/completed", params: { threadId, turnId, item: item("第二轮 🚀") } });
      send({ method: "item/completed", params: { threadId, turnId, item: {
        type: "commandExecution", aggregatedOutput: "测试".repeat(100_000),
      } } });
      send({ method: "item/completed", params: { threadId, turnId: "fixture-turn-1", item: item("stale item") } });
      send(receipt(turnId, "completed"));
    }
    if (number === 4 || number === 5) {
      send({ method: "item/completed", params: { threadId, turnId, item: item("outside result window") } });
      const tool = { type: "commandExecution" };
      if (number === 4) {
        for (let i = 0; i < 10_000; i++) send({ method: "item/completed", params: { threadId, turnId, item: tool } });
      }
      send(receipt(turnId, "completed", number === 4 ? [] : [tool]));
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
    assert.deepEqual(second.value, { provider: "codex", providerSessionId: first.value.providerSessionId,
      finalResponse: "第二轮 🚀" });
    let settled = 0;
    const cancelled = await runtime.run(resumed, {
      onControlReady: async control => { await control.interrupt(); },
      onProviderFinished: () => { settled++; },
    });
    assert.ok(cancelled.isErr());
    assert.equal(cancelled.error.code, "PROVIDER_CANCELLED");
    assert.equal(settled, 1);
    for (let i = 0; i < 2; i++) {
      const missing = await runtime.run(resumed);
      assert.ok(missing.isErr());
      assert.equal(missing.error.code, "PROVIDER_PROTOCOL_ERROR");
      assert.match(missing.error.message, /did not return a final assistant response/);
    }
    const disconnected = await runtime.run(resumed, { onProviderFinished: () => { settled++; } });
    assert.ok(disconnected.isErr());
    assert.equal(settled, 1);
  } finally {
    await runtime.close();
  }
});

test("Codex continues the exact thread with paginated usage boundaries and legacy compatibility", { timeout: 15_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-codex-history-")));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const fixture = join(root, "codex-fixture.cjs");
  await writeFile(fixture, `#!${process.execPath}
const assert = require("node:assert/strict");
const { createInterface } = require("node:readline");
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (!id) return;
  const respond = result => send({ id, result });
  const threadId = params?.threadId;
  if (method === "thread/read") {
    if (!params.includeTurns) respond({ thread: { id: threadId, status: { type: "idle" },
      cwd: __dirname, ...(threadId === "legacy" ? {} : { historyMode: "paginated" }) } });
    else {
      assert.ok(["legacy", "fallback"].includes(threadId));
      respond({ thread: { id: threadId, turns: [{ id: "older", status: "completed", items: [{ text: "ignored" }] }] } });
    }
  } else if (method === "thread/resume") {
    assert.equal(params.excludeTurns, threadId === "legacy" ? undefined : true);
    if (threadId === "handoff") send({ id, error: { code: -32602, message: "PAGINATED_HISTORY_UNSUPPORTED" } });
    else respond({ thread: { id: threadId } });
  } else if (method === "thread/turns/list") {
    assert.ok(["modern", "fallback", "cycle", "active"].includes(threadId));
    assert.equal(params.itemsView, "notLoaded");
    assert.equal(params.sortDirection, "asc");
    assert.equal(params.limit, 100);
    if (threadId === "fallback") send({ id, error: { code: -32601, message: "Method not found" } });
    else if (!params.cursor) respond({ data: [{ id: "first", status: "completed" }], nextCursor: "page-2" });
    else {
      assert.equal(params.cursor, "page-2");
      respond({ data: [{ id: "second", status: threadId === "active" ? "inProgress" : "failed" }],
        nextCursor: threadId === "cycle" ? "page-2" : null });
    }
  } else if (method === "thread/start") {
    assert.equal(threadId, undefined);
    assert.equal(params.excludeTurns, undefined);
    respond({ thread: { id: "fresh" } });
  } else if (method === "turn/start") {
    const turnId = threadId + "-result";
    respond({ turn: { id: turnId } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed",
      items: [{ type: "agentMessage", text: "fixture result" }] } } });
  } else respond({});
});
`, { mode: 0o700 });
  const command = process.platform === "win32" ? join(root, "codex-fixture.cmd") : fixture;
  if (process.platform === "win32") await writeFile(command, `@"${process.execPath}" "${fixture}" %*\r\n`);
  const runtime = new CodexAppServerRuntime({ command, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CODEX_HOME: root } });
  try {
    await runtime.initialize();
    const cases = [
      { id: "modern", prior: ["first", "second"], closed: true },
      { id: "legacy", prior: ["older"], closed: true },
      { id: "fallback", prior: ["older"], closed: true },
      { id: "cycle", prior: null, closed: false },
      { id: "active", prior: ["first", "second"], closed: false },
      { id: "handoff", prior: [], closed: true },
    ] as const;
    for (const expected of cases) {
      const handoff = expected.id === "handoff", id = handoff ? "fresh" : expected.id;
      let observed = false, handedOff = false;
      const result = await runtime.run({
        workspaceRoot: root, providerSessionId: expected.id, prompt: "fixture",
        ...(handoff ? { requestKey: "fixture", historyHandoff: "verified-unsupported" as const } : {}),
      }, {
        onThreadInfo(info) {
          assert.equal(info.threadId, id);
          assert.equal(info.createdHere, handoff);
          assert.equal(info.priorTurnsClosed, expected.closed);
          assert.deepEqual(info.priorTurnIds, expected.prior);
          observed = true;
        },
        onHistoryHandoff(info) {
          assert.equal(info.parentThreadId, "handoff");
          assert.equal(info.threadId, "fresh");
          handedOff = true;
        },
      });
      assert.ok(result.isOk(), `${expected.id}: ${result.error?.message}`);
      assert.equal(result.value.providerSessionId, id);
      assert.equal(result.value.finalResponse, "fixture result");
      assert.equal(observed, true);
      assert.equal(handedOff, handoff);
    }
  } finally { await runtime.close(); }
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

test("Alink Agent lifecycle, scoped receipts, event-driven observation and usage", { timeout: 15_000 }, async t => {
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
      return Result.ok({ provider: "codex", providerSessionId: threadId, finalResponse: "reply:" + input.prompt });
    },
    releaseSession: async () => {}, close: async () => { release?.(); }, isAlive: () => true,
  };
  const driver: LocalAgentDriver = { provider: "codex", reportsWorkLifecycle: true, runtimeKey: c => c.agentId,
    createRuntime: async () => Result.ok(runtime) };
  const manager = new LocalAgentManager({ store, drivers: [driver], pool: new LocalAgentRuntimePool(),
    loadProfiles: async () => [], allowedRoots: [cwd], subagents: config.subagents, posixAgentRecovery });
  let reads = 0, waits = 0;
  let fallbackNext = false;
  const disconnected = { entered: Promise.withResolvers<void>(), ended: Promise.withResolvers<boolean>() };
  let watchDisconnect = false;
  const wait = manager.wait.bind(manager);
  manager.wait = async (...args) => {
    waits++;
    if (fallbackNext) {
      fallbackNext = false;
      return Result.err(new AgentStoreError("wait", undefined, "No live wait handle."));
    }
    const watch = watchDisconnect;
    if (watch) disconnected.entered.resolve();
    try { return await wait(...args); }
    finally { if (watch) disconnected.ended.resolve(args[3]?.aborted === true); }
  };
  const revision = "fixture";
  const daemon = new LocalAgentDaemon({ stateDir, manager, configRevision: revision });
  const fullList = t.mock.method(manager, "list");
  const recordLookup = t.mock.method(manager, "get");
  let afterMetadataRead: (() => void) | undefined;
  class ObservedAgentClient extends LocalAgentClient {
    override async get(...args: Parameters<LocalAgentClient["get"]>) {
      reads++;
      const found = await super.get(...args);
      if (args[3] && afterMetadataRead) {
        const afterRead = afterMetadataRead;
        afterMetadataRead = undefined;
        afterRead();
      }
      return found;
    }
  }
  const server = new McpServer({ name: "alink-test", version: "1" });
  registerLiteAgentTool({ server, config, processSessions }, new ObservedAgentClient({ stateDir, configRevision: revision,
    spawnDaemon: () => assert.fail("fixture daemon should already be running") }));
  const client = new Client({ name: "fixture", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { release?.(); await client.close(); await server.close(); await daemon.close();
    processSessions.shutdown(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await daemon.start();
  await Promise.all([client.connect(a), server.connect(b)]);
  const call = async (args: Record<string, unknown>, signal?: AbortSignal) => {
    const reply = await client.callTool({ name: "agent_task", arguments: { cwd, ...args } }, undefined, { signal });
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
  const waitClient = new LocalAgentClient({ stateDir, configRevision: revision });
  const waitScope = await liteScope(config, cwd, {});
  const savedScope = { workspaceId: waitScope.workspaceId, workspaceRoot: waitScope.directory };
  const fullWait = await waitClient.wait([agent_id], savedScope);
  assert.ok(fullWait.isOk());
  assert.deepEqual(fullWait.value, [{ id: agent_id, status: "completed", response: "reply:hello" }]);
  const statusWait = await waitClient.wait([agent_id], savedScope, undefined, { omitResponse: true });
  assert.ok(statusWait.isOk());
  assert.deepEqual(statusWait.value, [{ id: agent_id, status: "completed" }]);
  assert.equal(recordLookup.mock.calls.at(-1)?.arguments[2], true);
  assert.equal(done.usage.status, "observed");
  assert.equal(done.usage.latest_observation.growth.totalTokens, 120);
  assert.equal(done.usage.current_turn.growth.totalTokens, 120);
  assert.equal((await call(args)).agent_id, agent_id);
  assert.equal(turns, 1);
  assert.equal((await call({ ...args, prompt: "different" })).isError, true);
  assert.equal((await call({ action: "usage", cwd: other, agent_id })).isError, true);
  assert.deepEqual((await call({ action: "list", cwd: other })).agents, []);
  const scope = await liteScope(config, other, {});
  const sqlite = processSessions.executionCoordinator!.sharedDatabaseHandle.sqlite;
  const insert = sqlite.prepare(`insert into local_agent_sessions
    (id,workspace_id,workspace_root,profile_name,provider,status,latest_response,created_at,updated_at)
    values(?,?,?,'fixture','codex','idle',?,?,?)`);
  const response = "存档🙂 reply\n".repeat(1024);
  sqlite.transaction(() => {
    for (let i = 0; i < 105; i++) {
      const timestamp = new Date(1000 * i).toISOString();
      insert.run("fixture-list-" + i, scope.workspaceId, scope.directory, response, timestamp, timestamp);
    }
    insert.run("other-workspace", "unrelated", scope.directory, response, new Date().toISOString(), new Date().toISOString());
  })();
  const history = await call({ action: "list", cwd: other });
  assert.equal(history.truncated, true);
  assert.deepEqual(history.agents, Array.from({length: 100}, (_, i) => ({
    agent_id: "fixture-list-" + (104 - i), provider: "codex", status: "completed",
  })));
  assert.equal(fullList.mock.callCount(), 0);
  const agentClient = new LocalAgentClient({ stateDir, configRevision: revision });
  const historyScope = { workspaceId: scope.workspaceId, workspaceRoot: scope.directory };
  const paths = localAgentDaemonPaths(stateDir);
  const socket = createConnection(paths.endpoint);
  try {
    const closed = once(socket, "close");
    const firstChunk = once(socket, "data");
    socket.write(JSON.stringify({ requestId: "disconnect-list", protocolVersion: LOCAL_AGENT_DAEMON_PROTOCOL_VERSION,
      authToken: readLocalAgentDaemonSecret(paths), method: "agent.list", params: historyScope }) + "\n");
    const [chunk] = await firstChunk;
    assert.ok(chunk.length > 0);
    socket.destroy();
    await closed;
  } finally { socket.destroy(); }

  const legacy = await agentClient.list(historyScope);
  assert.ok(legacy.isOk());
  assert.equal(legacy.value.length, 105);
  assert.ok(legacy.value.every((record, i) => record.id === "fixture-list-" + (104 - i) && record.latestResponse === response));
  assert.equal(fullList.mock.callCount(), 2);
  const historyId = "fixture-list-104";
  const metadata = await agentClient.get(historyId, historyScope, undefined, true);
  assert.ok(metadata.isOk());
  assert.equal(metadata.value.latestResponse, undefined);
  assert.equal(recordLookup.mock.calls.at(-1)?.arguments[2], true);
  const statusOnly = await call({ action: "observe", cwd: other, agent_id: historyId, include_response: false });
  assert.equal(statusOnly.status, "completed");
  assert.equal(statusOnly.response, undefined);
  assert.equal(recordLookup.mock.calls.at(-1)?.arguments[2], true);
  const withResponse = await call({ action: "observe", cwd: other, agent_id: historyId });
  assert.ok(withResponse.response.startsWith("存档🙂 reply\n"));
  assert.equal(withResponse.response_kind, "latest_success");
  assert.equal(recordLookup.mock.calls.at(-1)?.arguments[2], true);
  const offset = withResponse.next_response_offset;
  assert.ok(offset > 0);
  const nextPage = await call({ action: "observe", cwd: other, agent_id: historyId, response_offset: offset });
  assert.equal(nextPage.response, textPage(response, offset).text);

  const beforeRefresh = reads;
  afterMetadataRead = () => {
    sqlite.prepare("update local_agent_sessions set latest_response=?, updated_at=? where id=?")
      .run("refreshed reply", "2026-01-01T00:00:00.000Z", historyId);
  };
  const refreshed = await call({ action: "observe", cwd: other, agent_id: historyId });
  assert.equal(refreshed.response, "refreshed reply");
  assert.equal(reads - beforeRefresh, 2);
  assert.equal(recordLookup.mock.calls.at(-1)?.arguments[2], undefined);

  afterMetadataRead = () => {
    sqlite.prepare("update local_agent_sessions set workspace_id='unrelated' where id=?").run(historyId);
  };
  assert.equal((await call({ action: "observe", cwd: other, agent_id: historyId })).isError, true);
  assert.equal((await call({ action: "observe", cwd: root, agent_id })).isError, true);
  const next = { action: "continue", agent_id, prompt: "again", request_key: "next" };
  assert.ok(!(await call(next)).isError);
  const second = await call({ action: "observe", agent_id, wait_ms: 5000 });
  assert.equal(second.response, "reply:again");
  assert.equal(second.response_kind, "latest_success");
  assert.equal(recordLookup.mock.calls.at(-1)?.arguments[2], true);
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
  assert.equal(running.response, undefined);
  assert.equal(recordLookup.mock.calls.at(-1)?.arguments[2], true);
  assert.ok(running.provider_turn_id);
  assert.equal(running.usage.current_turn.status, "unknown");
  const before = { reads, waits };
  const timed = await call({ action: "observe", agent_id, wait_ms: 1_300 });
  assert.equal(timed.status, "running");
  assert.equal(timed.provider_turn_id, running.provider_turn_id);
  assert.deepEqual({ reads: reads - before.reads, waits: waits - before.waits }, { reads: 2, waits: 1 });

  fallbackNext = true;
  const fallback = await call({ action: "observe", agent_id, wait_ms: 40 });
  assert.equal(fallback.status, "running");

  watchDisconnect = true;
  const controller = new AbortController();
  const rejected = assert.rejects(call({ action: "observe", agent_id, wait_ms: 5_000 }, controller.signal));
  await disconnected.entered.promise;
  controller.abort();
  await rejected;
  assert.equal(await disconnected.ended.promise, true);
  watchDisconnect = false;
  assert.equal(manager.activeTurnCount, 1);
  assert.equal(interrupts, 0);

  const cancelled = await call({ action: "cancel", agent_id, request_key: "cancel", expected_turn_id: running.provider_turn_id });
  assert.ok(!cancelled.isError, JSON.stringify(cancelled));
  assert.equal(interrupts, 1);
  const stopped = await call({ action: "observe", agent_id, wait_ms: 5000 });
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.response, "reply:again");
  assert.equal(stopped.response_kind, "previous_success");
  assert.equal(stopped.error_code, "PROVIDER_CANCELLED");
  assert.equal(processSessions.executionCoordinator?.inspect(cwd).length, 0);
  const ledger = new WorkLedger(stateDir, processSessions.executionCoordinator?.sharedDatabaseHandle);
  ledger.db.exec(`create trigger fixture_turn_receipt before update of status on local_agent_turns
    when new.status='completed' begin select raise(abort,'fixture rejection'); end`);
  try {
    assert.ok(!(await call({ action: "continue", agent_id, prompt: "uncommitted", request_key: "uncommitted" })).isError);
    const failed = await call({ action: "observe", agent_id, wait_ms: 5000 });
    assert.equal(failed.status, "failed");
    assert.equal(failed.response, "reply:again");
    const execution = ledger.latestExecution(agent_id)!;
    assert.equal(execution.status, "failed");
    assert.equal(ledger.db.prepare("select response from execution_responses where execution_id=?").get(execution.id), undefined);
    assert.equal(processSessions.executionCoordinator?.inspect(cwd).length, 0);
  } finally {
    ledger.db.exec("drop trigger fixture_turn_receipt");
    ledger.close();
  }
  if (posixAgentRecovery) {
    assert.ok(!(await call({ action: "continue", agent_id, prompt: "unverified", request_key: "unverified" })).isError);
    assert.equal((await call({ action: "observe", agent_id, wait_ms: 5000 })).status, "failed");
    const claims = processSessions.recoverTasks(cwd, "inspect").items;
    assert.equal(claims.length, 1);
    assert.equal(claims[0]?.reason, "POSIX_AGENT_SAME_BOOT_REQUIRES_RECONCILIATION");
    assert.ok((await call({ action: "continue", agent_id, prompt: "again", request_key: "after-unverified" })).isError);
  }
});
