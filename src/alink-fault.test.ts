import assert from "node:assert/strict";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, open, readFile, readdir, writeFile, access, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { initAlink, loadAlinkConfig, alinkEnvironment } from "./alink-home.js";
import { setDevspaceConfigValues } from "./user-config.js";
import { StaticTokenStore } from "./static-token-store.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { NativeDocumentJobs, type DocumentJobScope } from "./native-document-jobs.js";
import { DocumentCanceledBeforeCommitError, NativeDocumentExecutor } from "./native-document-executor.js";
import { loadDocumentSource, NativeDocumentProcessor } from "./native-documents.js";
import { nativePosixBootIdentity } from "./posix-boot-identity.js";
import { nativeRecoveryProbe } from "./windows-recovery-observer.js";
import { recoverCommandClaims } from "./command-claim-recovery.js";
import { recoverUndispatchedPosixAgentWork } from "./alink-posix-agent-recovery.js";
import { LocalAgentDaemonLock, localAgentDaemonPaths } from "./local-agent-daemon-lifecycle.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { WorkLedger } from "./work-ledger.js";
import { canonicalExecutionRoot, ExecutionCoordinator } from "./execution-coordinator.js";
import { ExecutionStateStore } from "./execution-state-store.js";
import Database from "better-sqlite3";
import ExcelJS from "exceljs";

