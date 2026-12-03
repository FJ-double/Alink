import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { openHostMemorySampler } from "./host-memory.mjs";

const input = process.argv.slice(2);
const directoryMode = input[0] === "--directory";
if (directoryMode) input.shift();
const searchMode = input[0] === "--search";
if (searchMode) input.shift();
const idleOption = input[0]?.match(/^--idle-starts=(\d+)$/);
const idleStarts = idleOption ? Number(idleOption[1]) : undefined;
if (idleOption) input.shift();
const [packagePath, contractPath, executable, ...args] = input;
if (!packagePath || !contractPath) {
  throw new Error("Usage: node check-mcp-host.mjs [--directory|--search] [--idle-starts=20] <node-package> <contract.json> [candidate-executable [args...]]");
}
if (idleOption) assert.ok(Number.isSafeInteger(idleStarts) && idleStarts > 0);
const pkg = resolve(packagePath);
const load = stem => import(pathToFileURL(join(pkg, "dist", stem + ".js")));
const [{ initAlink, loadAlinkConfig }, { setDevspaceConfigValues },
  { StaticTokenStore, staticTokenDatabasePath }, { ExecutionCoordinator }] = await Promise.all(
  ["alink-home", "user-config", "static-token-store", "execution-coordinator"].map(load));
const baselineSpec = JSON.parse(await readFile(resolve(contractPath), "utf8"));
const build = JSON.parse(await readFile(join(pkg, "build-info.json"), "utf8"));
const Database = createRequire(join(pkg, "package.json"))("better-sqlite3");
const tools = directoryMode ? ["list_directory", "list_roots", "read"] : ["list_roots", "read"];
if (searchMode) tools.push("search");
const accept = baselineSpec.transport.accept.join(", ");

async function reservePorts() {
  const listeners = [createServer(), createServer()];
  try {
    await Promise.all(listeners.map(server => {
      server.listen(0, "127.0.0.1");
      return once(server, "listening");
    }));
    return listeners.map(server => server.address().port);
  } finally {
    await Promise.all(listeners.filter(server => server.listening)
      .map(server => new Promise((done, reject) => server.close(error => error ? reject(error) : done()))));
  }
}

function send(url, { agent, credential, body, method = body ? "POST" : "GET", headers = {}, timeout = 5000 }) {
  return new Promise((done, fail) => {
    const req = http.request(url, { method, agent, signal: AbortSignal.timeout(timeout), headers: {
      accept, ...(credential ? { authorization: "Bearer " + credential } : {}),
      ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
      ...headers,
    } }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; })
        .on("error", fail).on("end", () => done({ status: res.statusCode, type: res.headers["content-type"] ?? "",
          session: res.headers["mcp-session-id"], text }));
    });
    req.on("error", fail).end(body);
  });
}

function result(reply, id) {
  assert.equal(reply.status, 200);
  assert.equal(reply.type.split(";")[0], baselineSpec.transport.response);
  assert.equal(reply.session, undefined);
  const messages = reply.text.split(/\r?\n\r?\n/).flatMap(event => {
    const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    return data ? [JSON.parse(data)] : [];
  });
  const responses = messages.filter(item => item.id === id);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].jsonrpc, "2.0");
  assert.ok(responses[0].result, "Missing MCP result for request " + id);
  return responses[0].result;
}

