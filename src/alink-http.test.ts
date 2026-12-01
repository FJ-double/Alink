import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "./config.js";
import { createAlinkServer as createServer } from "./alink-server.js";
import { StaticTokenStore } from "./static-token-store.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";

test("Alink HTTP MCP isolates terminal sessions and persistent request keys by authenticated token", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alink-http-"));
  const cwd = join(root, "allowed");
  const drainRoot = join(root, "drain");
  await Promise.all([mkdir(cwd), mkdir(drainRoot)]);
  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [cwd, drainRoot], worktreeRoot: join(root, "worktrees") },
    tools: { mode: "lite" }, staticTokens: { enabled: true },
    ui: { enabled: false }, logging: { level: "silent" },
    subagents: { enabled: false, instructions: "on-demand", providers: [] },
  }));
  const manager = new StaticTokenStore(config.stateDir);
  const tools = ["exec_command", "write_stdin", "terminal_sessions", "recover_tasks", "read"];
  const first = manager.create({ name: "first", allowedTools: tools });
  const second = manager.create({ name: "second", allowedTools: tools });
  const reader = manager.create({ name: "reader", allowedTools: ["read"] });
  const running = createServer(config);
  const listener = running.app.listen(0, "127.0.0.1");
  t.after(async () => {
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await running.close();
    manager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await once(listener, "listening");
  const address = listener.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const post = async (token: string, method: string, params: Record<string, unknown>, signal = AbortSignal.timeout(15000)) => {
    const response = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal,
    });
    const text = await response.text();
    const data = text.startsWith("event:") ? text.split("\n").find(line => line.startsWith("data: "))?.slice(6) : text;
    return { status: response.status, body: data ? JSON.parse(data) : {} };
  };
  const call = (token: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    post(token, "tools/call", { name, arguments: { cwd, ...args } }, signal);
  const result = (reply: Awaited<ReturnType<typeof call>>) => {
    assert.equal(reply.status, 200);
    assert.ok(!reply.body.result?.isError, JSON.stringify(reply.body));
    return JSON.parse(reply.body.result.content[0].text);
  };
  const listed = await post(reader.token, "tools/list", {});
  assert.deepEqual(listed.body.result.tools.map((tool: { name: string }) => tool.name), ["read"]);
  assert.equal((await call(reader.token, "exec_command", { cmd: "echo DENIED", request_key: "denied" })).status, 403);
  if (process.platform === "darwin") {
    const abort = new AbortController();
    const command = "printf 'ONCE\\n' >> once.txt; (i=0; while [ ! -e stop ] && [ \"$i\" -lt 90 ]; do i=$((i+1)); sleep 0.1; done; printf exited > child-exited) &";
    const request = { cwd: drainRoot, cmd: command, request_key: "lost-reply", yield_time_ms: 5000 };
    const disconnected = call(first.token, "exec_command", request, abort.signal);
    void disconnected.catch(() => undefined);
    const exists = (name: string) => access(join(drainRoot, name)).then(() => true, () => false);
    const waitFor = async (check: () => Promise<boolean>, description: string) => {
      for (let attempt = 0; attempt < 125; attempt++) {
        if (await check()) return;
        await delay(40);
      }
      assert.fail(description);
    };
    const status = (token: string) => call(token, "terminal_sessions", { cwd: drainRoot, action: "status", request_key: request.request_key }).then(result);
    try {
      await waitFor(() => exists("once.txt"), "command did not start before disconnect");
      abort.abort();
      await assert.rejects(disconnected);
      assert.equal((await status(first.token)).recovery?.status, "active");
      await waitFor(async () => {
        return (await status(first.token)).recovery?.status === "quarantined";
      }, "the scoped receipt did not report quarantine after the stdio drain deadline");
      const { recovery } = await status(first.token);
      assert.match(recovery.claimId, /^claim_[a-f0-9]{32}$/);
      assert.equal(recovery.resourceState, "reconcile_required");
      assert.deepEqual(await status(second.token), { status: "not_recorded" });
      assert.equal((await call(first.token, "exec_command", request)).body.result.isError, true);
      assert.equal((await call(first.token, "exec_command", { ...request, request_key: "fresh" })).body.result.isError, true);
      assert.equal(await exists("child-exited"), false);
      assert.equal(await readFile(join(drainRoot, "once.txt"), "utf8"), "ONCE\n");
    } finally {
      abort.abort();
      await writeFile(join(drainRoot, "stop"), "stop");
      if (await exists("once.txt")) await waitFor(() => exists("child-exited"), "test descendant did not exit");
    }
  }
  const cmd = process.platform === "win32" ? 'powershell.exe -NoProfile -Command "Start-Sleep -Seconds 15"' : "sleep 15";
  const started = result(await call(first.token, "exec_command", { cmd, request_key: "long", yield_time_ms: 100 }));
  assert.equal(started.running, true);
  const id = { session_id: started.session_id, execution_id: started.execution_id };
  if (started.execution_id) {
    const missingId = await call(first.token, "write_stdin", { session_id: started.session_id, chars: "", yield_time_ms: 0 });
    assert.equal(missingId.body.result.isError, true);
  }
  const foreign = await call(second.token, "write_stdin", { ...id, chars: "", yield_time_ms: 0 });
  assert.equal(foreign.body.result.isError, true);
  const foreignCancel = await call(second.token, "terminal_sessions", { ...id, action: "terminate" });
  assert.equal(foreignCancel.body.result.isError, true);
  assert.deepEqual(result(await call(second.token, "terminal_sessions", { action: "list" })).sessions, []);
  assert.equal(result(await call(second.token, "terminal_sessions", { action: "status", request_key: "long" })).status, "not_recorded");
  assert.equal(result(await call(first.token, "terminal_sessions", { ...id, action: "terminate" })).status, "termination_requested");
  let closed = started;
  for (let i = 0; closed.running && i < 15; i++) {
    closed = result(await call(first.token, "write_stdin", { ...id, chars: "", yield_time_ms: 1000 }));
  }
  assert.equal(closed.running, false);
  const recovery = result(await call(first.token, "recover_tasks", { action: "inspect" })).items;
  const followup = await call(first.token, "exec_command", { cmd: "echo ALINK_HTTP_OK", request_key: "followup", yield_time_ms: 4000 });
  if (process.platform === "darwin") {
    assert.match(started.execution_id, /^ex_[a-f0-9]{32}$/);
    assert.equal(closed.resource_state, "reconcile_required");
    assert.equal(recovery[0]?.claimId, closed.claim_id);
    assert.equal(recovery[0]?.status, "quarantined");
    assert.equal(followup.body.result.isError, true);
  } else {
    assert.deepEqual(recovery, []);
    assert.equal(result(followup).exit_code, 0);
    assert.match(result(followup).output, /ALINK_HTTP_OK/);
  }
  assert.equal(manager.revoke(first.id), true);
  assert.equal((await post(first.token, "tools/list", {})).status, 401);
});