test("Managed arming and verified settlement roll back on a failed write", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-managed-settlement-"));
  const workspaceRoot = canonicalExecutionRoot(root);
  const coordinator = new ExecutionCoordinator(root);
  t.after(async () => { coordinator.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { sqlite } = coordinator.sharedDatabaseHandle;
  const store = new ExecutionStateStore(sqlite);
  const timestamp = new Date().toISOString();
  const owner = { id: coordinator.managedOwnerId, kind: "mcp" as const, pid: process.pid,
    processCreatedAt: timestamp, bootId: "fixture-boot", generation: "fixture-owner" };
  coordinator.registerManagedOwner(owner);
  const { claim, value: initial } = coordinator.admitManaged({ workspaceRoot, kind: "command" }, () => {
    const { execution } = store.create({ kind: "command", workspaceId: "fixture", checkoutRoot: workspaceRoot, owner,
      access: "write", resources: [], idempotencyScope: "fixture", requestHash: "a".repeat(64), initialPhase: "starting" });
    return { executionId: execution.id, value: execution };
  });
  const arm = () => store.armForDispatch({ executionId: initial.id, expectedVersion: initial.state_version,
    expectedGeneration: initial.generation, pid: process.pid, createdAt: timestamp, bootId: owner.bootId,
    jobIdentity: "fixture-job", evidence: "fixture membership" });
  const audit = () => sqlite.prepare("select action from execution_audit where execution_id=? order by rowid").pluck().all(initial.id);
  sqlite.exec("create trigger fixture_running before update of phase on managed_executions when new.phase='running' begin select raise(abort,'fixture rejection'); end");
  assert.throws(arm, /fixture rejection/);
  assert.deepEqual(store.get(initial.id), initial);
  assert.deepEqual(audit(), ["registered"]);
  assert.equal(coordinator.inspect(workspaceRoot).length, 1);
  sqlite.exec("drop trigger fixture_running");
  arm();
  const running = store.get(initial.id)!;
  assert.equal(running.phase, "running");
  assert.equal(running.state_version, initial.state_version + 2);
  const finish = () => store.finishVerified(running, { outcome: "completed" }, {
    kind: "job_empty_verified", verifiedAt: timestamp, verifier: "fixture", detail: "empty fixture Job",
  });
  assert.throws(finish, /requires an execution transaction/);
  assert.throws(() => coordinator.completeManaged(initial.id, () => {
    finish();
    throw new Error("fixture ledger rejection");
  }, claim.id), /fixture ledger rejection/);
  assert.deepEqual(store.get(initial.id), running);
  assert.deepEqual(audit(), ["registered", "armed", "transition"]);
  assert.equal(coordinator.inspect(workspaceRoot).length, 1);
  coordinator.completeManaged(initial.id, finish, claim.id);
  assert.equal(store.get(initial.id)?.resource_state, "released");
  assert.deepEqual(audit(), ["registered", "armed", "transition", "transition", "transition"]);
  assert.equal(coordinator.inspect(workspaceRoot).length, 0);
});

test("Agent admission respects explicit work scope and only reuses an active CLI run", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-agent-work-run-"));
  const ledger = new WorkLedger(root);
  const store = new LocalAgentStore(root);
  store.useSharedDatabase(ledger.database);
  t.after(async () => { store.close(); ledger.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const agent = store.create({ workspaceRoot: root, workspaceId: "fixture", profileName: "fixture", provider: "pi" });
  const scope = { agentId: agent.id, root, workspaceId: "fixture", workItemId: "fixture" };
  const cli = ledger.agentWorkRun(scope);
  const execute = (runId: string) => ledger.beginExecution({ runId, agentId: agent.id, provider: agent.provider });
  ledger.endExecution(execute(cli.id), "completed");
  assert.equal(ledger.agentWorkRun(scope).id, cli.id);

  const explicit = ledger.begin({ root, workspaceId: "fixture", workItemId: "external", runKey: "request", title: "External run",
    origin: { entryPoint: "other_mcp", evidence: "server_entry" } });
  assert.equal(ledger.agentWorkRun({ ...scope, workRunId: explicit.id }).id, explicit.id);
  assert.throws(() => ledger.agentWorkRun({ ...scope, workRunId: explicit.id, workspaceId: "another-client" }), /outside this workspace scope/);
  ledger.endExecution(execute(explicit.id), "completed");
  const next = ledger.agentWorkRun(scope);
  assert.notEqual(next.id, cli.id);
  assert.notEqual(next.id, explicit.id);
  assert.equal(JSON.parse(next.origin).entryPoint, "devspace_cli");
});

test("Work ledger preserves exact history boundaries and corrects late predecessor usage", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-ledger-history-"));
  const ledger = new WorkLedger(root);
  const store = new LocalAgentStore(root);
  store.useSharedDatabase(ledger.database);
  t.after(async () => { store.close(); ledger.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const run = ledger.begin({ root, workItemId: "fixture", runKey: "history", title: "History",
    origin: { entryPoint: "other_mcp", evidence: "server_entry" } });
  const agent = store.create({ workspaceRoot: root, profileName: "fixture", provider: "codex" });
  const begin = () => ledger.beginExecution({ runId: run.id, agentId: agent.id, provider: "codex" });
  const thread = { instanceId: "fixture-instance", threadId: "fixture-thread", identityVerified: true,
    title: "Fixture", priorTurnsClosed: true };
  const total = (inputTokens: number, outputTokens: number, cachedInputTokens: number) => ({
    inputTokens, outputTokens, cachedInputTokens, totalTokens: inputTokens + outputTokens,
  });
  const sample = (executionId: string, turnId: string, observed: ReturnType<typeof total>, newThread: boolean) =>
    ledger.usage(executionId, { threadId: thread.threadId, turnId, total: observed, newThread });

  const first = begin();
  const threadKey = ledger.attachThread(first, { ...thread, createdHere: true, priorTurnIds: [] });
  ledger.turnStarted(first, "t1");
  sample(first, "t1", total(10, 2, 3), true);
  ledger.providerFinished(first);
  ledger.endExecution(first, "completed");
  assert.deepEqual(JSON.parse(ledger.execution(first).delta!), total(10, 2, 3));

  const second = begin();
  ledger.attachThread(second, { ...thread, createdHere: false, priorTurnIds: ["t1"] });
  assert.equal(ledger.execution(second).boundary_reason, "continuous_managed_history");
  ledger.turnStarted(second, "t2");
  sample(second, "t2", total(22, 5, 7), false);
  ledger.providerFinished(second);
  ledger.endExecution(second, "completed");
  assert.deepEqual(JSON.parse(ledger.execution(second).delta!), total(12, 3, 4));
  sample(first, "t1", total(12, 2, 5), true);
  const corrected = ledger.execution(second);
  assert.deepEqual(JSON.parse(corrected.delta!), total(10, 3, 2));
  assert.equal(corrected.usage_quality, "complete");

  const writer = new Database(ledger.db.name);
  ledger.db.pragma("busy_timeout=0");
  try {
    writer.exec("begin immediate");
    sample(second, "t2", total(22, 5, 7), false);
    assert.throws(() => sample(second, "t2", total(23, 5, 7), false), { code: "SQLITE_BUSY" });
    assert.deepEqual(ledger.execution(second), corrected);
  } finally {
    writer.close();
  }

  const probe = begin();
  const attach = (priorTurnIds: string[] | null, priorTurnsClosed = true) => {
    ledger.attachThread(probe, { ...thread, createdHere: false, priorTurnIds, priorTurnsClosed });
    return ledger.execution(probe);
  };
  for (const ids of [null, ["t1"], ["t1", "t1"]]) {
    const unknown = attach(ids);
    assert.equal(unknown.baseline, null);
    assert.equal(unknown.boundary_reason, "unverified_history_boundary");
    assert.equal(ledger.thread(threadKey).external_activity, 0);
  }
  assert.equal(attach(["t1", "t2"], false).baseline, null);
  assert.equal(attach(["t1", "foreign"]).boundary_reason, "unmapped_external_turns");
  assert.equal(ledger.thread(threadKey).external_activity, 1);

  ledger.turnStarted(probe, "t3");
  assert.deepEqual(JSON.parse(attach(["t1", "t2"]).baseline!), total(22, 5, 7));
  const later = begin();
  ledger.attachThread(later, { ...thread, createdHere: false, priorTurnIds: ["t1", "t2", "t3"] });
  assert.equal(ledger.execution(later).baseline, null);
});

test("Work ledger reconciles interrupted executions with each run's original revision count", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-ledger-reconcile-"));
  const ledger = new WorkLedger(root);
  const store = new LocalAgentStore(root);
  store.useSharedDatabase(ledger.database);
  t.after(async () => { store.close(); ledger.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const beginRun = (runKey: string) => ledger.begin({ root, workItemId: "fixture", runKey, title: "Reconcile",
    origin: { entryPoint: "other_mcp", evidence: "server_entry" } }).id;
  const first = beginRun("first"), second = beginRun("second"), finished = beginRun("finished");
  const agent = store.create({ workspaceRoot: root, profileName: "fixture", provider: "codex" });
  const begin = (runId: string) => ledger.beginExecution({ runId, agentId: agent.id, provider: "codex" });
  const active = [begin(first), begin(first), begin(second)], done = begin(finished);
  ledger.requestStarted(active[0]);
  const revision = ledger.run(finished).revision;
  ledger.db.exec("create trigger fixture_work_receipt before update of revision on console_work_runs begin select raise(abort,'fixture rejection'); end");
  assert.throws(() => ledger.endExecution(done, "completed"), /fixture rejection/);
  assert.equal(ledger.execution(done).status, "queued");
  assert.equal(ledger.execution(done).finished_at, null);
  assert.equal(ledger.run(finished).revision, revision);
  ledger.db.exec("drop trigger fixture_work_receipt");
  ledger.endExecution(done, "completed");
  assert.equal(ledger.execution(done).usage_quality, "unavailable");
  assert.equal(ledger.execution(done).boundary_reason, "missing_lifecycle_events");
  assert.equal(ledger.run(finished).revision, revision + 1);
  const before = [first, second, finished].map(runId => ledger.run(runId).revision);

  assert.equal(ledger.reconcileInterruptedExecutions(), 3);
  for (const [index, runId] of [first, second].entries()) {
    const run = ledger.run(runId);
    assert.equal(run.status, "reconciliation_required");
    assert.equal(run.revision, before[index] + (index === 0 ? 2 : 1));
  }
  for (const id of active) {
    const row = ledger.execution(id);
    assert.equal(row.status, "reconciliation_required");
    assert.ok(row.finished_at);
  }
  assert.equal(ledger.execution(done).status, "completed");
  assert.equal(ledger.run(finished).revision, before[2]);
  assert.equal(ledger.reconcileInterruptedExecutions(), 0);
});

test("Document workers reuse a warm parser, allow parallel work, and retire after cache expiry", { timeout: 12000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-document-workers-"));
  const executor = new NativeDocumentExecutor({ idleWorkerMs: 200 });
  const read = (path: string) => executor.execute(path, { action: "inspect", path });
  t.after(async () => {
    await executor.close();
    await rm(root, { recursive: true, force: true });
  });
  const a = join(root, "a.xlsx"), b = join(root, "b.xlsx");
  const workbook = new ExcelJS.Workbook();
  const cell = workbook.addWorksheet("Sheet1").getCell("A1");
  for (const [index, path] of [a, b].entries()) {
    cell.value = "fixture-🙂-" + index;
    await writeFile(path, Buffer.from(await workbook.xlsx.writeBuffer()));
  }
  assert.match(await read(a), /fixture-🙂-0/);
  assert.match(await read(b), /fixture-🙂-1/);
  assert.match(await read(a), /fixture-🙂-0/);
  assert.equal(executor.diagnostics().created, 1);
  assert.equal(executor.recentMeasurements().at(-1)?.cache_hit, true);
  const firstIsFinalizing = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  const first = executor.execute(a, { action: "inspect", path: a }, { onStage: stage => {
    if (stage === "finalizing") {
      firstIsFinalizing.resolve();
      return finishFirst.promise;
    }
  } });
  try {
    await Promise.race([firstIsFinalizing.promise, first]);
    assert.match(await read(b), /fixture-🙂-1/);
    assert.equal(executor.diagnostics().created, 2);
  } finally { finishFirst.resolve(); }
  assert.match(await first, /fixture-🙂-0/);
  for (let i = 0; executor.diagnostics().workers && i < 50; i++) await delay(20);
  assert.equal(executor.diagnostics().workers, 0);
  assert.match(await read(a), /fixture-🙂-0/);
  assert.equal(executor.diagnostics().created, 3);
  const original = await readFile(a);
  const edited = JSON.parse(await executor.execute(a, { action: "cell_set", path: a, cell: "A1", value: "updated🙂" }));
  assert.deepEqual(await readFile(edited.backup), original);
  assert.match(await read(a), /updated/);
});

test("Sparse XLSX document pages preserve range, row order and cross-sheet cursors", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-sparse-rows-"));
  const executor = new NativeDocumentExecutor();
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  const path = join(root, "sparse.xlsx");
  const book = new ExcelJS.Workbook();
  const first = book.addWorksheet("Sparse");
  for (let i = 1; i <= 61; i++) first.getCell("C" + i * 137).value = "发现🙂";
  first.getCell("A20000").value = "not selected";
  book.addWorksheet("Second").getCell("B3000").value = "发现🙂";
  await writeFile(path, Buffer.from(await book.xlsx.writeBuffer()));
  const input = { action: "search" as const, path, find: "发现🙂" };
  const head = JSON.parse(await executor.execute(path, input));
  assert.equal(head.matches.length, 60);
  assert.equal(head.matches[59].cell, "C8220");
  const tail = JSON.parse(await executor.execute(path, { ...input, cursor: head.next_cursor }));
  assert.deepEqual(tail.matches.map(({ sheet, cell }: { sheet: string; cell: string }) => [sheet, cell]), [
    ["Sparse", "C8357"], ["Second", "B3000"],
  ]);
  assert.equal(tail.next_cursor, null);
  const bounded = JSON.parse(await executor.execute(path, { action: "inspect", path, sheet: "Sparse", range: "B100:C300" }));
  assert.deepEqual(bounded.cells.map(({ cell }: { cell: string }) => cell), ["C137", "C274"]);
});

test("Sparse XLSX row index stays budgeted and preserves fragments and narrow ranges", async t => {
  const indexed = new NativeDocumentProcessor();
  const transient = new NativeDocumentProcessor({ maxBytes: 0 });
  t.after(() => { indexed.close(); transient.close(); });
  const path = join(tmpdir(), "sparse-fragments.xlsx");
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet("Sparse");
  for (let i = 1; i <= 80; i++) sheet.getCell("C" + i * 250).value = i;
  sheet.getCell("B11400").value = "before";
  const large = "x".repeat(25000) + "长🙂" + "y".repeat(6500);
  sheet.getCell("D11400").value = large;
  sheet.getCell("F11400").value = "same row";
  sheet.getCell("B12000").value = "after";
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const narrow = { action: "inspect" as const, path, range: "A11999:F12001" };
  const wide = { action: "inspect" as const, path, range: "B11399:F12001" };
  const warmup = await indexed.prepare(path, narrow, bytes);
  const maxBytes = warmup.metrics.cache_bytes - 100;
  const unindexed = new NativeDocumentProcessor({ maxBytes });
  t.after(() => unindexed.close());
  await unindexed.prepare(path, narrow, bytes);
  const narrowIndexed = await indexed.prepare(path, narrow, bytes);
  const narrowUnindexed = await unindexed.prepare(path, narrow, bytes);
  assert.equal(narrowIndexed.kind, "read");
  assert.equal(narrowUnindexed.kind, "read");
  assert.equal(narrowIndexed.metrics.cache_hit, true);
  assert.equal(narrowUnindexed.metrics.cache_hit, true, "The base snapshot should fit without the optional index");
  assert.ok(narrowUnindexed.metrics.cache_bytes <= maxBytes);
  assert.ok(narrowIndexed.metrics.cache_bytes > maxBytes, "The retained index must count against cache budget");
  assert.equal(narrowIndexed.result, narrowUnindexed.result);
  assert.deepEqual(JSON.parse(narrowIndexed.result).cells.map(({ cell }: { cell: string }) => cell), ["B12000", "C12000"]);

  let cursor: string | undefined, fragments = "", fragmentPages = 0, pageCount = 0;
  const coordinates: string[] = [];
  do {
    const input = { ...wide, cursor };
    const [a, b, c] = await Promise.all([indexed, unindexed, transient].map(p => p.prepare(path, input, bytes)));
    assert.equal(a.kind, "read");
    assert.equal(b.kind, "read");
    assert.equal(c.kind, "read");
    assert.equal(a.result, b.result);
    assert.equal(a.result, c.result);
    const page = JSON.parse(a.result);
    for (const entry of page.cells) {
      if (entry.value_fragment === undefined) coordinates.push(entry.cell);
      else {
        assert.equal(entry.cell, "D11400");
        fragments += entry.value_fragment;
        fragmentPages++;
      }
    }
    cursor = page.next_cursor ?? undefined;
    assert.ok(++pageCount < 16, "Continuation must terminate");
  } while (cursor);
  assert.ok(fragmentPages > 1);
  assert.equal(JSON.parse(fragments), large);
  assert.deepEqual(coordinates, ["B11400", "F11400", "C11500", "C11750", "B12000", "C12000"]);
});

test("XLSX saves supplementary Unicode at exact ZIP chunk boundaries without touching rejected edits", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-xlsx-unicode-"));
  const executor = new NativeDocumentExecutor();
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { default: PizZip } = await import("pizzip");
  const part = "xl/sharedStrings.xml", placeholder = "alink-boundary-fixture";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const rawStrings = (bytes: Buffer) => {
    const entry = new PizZip(bytes).file(part);
    assert.ok(entry, "Expected shared strings in the workbook ZIP");
    return decoder.decode(entry.asUint8Array());
  };
  const worksheet = "Unicode", control = "汉字·é·�";
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet(worksheet);
  sheet.getCell("A1").value = control;
  sheet.getCell("B1").value = placeholder;
  sheet.getCell("C1").value = 10;
  const seed = Buffer.from(await book.xlsx.writeBuffer());
  const template = rawStrings(seed);
  const start = template.indexOf(placeholder);
  assert.ok(start > 0 && start < 16382);

  for (const boundary of [16382, 16383, 16384, 32767]) {
    const original = "a".repeat(boundary - start) + "🙂";
    const xml = template.replace(placeholder, original);
    assert.equal(xml.indexOf("🙂"), boundary);
    const zip = new PizZip(seed);
    // Encode the XML ourselves, so a buggy ExcelJS writer cannot poison the fixture.
    zip.file(part, Buffer.from(xml, "utf8"));
    const bytes = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
    const path = join(root, "boundary-" + boundary + ".xlsx");
    await writeFile(path, bytes);
    assert.equal(rawStrings(await readFile(path)), xml);

    const readCell = async (range: string) => {
      let cursor: string | undefined, fragments = "";
      for (let page = 0; page < 8; page++) {
        const result = JSON.parse(await executor.execute(path, { action: "inspect", path, sheet: worksheet, range, cursor }));
        assert.equal(result.cells.length, 1);
        const cell = result.cells[0];
        if (cell.value_fragment === undefined) return cell.value;
        fragments += cell.value_fragment;
        if (cell.value_complete) return JSON.parse(fragments);
        assert.ok(result.next_cursor && result.next_cursor !== cursor);
        cursor = result.next_cursor;
      }
      throw new Error("XLSX fixture did not complete within the reply page limit.");
    };
    assert.ok(await readCell("B1") === original, "First load must preserve the raw XML text");
    const unrelated = JSON.parse(await executor.execute(path, { action: "cell_set", path, sheet: worksheet, cell: "C1", value: 11 }));
    assert.deepEqual(await readFile(unrelated.backup), bytes);
    const after = rawStrings(await readFile(path));
    assert.ok(after.includes(original), "Unrelated edit must preserve the exact raw Unicode text");
    assert.equal([...after].filter(character => character === "�").length, 1);
    assert.equal(await readCell("A1"), control);
    assert.equal(await readCell("C1"), 11);

    if (boundary === 16383) {
      const deliberate = original.slice(0, -2) + "🐙";
      const deliberateEdit = JSON.parse(await executor.execute(path, { action: "cell_set", path, sheet: worksheet, cell: "B1", value: deliberate }));
      assert.ok(rawStrings(await readFile(path)).includes(deliberate), "An intentional emoji edit must be saved");
      assert.ok(await readCell("B1") === deliberate);
      assert.ok(rawStrings(await readFile(deliberateEdit.backup)).includes(original));
      const beforeFailure = await readFile(path);
      const directoryBefore = (await readdir(root)).sort();
      await assert.rejects(executor.execute(path, { action: "cells_set", path, sheet: worksheet, edits: [
        { cell: "C1", value: 99 }, { cell: "D1", value: "invalid\uD800text" },
      ] }), /well-formed Unicode; no write performed/);
      assert.deepEqual(await readFile(path), beforeFailure);
      assert.deepEqual((await readdir(root)).sort(), directoryBefore, "Rejected edits must not leave a backup or temporary file");
    }
  }
});

test("XLSX mutations reject malformed XML encoding and preserve valid BOM inputs", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-xlsx-encoding-"));
  const executor = new NativeDocumentExecutor();
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { default: PizZip } = await import("pizzip");
  const part = "xl/sharedStrings.xml", worksheet = "Encoding";
  const value = "汉字·é·�·🙂";
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet(worksheet);
  sheet.getCell("A1").value = value;
  sheet.getCell("B1").value = 10;
  const seed = Buffer.from(await book.xlsx.writeBuffer());
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const getPart = (bytes: Buffer, name: string): Buffer => {
    const entry = new PizZip(bytes).file(name);
    assert.ok(entry, `Missing fixture part ${name}`);
    return entry.asNodeBuffer();
  };
  const setPart = (name: string, data: Buffer): Buffer => {
    const zip = new PizZip(seed);
    zip.file(name, data);
    return zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
  };
  const xml = utf8.decode(getPart(seed, part));
  const badText = Buffer.from(xml.replace(value, "decoded-as-a-replacement"), "utf8");
  badText[badText.indexOf("decoded-as-a-replacement")] = 0xc3;
  const rels = "xl/_rels/workbook.xml.rels", theme = "xl/theme/theme1.xml";
  const invalid = [
    { name: part, data: badText },
    { name: "xl/worksheets/sheet1.xml", data: Buffer.concat([getPart(seed, "xl/worksheets/sheet1.xml"), Buffer.from([0xf0, 0x9f])]) },
    { name: rels, data: Buffer.concat([getPart(seed, rels), Buffer.from([0xc3])]) },
    { name: theme, data: Buffer.concat([getPart(seed, theme), Buffer.from([0x80])]) },
    { name: part, data: Buffer.from(xml.replace(/encoding="UTF-8"/i, 'encoding="UTF-16"'), "utf8") },
    { name: part, data: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml.replace(/encoding="UTF-8"/i, 'encoding="UTF-16"'), "utf16le"), Buffer.from([0x00])]) },
  ];
  for (const [i, {name, data}] of invalid.entries()) {
    const path = join(root, "invalid-" + i + ".xlsx"), original = setPart(name, data);
    await writeFile(path, original);
    const beforeNames = (await readdir(root)).sort();
    await assert.rejects(executor.execute(path, {
      action: i % 2 === 0 ? "cell_set" : "cells_set", path, sheet: worksheet, cell: "B1", value: 11,
      edits: [{ cell: "B1", value: 11 }, { cell: "C1", value: 12 }],
    }), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Invalid XLSX XML encoding.*no write performed/);
      assert.ok(error.message.includes(name));
      return true;
    });
    assert.deepEqual(await readFile(path), original);
    assert.deepEqual((await readdir(root)).sort(), beforeNames, "Rejected mutation must not write a backup or temp file");
  }

  const xml16 = xml.replace(/encoding="UTF-8"/i, 'encoding="UTF-16"');
  const variants = [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(xml, "utf8")]),
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml16, "utf16le")]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(xml16, "utf16le").swap16()]),
  ];
  for (const [i, data] of variants.entries()) {
    const path = join(root, "valid-" + i + ".xlsx"), original = setPart(part, data);
    await writeFile(path, original);
    const receipt = JSON.parse(await executor.execute(path, { action: "cell_set", path, sheet: worksheet, cell: "B1", value: 11 }));
    assert.deepEqual(await readFile(receipt.backup), original);
    const saved = await readFile(path);
    assert.ok(utf8.decode(getPart(saved, part)).includes(value));
    assert.deepEqual(JSON.parse(await executor.execute(path, { action: "inspect", path, sheet: worksheet, range: "A1:B1" }))
      .cells.map(({ value }: { value: unknown }) => value), [value, 11]);
  }
});

