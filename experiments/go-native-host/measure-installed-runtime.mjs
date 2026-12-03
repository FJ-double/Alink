import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openHostMemorySampler } from "./host-memory.mjs";

const coldRuns = 20;
const workloadRuns = 5;
const mcpRounds = 3;
const mcpRequests = 100;

const percentile = (values, fraction) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
const latency = values => ({ p50_ms: percentile(values, 0.50), p95_ms: percentile(values, 0.95) });

async function measureReads(fixture, state, parallel) {
  const file = join(state.workspace, "sample.txt");
  const measures = new Array(mcpRequests);
  const started = performance.now();
  await Promise.all(Array.from({ length: parallel }, async (_, lane) => {
    for (let i = lane; i < mcpRequests; i += parallel) {
      const start = performance.now();
      const result = fixture.resultOf(await fixture.callTool(state, "read", { path: file }));
      measures[i] = +(performance.now() - start).toFixed(3);
      assert.ok(!result.isError && result.content[0].text.includes(state.marker));
    }
  }));
  return { count: measures.length, requests_per_second: measures.length * 1000 / (performance.now() - started),
    ...latency(measures), samples_ms: measures };
}

async function measureEdit(fixture, state, book, key, expected, value, sample) {
  const started = performance.now();
  let done = false;
  let admitted;
  const task = (async () => {
    const first = await fixture.documentCall(state, {
      action: "cell_set", path: book, cell: "A1", expected, value, request_key: key, wait_ms: 0,
    });
    assert.equal(first.isError, false);
    admitted = performance.now();
    let receipt = first;
    while (["queued", "running", "finalizing"].includes(receipt.body.status)) {
      assert.ok(performance.now() - started < 20_000, "Document did not settle within the benchmark window");
      receipt = await fixture.documentResult(state, first.operation_id);
    }
    assert.equal(receipt.isError, false);
    assert.equal(receipt.durable, true);
    assert.ok(receipt.body.backup);
    return { first_reply_ms: admitted - started, reply_to_receipt_ms: performance.now() - admitted,
      backup: receipt.body.backup, completed: true };
  })().finally(() => { done = true; });
  void task.catch(() => undefined);
  const active = [];
  if (sample) {
    while (!done) {
      const offset = performance.now() - started;
      const reading = await sample();
      active.push({ offset_ms: offset, tree_bytes: reading.tree_bytes, process_count: reading.process_count });
      if (!done) await delay(35);
    }
  }
  const { backup, ...result } = await task;
  const last = await readFile(backup);
  assert.ok(last.byteLength > 0, "Confirmed edit has an empty backup");
  const peak = active.length > 0 ? Math.max(...active.map(item => item.tree_bytes)) : undefined;
  return { ...result, total_ms: result.first_reply_ms + result.reply_to_receipt_ms,
    ...(peak !== undefined && { observed_peak_bytes: peak, memory_samples: active }) };
}

async function measureCommand(fixture, state, key) {
  const started = performance.now();
  const reply = fixture.resultOf(await fixture.callTool(state, "exec_command", {
    cwd: state.workspace, cmd: "echo ALINK_PROFILE_OK", request_key: key, yield_time_ms: 5000,
  }));
  const elapsed = performance.now() - started;
  assert.equal(reply.isError, undefined);
  const result = JSON.parse(reply.content[0].text);
  assert.equal(result.exit_code, 0);
  assert.match(result.output, /ALINK_PROFILE_OK/);
  return elapsed;
}