async function exercise(label, command, commandArgs, memory) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "alink-host-contract-")));
  const home = join(temp, "data"), allowed = join(temp, "allowed"), outside = join(temp, "outside");
  const nested = join(allowed, "blocked"), link = join(allowed, "linked");
  const fixture = join(allowed, "sample.txt");
  const searchDir = join(allowed, "selected"), searchAlias = join(allowed, "selected-alias");
  const env = { ...process.env, ALINK_HOME: home, DEVSPACE_CONFIG_DIR: home };
  delete env.NODE_OPTIONS;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let child, finished, searchSampler;
  try {
    await Promise.all([mkdir(nested, { recursive: true }), mkdir(outside)]);
    await mkdir(join(allowed, ".git"));
    for (const dir of [allowed, nested, outside]) await writeFile(join(dir, "sample.txt"), baselineSpec.fixtureText);
    await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    const directoryEntries = [
      { name: ".git", type: "directory" }, { name: "A<&>.txt", type: "file" },
      { name: "a-lower.txt", type: "file" }, { name: "blocked", type: "directory" },
      { name: "empty", type: "directory" }, { name: "internal-link", type: "link" }, { name: "large", type: "directory" },
      { name: "linked", type: "link" }, { name: "sample.txt", type: "file" },
      { name: "🐙.txt", type: "file" }, { name: "\ue000.txt", type: "file" },
    ];
    if (directoryMode) {
      if (process.platform === "win32") directoryEntries[1].name = "A&.txt";
      await mkdir(join(allowed, "empty"));
      await mkdir(join(allowed, "large"));
      await Promise.all(Array.from({ length: 105 }, (_, i) =>
        writeFile(join(allowed, "large", String(i).padStart(3, "0") + ".txt"), "")));
      await symlink(join(allowed, "empty"), join(allowed, "internal-link"), process.platform === "win32" ? "junction" : "dir");
      for (const entry of directoryEntries) {
        if (entry.type === "file" && entry.name !== "sample.txt") await writeFile(join(allowed, entry.name), "");
      }
    }
    const preview = "x".repeat(199) + "\ud83d";
    const escapedLine = "needle \"\\&\u2028\u2029\t\b\f\u001f";
    if (searchMode) {
      await mkdir(searchDir);
      await symlink(searchDir, searchAlias, process.platform === "win32" ? "junction" : "dir");
      await symlink(allowed, join(searchDir, "parent-link"), process.platform === "win32" ? "junction" : "dir");
      await Promise.all([
        writeFile(join(searchDir, "first.txt"), "Needle\r\nneedle needle\r\nneedle end\r\n"),
        writeFile(join(searchDir, "second.txt"), "x".repeat(199) + "🐙needle\nneedle here\n"),
        writeFile(join(searchDir, "many.txt"), "needle\n".repeat(51)),
        writeFile(join(searchDir, "escapes.txt"), escapedLine),
        writeFile(join(searchDir, "..prefix.txt"), "needle"),
        writeFile(join(searchDir, "binary"), Buffer.from([0, 65])),
        writeFile(join(searchDir, "invalid"), Buffer.from([0xff])),
        writeFile(join(searchDir, "oversize"), "a".repeat(512 * 1024 + 1)),
      ]);
    }
    const [mcpPort, adminPort] = await reservePorts();
    initAlink(env);
    setDevspaceConfigValues([
      { path: ["server", "port"], value: mcpPort }, { path: ["ui", "liteAdminPort"], value: adminPort },
      { path: ["logging", "level"], value: "silent" },
      { path: ["workspaces", "allowedRoots"], value: [allowed] },
      { path: ["workspaces", "liteRootRules"], value: [{ path: allowed, read: true }, { path: nested, read: false }] },
      { path: ["tools", "liteAllowedTools"], value: tools },
    ], env);
    const config = loadAlinkConfig(env);
    const store = new StaticTokenStore(config.stateDir);
    let access, rootsOnly;
    try {
      access = store.create({ name: "read tools", allowedTools: [...tools, directoryMode ? "search" : "list_directory"] });
      rootsOnly = store.create({ name: "roots only", allowedTools: ["list_roots"] });
    } finally { store.close(); }
    // Alink's Node initializer owns the shared schema in both launch paths.
    new ExecutionCoordinator(config.stateDir).close();
    const url = "http://127.0.0.1:" + mcpPort;
    const started = performance.now();
    child = spawn(command, commandArgs, { cwd: pkg, stdio: "ignore", windowsHide: true, env });
    finished = once(child, "exit");
    void finished.catch(() => undefined);
    const health = () => send(url + "/healthz", { agent, timeout: 1000 });
    let ready = false;
    while (performance.now() - started < 12_000) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      const answer = await health().catch(() => undefined);
      if (answer?.status === 200 && JSON.parse(answer.text).ok === true) { ready = true; break; }
      await Promise.race([delay(20), finished]);
    }
    assert.ok(ready, label + " did not become healthy");
    const readyAt = performance.now();
    const readyMs = readyAt - started;
    const shutdown = async () => {
      const reply = await send("http://127.0.0.1:" + adminPort + "/api/shutdown",
        { agent, method: "POST", credential: config.oauth.ownerToken });
      assert.equal(reply.status, 200);
      assert.equal(JSON.parse(reply.text).stopped, true);
      assert.deepEqual(await Promise.race([finished, delay(5000, "exit timeout", { ref: false })]), [0, null]);
    };
    if (memory) {
      await delay(180);
      const sampleAt = performance.now();
      const usage = await memory.sample(child.pid);
      const captureMs = performance.now() - sampleAt;
      await shutdown();
      return { ready_ms: readyMs, after_ready_ms: sampleAt - readyAt, capture_ms: captureMs, ...usage };
    }

    let id = 0;
    const request = (method, params, extra = {}) => send(url + "/mcp", { agent, credential: access.token,
      body: JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }),
        ...(method === "notifications/initialized" ? {} : { id: ++id }) }), ...extra });
    const rpc = async (method, params, extra) => {
      const requestId = id + 1;
      return result(await request(method, params, extra), requestId);
    };
    const call = (name, values = {}) => rpc("tools/call", { name, arguments: values });
    const read = path => ({ path, offset: baselineSpec.input.readOffset, limit: baselineSpec.input.readLimit });
    const initialized = await rpc("initialize", { protocolVersion: baselineSpec.initialize.result.protocolVersion,
      clientInfo: { name: "Alink host contract", version: "1" }, capabilities: {} });
    assert.equal(initialized.protocolVersion, baselineSpec.initialize.result.protocolVersion);
    assert.equal(initialized.serverInfo.name, baselineSpec.initialize.result.serverInfo.name);
    assert.deepEqual(initialized.capabilities, baselineSpec.initialize.result.capabilities);
    assert.equal((await request("notifications/initialized")).status, 202);
    const schema = (await rpc("tools/list")).tools;
    const defaultAnnotations = [];
    const comparable = schema.map(tool => {
      // Go SDK v1.9 emits the MCP default false on read-only tools.
      if (tool.annotations?.readOnlyHint !== true || tool.annotations.idempotentHint !== false) return tool;
      defaultAnnotations.push(tool.name);
      const annotations = { ...tool.annotations };
      delete annotations.idempotentHint;
      return { ...tool, annotations };
    });
    assert.deepEqual(comparable.filter(tool => !["list_directory", "search"].includes(tool.name)), baselineSpec.list.result.tools);
    const directorySchema = comparable.find(tool => tool.name === "list_directory");
    assert.equal(Boolean(directorySchema), directoryMode);
    const searchSchema = comparable.find(tool => tool.name === "search");
    assert.equal(Boolean(searchSchema), searchMode);
    const narrow = await rpc("tools/list", undefined, { credential: rootsOnly.token });
    assert.deepEqual(narrow.tools, schema.filter(tool => tool.name === "list_roots"));
    agent.maxSockets = 8;
    await Promise.all(Array.from({ length: 16 }, async (_, i) => {
      const restricted = i % 2 === 0;
      const reply = await rpc("tools/list", undefined, { credential: restricted ? rootsOnly.token : access.token });
      assert.deepEqual(reply.tools, restricted ? narrow.tools : schema);
    }));
    agent.maxSockets = 1;
    const denied = async (params, extra, status) => {
      assert.equal((await request("tools/call", params, extra)).status, status);
    };
    await denied({ name: "read", arguments: read(fixture) }, { credential: rootsOnly.token }, 403);
    await denied(directoryMode ? { name: "search", arguments: { cwd: allowed, query: "fixture", paths: ["sample.txt"] } } :
      { name: "list_directory", arguments: { path: allowed } }, {}, 403);
    assert.equal((await request("tools/list", undefined, { credential: "" })).status, 401);
    assert.equal((await request("tools/list", undefined, { headers: { accept: "application/json" } })).status,
      baselineSpec.transport.jsonOnlyStatus);
    assert.equal((await request("tools/list", undefined, { headers: { origin: url } })).status, 200);
    assert.equal((await request("tools/list", undefined, { headers: { host: "fixture.invalid" } })).status, 403);

    const roots = await call("list_roots");
    const permissions = [allowed, nested].map((path, i) => ({ path, read: i === 0, write: false, delete: false, shell: false, agent: false }));
    assert.deepEqual(roots.structuredContent, { roots: [allowed], permissions });
    assert.deepEqual(JSON.parse(roots.content[0].text), roots.structuredContent);
    const original = await call("read", read(fixture));
    assert.deepEqual(original, baselineSpec.read.result);
    for (const dir of [outside, nested, link]) assert.equal((await call("read", read(join(dir, "sample.txt")))).isError, true);
    const listDir = (path = allowed, options = {}) => call("list_directory", { path, ...options });
    const checkDirectory = (response, entries, nextOffset) => {
      assert.deepEqual(response.structuredContent, { entries, next_offset: nextOffset });
      assert.deepEqual(response.content, [{ type: "text", text: JSON.stringify(response.structuredContent) }]);
    };
    if (directoryMode) {
      const maxOffset = Number.MAX_SAFE_INTEGER;
      const firstPage = await listDir();
      checkDirectory(firstPage, directoryEntries, null);
      checkDirectory(await listDir(allowed, { offset: 2, limit: 3 }), directoryEntries.slice(2, 5), 5);
      checkDirectory(await listDir(allowed, { offset: 8, limit: 500 }), directoryEntries.slice(8), null);
      checkDirectory(await listDir(allowed, { offset: maxOffset }), [], null);
      checkDirectory(await listDir(join(allowed, "empty")), [], null);
      checkDirectory(await listDir(join(allowed, "internal-link")), [], null);
      const largePage = await listDir(join(allowed, "large"));
      checkDirectory(largePage,
        Array.from({ length: 100 }, (_, i) => ({ name: String(i).padStart(3, "0") + ".txt", type: "file" })), 100);
      for (const dir of [outside, nested, link, fixture, "."]) assert.equal((await listDir(dir)).isError, true);
      await denied({ name: "list_directory", arguments: { path: allowed } }, { credential: rootsOnly.token }, 403);
    }
    const search = (params = {}) => call("search", {
      cwd: searchDir, paths: ["first.txt", "second.txt"], query: "needle", ...params,
    });
    const searchMatches = [
      { path: "first.txt", line: 2, text: "needle needle" }, { path: "first.txt", line: 3, text: "needle end" },
      { path: "second.txt", line: 1, text: preview }, { path: "second.txt", line: 2, text: "needle here" },
    ];
    const expectSearch = (reply, matches = searchMatches, truncated = false) => {
      assert.deepEqual(reply, { content: [{ type: "text", text: JSON.stringify({ matches, truncated }) }] });
    };
    let firstSearchMs, searchProcesses;
    if (searchMode) {
      if (label === "candidate" && process.env.ALINK_TEST_SEARCH_IDLE === "1") {
        searchSampler = openHostMemorySampler();
        searchProcesses = { cold: await searchSampler.sample(child.pid) };
      }
      const begin = performance.now();
      expectSearch(await search());
      firstSearchMs = performance.now() - begin;
      if (searchProcesses) {
        searchProcesses.after_first_search = await searchSampler.sample(child.pid);
        assert.equal(searchProcesses.after_first_search.process_count, searchProcesses.cold.process_count);
        await assert.rejects(readFile(join(config.stateDir, "agentd.lock")), { code: "ENOENT" });
      }
      expectSearch(await search({ cwd: searchAlias }));
      expectSearch(await search({ query: "\ud83d", paths: ["second.txt"] }), [searchMatches[2]]);
      expectSearch(await search({ paths: ["second.txt", "first.txt"], limit: 3 }),
        [searchMatches[2], searchMatches[3], searchMatches[0]], true);
      expectSearch(await search({ limit: 4 }));
      expectSearch(await search({ query: "needle\n" }), []);
      expectSearch(await search({ query: "🐙".repeat(500) }), []);
      expectSearch(await search({ paths: ["many.txt"] }),
        Array.from({ length: 50 }, (_, i) => ({ path: "many.txt", line: i + 1, text: "needle" })), true);
      expectSearch(await search({ paths: ["escapes.txt"] }), [{ path: "escapes.txt", line: 1, text: escapedLine }]);
      for (const params of [
        { cwd: "." }, { cwd: fixture }, { cwd: outside }, { cwd: allowed, paths: ["blocked/sample.txt"] },
        { cwd: allowed, paths: ["linked/sample.txt"] }, { paths: ["../sample.txt"] }, { paths: ["..prefix.txt"] }, { paths: [fixture] },
        { paths: ["C:relative.txt"] }, { paths: ["binary"] }, { paths: ["invalid"] }, { paths: ["oversize"] },
        { query: "" }, { query: "x".repeat(501) }, { paths: Array(25).fill("first.txt") }, { limit: 101 },
      ]) assert.equal((await search(params)).isError, true, JSON.stringify(params));
      await denied({ name: "search", arguments: { cwd: searchDir, paths: ["first.txt"], query: "needle" } },
        { credential: rootsOnly.token }, 403);
      const escapedWorkspace = await search({ paths: ["parent-link/sample.txt"] });
      assert.equal(escapedWorkspace.isError, true);
      assert.match(escapedWorkspace.content[0].text, /outside the workspace|outside allowed roots/);
    }
    const writer = new Database(staticTokenDatabasePath(config.stateDir));
    try {
      writer.exec("begin immediate");
      assert.deepEqual((await rpc("tools/list")).tools, schema);
    } finally { writer.close(); }
    const revoke = new StaticTokenStore(config.stateDir);
    try { assert.ok(revoke.revoke(rootsOnly.id)); } finally { revoke.close(); }
    assert.equal((await request("tools/list", undefined, { credential: rootsOnly.token })).status, 401);
    const coordinator = new ExecutionCoordinator(config.stateDir);
    try {
      const claim = coordinator.acquire({ workspaceRoot: allowed, kind: "command", access: "write" });
      try {
        assert.equal((await call("read", read(fixture))).isError, true);
        if (directoryMode) assert.equal((await listDir()).isError, true);
        if (searchMode) assert.equal((await search()).isError, true);
      }
      finally { claim.release(); }
      const queued = coordinator.enqueue({ workspaceRoot: allowed, kind: "command", access: "write" }, 5000);
      try {
        assert.equal((await call("read", read(fixture))).isError, true);
        if (directoryMode) assert.equal((await listDir()).isError, true);
        if (searchMode) assert.equal((await search()).isError, true);
      }
      finally { queued.cancel(); }
    } finally { coordinator.close(); }
    assert.deepEqual(await call("read", read(fixture)), original);

    const timings = {};
    const workloads = [["health", async () => assert.equal((await health()).status, 200)],
      ["list", async () => assert.deepEqual((await rpc("tools/list")).tools.map(tool => tool.name).sort(), tools)],
      ["read", async () => assert.deepEqual(await call("read", read(fixture)), original)]];
    if (directoryMode) workloads.push(["directory", async () => checkDirectory(await listDir(), directoryEntries, null)]);
    if (searchMode) workloads.push(["search", async () => expectSearch(await search())]);
    for (const parallel of [1, 8]) {
      agent.maxSockets = parallel;
      timings[parallel] = {};
      for (const [name, run] of workloads) {
        const batch = async count => {
          const measurements = [];
          await Promise.all(Array.from({ length: parallel }, async (_, slot) => {
            for (let i = slot; i < count; i += parallel) {
              const begin = performance.now();
              await run();
              measurements.push(performance.now() - begin);
            }
          }));
          return measurements;
        };
        await batch(16);
        const began = performance.now();
        const measurements = await batch(100);
        const elapsedMs = performance.now() - began;
        measurements.sort((a, b) => a - b);
        timings[parallel][name] = { successful: measurements.length,
          p50_ms: measurements[49], p95_ms: measurements[94], total_ms: elapsedMs,
          requests_per_second: measurements.length * 1000 / elapsedMs };
      }
    }
    if (searchProcesses) {
      searchProcesses.after_batch = await searchSampler.sample(child.pid);
      assert.equal(searchProcesses.after_batch.process_count, searchProcesses.cold.process_count);
      await assert.rejects(readFile(join(config.stateDir, "agentd.lock")), { code: "ENOENT" });
    }
    const remaining = new ExecutionCoordinator(config.stateDir);
    try { assert.deepEqual(remaining.inspect(allowed), []); }
    finally { remaining.close(); }
    await shutdown();
    return { label, protocol: initialized.protocolVersion, tool_schemas: schema.length,
      explicit_default_idempotent_hint: defaultAnnotations,
      boundaries: ["token_scope", "concurrent_token_scope", "configured_tool_scope", "missing_token", "revocation", "token_writer",
        "host", "local_origin", "content_negotiation", "outside_root", "nested_rule", "external_link",
        "workspace_writer", "queued_workspace_writer", "no_residual_claims"],
      ...(directoryMode && { directory_schema: directorySchema,
        directory_boundaries: ["entry_order_and_types", "default_and_explicit_pagination", "max_safe_offset", "empty_directory",
          "in_root_alias", "out_of_root_and_denied_aliases", "regular_file_and_relative_path", "token_scope",
          "active_and_queued_writer", "no_residual_claims"] }),
      ...(searchMode && { search_schema: searchSchema, first_search_ms: firstSearchMs, search_boundaries: [
        "literal_crlf_and_one_hit_per_line", "utf16_preview_and_query", "selected_file_order", "limit_and_truncation",
        "default_limit", "newline_query", "json_escapes", "internal_alias", "cwd_and_relative_path", "outside_symlink_and_nested_rule",
        "allowed_root_link_outside_cwd",
        "invalid_utf8_binary_and_oversize", "argument_limits", "token_scope", "active_and_queued_writer", "no_residual_claims",
      ], ...(searchProcesses && { search_processes: searchProcesses }) }),
      ready_ms: readyMs, timings };
  } finally {
    agent.destroy();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await finished;
    }
    await searchSampler?.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