test("Document workers return edited PDF and DOCX bytes and exact source backups", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-document-transfers-"));
  const executor = new NativeDocumentExecutor();
  t.after(async () => {
    await executor.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const [{ PDFDocument }, { default: PizZip }] = await Promise.all([import("pdf-lib"), import("pizzip")]);
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const pdfPath = join(root, "fixture.pdf"), pdfBytes = Buffer.from(await pdf.save());
  await writeFile(pdfPath, pdfBytes);
  const pdfReceipt = JSON.parse(await executor.execute(pdfPath, { action: "pdf_append_blank", path: pdfPath }));
  assert.equal(pdfReceipt.pages, 2);
  assert.deepEqual(await readFile(pdfReceipt.backup), pdfBytes);
  assert.equal((await PDFDocument.load(await readFile(pdfPath))).getPageCount(), 2);

  const zip = new PizZip();
  const wordXml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:t xml:space="preserve"> before🙂 &amp; </w:t><w:t>split</w:t><w:t>run</w:t></w:document>';
  zip.file("word/document.xml", wordXml);
  const docxPath = join(root, "fixture.docx"), docxBytes = zip.generate({ type: "nodebuffer" });
  await writeFile(docxPath, docxBytes);
  const inspectDocx = async () => JSON.parse(await executor.execute(docxPath, { action: "inspect", path: docxPath })).text;
  assert.equal(await inspectDocx(), " before🙂 & splitrun");
  await assert.rejects(executor.execute(docxPath, { action: "text_replace", path: docxPath, find: "splitrun", replacement: "changed" }), /Split-run replacements/);
  assert.deepEqual(await readFile(docxPath), docxBytes);
  const docxReceipt = JSON.parse(await executor.execute(docxPath, { action: "text_replace", path: docxPath, find: "before🙂", replacement: "after🙂" }));
  assert.equal(docxReceipt.replacements, 1);
  assert.deepEqual(await readFile(docxReceipt.backup), docxBytes);
  assert.equal(new PizZip(await readFile(docxPath)).file("word/document.xml")?.asText(),
    wordXml.replace("before🙂", "after🙂"));
  assert.equal(await inspectDocx(), " after🙂 & splitrun");
});

test("DOCX edits reject illegal XML and preserve exact bytes of untouched parts", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-docx-integrity-"));
  const executor = new NativeDocumentExecutor();
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const { default: PizZip } = await import("pizzip");
  const doc = "word/document.xml", header = "word/header1.xml";
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const decl = '<?xml version="1.0" encoding="UTF-8"?>';
  const word = decl + `<w:document xmlns:w="${ns}"><w:body><w:p><w:r><w:t xml:space="preserve">Before &amp; marker 🙂 �</w:t></w:r></w:p></w:body></w:document>`;
  const headerXml = decl + `<w:hdr xmlns:w="${ns}"><w:p><w:r><w:t>Header note</w:t></w:r></w:p></w:hdr>`;
  const badBytes = (text: string, mark: string) => {
    const bytes = Buffer.from(text, "utf8");
    const index = bytes.indexOf(mark);
    assert.ok(index >= 0);
    bytes[index] = 0xc3;
    return bytes;
  };
  const make = (body: Buffer | string, headerContent?: Buffer): Buffer => {
    const zip = new PizZip();
    zip.file(doc, body);
    if (headerContent) zip.file(header, headerContent);
    return zip.generate({ type: "nodebuffer" });
  };
  const bad = [
    { bytes: make(word), replacement: "Page" + String.fromCharCode(12) + "Two", error: /not permitted in XML 1.0/ },
    { bytes: make(word), replacement: "Lone" + String.fromCharCode(0xd800), error: /not permitted in XML 1.0/ },
    { bytes: make(badBytes(word, "Before")), replacement: "after", error: /Invalid DOCX XML encoding in word\/document\.xml/ },
    { bytes: make(word.replace("</w:p>", "")), replacement: "after", error: /Invalid DOCX XML in word\/document\.xml/ },
    { bytes: make(word, Buffer.from(headerXml.replace("Header note", "Header marker &#x110000;"))),
      replacement: "after", error: /Invalid DOCX XML in word\/header1\.xml/ },
    { bytes: make(word, badBytes(headerXml.replace("Header note", "Header marker"), "Header")),
      replacement: "after", error: /Invalid DOCX XML encoding in word\/header1\.xml/ },
  ];
  for (const [i, { bytes, replacement, error }] of bad.entries()) {
    const path = join(root, "rejected-" + i + ".docx");
    await writeFile(path, bytes);
    const names = (await readdir(root)).sort();
    await assert.rejects(executor.execute(path, { action: "text_replace", path, find: "marker", replacement }), error);
    assert.deepEqual(await readFile(path), bytes);
    assert.deepEqual((await readdir(root)).sort(), names, "A rejected edit must not create a backup or temp file");
  }

  // The malformed header is not selected for replacement. It must not prevent
  // the valid body edit or be silently transcoded during the save.
  const untouchedHeader = badBytes(headerXml.replace("Header note", "Header note &#x110000;"), "Header");
  const valid = [
    { bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(word)]), encoding: "utf-8" },
    { bytes: Buffer.from("\uFEFF" + word.replace("UTF-8", "UTF-16"), "utf16le"), encoding: "utf-16le" },
    { bytes: Buffer.from("\uFEFF" + word.replace("UTF-8", "UTF-16"), "utf16le").swap16(), encoding: "utf-16be" },
  ];
  for (const [i, { bytes, encoding }] of valid.entries()) {
    const original = make(bytes, untouchedHeader), path = join(root, "valid-" + i + ".docx");
    await writeFile(path, original);
    const before = JSON.parse(await executor.execute(path, { action: "inspect", path }));
    assert.ok(before.text.startsWith("Before & marker 🙂 �"));
    const replacement = "中文 & <🙂> � $& $$\t\n\r";
    const receipt = JSON.parse(await executor.execute(path, { action: "text_replace", path, find: "marker", replacement }));
    assert.equal(receipt.replacements, 1);
    assert.deepEqual(await readFile(receipt.backup), original);
    const changed = new PizZip(await readFile(path));
    const decode = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
    const expected = "中文 &amp; &lt;🙂&gt; � $&amp; $$\t\n&#13;";
    assert.equal(decode.decode(changed.file(doc)!.asNodeBuffer()), decode.decode(bytes).replace("marker", () => expected));
    assert.deepEqual(changed.file(header)!.asNodeBuffer(), untouchedHeader);
    const inspection = JSON.parse(await executor.execute(path, { action: "inspect", path }));
    assert.ok(inspection.text.startsWith(`Before & ${replacement} 🙂 �`));
    assert.ok(inspection.text.includes("&#x110000;"));
    const search = JSON.parse(await executor.execute(path, { action: "search", path, find: replacement }));
    assert.deepEqual(search.parts, [doc]);
  }
});