export async function measureInstalledRuntime(fixture) {
  const { Workbook } = fixture.fromPackage("exceljs");
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet("Profile");
  for (let i = 0; i < 4000; i++) sheet.addRow([i, "fixed-test-value-" + i, 42, i * i, "Alink", "复测"]);
  sheet.getCell("A1").value = "before";
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const sampler = openHostMemorySampler();
  const runs = { node: [], go: [] };
  try {
    for (let i = 0; i < coldRuns; i++) {
      for (const runtime of i % 2 ? ["go", "node"] : ["node", "go"]) {
        const state = await fixture.configure(join(fixture.root, "profile-" + runtime + "-" + i));
        const path = join(state.workspace, "profile.xlsx");
        if (i < workloadRuns) {
          await mkdir(join(state.workspace, ".git"));
          await writeFile(path, bytes);
        }
        const host = await fixture.launch(fixture.destination, state, runtime === "go");
        const sample = () => sampler.sample(host.child.pid);
        await delay(100);
        const run = { ready_ms: host.readyMs, cold: await sample() };
        if (i < workloadRuns) {
          if (i < mcpRounds) {
            // One untimed read to establish the reused HTTP connection.
            fixture.resultOf(await fixture.callTool(state, "read", { path: join(state.workspace, "sample.txt") }));
            run.mcp = { serial: await measureReads(fixture, state, 1), concurrent: await measureReads(fixture, state, 8) };
          }
          const activeSample = i < 2 ? sample : undefined;
          run.document = {
            cold: await measureEdit(fixture, state, "profile.xlsx", "profile-cold", "before", "cold", activeSample),
            warm: await measureEdit(fixture, state, "profile.xlsx", "profile-warm", "cold", "warm", activeSample),
          };
          const final = new Workbook();
          await final.xlsx.load(await readFile(path));
          assert.equal(final.getWorksheet("Profile").getCell("A1").value, "warm");
          assert.equal(final.getWorksheet("Profile").rowCount, 4000);
          if (i === 0) {
            await delay(5700);
            run.document.after_idle = await sample();
            const start = performance.now();
            const page = await fixture.request(state.admin, "/");
            assert.equal(page.code, 200);
            assert.match(page.text, /Alink/);
            run.admin = { first_page_ms: performance.now() - start, after_page: await sample() };
            await delay(5700);
            run.admin.after_idle = await sample();
            const oauthStart = performance.now();
            const token = await fixture.issueOAuth(state);
            const read = fixture.resultOf(await fixture.callTool(state, "read", { path: join(state.workspace, "sample.txt") }, token.access));
            assert.ok(!read.isError && read.content[0].text.includes(state.marker));
            run.oauth = { issue_and_read_ms: performance.now() - oauthStart, after_read: await sample() };
            await delay(5700);
            run.oauth.after_idle = await sample();
          }
          run.first_command_ms = await measureCommand(fixture, state, "profile-first");
          run.warm_command_ms = await measureCommand(fixture, state, "profile-warm");
        }
        await fixture.stop(state, host);
        runs[runtime].push(run);
        if ((i + 1) % 5 === 0) console.error("Performance fixture completed " + runtime + " round " + (i + 1));
      }
    }
    return { platform: process.platform, arch: process.arch, node_version: process.version, build: fixture.build,
      cold_runs_per_runtime: coldRuns, workload_runs_per_runtime: workloadRuns, small_requests_per_round: mcpRequests,
      document_fixture_bytes: bytes.length, document_rows: 4000, ready_poll_ms: 10, idle_sample_delay_ms: 100, runs };
  } finally { await sampler.close(); }
}

export async function measureAdminStartup(fixture, candidate, candidateBuild) {
  const sampler = openHostMemorySampler();
  const runs = { current: [], candidate: [] };
  try {
    for (let i = 0; i < 10; i++) {
      for (const version of i % 2 ? ["candidate", "current"] : ["current", "candidate"]) {
        const state = await fixture.configure(join(fixture.root, "admin-" + version + "-" + i));
        const directory = version === "candidate" ? candidate : fixture.destination;
        const host = await fixture.launch(directory, state, true);
        const sample = () => sampler.sample(host.child.pid);
        await delay(100);
        const before = await sample();
        const start = performance.now();
        const page = await fixture.request(state.admin, "/");
        assert.equal(page.code, 200);
        assert.match(page.text, /Alink/);
        const elapsed = performance.now() - start;
        const after = await sample();
        const settings = await fixture.request(state.admin, "/api/settings", undefined, state.config.oauth.ownerToken);
        assert.equal(settings.code, 200);
        assert.equal(JSON.parse(settings.text).service.state, "running");
        assert.equal((await fixture.request(state.admin, "/api/settings")).code, 401);
        let idle;
        if (i === 0) {
          await delay(5700);
          idle = await sample();
          assert.equal(idle.process_count, before.process_count, "Administration worker did not return to idle");
        }
        await fixture.stop(state, host);
        runs[version].push({ first_page_ms: elapsed, before, after, ...(idle && { after_idle: idle }) });
      }
    }
    return { platform: process.platform, node_version: process.version, current_build: fixture.build,
      candidate_build: candidateBuild, rounds: 10, runs };
  } finally { await sampler.close(); }
}