const runtimes = [["node", process.execPath, [join(pkg, "bin", "alink.js"), "serve"]]];
if (executable) runtimes.push(["candidate", resolve(executable), args.length ? args : ["serve"]]);
const identity = { platform: process.platform, node_source: build.sourceSha };
if (idleStarts) {
  const runs = Object.fromEntries(runtimes.map(([label]) => [label, []]));
  const memory = openHostMemorySampler();
  try {
    await memory.sample(process.pid);
    for (let i = 0; i < idleStarts; i++) {
      for (const runtime of i % 2 ? runtimes.toReversed() : runtimes) {
        runs[runtime[0]].push(await exercise(...runtime, memory));
      }
    }
  } finally { await memory.close(); }
  const percentiles = values => {
    const sorted = values.toSorted((a, b) => a - b);
    return { p50: sorted[Math.ceil(sorted.length * .5) - 1], p95: sorted[Math.ceil(sorted.length * .95) - 1] };
  };
  const stats = Object.fromEntries(Object.entries(runs).map(([label, rows]) => [
    label, Object.fromEntries(Object.keys(rows[0]).map(key => [key, percentiles(rows.map(row => row[key]))])),
  ]));
  console.log(JSON.stringify({ ...identity, idle_starts: idleStarts, stats, samples: runs }));
} else {
  const results = [];
  for (const runtime of runtimes) results.push(await exercise(...runtime));
  const [reference, compared] = results;
  if (directoryMode && compared) assert.deepEqual(compared.directory_schema, reference.directory_schema);
  if (searchMode && compared) assert.deepEqual(compared.search_schema, reference.search_schema);
  console.log(JSON.stringify({ ...identity, reference, ...(compared ? { compared } : {}) }));
}