test("Document replacement preserves external same-size edits, truncation, and growth", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-document-precommit-"));
  const executor = new NativeDocumentExecutor();
  t.after(async () => {
    await executor.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const path = join(root, "fixture.xlsx");
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Sheet1").getCell("A1").value = "original";
  const source = Buffer.from(await workbook.xlsx.writeBuffer());
  const changed = Buffer.from(source);
  changed[changed.length - 1] ^= 1;
  for (const external of [changed, source.subarray(0, source.length - 1), Buffer.concat([source, Buffer.from([0])])]) {
    await writeFile(path, source);
    await assert.rejects(executor.execute(path, { action: "cell_set", path, cell: "A1", value: "candidate" }, {
      onStage: async stage => { if (stage === "finalizing") await writeFile(path, external); },
    }), /Document changed since read/);
    assert.deepEqual(await readFile(path), external);
    assert.deepEqual(await readdir(root), ["fixture.xlsx"]);
  }
});

test("Document waits release expired and disconnected polls while the job continues", async t => {
  const jobs = new NativeDocumentJobs();
  const result = Promise.withResolvers<string>();
  t.after(async () => { result.resolve("{}"); await jobs.close(); });

  const scope = { workspaceId: "fixture", workspaceRoot: tmpdir(), callerId: "fixture-client" };
  const path = join(scope.workspaceRoot, "sample.xlsx");
  const { operationId } = await jobs.submit({ scope, path, input: { action: "inspect", path }, waitMs: 0 }, () => result.promise);
  const active = (jobs as unknown as { active: Map<string, { waiters: Set<() => void> }> }).active.get(operationId);
  assert.ok(active);
  const expired = await jobs.query(operationId, scope, "status", 1);
  assert.equal(JSON.parse(expired.result).status, "running");
  assert.equal(active.waiters.size, 0);

  const request = new AbortController();
  const waiting = jobs.query(operationId, scope, "status", 1000, request.signal);
  await Promise.resolve();
  assert.equal(active.waiters.size, 1);
  request.abort();
  assert.equal(JSON.parse((await waiting).result).status, "running");
  assert.equal(active.waiters.size, 0);

  const settled = jobs.query(operationId, scope, "result", 1000);
  result.resolve('{"fixture":"done"}');
  assert.equal((await settled).result, '{"fixture":"done"}');
  assert.equal(active.waiters.size, 0);
});

test("Document receipts retain keyed outcomes and evict unkeyed reads in access order", async t => {
  let now = 1000;
  const jobs = new NativeDocumentJobs({ now: () => now, maxRecords: 1, maxReadRecords: 2, resultTtlMs: 20, recoveryTtlMs: 100 });
  t.after(() => jobs.close());
  const scope = { workspaceId: "fixture", workspaceRoot: tmpdir(), callerId: "fixture" };
  const path = join(scope.workspaceRoot, "fixture.xlsx");
  const submit = (requestKey?: string) => jobs.submit({ scope, path, input: { action: "inspect", path }, requestKey }, async () => "result");
  const keyed = await submit("key");
  const older = await submit();
  const newer = await submit();
  await jobs.lookup(older.operationId, scope);
  const latest = await submit();
  await assert.rejects(jobs.lookup(newer.operationId, scope), /read cache expired/);
  await jobs.lookup(older.operationId, scope);
  await jobs.lookup(latest.operationId, scope);

  now = 1020;
  await assert.rejects(jobs.lookup(latest.operationId, scope), /read cache expired/);
  assert.equal((await submit("key")).operationId, keyed.operationId);
  const receipt = JSON.parse((await jobs.query(keyed.operationId, scope, "status")).result);
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.result_available, false);
  assert.equal(receipt.result_expired, true);
  assert.equal(jobs.diagnostics().readCacheRecords, 0);

  now = 1100;
  assert.notEqual((await submit("key")).operationId, keyed.operationId);
});

