import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "./config.js";
import { createAlinkServer as createServer } from "./alink-server.js";
import { StaticTokenStore } from "./static-token-store.js";
import { SqliteOAuthStore } from "./oauth-store.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";
import { authorizeLitePath } from "./alink-root-policy.js";
import { readFileTool } from "./pi-tools.js";
import { applyPatch, parsePatch } from "./apply-patch.js";
import { WorkLedger } from "./work-ledger.js";
import { canonicalExecutionRoot } from "./execution-coordinator.js";
import ExcelJS from "exceljs";

test("Parsed patch edits preserve file operations, line endings, and receipt counts", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-patch-receipt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "old.txt"), "before\r\nunchanged\r\n");
  await writeFile(join(root, "delete.txt"), "--header\nplain");
  const receipt = await applyPatch(root, parsePatch([
    "*** Begin Patch",
    "*** Add File: added.txt", "+++header", "+visible",
    "*** Update File: old.txt", "*** Move to: moved.txt", "@@", "-before", "+after", " unchanged",
    "*** Delete File: delete.txt",
    "*** End Patch",
  ].join("\n")));
  assert.deepEqual(receipt, { files: [
    { path: "added.txt", operation: "add" },
    { path: "moved.txt", previousPath: "old.txt", operation: "move" },
    { path: "delete.txt", operation: "delete" },
  ], additions: 2, removals: 2 });
  assert.equal(await readFile(join(root, "moved.txt"), "utf8"), "after\r\nunchanged\r\n");
  await assert.rejects(access(join(root, "old.txt")), { code: "ENOENT" });
  await assert.rejects(access(join(root, "delete.txt")), { code: "ENOENT" });
});

test("Text paging keeps line totals, CRLF, and UTF-8 boundaries on streamed files", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "alink-text-pages-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = "sample.txt";
  const page = async (offset: number, limit: number) => (await readFileTool({ path, offset, limit }, { cwd })).content[0];
  const wideLine = "x" + "🐙".repeat(70000);
  await writeFile(join(cwd, path), wideLine + "\r\nsecond\r\nthird\n");
  assert.deepEqual(await page(2, 2), { type: "text",
    text: "second\r\nthird\n[Showing lines 2-3 of 4. Continue with offset=4.]" });
  assert.deepEqual(await page(4, 1), { type: "text", text: "" });
  assert.deepEqual(await page(5, 1), { type: "text", text: "" });
  assert.deepEqual(await page(1, 1), { type: "text", text: "x" + "🐙".repeat(10239) +
    "\n[Line 1 is truncated. Use workspace_context capture with line_offset to read the remaining text.]" });
  await writeFile(join(cwd, path), Buffer.from([0xf0, 0x9f, 0x0a, 0x61]));
  assert.deepEqual(await page(1, 2), { type: "text", text: "�\na" });
  await writeFile(join(cwd, path), Buffer.from([0x61, 0x00]));
  assert.match(JSON.stringify(await readFileTool({ path }, { cwd })), /Binary file/);
});

test("Directory policy keeps both path views, deepest rules, and fresh link resolution", async t => {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "alink-root-policy-")));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, "root"), nested = join(root, "read-only");
  const alias = join(temporary, "alias"), other = join(temporary, "other");
  await mkdir(nested, { recursive: true });
  await mkdir(other);
  const rule = (path: string, read: boolean, write: boolean) => ({ path, read, write, delete: false, shell: false, agent: false });
  const config = loadConfig(writeTestDevspaceConfig(join(temporary, "config"), {
    workspaces: { allowedRoots: [root], liteRootRules: [rule(root, true, true), rule(nested, true, false)] },
    tools: { mode: "lite" },
  }));
  const target = join(nested, "missing.txt");
  assert.equal(await authorizeLitePath(config, target, nested, "read"), target);
  await assert.rejects(authorizeLitePath(config, target, nested, ["read", "write"]), /denies write/);
  const type = process.platform === "win32" ? "junction" : "dir";
  await symlink(nested, alias, type);
  config.liteRootRules!.push(rule(alias, false, true));
  await assert.rejects(authorizeLitePath(config, target, nested, "read"), /denies read/);
  await unlink(alias);
  await symlink(other, alias, type);
  assert.equal(await authorizeLitePath(config, target, nested, "read"), target);
  await symlink(other, join(root, "elsewhere"), type);
  await assert.rejects(authorizeLitePath(config, "elsewhere/file.txt", root, "read"), /outside allowed roots/);
});

