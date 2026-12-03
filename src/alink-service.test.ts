import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer as netServer } from "node:net";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "./config.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";
import { StaticTokenStore } from "./static-token-store.js";
import { AlinkService } from "./alink-service.js";
import { createAlinkAdmin } from "./alink-admin.js";
import { localAgentDaemonPaths } from "./local-agent-daemon-lifecycle.js";
import { ServerDiagnostics } from "./server-diagnostics.js";

test("Diagnostics rotate existing logs and recreate a removed log directory", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-diagnostics-"));
  const logging = { level: "info", format: "json", requests: true, assets: false,
    toolCalls: true, shellCommands: false, trustProxy: false } as const;
  const diagnostics = new ServerDiagnostics({ stateDir, logging });
  t.after(async () => {
    diagnostics.dispose();
    await rm(stateDir, { recursive: true, force: true });
  });
  const directory = join(stateDir, "logs");
  const log = join(directory, "server-diagnostics.jsonl");
  assert.match(await readFile(log, "utf8"), /"event":"server_starting"/);
  const previous = " ".repeat(1024 * 1024);
  await writeFile(log, previous);
  diagnostics.record("test_after_rotation");
  assert.equal(await readFile(log + ".1", "utf8"), previous);
  assert.match(await readFile(log, "utf8"), /"event":"test_after_rotation"/);
  await rm(directory, { recursive: true });
  diagnostics.record("test_after_recreation");
  assert.match(await readFile(log, "utf8"), /"event":"test_after_recreation"/);
});

test("Alink administration stays available during idle service stop/start/restart and refuses active work", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-service-"));
  const cwd = join(root, "allowed");
  await mkdir(cwd);
  const reservation = netServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const env = writeTestDevspaceConfig(join(root, "config"), {
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [cwd] }, server: { port },
    tools: { mode: "lite" }, staticTokens: { enabled: true },
    logging: { level: "silent" },
  });
  const config = loadConfig(env);
  const store = new StaticTokenStore(config.stateDir);
  const token = store.create({ name: "fixture", allowedTools: ["exec_command", "write_stdin", "terminal_sessions", "read", "agent_task"] });
  const service = new AlinkService(config, env);
  const admin = createAlinkAdmin(config, service);
  const management = admin.app.listen(0, "127.0.0.1");
  await once(management, "listening");
  const managementAddress = management.address();
  assert.ok(managementAddress && typeof managementAddress !== "string");
  const base = "http://127.0.0.1:" + managementAddress.port;
  const publicBase = "http://127.0.0.1:" + port;
  const api = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => fetch(base + "/api/" + path, {
    method,
    headers: { Authorization: "Bearer " + config.oauth.ownerToken, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const mcp = (name: string, args: object) => fetch(publicBase + "/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + token.token, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { cwd, ...args } } }),
    signal: AbortSignal.timeout(15000),
  });
  const decode = async (response: Response) => {
    assert.equal(response.status, 200);
    const raw = await response.text();
    const body = raw.startsWith("event:") ? raw.split("\n").find(line => line.startsWith("data: "))!.slice(6) : raw;
    const reply = JSON.parse(body).result;
    assert.ok(!reply.isError, JSON.stringify(reply));
    return JSON.parse(reply.content[0].text);
  };
  let session: { session_id: number; execution_id: string; running: boolean } | undefined;
  t.after(async () => {
    if (session?.running) {
      await mcp("terminal_sessions", { action: "terminate", session_id: session.session_id, execution_id: session.execution_id }).catch(() => undefined);
      await delay(1000);
    }
    await service.change("stop").catch(() => undefined);
    management.closeAllConnections();
    await new Promise<void>((resolve, reject) => management.close(error => error ? reject(error) : resolve()));
    admin.close(); store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  if (process.platform === "darwin") {
    const { lockPath } = localAgentDaemonPaths(config.stateDir);
    await writeFile(lockPath, `${process.pid}\n`);
    assert.equal((await api("service", { action: "start" })).status, 409);
    await writeFile(lockPath, `${process.pid}\nsqlite-v1\n`);
    assert.equal((await api("service", { action: "start" })).status, 200);
    await assert.rejects(readFile(lockPath), { code: "ENOENT" });
  } else {
    assert.equal((await api("service", { action: "start" })).status, 200);
  }
  assert.equal((await fetch(publicBase + "/healthz")).status, 200);
  const command = process.platform === "win32" ? 'powershell.exe -NoProfile -Command "Start-Sleep -Seconds 10"' : "sleep 3";
  session = await decode(await mcp("exec_command", { cmd: command, request_key: "busy", yield_time_ms: 100 }));
  assert.ok(session?.running);
  assert.throws(() => service.stageSettings(() => { throw new Error("Unexpected save"); }), /active tasks/);
  const settings = await (await api("settings")).json();
  assert.equal(settings.system.mcpListener.port, port);
  assert.ok(settings.system.uptimeSeconds >= 0);
  const update = { revision: settings.revision, roots: settings.roots, rootRules: settings.rootRules,
    allowedTools: ["read"], agentsEnabled: settings.agentsEnabled,
    providers: settings.providers.map(({ envKeys, ...provider }: { envKeys: string[] }) => provider),
    staticTokensEnabled: settings.staticTokensEnabled, publicBaseUrl: settings.publicBaseUrl,
    maxConcurrentAgents: settings.maxConcurrentAgents };
  assert.equal((await api("settings", update, "PUT")).status, 409);
  assert.equal((await api("service", { action: "stop" })).status, 409);
  assert.equal((await api("service", { action: "restart" })).status, 409);
  if (process.platform === "win32") {
    await decode(await mcp("terminal_sessions", { action: "terminate", session_id: session.session_id, execution_id: session.execution_id }));
  }
  for (let i = 0; session.running && i < 20; i++) {
    session = await decode(await mcp("write_stdin", { session_id: session.session_id, execution_id: session.execution_id, chars: "", yield_time_ms: 1000 }));
  }
  assert.equal(session.running, false);
  assert.equal((await api("settings", update, "PUT")).status, 200);
  assert.equal((await (await api("settings")).json()).restartRequired, true);
  const stagedAgent = await mcp("agent_task", { action: "start", provider: "codex", prompt: "not started", request_key: "staged-agent" });
  assert.equal(stagedAgent.status, 200);
  assert.match(await stagedAgent.text(), /settings are pending/);
  assert.equal((await api("service", { action: "restart" })).status, 200);
  const applied = await (await api("settings")).json();
  assert.equal(applied.restartRequired, false);
  assert.deepEqual(applied.active.allowedTools, ["read"]);
  assert.equal((await mcp("exec_command", { cmd: "echo denied", request_key: "denied" })).status, 403);
  assert.equal((await api("service", { action: "stop" })).status, 200);
  const stopped = await (await api("settings")).json();
  assert.equal(stopped.service.state, "stopped");
  assert.equal(stopped.system.mcpListener, null);
  assert.equal(stopped.system.uptimeSeconds, null);
  await assert.rejects(fetch(publicBase + "/healthz"));
  assert.equal((await api("service", { action: "start" })).status, 200);
  assert.equal((await fetch(publicBase + "/healthz")).status, 200);
});