test("Document capacity updates when a job settles and reserves bytes before admitting another", async t => {
  const jobs = new NativeDocumentJobs({ maxBytes: 53 * 1024 });
  t.after(() => jobs.close());
  const scope = { workspaceId: "fixture", workspaceRoot: tmpdir(), callerId: "fixture" };
  const path = join(scope.workspaceRoot, "fixture.xlsx");
  const submit = (requestKey?: string) => jobs.submit({ scope, path, input: { action: "inspect", path }, requestKey }, async () => "x".repeat(8192));
  const unkeyed = await submit();
  const keyed = await submit("protected");
  await assert.rejects(jobs.lookup(unkeyed.operationId, scope), /read cache expired/);
  assert.equal(jobs.diagnostics().readCacheRecords, 0);
  await assert.rejects(submit(), /storage capacity is full/);
  assert.equal((await jobs.query(keyed.operationId, scope, "result")).result, "x".repeat(8192));
  assert.equal(jobs.diagnostics().protectedRecords, 1);
  assert.equal(jobs.diagnostics().readCacheRecords, 0);
});

test("Unkeyed document reads persist a running receipt before executing", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-read-admission-"));
  const jobs = new NativeDocumentJobs({ stateDir });
  const scope = { workspaceId: "fixture", workspaceRoot: stateDir, callerId: "fixture" };
  const path = join(stateDir, "fixture.xlsx");
  const result = Promise.withResolvers<string>();
  t.after(async () => {
    result.resolve("finished");
    await jobs.close();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const submission = { scope, path, input: { action: "inspect" as const, path }, waitMs: 0 };
  const running = await jobs.submit(submission, () => result.promise);
  assert.equal(running.durable, true);
  assert.equal(JSON.parse(running.result).status, "running");
  const database = new Database(join(stateDir, "native-document-jobs.sqlite"));
  try {
    const stored = database.prepare("select data from document_jobs where id=?").pluck().get(running.operationId);
    assert.equal(JSON.parse(String(stored)).status, "running");
    result.resolve("finished");
    const settled = await jobs.query(running.operationId, scope, "result", 1000);
    assert.equal(settled.result, "finished");
    assert.equal(settled.durable, true);

    let executed = false;
    database.exec("BEGIN IMMEDIATE");
    await assert.rejects(jobs.submit(submission, async () => { executed = true; return "unexpected"; }), { code: "SQLITE_BUSY" });
    assert.equal(executed, false);
  } finally { database.close(); }
});

test("Document recovery preserves stored receipts and enforces capacity before opening them", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "alink-receipt-restore-"));
  let now = 1000;
  const options = { stateDir, now: () => now, resultTtlMs: 20, recoveryTtlMs: 100 };
  let jobs = new NativeDocumentJobs(options);
  t.after(async () => {
    await jobs.close();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const scope = { workspaceId: "fixture", workspaceRoot: tmpdir(), callerId: "fixture" };
  const path = join(scope.workspaceRoot, "fixture.xlsx");
  const result = "x".repeat(8192);
  const receipt = await jobs.submit({ scope, path, input: { action: "inspect", path }, requestKey: "key" }, async () => result);
  assert.equal(receipt.durable, true);
  await jobs.close();

  jobs = new NativeDocumentJobs({ ...options, maxBytes: 4096 });
  await assert.rejects(jobs.query(receipt.operationId, scope, "result"), /store exceeds configured recovery capacity/);
  await jobs.close();

  jobs = new NativeDocumentJobs(options);
  const restored = await jobs.query(receipt.operationId, scope, "result");
  assert.equal(restored.durable, true);
  assert.equal(restored.result, result);

  now = 1020;
  const expired = await jobs.query(receipt.operationId, scope, "status");
  assert.equal(expired.durable, true);
  assert.equal(JSON.parse(expired.result).result_expired, true);
});

test("Document reads expose only initialized bytes and enforce the size and cancellation bounds", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-document-bytes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "sample.xlsx");
  const content = Buffer.alloc(640 * 1024, "x");
  await writeFile(path, content);
  const snapshot = await loadDocumentSource(path);
  assert.deepEqual(snapshot, content);
  assert.deepEqual(structuredClone(snapshot, { transfer: [snapshot.buffer] }), Uint8Array.from(content));
  assert.equal(snapshot.length, 0);
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(loadDocumentSource(path, cancel.signal), { name: "AbortError" });
  const limit = 20 * 1024 * 1024;
  const file = await open(path, "r+");
  try {
    await file.truncate(limit);
    assert.equal((await loadDocumentSource(path)).length, limit);
    await file.truncate(limit + 1);
  }
  finally { await file.close(); }
  await assert.rejects(loadDocumentSource(path), /regular file <= 20 MiB/);
});