test("Prepared OAuth token lookup reads writes and revocations from another connection", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-oauth-lookup-"));
  const reader = new SqliteOAuthStore(stateDir), writer = new SqliteOAuthStore(stateDir);
  t.after(async () => {
    reader.close();
    writer.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const hash = "fixture-token-hash";
  const client = writer.registerClient({ redirect_uris: ["http://127.0.0.1/callback"] }, []);
  const token = { clientId: client.client_id, scopes: ["alink"], expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: "http://127.0.0.1/mcp" };
  assert.equal(reader.getAccessToken(hash), undefined);
  writer.saveAccessToken(hash, token);
  assert.deepEqual(reader.getAccessToken(hash), token);
  writer.deleteAccessToken(hash);
  assert.equal(reader.getAccessToken(hash), undefined);
});

test("Alink HTTP MCP isolates terminal sessions and persistent request keys by authenticated token", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-http-")));
  const cwd = join(root, "allowed");
  const drainRoot = join(root, "drain");
  const readOnly = join(cwd, "read-only");
  await Promise.all([mkdir(readOnly, { recursive: true }), mkdir(drainRoot)]);
  await Promise.all([cwd, drainRoot].map(directory => mkdir(join(directory, ".git"))));
  assert.notEqual(canonicalExecutionRoot(cwd), canonicalExecutionRoot(drainRoot));
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Sheet1").getCell("A1").value = "ALINK_WORKBOOK";
  await writeFile(join(readOnly, "sample.xlsx"), Buffer.from(await workbook.xlsx.writeBuffer()));
  const searchText = "首🙂 hit hit\r\nplain\r\n" + "🐙".repeat(120) + " hit\nx\ry\nhit at EOF\r";
  const searchPath = "read-only/search.txt";
  await writeFile(join(cwd, searchPath), searchText);
  const rule = (path: string, writable: boolean) => ({ path, read: true, write: writable, delete: writable, shell: writable, agent: writable });
  const config = loadConfig(writeTestDevspaceConfig(join(root, "config"), {
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [cwd, drainRoot, readOnly], worktreeRoot: join(root, "worktrees"),
      liteRootRules: [rule(cwd, true), rule(drainRoot, true), rule(readOnly, false)] },
    tools: { mode: "lite" }, staticTokens: { enabled: true },
    ui: { enabled: false }, logging: { level: "silent" },
    subagents: { enabled: false, instructions: "on-demand", providers: [] },
  }));
  const manager = new StaticTokenStore(config.stateDir);
  const tools = ["exec_command", "write_stdin", "terminal_sessions", "recover_tasks", "read", "search", "document_tool", "apply_patch", "write"];
  const first = manager.create({ name: "first", allowedTools: tools });
  const second = manager.create({ name: "second", allowedTools: tools });
  const reader = manager.create({ name: "reader", allowedTools: ["read"] });
  const running = createServer(config);
  const listen = () => running.app.listen(0, "127.0.0.1");
  let listener = listen();
  const closeListener = async () => {
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  };
  t.after(async () => {
    await closeListener();
    await running.close();
    manager.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  let base = "";
  for (let attempt = 0; ; attempt++) {
    await once(listener, "listening");
    const address = listener.address();
    assert(address && typeof address !== "string");
    base = "http://127.0.0.1:" + address.port;
    try {
      const health = await fetch(base + "/healthz", { signal: AbortSignal.timeout(5000) });
      assert.equal(health.status, 200);
      await health.body?.cancel();
      break;
    } catch (error) {
      // An OS-assigned port can fall in Fetch's prohibited port list.
      if (attempt >= 4 || !(error instanceof TypeError && error.cause instanceof Error && error.cause.message === "bad port")) throw error;
      await closeListener();
      listener = listen();
    }
  }
  const post = async (token: string | undefined, method: string, params: Record<string, unknown>, signal = AbortSignal.timeout(15000)) => {
    const response = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(token === undefined ? {} : { Authorization: "Bearer " + token }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal,
    });
    const text = await response.text();
    const data = text.startsWith("event:") ? text.split("\n").find(line => line.startsWith("data: "))?.slice(6) : text;
    return { status: response.status, challenge: response.headers.get("www-authenticate"), body: data ? JSON.parse(data) : {} };
  };
  const call = (token: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    post(token, "tools/call", { name, arguments: { cwd, ...args } }, signal);
  const result = (reply: Awaited<ReturnType<typeof call>>) => {
    assert.equal(reply.status, 200);
    assert.ok(!reply.body.result?.isError, JSON.stringify(reply.body));
    return JSON.parse(reply.body.result.content[0].text);
  };
  for (const token of [undefined, "tq_static_fixture_unknown"]) {
    const denied = await post(token, "tools/list", {});
    assert.equal(denied.status, 401);
    assert.match(denied.challenge ?? "", /^Bearer .*invalid_token/);
  }
  const listed = await post(reader.token, "tools/list", {});
  assert.deepEqual(listed.body.result.tools.map((tool: { name: string }) => tool.name), ["read"]);
  assert.equal((await call(reader.token, "exec_command", { cmd: "echo DENIED", request_key: "denied" })).status, 403);
  for (const query of ["hit", "\r", "hit\n"]) {
    const expected = searchText.split(/\r?\n/).flatMap((text, i) =>
      text.includes(query) ? [{ path: searchPath, line: i + 1, text: text.slice(0, 200) }] : []);
    const search = result(await call(first.token, "search", { paths: [searchPath], query, limit: 2 }));
    assert.deepEqual(search, { matches: expected.slice(0, 2), truncated: expected.length > 2 });
  }
  const spreadsheet = { path: "read-only/sample.xlsx" };
  const blockedEdit = await call(first.token, "document_tool", { ...spreadsheet, action: "cell_set", cell: "A1", value: "denied", request_key: "deny-edit" });
  assert.equal(blockedEdit.body.result.isError, true);
  assert.match(JSON.stringify(blockedEdit.body.result), /denies write/);
  const inspected = await call(first.token, "document_tool", { ...spreadsheet, action: "inspect" });
  const { operation_id } = inspected.body.result.structuredContent;
  assert.match(JSON.stringify(inspected.body.result), /ALINK_WORKBOOK/);
  assert.match(JSON.stringify((await call(first.token, "document_tool", { action: "result", operation_id })).body.result), /ALINK_WORKBOOK/);
  await t.test("DOCX results retain legacy pagination and response bounds", async () => {
    const { default: PizZip } = await import("pizzip");
    const zip = new PizZip(), docxParts = ["word/document.xml"];
    zip.file(docxParts[0], "<w:t>find🙂</w:t>");
    for (let index = 1; index <= 125; index++) {
      const name = `word/header${index}.xml`;
      const matches = index % 11 !== 0;
      zip.file(name, matches ? "<w:t>find🙂</w:t>" : "<w:t>other</w:t>");
      if (matches) docxParts.push(name);
    }
    const docx = { path: "read-only/sample.docx", action: "search", find: "find🙂" };
    await writeFile(join(cwd, docx.path), zip.generate({ type: "nodebuffer" }));
    let cursor: string | undefined;
    const hits: string[] = [];
    for (let page = 0; page < 2; page++) {
      let response = await call(first.token, "document_tool", { ...docx, cursor });
      let payload = result(response);
      if (payload.status) {
        response = await call(first.token, "document_tool", { action: "result", operation_id: payload.operation_id, wait_ms: 1000 });
        payload = result(response);
      }
      assert.ok(Buffer.byteLength(JSON.stringify(response.body.result)) <= 48 * 1024);
      assert.deepEqual(payload.parts, docxParts.slice(page * 60, (page + 1) * 60));
      assert.equal(payload.complete, page === 1);
      assert.equal(payload.truncated, page === 0);
      hits.push(...payload.parts);
      if (page === 0) assert.equal(typeof payload.next_cursor, "string");
      else assert.equal(payload.next_cursor, null);
      cursor = payload.next_cursor ?? undefined;
    }
    assert.deepEqual(hits, docxParts);
  });
  const deniedPatch = await call(first.token, "apply_patch", { request_key: "deny-patch", patch:
    "*** Begin Patch\n*** Add File: read-only/denied.txt\n+denied\n*** End Patch" });
  assert.match(JSON.stringify(deniedPatch.body.result), /denies write/);
  await assert.rejects(access(join(readOnly, "denied.txt")), { code: "ENOENT" });
  const allowedPatch = await call(first.token, "apply_patch", { request_key: "allow-patch", patch:
    "*** Begin Patch\n*** Add File: allowed.txt\n+allowed\n*** End Patch" });
  assert.ok(!allowedPatch.body.result.isError, JSON.stringify(allowedPatch.body));
  assert.equal((await readFile(join(cwd, "allowed.txt"), "utf8")).trim(), "allowed");
  const write = { path: "owned.txt", request_key: "parallel-write" };
  const writes = await Promise.all([cwd, drainRoot].map(directory => call(first.token, "write",
    { ...write, cwd: directory, content: directory })));
  for (const reply of writes) assert.equal(reply.body.result.isError, undefined, JSON.stringify(reply.body));
  const duplicate = await call(first.token, "write", { ...write, content: "must not overwrite" });
  assert.match(JSON.stringify(duplicate.body.result), /RECORDED_OPERATION/);
  for (const dir of [cwd, drainRoot]) assert.equal(await readFile(join(dir, write.path), "utf8"), dir);
  const ledger = new WorkLedger(config.stateDir);
  try {
    assert.deepEqual(ledger.db.prepare("select status from console_operations where request_key=? order by id").all("write:parallel-write"),
      [{ status: "completed" }, { status: "completed" }]);
  } finally { ledger.close(); }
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