test("macOS document worker crash releases only claims with a durable known outcome", {
  skip: process.platform !== "darwin", timeout: 30000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-document-crash-"));
  const state = join(root, "state");
  const names = ["running", "finalizing", "unrelated"];
  const scope = (name: string): DocumentJobScope => ({
    workspaceId: name, workspaceRoot: join(root, name), callerId: "fixture",
  });
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Sheet1").getCell("A1").value = "before";
  const original = Buffer.from(await workbook.xlsx.writeBuffer());
  for (const name of names) {
    const workspace = scope(name).workspaceRoot;
    await mkdir(join(workspace, ".git"), { recursive: true });
    await writeFile(join(workspace, "sample.xlsx"), original);
  }
  const fixture = `
    import {join} from "node:path";
    import {NativeDocumentExecutor} from "./native-document-executor.ts";
    import {NativeDocumentJobs} from "./native-document-jobs.ts";
    import {ProcessSessionManager} from "./process-sessions.ts";
    const [root, state] = process.argv.slice(1);
    const manager = new ProcessSessionManager({stateDir: state});
    const jobs = new NativeDocumentJobs({stateDir: state, workspaceClaims: {
      acquire: (...args) => manager.acquireDocumentClaim(...args),
      recover: ids => manager.recoverDocumentClaims(ids),
    }});
    const documents = new NativeDocumentExecutor();
    const blocked = new Promise(() => {});
    void manager.mutate(join(root, "unrelated"), async () => blocked);
    for (const [name, stage] of [["running", "working"], ["finalizing", "finalizing"]]) {
      const workspaceRoot = join(root, name);
      const scope = {workspaceId: name, workspaceRoot, callerId: "fixture"};
      const path = join(workspaceRoot, "sample.xlsx");
      const input = {action: "cell_set", path, cell: "A1", value: "after"};
      const reply = await jobs.submit({scope, path, input, requestKey: name, waitMs: 0}, (signal, onStage) =>
        documents.execute(path, input, {signal, onStage: async current => {
          await onStage(current);
          if (current === stage) { process.send({stage: name}); await blocked; }
        }}));
      process.send({name, id: reply.operationId});
    }
  `;
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", fixture, root, state], {
    cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const exit = once(child, "exit");
  void exit.catch(() => undefined);
  const dbPath = join(state, "devspace.sqlite");
  let manager: ProcessSessionManager | undefined;
  let jobs: NativeDocumentJobs | undefined;
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", text => { stderr += text; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit.catch(() => undefined);
    try { await jobs?.close(); }
    finally { manager?.shutdown(); await rm(root, { recursive: true, force: true }); }
  });
  const reached = new Set<string>();
  const ids = new Map<string, string>();
  await Promise.race([
    new Promise<void>(resolve => child.on("message", (message: { stage?: string; name?: string; id?: string }) => {
      if (message.stage) reached.add(message.stage);
      if (message.name && message.id) ids.set(message.name, message.id);
      if (reached.size === 2 && ids.size === 2) resolve();
    })),
    exit.then(([code, signal]) => { throw new Error(`Fixture exited early (${code ?? signal}): ${stderr}`); }),
    delay(8000, undefined, { ref: false }).then(() => { throw new Error(`Fixture did not reach both stages: ${[...reached]} ${stderr}`); }),
  ]);
  const claims = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.prepare(`select claim.id, link.operation_id from execution_claims claim
        left join alink_native_document_claims link on link.claim_id=claim.id order by claim.id`)
        .all() as { id: string; operation_id: string | null }[];
    } finally { db.close(); }
  };
  const prior = claims();
  assert.equal(prior.length, 3);
  assert.deepEqual(new Set(prior.map(row => row.operation_id)), new Set([ids.get("running"), ids.get("finalizing"), null]));
  manager = new ProcessSessionManager({ stateDir: state });
  const startJobs = () => new NativeDocumentJobs({ stateDir: state, workspaceClaims: {
    acquire: (...args) => manager!.acquireDocumentClaim(...args),
    recover: values => manager!.recoverDocumentClaims(values),
  } });
  const contender = startJobs();
  try {
    await assert.rejects(contender.query(ids.get("running")!, scope("running"), "status"), /Another Alink document coordinator/);
    assert.deepEqual(claims(), prior);
  } finally { await contender.close(); }
  assert.ok(child.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  jobs = startJobs();
  for (const [name, status] of [["running", "interrupted"], ["finalizing", "outcome_unknown"]]) {
    const receipt = await jobs.query(ids.get(name)!, scope(name), "status");
    assert.equal(receipt.durable, true);
    assert.equal(JSON.parse(receipt.result).status, status);
    assert.deepEqual(await readFile(join(scope(name).workspaceRoot, "sample.xlsx")), original);
  }
  const retained = prior.filter(row => row.operation_id !== ids.get("running"));
  assert.deepEqual(claims(), retained);
  await manager.mutate(scope("running").workspaceRoot, async () => undefined);
  await assert.rejects(manager.mutate(scope("finalizing").workspaceRoot, async () => undefined), /occupied/);
  await jobs.close();
  jobs = startJobs();
  await jobs.query(ids.get("finalizing")!, scope("finalizing"), "status");
  assert.deepEqual(claims(), retained);

  const path = join(scope("running").workspaceRoot, "sample.xlsx");
  const submission = { scope: scope("running"), path, waitMs: 1000,
    input: { action: "cell_set" as const, path, cell: "A1", value: "after" } };
  const cancelled = await jobs.submit({ ...submission, requestKey: "cancelled" }, async (_signal, onStage) => {
    await onStage("finalizing");
    throw new DocumentCanceledBeforeCommitError();
  });
  assert.equal(JSON.parse(cancelled.result).status, "cancelled");
  assert.deepEqual(claims(), retained);
  const uncertain = await jobs.submit({ ...submission, requestKey: "uncertain" }, async (_signal, onStage) => {
    await onStage("finalizing");
    throw new DOMException("commit may have started", "AbortError");
  });
  assert.equal(JSON.parse(uncertain.result).status, "outcome_unknown");
  assert.deepEqual(claims().filter(row => row.operation_id !== uncertain.operationId), retained);
  assert.ok(claims().some(row => row.operation_id === uncertain.operationId));
});

test("macOS Agent host death releases only unstarted work until verified prior-boot recovery", {
  skip: process.platform !== "darwin", timeout: 20_000,
}, async t => {
  const identity = nativePosixBootIdentity();
  assert.ok(identity);
  const root = await mkdtemp(join(tmpdir(), "alink-agent-crash-"));
  const state = join(root, "state"), cwd = join(root, "work"), other = join(root, "other");
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(other, ".git"), { recursive: true });
  const provider = `
    const fs = require('node:fs');
    const [ready, stop, exited] = process.argv.slice(1);
    const timer = setInterval(() => { if (fs.existsSync(stop)) finish(); }, 25);
    function finish() { clearInterval(timer); fs.writeFileSync(exited, 'exited'); }
    setTimeout(finish, 5000).unref();
    fs.writeFileSync(ready, 'ready');
  `;
  const fixture = `
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { join } from 'node:path';
    import { Result } from 'better-result';
    import { LocalAgentManager } from './local-agent-manager.ts';
    import { LocalAgentStore } from './local-agent-store.ts';
    import { LocalAgentRuntimePool } from './local-agent-runtime-pool.ts';
    import { LocalAgentDaemonLock, localAgentDaemonPaths } from './local-agent-daemon-lifecycle.ts';
    const [root, cwd, state, code] = process.argv.slice(1);
    const daemonLock = new LocalAgentDaemonLock(localAgentDaemonPaths(state), true);
    daemonLock.acquire();
    process.once('disconnect', () => daemonLock.release());
    const runtime = {
      provider: 'pi', isAlive: () => true, close: async () => {}, releaseSession: async () => {},
      async run(_input, callbacks) {
        await callbacks.onSessionId('fixture-session');
        await callbacks.onRequest();
        const child = spawn(process.execPath, ['--eval', code, join(root,'ready'), join(root,'stop'), join(root,'exited')], {stdio:'ignore'});
        await once(child, 'exit');
        callbacks.onProviderFinished();
        return Result.ok({provider:'pi', providerSessionId:'fixture-session', finalResponse:'completed'});
      }
    };
    const manager = new LocalAgentManager({
      store: new LocalAgentStore(state), pool: new LocalAgentRuntimePool(), loadProfiles: async () => [],
      allowedRoots: [cwd], posixAgentRecovery: true,
      subagents: {enabled: true, instructions: 'on-demand', providers: [{id:'pi', enabled:true}]},
      drivers: [{provider:'pi', reportsWorkLifecycle:true, runtimeKey: c => c.agentId, createRuntime: async () => Result.ok(runtime)}],
    });
    const started = await manager.start({target:'pi', workspaceRoot:cwd, workspaceId:'fixture', prompt:'fixture', taskKey:'once'});
    if (started.isErr()) throw started.error;
    const queued = await manager.start({target:'pi', workspaceRoot:cwd, workspaceId:'fixture', prompt:'queue', taskKey:'queue'});
    if (queued.isErr() || queued.value.status !== 'queued') throw Error('Expected queued Agent work.');
    process.send({agentId:started.value.id, queuedId:queued.value.id});
  `;
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", fixture, root, cwd, state, provider], {
    cwd: fileURLToPath(new URL(".", import.meta.url)), stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const exit = once(child, "exit");
  void exit.catch(() => undefined);
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", text => { stderr += text; });
  const exists = (name: string) => access(join(root, name)).then(() => true, () => false);
  const waitFor = async (name: string) => {
    for (let i = 0; i < 100; i++) {
      if (await exists(name)) return;
      await delay(35);
    }
    throw new Error(`Fixture did not write ${name}: ${stderr}`);
  };
  let manager: ProcessSessionManager | undefined;
  let ledger: WorkLedger | undefined;
  t.after(async () => {
    await writeFile(join(root, "stop"), "stop");
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit.catch(() => undefined);
    if (await exists("ready")) await waitFor("exited");
    manager?.shutdown(); ledger?.close();
    await rm(root, { recursive: true, force: true });
  });
  const { agentId, queuedId } = await Promise.race([
    once(child, "message").then(([ids]) => ids as { agentId: string; queuedId: string }),
    exit.then(([code, signal]) => { throw new Error(`Agent fixture exited early (${code ?? signal}): ${stderr}`); }),
  ]);
  await waitFor("ready");
  ledger = new WorkLedger(state);
  const proof = ledger.db.prepare(`select a.claim_id,a.boot_id,a.machine_id,a.turn_id,c.checkout_root,e.id as execution_id
    from alink_posix_agent_claims a join execution_claims c on c.id=a.claim_id
    join console_executions e on e.id=a.agent_execution_id where c.agent_id=?`).get(agentId) as
    { claim_id: string; boot_id: string; machine_id: string; turn_id: number; checkout_root: string; execution_id: string };
  assert.ok(proof.turn_id > 0);
  assert.equal(proof.boot_id, identity.boot);
  assert.equal(proof.machine_id, identity.machine);
  const queued = ledger.db.prepare(`select w.id,e.id as execution_id from execution_waiters w
    join console_executions e on e.agent_id=w.agent_id where w.agent_id=?`).get(queuedId) as { id: string; execution_id: string };
  assert.ok(queued.id);
  const lease = new LocalAgentDaemonLock(localAgentDaemonPaths(state), true);
  assert.throws(() => lease.acquire(), /daemon is already running/);
  assert.ok(child.kill("SIGKILL"));
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  manager = new ProcessSessionManager({ stateDir: state, posixAgentRecovery: true });
  const store = new LocalAgentStore(state);
  try {
    const waitingAgent = store.create({ workspaceRoot: other, workspaceId: "fixture", profileName: "pi", provider: "pi" });
    const run = ledger.begin({ root: other, workspaceId: "fixture", workItemId: "agent-admission", runKey: "admission",
      title: "Staged admission fixture", origin: { entryPoint: "other_mcp", evidence: "server_entry" } });
    const execution = ledger.beginExecution({ runId: run.id, agentId: waitingAgent.id, provider: "pi" });
    const claim = manager.executionCoordinator!.acquire({ workspaceRoot: other, kind: "agent", agentId: waitingAgent.id });
    ledger.db.prepare(`insert into alink_posix_agent_claims (claim_id,agent_execution_id,machine_id,boot_id) values(?,?,?,?)`)
      .run(claim.id, execution, identity.machine, identity.boot);
    const turn = store.beginTurn(waitingAgent.id, { prompt: "staged, before dispatch" }).turn;

    lease.acquire();
    try {
      assert.equal(recoverUndispatchedPosixAgentWork(ledger.db), 2);
      assert.equal(recoverUndispatchedPosixAgentWork(ledger.db), 0);
    } finally { lease.release(); }
    assert.equal(ledger.execution(queued.execution_id).status, "cancelled");
    assert.equal(ledger.execution(queued.execution_id).usage_quality, "not_used");
    assert.equal(store.getById(queuedId)?.status, "stopped");
    assert.equal(store.getLatestTurn(queuedId)?.status, "stopped");
    assert.equal(store.getTurnById(turn.id)?.status, "stopped");
    assert.equal(ledger.execution(execution).status, "cancelled");
    assert.equal(manager.recoverTasks(cwd, "inspect", queued.id, "fixture").items[0]?.status, "released");
    assert.equal(manager.recoverTasks(other, "inspect", claim.id, "fixture").items[0]?.status, "released");
    assert.equal(ledger.db.prepare("select 1 from execution_waiters where id=?").get(queued.id), undefined);
  } finally { store.close(); }
  const unrelated = manager.executionCoordinator!.acquire({ workspaceRoot: other, kind: "agent" });
  const sameBoot = manager.recoverTasks(cwd, "recover", proof.claim_id).items[0];
  assert.equal(sameBoot?.reason, "POSIX_AGENT_SAME_BOOT_REQUIRES_RECONCILIATION");
  assert.equal(await exists("exited"), false);
  assert.equal(manager.recoverTasks(other, "recover", proof.claim_id).items[0]?.status, "not_found");
  assert.equal(manager.recoverTasks(cwd, "recover", proof.claim_id, "unrelated-client").items[0]?.status, "not_found");
  assert.equal(manager.recoverTasks(cwd, "inspect", proof.claim_id, "fixture").items[0]?.status, "quarantined");
  await assert.rejects(manager.mutate(cwd, async () => undefined), /occupied/);
  await writeFile(join(root, "stop"), "stop");
  await waitFor("exited");
  assert.equal(manager.recoverTasks(cwd, "recover", proof.claim_id).items[0]?.status, "quarantined");

  const recover = (action: "inspect" | "recover", posixBoot: typeof nativePosixBootIdentity) => recoverCommandClaims(ledger!.db, {
    action, root: proof.checkout_root, claimId: proof.claim_id, includePosixAgents: true,
  }, { ...nativeRecoveryProbe, posixBoot }).items[0];
  const otherBoot = () => ({ machine: identity.machine, boot: (identity.boot.startsWith("a") ? "b" : "a").repeat(64) });
  assert.equal(recover("recover", () => ({ ...otherBoot(), machine: "0".repeat(64) }))?.status, "quarantined");
  assert.equal(recover("inspect", otherBoot)?.status, "candidate");
  assert.equal(recover("recover", otherBoot)?.status, "released");
  assert.equal(recover("recover", otherBoot)?.status, "released");
  assert.equal(manager.recoverTasks(cwd, "recover", proof.claim_id, "unrelated-client").items[0]?.status, "not_found");
  assert.equal(manager.recoverTasks(cwd, "inspect", proof.claim_id, "fixture").items[0]?.status, "released");
  assert.equal(ledger.execution(proof.execution_id).status, "reconciliation_required");
  assert.equal((ledger.db.prepare("select status from local_agent_turns where id=?").get(proof.turn_id) as { status: string }).status, "failed");
  assert.deepEqual(ledger.db.prepare("select provider_session_id,control_state from local_agent_sessions where id=?").get(agentId),
    { provider_session_id: "fixture-session", control_state: "reconcile_required" });
  assert.equal((ledger.db.prepare("select count(*) n from alink_posix_agent_recoveries").get() as { n: number }).n, 3);
  assert.ok(ledger.db.prepare("select id from execution_claims where id=?").get(unrelated.id));
  await manager.mutate(cwd, async () => undefined);
  unrelated.release();
});

test("Alink real HTTP disconnect and host crash recover without command replay", {
  skip: process.platform !== "win32" || process.arch !== "x64", timeout: 90000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(),"alink-fault-"));
  const home=join(root,"data"), cwd=join(root,"workspace");
  await mkdir(join(cwd,".git"),{recursive:true});
  const env=alinkEnvironment({...process.env,ALINK_HOME:home});
  initAlink(env);
  const fakePi=join(root,"fake-pi.cjs"), piCommand=join(root,"fake-pi.cmd");
  await writeFile(fakePi,`
const a=process.argv.slice(2),id=a[a.indexOf("--session-id")+1];
const send=o=>process.stdout.write(JSON.stringify(o)+"\\n");
let active=false;
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
const q=JSON.parse(line),reply=data=>send({id:q.id,type:"response",success:true,data});
if(q.type==="get_state")reply({sessionId:id,isStreaming:active});
if(q.type==="prompt"){active=true;reply({disposition:"started"});}
if(q.type==="abort"){active=false;reply({});send({type:"agent_settled",aborted:true});}
if(q.type==="get_session_stats")reply({sessionId:id,tokens:{input:8,output:2,cacheRead:0,cacheWrite:0,total:10}});
});
`);
  await writeFile(piCommand,`@"${process.execPath}" "${fakePi}" %*\r\n`);
  const reserve=async()=>{const s=createServer().listen(0,"127.0.0.1");await once(s,"listening");return s;};
  const [a,b]=await Promise.all([reserve(),reserve()]);
  const port=(a.address() as {port:number}).port,adminPort=(b.address() as {port:number}).port;
  await Promise.all([a,b].map(s=>new Promise<void>((yes,no)=>s.close(e=>e?no(e):yes()))));
  const faultTools=["exec_command","write_stdin","terminal_sessions","recover_tasks","agent_task"];
  // This recovery fixture deliberately enables controlled commands/Agents.
  // New real profiles must keep the default restricted to read-only tools.
  setDevspaceConfigValues([
    {path:["server","port"],value:port},{path:["ui","liteAdminPort"],value:adminPort},
    {path:["tools","liteAllowedTools"],value:faultTools},
    {path:["workspaces","allowedRoots"],value:[cwd]},
    {path:["workspaces","liteRootRules"],value:[{path:cwd,read:true,write:true,delete:true,shell:true,agent:true}]},
    {path:["subagents"],value:{enabled:true,instructions:"on-demand",providers:[{id:"pi",enabled:true,writeMode:"read_only",env:{PI_COMMAND:piCommand}}]}},
    {path:["logging","level"],value:"silent"},
  ],env);
  const config=loadAlinkConfig(env),store=new StaticTokenStore(config.stateDir);
  const {token}=store.create({name:"fault",allowedTools:faultTools});
  store.close();
  const mcp="http://127.0.0.1:"+port,admin="http://127.0.0.1:"+adminPort;
  const cli=fileURLToPath(new URL("./alink-cli.ts",import.meta.url));
  let child:ChildProcess|undefined, log="";
  const wait=async(check:()=>Promise<boolean>,label:string,rounds=100)=>{
    for(let i=0;i<rounds;i++){if(await check())return;await delay(100);}
    throw Error(label+" not confirmed: "+log.slice(-1200));
  };
  const start=async()=>{
    child=spawn(process.execPath,["--import",import.meta.resolve("tsx"),cli,"serve"],{cwd:root,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
    child.stdout?.on("data",x=>log=(log+x).slice(-4000));child.stderr?.on("data",x=>log=(log+x).slice(-4000));
    await wait(async()=>fetch(mcp+"/healthz",{signal:AbortSignal.timeout(500)}).then(r=>r.ok).catch(()=>false),"health");
  };
  const kill=async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){
      const closed=once(child,"exit"); child.kill("SIGKILL"); await closed;
    }
  };
  t.after(async()=>{await kill();await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:100});});
  const call=async(name:string,args:Record<string,unknown>,signal:AbortSignal=AbortSignal.timeout(10000))=>{
    const response=await fetch(mcp+"/mcp",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json",Accept:"application/json, text/event-stream"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{cwd,...args}}}),signal});
    assert.equal(response.status,200);
    const raw=await response.text();return JSON.parse(raw.startsWith("event:")?raw.split("\n").find(l=>l.startsWith("data: "))!.slice(6):raw).result;
  };
  const result=async(name:string,args:Record<string,unknown>)=>{const r=await call(name,args);assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text);};
  const fileExists=(name:string)=>access(join(cwd,name)).then(()=>true,()=>false);
  await start();
  // Abort the real HTTP socket before the tool response, AFTER the child has
  // performed its first visible effect. No second submission is permitted.
  const abort=new AbortController();
  const cmd='powershell.exe -NoProfile -Command "Add-Content once.txt ONCE; Start-Sleep -Seconds 3; Set-Content done.txt DONE"';
  const disconnected=call("exec_command",{cmd,request_key:"lost-reply",yield_time_ms:5000},abort.signal);
  void disconnected.catch(()=>undefined);
  await wait(()=>fileExists("once.txt"),"first command effect");
  abort.abort();
  await assert.rejects(disconnected);
  await wait(async()=>{const s=await result("terminal_sessions",{action:"status",request_key:"lost-reply"});return s.status==="completed";},"durable completed receipt");
  assert.equal((await readFile(join(cwd,"once.txt"),"utf8")).trim(),"ONCE");
  assert.ok(await fileExists("done.txt"));
  assert.equal((await call("exec_command",{cmd,request_key:"lost-reply",yield_time_ms:100})).isError,true);
  assert.equal((await readFile(join(cwd,"once.txt"),"utf8")).trim(),"ONCE");
  // Real service process death during a Job-backed command, not a simulated
  // database row or a shutdown API. Only the child we spawned is killed.
  const crashCmd='powershell.exe -NoProfile -Command "Add-Content crash-once.txt START; Start-Sleep -Seconds 30; Set-Content late.txt LATE"';
  const running=await result("exec_command",{cmd:crashCmd,request_key:"crash",yield_time_ms:100});
  assert.equal(running.running,true);
  await wait(()=>fileExists("crash-once.txt"),"crash command effect");
  await kill(); await start();
  await wait(async()=>{const s=await result("terminal_sessions",{action:"status",request_key:"crash"});return s.status==="failed" && s.execution?.resource_state==="released";},"crash recovery receipt",200);
  assert.equal((await call("exec_command",{cmd:crashCmd,request_key:"crash",yield_time_ms:100})).isError,true);
  assert.equal((await readFile(join(cwd,"crash-once.txt"),"utf8")).trim(),"START");
  assert.equal(await fileExists("late.txt"),false);
  const next=await result("exec_command",{cmd:"echo RECOVERED",request_key:"fresh-after-crash",yield_time_ms:5000});
  assert.equal(next.exit_code,0);assert.match(next.output,/RECOVERED/);
  assert.deepEqual((await result("recover_tasks",{action:"inspect"})).items,[]);
  const db=new Database(join(config.stateDir,"devspace.sqlite"),{readonly:true});
  try{
    assert.equal((db.prepare("select count(*) n from execution_claims").get() as {n:number}).n,0);
    assert.equal((db.prepare("select count(*) n from managed_executions").get() as {n:number}).n,3);
  }finally{db.close();}
  const started=await result("agent_task",{action:"start",provider:"pi",prompt:"hold",request_key:"job-pi"});
  let agent:any;
  await wait(async()=>{
    agent=await result("agent_task",{action:"observe",agent_id:started.agent_id,wait_ms:0});
    if(!["starting","queued","running"].includes(agent.status))throw Error("Agent unexpectedly ended: "+JSON.stringify(agent));
    return agent.control?.actions?.includes("cancel")===true && !!agent.provider_turn_id;
  },"real managed Pi turn",200);
  const agentDb=new Database(join(config.stateDir,"devspace.sqlite"),{readonly:true});
  try{
    const managed=agentDb.prepare("select phase,resource_state,job_identity from managed_executions where kind='agent'").get() as {phase:string;resource_state:string;job_identity:string};
    assert.equal(managed.phase,"running");
    assert.equal(managed.resource_state,"held");
    assert.ok(managed.job_identity);
  }finally{agentDb.close();}
  assert.equal((await call("agent_task",{action:"cancel",agent_id:started.agent_id,request_key:"wrong-turn",expected_turn_id:"unrelated"})).isError,true);
  await result("agent_task",{action:"cancel",agent_id:started.agent_id,request_key:"real-cancel",expected_turn_id:agent.provider_turn_id});
  const stopped=await result("agent_task",{action:"observe",agent_id:started.agent_id,wait_ms:5000});
  assert.equal(stopped.status,"stopped",JSON.stringify(stopped));
  assert.equal(stopped.error_code,"PROVIDER_CANCELLED");
  const cancelledDb=new Database(join(config.stateDir,"devspace.sqlite"),{readonly:true});
  try{
    assert.deepEqual(cancelledDb.prepare(`select m.outcome, m.resource_state, e.status as ledger_status
      from managed_executions m join console_executions e on e.id=m.agent_execution_id where m.kind='agent'`).get(),
    {outcome:"cancelled",resource_state:"released",ledger_status:"cancelled"});
  }finally{cancelledDb.close();}
  assert.deepEqual((await result("recover_tasks",{action:"inspect"})).items,[]);
  const exit=once(child!,"exit");
  const shut=await fetch(admin+"/api/shutdown",{method:"POST",headers:{Authorization:"Bearer "+config.oauth.ownerToken},signal:AbortSignal.timeout(10000)});
  assert.equal(shut.status,200);await shut.json();assert.equal((await exit)[0],0);
});
