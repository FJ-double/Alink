import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { openHostMemorySampler } from "./host-memory.mjs";

const [reference, overlay, executable, windowsScripts] = process.argv.slice(2).map(path => resolve(path));
const profileRuntime = process.argv[6] === "--profile-runtime";
const profileAdmin = process.argv[6] === "--profile-admin";
const profiling = profileRuntime || profileAdmin;
const windows = process.platform === "win32";
const execute = promisify(execFile);
const fromPackage = createRequire(join(reference, "package.json"));
const Database = fromPackage("better-sqlite3");
const commandTools = ["exec_command", "write_stdin", "terminal_sessions", "recover_tasks", "system_processes"];
const fixtureTools = ["read", "search", "agent_task", "write", "apply_patch", "document_tool", ...commandTools];
const load = (name, app = reference) => import(pathToFileURL(join(app, "dist", name + ".js")));
const maintenance = pathToFileURL(join(reference, "dist", "alink-update-activation.js")).href;
const [{ initAlink, loadAlinkConfig }, { devspaceConfigPath, setDevspaceConfigValues }, { ExecutionCoordinator, canonicalExecutionRoot }, { StaticTokenStore },
  { LocalAgentStore }, { liteScope }, { activateAlinkInstallation, stageAlinkInstallation, recoverAlinkInstallation,
    readInstalledAlinkVersion }] = await Promise.all([
  "alink-home", "user-config", "execution-coordinator", "static-token-store", "local-agent-store",
  "tool-surfaces/lite-scope", "alink-update-activation",
].map(name => load(name)));

const root = await realpath(await mkdtemp(join(tmpdir(), "alink-hybrid-install-")));
const destination = join(root, "installed"), home = join(root, "data");
const running = [];
const faultWorkers = new Set();
const appDirectory = directory => windows ? join(directory, "app") : directory;
const nodePath = directory => windows ? join(directory, "runtime", "node.exe") : process.execPath;
const nativePath = directory => join(appDirectory(directory), "bin", windows ? "alink-native-host.exe" : "alink-native-host");
const nodeEntry = directory => join(appDirectory(directory), ...(windows ? ["dist", "alink-cli.js"] : ["bin", "alink.js"]));
const exists = async path => access(path).then(() => true, () => false);
const envFor = data => {
  const env = { ...process.env, ALINK_HOME: data, DEVSPACE_CONFIG_DIR: data,
    TASKQUAY_EXPERIMENTAL_MANAGED_WINDOWS_COMMANDS: "1" };
  delete env.NODE_OPTIONS;
  delete env.DEVSPACE_OAUTH_OWNER_TOKEN;
  return env;
};
const version = "0.1.1-dev.3";
const currentVersion = JSON.parse(await readFile(join(reference, "package.json"), "utf8")).version;
assert.equal(currentVersion, "0.1.1-dev.2");

async function application(directory, pack, release, native) {
  const app = appDirectory(directory);
  await mkdir(app, { recursive: true });
  for (const entry of await readdir(pack)) {
    if (entry !== "node_modules") await cp(join(pack, entry), join(app, entry), { recursive: true });
  }
  const modules = join(app, "node_modules");
  await mkdir(modules);
  const existing = await realpath(join(pack, "node_modules"));
  for (const entry of await readdir(existing)) {
    const source = join(existing, entry), target = join(modules, entry);
    if ((await stat(source)).isDirectory()) await symlink(source, target, windows ? "junction" : "dir");
    else await copyFile(source, target);
  }
  for (const file of ["package.json", "build-info.json"]) {
    const path = join(app, file);
    const value = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...value, version: release }) + "\n");
  }
  if (windows) {
    await mkdir(join(directory, "runtime"));
    await copyFile(process.execPath, nodePath(directory));
    await copyFile(join(windowsScripts, "alink-installed-cli.ps1"), join(directory, "alink.ps1"));
    await copyFile(join(windowsScripts, "alink-uninstall-windows.ps1"), join(directory, "alink-uninstall-windows.ps1"));
  }
  if (native) await copyFile(executable, nativePath(directory));
}

async function configure(data) {
  const env = envFor(data);
  assert.equal(devspaceConfigPath(env), join(data, "config.jsonc"));
  initAlink(env);
  const workspace = join(data, "workspace");
  await mkdir(workspace);
  const blocked = join(workspace, "blocked");
  await mkdir(blocked);
  const marker = "existing Alink data ✓";
  await writeFile(join(workspace, "sample.txt"), marker);
  const servers = [createServer(), createServer()];
  await Promise.all(servers.map(server => once(server.listen(0, "127.0.0.1"), "listening")));
  const [port, admin] = servers.map(server => server.address().port);
  await Promise.all(servers.map(server => new Promise(done => server.close(done))));
  setDevspaceConfigValues([
    { path: ["server", "port"], value: port }, { path: ["ui", "liteAdminPort"], value: admin },
    { path: ["workspaces", "allowedRoots"], value: [workspace] },
    { path: ["workspaces", "liteRootRules"], value: [{ path: workspace, read: true, write: true, delete: true, agent: true, shell: true },
      { path: blocked, read: true }] },
    { path: ["oauth", "scopes"], value: ["alink", "fixture-extra"] },
    { path: ["tools", "liteAllowedTools"], value: fixtureTools },
    { path: ["logging", "level"], value: "silent" },
  ], env);
  const config = loadAlinkConfig(env);
  new ExecutionCoordinator(config.stateDir).close();
  const tokens = new StaticTokenStore(config.stateDir);
  let credential, reader, other;
  try {
    credential = tokens.create({ name: "installed fixture", allowedTools: fixtureTools });
    reader = tokens.create({ name: "installed reader", allowedTools: ["read"] });
    other = tokens.create({ name: "another terminal client", allowedTools: [...commandTools, "document_tool"] });
  }
  finally { tokens.close(); }
  return { env, workspace, marker, port, admin, config, credential, reader, other };
}

function request(port, path, payload, credential, timeout = 1000, signal = AbortSignal.timeout(timeout)) {
  const body = payload && Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: body ? "POST" : "GET",
      signal,
      headers: { accept: "application/json, text/event-stream", ...(credential && { authorization: "Bearer " + credential }),
        ...(body && { "content-type": "application/json", "content-length": body.length }) } }, response => {
      let text = "";
      response.setEncoding("utf8").on("data", chunk => { text += chunk; });
      response.on("error", reject).on("end", () => resolve({ code: response.statusCode, text }));
    });
    req.on("error", reject).end(body);
  });
}

async function launch(directory, state, native, override = true) {
  const env = { ...state.env };
  if (native && !override) delete env.ALINK_HOME;
  const started = performance.now();
  const child = spawn(native ? nativePath(directory) : nodePath(directory),
    native ? ["serve-installed"] : [nodeEntry(directory), "serve"],
    { env, cwd: directory, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let error = "";
  child.stdout.resume();
  child.stderr.setEncoding("utf8").on("data", chunk => { error += chunk; });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, error }));
  // An invalid executable reports an error event before producing an exit code.
  void done.catch(() => undefined);
  running.push({ child, done });
  const ready = (async () => {
    for (let i = 0; i < 240; i++) {
      if ((await request(state.port, "/healthz").catch(() => undefined))?.code === 200) return true;
      await delay(profiling ? 10 : 25);
    }
    return false;
  })();
  const outcome = await Promise.race([ready, done]);
  if (outcome !== true) throw Error("Installed Alink host did not start: " + (outcome.error || error));
  const readyMs = performance.now() - started;
  if (native && !profiling) {
    const initialized = await rpc(state, "initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Alink install fixture", version: "1" },
    });
    assert.equal(initialized.serverInfo.version, version);
  }
  return { child, done, readyMs };
}

async function stop(state, process) {
  assert.equal((await request(state.admin, "/api/shutdown", {}, state.config.oauth.ownerToken, 10_000)).code, 200);
  const result = await process.done;
  assert.equal(result.code, 0, result.error);
}

function callTool(state, name, args, credential = state.credential.token, signal) {
  return request(state.port, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    credential, 20_000, signal);
}

function resultOf(response) {
  assert.equal(response.code, 200, response.text);
  const event = response.text.split(/\r?\n/).find(line => line.startsWith("data: "));
  const result = JSON.parse(event ? event.slice(6) : response.text).result;
  assert.ok(result, response.text);
  return result;
}

async function tool(state, name, args) {
  const result = resultOf(await callTool(state, name, args));
  assert.ok(!result.isError, JSON.stringify(result));
  return result.content[0].text;
}

async function rpc(state, method, params) {
  return resultOf(await request(state.port, "/mcp", { jsonrpc: "2.0", id: 1, method, params }, state.credential.token, 20_000));
}

function writeArgs(state, path, content, request_key) {
  return { cwd: state.workspace, path, content, request_key };
}

async function rejectedMutation(state, name, args, expected) {
  const result = resultOf(await callTool(state, name, args));
  assert.equal(result.isError, true, JSON.stringify(result));
  if (expected) assert.match(result.content[0].text, expected);
}

async function checkMutations(state, label) {
  const write = writeArgs(state, `${label}/draft.txt`, "first ✓\r\n", `${label}-write`);
  const file = join(state.workspace, write.path);
  const start = performance.now();
  assert.match(await tool(state, "write", write), /^Wrote 11 bytes/);
  const firstWriteMs = performance.now() - start;
  assert.equal(await readFile(file, "utf8"), write.content);
  for (const content of [write.content, "must not be written"]) {
    await rejectedMutation(state, "write", { ...write, content }, /RECORDED_OPERATION/);
  }
  assert.equal(await readFile(file, "utf8"), write.content);
  const patch = { cwd: state.workspace, request_key: `${label}-patch`, patch: [
    "*** Begin Patch", `*** Update File: ${write.path}`, `*** Move to: ${label}/moved.txt`,
    "@@", "-first ✓", "+after ✓", "*** End Patch",
  ].join("\n") };
  const reply = JSON.parse(await tool(state, "apply_patch", patch));
  assert.equal(reply.files[0].operation, "move");
  assert.equal(await exists(file), false);
  assert.equal(await readFile(join(state.workspace, label, "moved.txt"), "utf8"), "after ✓\r\n");
  await rejectedMutation(state, "apply_patch", patch, /RECORDED_OPERATION/);
  const replace = `*** Begin Patch\n*** Add File: ${label}/final.txt\n+final\n*** Delete File: ${label}/moved.txt\n*** End Patch`;
  const replaced = JSON.parse(await tool(state, "apply_patch", { ...patch, patch: replace, request_key: `${label}-replace` }));
  assert.deepEqual(replaced.files.map(file => file.operation), ["add", "delete"]);
  assert.equal(await readFile(join(state.workspace, label, "final.txt"), "utf8"), "final\n");
  assert.equal(await exists(join(state.workspace, label, "moved.txt")), false);
  const failedPatch = { cwd: state.workspace, request_key: `${label}-patch-rejected`, patch: [
    "*** Begin Patch", `*** Add File: ${label}/no-partial.txt`, "+must not appear",
    "*** Delete File: blocked/file.txt", "*** End Patch",
  ].join("\n") };
  await rejectedMutation(state, "apply_patch", failedPatch, /policy denies delete/);
  assert.equal(await exists(join(state.workspace, label, "no-partial.txt")), false);
  for (const path of ["../outside.txt", "blocked/file.txt"]) {
    await rejectedMutation(state, "write", { ...write, path, request_key: `${label}-denied-${path.length}` });
  }
  assert.equal(await exists(join(state.workspace, "blocked/file.txt")), false);
  assert.equal(await exists(join(dirname(state.workspace), "outside.txt")), false);
  assert.equal((await callTool(state, "write", write, state.reader.token)).code, 403);
  assert.equal((await callTool(state, "apply_patch", { ...patch, workspaceId: "old", workspace_id: "other" })).code, 400);
  assert.equal((await callTool(state, "write", { ...write, content: "x".repeat(100 * 1024) })).code, 413);
  const held = new ExecutionCoordinator(state.config.stateDir);
  try {
    const claim = held.acquire({ workspaceRoot: state.workspace, kind: "read", access: "read" });
    try {
      await rejectedMutation(state, "write", { ...write, request_key: `${label}-busy` }, /occupied/);
    } finally { claim.release(); }
    const queued = held.enqueue({ workspaceRoot: state.workspace, kind: "command", access: "write" }, 5000);
    try {
      await rejectedMutation(state, "apply_patch", { ...patch, request_key: `${label}-queued` }, /occupied/);
    } finally { queued.cancel(); }
  } finally { held.close(); }
  return firstWriteMs;
}

async function waitFor(check, description) {
  for (let i = 0; i < 200; i++) {
    const found = await check();
    if (found) return found;
    await delay(25);
  }
  throw new Error(description);
}

const oauthPath = "/.well-known/oauth-protected-resource/mcp";
const redirectURI = "http://127.0.0.1:32199/callback";
// Public S256 test vector from RFC 7636 Appendix B.
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const baseURL = state => "http://127.0.0.1:" + state.port;
const oauthRequest = (state, path, options) => fetch(baseURL(state) + path,
  { redirect: "manual", signal: AbortSignal.timeout(10000), ...options });
const form = (state, path, fields) => oauthRequest(state, path, { method: "POST", body: new URLSearchParams(fields) });

async function issueOAuth(state, { scope = "alink", delayed = false } = {}) {
  const base = baseURL(state), resource = base + "/mcp";
  const metadataResponse = await oauthRequest(state, oauthPath);
  assert.equal(metadataResponse.status, 200);
  const metadata = await metadataResponse.json();
  assert.equal(metadata.resource, resource);
  const discoveryPath = "/.well-known/oauth-authorization-server";
  const discovery = await (await oauthRequest(state, discoveryPath)).json();
  assert.equal(discovery.issuer, base + "/");
  assert.deepEqual(discovery.code_challenge_methods_supported, ["S256"]);
  assert.equal(discovery.token_endpoint, base + "/token");
  const registration = await oauthRequest(state, "/register", {
    method: "POST", headers: { "content-type": "application/json", origin: "https://fixture.invalid" },
    body: JSON.stringify({ redirect_uris: [redirectURI], client_name: "Alink isolated OAuth",
      token_endpoint_auth_method: "none" }),
  });
  assert.equal(registration.status, 201);
  assert.equal(registration.headers.get("access-control-allow-origin"), "*");
  const client = await registration.json();
  const fields = { resource, scope, state: "isolated-oauth", redirect_uri: redirectURI,
    response_type: "code", client_id: client.client_id, code_challenge: challenge, code_challenge_method: "S256" };
  const page = await oauthRequest(state, "/authorize?" + new URLSearchParams(fields));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /owner_token/);
  const rejected = await form(state, "/authorize", { ...fields, owner_token: "invalid fixture owner password" });
  assert.equal(rejected.status, 401);
  const approved = await form(state, "/authorize", { ...fields, owner_token: state.config.oauth.ownerToken });
  assert.equal(approved.status, 302);
  const callback = new URL(approved.headers.get("location"));
  assert.equal(callback.searchParams.get("state"), fields.state);
  const code = callback.searchParams.get("code");
  assert.ok(code);
  if (delayed) await delay(5700);
  const exchange = { grant_type: "authorization_code", code, client_id: client.client_id,
    redirect_uri: redirectURI, resource };
  const badVerifier = await form(state, "/token", { ...exchange, code_verifier: "x".repeat(43) });
  assert.equal(badVerifier.status, 400);
  const token = await form(state, "/token", { ...exchange, code_verifier: verifier });
  assert.equal(token.status, 200);
  const usedCode = await form(state, "/token", { ...exchange, code_verifier: verifier });
  assert.equal(usedCode.status, 400);
  const tokens = await token.json();
  assert.equal(typeof tokens.access_token, "string");
  assert.equal(typeof tokens.refresh_token, "string");
  return { client: client.client_id, access: tokens.access_token, refresh: tokens.refresh_token };
}

async function verifyOAuthCalls(state, nodeOAuth, nodeReceipt) {
  const read = token => callTool(state, "read", { path: join(state.workspace, "sample.txt") }, token);
  assert.match(resultOf(await read(nodeOAuth.access)).content[0].text, /existing Alink data/);
  const lookup = { cwd: state.workspace, action: "result", operation_id: nodeReceipt };
  const owned = resultOf(await callTool(state, "document_tool", lookup, nodeOAuth.access));
  assert.equal(owned.structuredContent.operation_id, nodeReceipt);
  assert.equal(owned.structuredContent.durable, true);
  const challengeResponse = await oauthRequest(state, "/mcp", {
    method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(challengeResponse.status, 401);
  assert.match(challengeResponse.headers.get("www-authenticate"), /oauth-protected-resource\/mcp/);
  assert.equal((await oauthRequest(state, "/alink-internal/verify", { method: "POST" })).status, 404);
  const oauth = await issueOAuth(state, { delayed: true });
  assert.match(resultOf(await read(oauth.access)).content[0].text, /existing Alink data/);
  assert.equal(resultOf(await callTool(state, "document_tool", lookup, oauth.access)).isError, true);
  const limited = await issueOAuth(state, { scope: "fixture-extra" });
  assert.equal((await read(limited.access)).code, 403);
  const refresh = { grant_type: "refresh_token", resource: baseURL(state) + "/mcp",
    client_id: nodeOAuth.client, refresh_token: nodeOAuth.refresh };
  assert.equal((await form(state, "/token", { ...refresh, resource: baseURL(state) + "/wrong" })).status, 400);
  const rotated = await form(state, "/token", refresh);
  assert.equal(rotated.status, 200);
  const access = (await rotated.json()).access_token;
  assert.equal(resultOf(await callTool(state, "document_tool", lookup, access)).structuredContent.operation_id, nodeReceipt);
  assert.equal((await form(state, "/token", refresh)).status, 400);
  const revoked = await form(state, "/revoke", { client_id: nodeOAuth.client, token: nodeOAuth.access });
  assert.equal(revoked.status, 200);
  assert.equal((await read(nodeOAuth.access)).code, 401);
  await tool(state, "read", { path: join(state.workspace, "sample.txt") });
  return oauth;
}

async function workbookBytes() {
  const { Workbook } = fromPackage("exceljs");
  const workbook = new Workbook();
  workbook.addWorksheet("Sheet1").getCell("A1").value = "before ✓";
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

async function documentCall(state, args, signal) {
  const result = resultOf(await callTool(state, "document_tool", { cwd: state.workspace, ...args }, state.credential.token, signal));
  assert.ok(result.structuredContent?.operation_id, JSON.stringify(result));
  return { ...result.structuredContent, body: JSON.parse(result.content[0].text), isError: result.isError === true };
}

async function documentResult(state, id, cwd = state.workspace) {
  return documentCall(state, { action: "result", operation_id: id, cwd, wait_ms: 1000 });
}

async function checkDocuments(state, label) {
  const listing = await rpc(state, "tools/list", {});
  const definition = listing.tools.find(tool => tool.name === "document_tool");
  assert.ok(definition?.inputSchema.properties.edits && definition.outputSchema.properties.durable);
  const path = label + "-workbook.xlsx";
  const original = await workbookBytes();
  const input = { action: "cell_set", path, cell: "A1", value: "保存 ✓", expected: "before ✓", request_key: label + "-cell" };
  await writeFile(join(state.workspace, path), original);
  const started = performance.now();
  const write = await documentCall(state, input);
  const written = await documentResult(state, write.operation_id);
  const firstWriteMs = performance.now() - started;
  assert.equal(written.isError, false);
  assert.equal(written.durable, true);
  assert.deepEqual(await readFile(written.body.backup), original);
  const replay = await documentCall(state, { ...input, compact: true });
  assert.equal(replay.operation_id, write.operation_id);
  assert.equal(replay.result, undefined);
  assert.equal(replay.body.backup, written.body.backup);
  await rejectedMutation(state, "document_tool", { cwd: state.workspace, ...input, value: "different" }, /conflicts/);
  const query = { cwd: state.workspace, action: "result", operation_id: write.operation_id };
  assert.equal(resultOf(await callTool(state, "document_tool", query, state.other.token)).isError, true);
  assert.equal((await callTool(state, "document_tool", query, state.reader.token)).code, 403);
  await writeFile(join(state.workspace, "blocked", path), original);
  await rejectedMutation(state, "document_tool", { cwd: state.workspace, ...input, path: "blocked/" + path }, /denies|permission/i);
  const inspect = await documentCall(state, { action: "inspect", path, range: "A1" });
  assert.match(JSON.stringify((await documentResult(state, inspect.operation_id)).body), /保存 ✓/);
  const matches = await documentCall(state, { action: "search", path, find: "保存 ✓" });
  assert.match(JSON.stringify((await documentResult(state, matches.operation_id)).body), /保存 ✓/);
  assert.equal((await callTool(state, "document_tool", { cwd: state.workspace, action: "cells_set", path,
    edits: Array.from({ length: 4 }, (_, index) => ({ cell: "A" + (index + 1), value: "x".repeat(30000) })) })).code, 413);

  const PizZip = fromPackage("pizzip");
  const zip = new PizZip();
  zip.file("word/document.xml", "<w:document><w:t>before🙂</w:t></w:document>");
  await writeFile(join(state.workspace, label + ".docx"), zip.generate({ type: "nodebuffer" }));
  const docx = await documentCall(state, { action: "text_replace", path: label + ".docx",
    find: "before🙂", replacement: "之后", request_key: label + "-docx" });
  assert.equal((await documentResult(state, docx.operation_id)).isError, false);
  assert.match(new PizZip(await readFile(join(state.workspace, label + ".docx"))).file("word/document.xml").asText(), /之后/);
  const { PDFDocument } = fromPackage("pdf-lib");
  const pdf = await PDFDocument.create();
  pdf.addPage();
  await writeFile(join(state.workspace, label + ".pdf"), await pdf.save());
  const append = await documentCall(state, { action: "pdf_append_blank", path: label + ".pdf", request_key: label + "-pdf" });
  assert.equal((await documentResult(state, append.operation_id)).isError, false);
  assert.equal((await PDFDocument.load(await readFile(join(state.workspace, label + ".pdf")))).getPageCount(), 2);
  return { firstWriteMs, operation: write.operation_id, backup: written.body.backup };
}

async function checkDocumentRecovery(installed) {
  const state = await configure(join(root, "document-fault-data"));
  const source = join(appDirectory(installed), "dist", "native-document-executor.js");
  const original = await readFile(source, "utf8");
  let withBarriers = original;
  for (const stage of ["working", "finalizing"]) {
    const boundary = `await job.onStage?.("${stage}");`;
    assert.ok(withBarriers.includes(boundary));
    withBarriers = withBarriers.replace(boundary, `${boundary}
      if (job.input.value === "fixture-${stage}" ||
          ("${stage}" === "working" && job.input.find === "fixture-hold-read")) {
        const fs = await import("node:fs/promises");
        await fs.writeFile(job.path + ".held", "");
        while (!await fs.access(job.path + ".release").then(() => true, () => false)) {
          job.controller.signal.throwIfAborted();
          await new Promise(done => setTimeout(done, 25));
        }
      }`);
  }
  await writeFile(source, withBarriers);
  const originalWorkbook = await workbookBytes();
  const folder = async label => {
    const cwd = join(state.workspace, label);
    await mkdir(join(cwd, ".git"), { recursive: true });
    const path = join(cwd, "sample.xlsx");
    await writeFile(path, originalWorkbook);
    await writeFile(join(cwd, "claim.txt"), "same workspace");
    return { cwd, path, marker: path + ".held", release: path + ".release" };
  };
  const inputs = (fixture, key, stage, wait_ms = 0) => ({ cwd: fixture.cwd, action: "cell_set",
    path: "sample.xlsx", cell: "A1", value: "fixture-" + stage, request_key: key, wait_ms });
  const readSameWorkspace = fixture => callTool(state, "read", { path: join(fixture.cwd, "claim.txt") }).then(resultOf);
  const lock = join(state.config.stateDir, "native-document-jobs.json.lock");
  const db = new Database(join(state.config.stateDir, "devspace.sqlite"), { readonly: true });
  const claim = db.prepare(`select c.id, c.access_mode from alink_native_document_claims d
    join execution_claims c on c.id=d.claim_id where d.operation_id=?`);
  const start = async (fixture, input) => {
    const receipt = await documentCall(state, input);
    await waitFor(() => exists(fixture.marker), "Document fixture did not reach its stage");
    assert.ok(claim.get(receipt.operation_id));
    return receipt.operation_id;
  };
  try {
    let host = await launch(installed, state, true);
    const reader = await folder("cancel-read");
    const readerId = await start(reader, { cwd: reader.cwd, action: "search", path: "sample.xlsx",
      find: "fixture-hold-read", wait_ms: 0 });
    assert.equal(claim.get(readerId).access_mode, "read");
    assert.equal((await readSameWorkspace(reader)).isError, undefined);
    await rejectedMutation(state, "write", { cwd: reader.cwd, path: "claim.txt", content: "blocked", request_key: "reader-blocks-write" }, /occupied/i);
    const cancelled = await documentCall(state, { cwd: reader.cwd, action: "cancel", operation_id: readerId, wait_ms: 1000 });
    assert.equal(cancelled.body.status, "cancelled", JSON.stringify(cancelled));
    await waitFor(() => !claim.get(readerId), "Cancelled document read left a claim");

    const lost = await folder("disconnect");
    const input = inputs(lost, "lost-document", "working", 1000);
    const controller = new AbortController();
    const pending = documentCall(state, input, controller.signal);
    void pending.catch(() => undefined);
    await waitFor(() => exists(lost.marker), "Disconnected document did not reach its stage");
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    const replay = await documentCall(state, { ...input, wait_ms: 0 });
    assert.equal(claim.get(replay.operation_id).access_mode, "write");
    await delay(5700);
    assert.equal((await readSameWorkspace(lost)).isError, true);
    assert.equal((await request(state.admin, "/api/shutdown", {}, state.config.oauth.ownerToken)).code, 409);
    await writeFile(lost.release, "");
    const completed = await documentResult(state, replay.operation_id, lost.cwd);
    assert.equal(completed.isError, false);
    assert.equal(completed.durable, true);
    assert.deepEqual(await readFile(completed.body.backup), originalWorkbook);
    await waitFor(() => !claim.get(replay.operation_id), "Completed disconnected edit left a claim");
    assert.equal((await readSameWorkspace(lost)).isError, undefined);

    const orphan = await folder("go-host-exit");
    const orphanInput = inputs(orphan, "go-host-exit-edit", "working");
    const orphanId = await start(orphan, orphanInput);
    assert.ok(host.child.kill("SIGKILL"));
    await host.done;
    await waitFor(async () => !claim.get(orphanId) && !await exists(lock), "Orphan document Worker did not settle on host exit");
    host = await launch(installed, state, true);
    const afterExit = await documentResult(state, orphanId, orphan.cwd);
    assert.equal(afterExit.body.status, "cancelled");
    assert.equal(afterExit.durable, true);
    assert.equal((await documentCall(state, orphanInput)).operation_id, orphanId);
    assert.deepEqual(await readFile(orphan.path), originalWorkbook);

    const early = await folder("interrupted"), finalizing = await folder("uncertain");
    const earlyInput = inputs(early, "interrupted-edit", "working");
    const finalInput = inputs(finalizing, "uncertain-edit", "finalizing");
    const earlyId = await start(early, earlyInput), finalId = await start(finalizing, finalInput);
    const owner = JSON.parse(await readFile(lock, "utf8")).pid;
    assert.ok(Number.isSafeInteger(owner) && owner > 0 && owner !== host.child.pid);
    assert.ok(host.child.kill("SIGKILL"));
    process.kill(owner, "SIGKILL");
    await host.done;

    host = await launch(installed, state, true);
    assert.equal((await readSameWorkspace(early)).isError, undefined);
    assert.equal((await readSameWorkspace(finalizing)).isError, true);
    const checkInterrupted = async () => {
      for (const { fixture, operationId, input, status } of [
        { fixture: early, operationId: earlyId, input: earlyInput, status: "interrupted" },
        { fixture: finalizing, operationId: finalId, input: finalInput, status: "outcome_unknown" },
      ]) {
        const receipt = await documentResult(state, operationId, fixture.cwd);
        assert.equal(receipt.body.status, status);
        assert.equal(receipt.durable, true);
        assert.equal(receipt.isError, true);
        const repeat = await documentCall(state, input);
        assert.equal(repeat.operation_id, operationId);
        assert.equal(repeat.body.status, status);
        assert.deepEqual(await readFile(fixture.path), originalWorkbook);
        assert.equal((await readdir(fixture.cwd)).some(file => file.endsWith(".bak")), false);
      }
      assert.equal(claim.get(earlyId), undefined);
      assert.equal(claim.get(finalId).access_mode, "write");
    };
    await checkInterrupted();
    await delay(5300);
    await waitFor(async () => !await exists(lock), "Idle document Worker did not release its journal lease");
    assert.ok(host.child.kill("SIGKILL"));
    await host.done;
    await writeFile(source, original);
    const fallback = await launch(installed, state, false);
    await checkInterrupted();
    assert.ok(fallback.child.kill("SIGKILL"));
    await fallback.done;
  } finally {
    db.close();
    await writeFile(source, original);
  }
  return { read_claim_and_cancel: true, client_disconnect_settled: true, live_write_claim_retained: true,
    worker_settled_after_go_exit: true,
    startup_recovered_known_claim: true, uncertain_write_retained: true, old_keys_not_replayed: true,
    idle_released_journal: true, node_fallback_read_receipts: true };
}

function commandArgs(state, key, cmd, yieldTimeMs = 5000, cwd = state.workspace) {
  return { cwd, request_key: key, cmd, yield_time_ms: yieldTimeMs };
}

async function commandResult(state, name, args) {
  return JSON.parse(await tool(state, name, args));
}

async function commandStatus(state, args) {
  return commandResult(state, "terminal_sessions", { cwd: args.cwd, action: "status", request_key: args.request_key });
}

async function checkCommands(state, label) {
  const list = await rpc(state, "tools/list", {});
  for (const name of commandTools) assert.ok(list.tools.some(tool => tool.name === name));
  const args = commandArgs(state, label + "-short-command", "echo alink-command");
  const start = performance.now();
  const short = await commandResult(state, "exec_command", args);
  const firstCommandMs = performance.now() - start;
  const processes = await commandResult(state, "system_processes", { filter: "node", limit: 4 });
  assert.ok(processes.length > 0 && processes.every(item => Number.isSafeInteger(item.pid) &&
    Object.keys(item).length === 2 && item.name.toLowerCase().includes("node")));
  assert.equal(short.exit_code, 0, JSON.stringify(short));
  assert.match(short.output, /alink-command/);
  assert.ok(short.execution_id);
  assert.equal((await commandStatus(state, args)).status, "completed");
  await rejectedMutation(state, "exec_command", args, /already recorded|IDEMPOTENCY_CONFLICT/);
  assert.equal((await callTool(state, "exec_command", args, state.reader.token)).code, 403);
  await rejectedMutation(state, "exec_command", { ...args, cwd: join(state.workspace, "blocked") }, /denies shell access/i);

  const script = join(state.workspace, "interactive.cjs");
  await writeFile(script, `process.stdin.setEncoding("utf8");
    process.stdin.once("data", data => process.stdout.write(data, () => process.exit(0)));`);
  const interactive = await commandResult(state, "exec_command",
    commandArgs(state, label + "-interactive", `"${process.execPath}" "${script}"`, 100));
  assert.equal(interactive.running, true);
  const poll = { cwd: args.cwd, session_id: interactive.session_id, execution_id: interactive.execution_id, yield_time_ms: 1000 };
  assert.equal(resultOf(await callTool(state, "write_stdin", poll, state.other.token)).isError, true);
  await rejectedMutation(state, "write_stdin", { ...poll, execution_id: "ex_wrong", chars: "denied" }, /identity/i);
  if (label === "go") await delay(5700);
  const listed = await commandResult(state, "terminal_sessions", { cwd: args.cwd, action: "list" });
  assert.ok(listed.sessions.some(s => s.sessionId === interactive.session_id && s.running));
  assert.equal((await request(state.admin, "/api/shutdown", {}, state.config.oauth.ownerToken)).code, 409);
  const input = "终端 ✓\n";
  const reply = await commandResult(state, "write_stdin", { ...poll, chars: input, yield_time_ms: 5000 });
  assert.equal(reply.exit_code, 0, JSON.stringify(reply));
  assert.equal(reply.output, input);
  if (label === "go") await delay(5700);
  const replay = await commandResult(state, "write_stdin", poll);
  assert.equal(replay.terminal_replay, true);
  assert.equal(replay.output, input);
  return firstCommandMs;
}

async function checkAdmin(installed) {
  const state = await configure(join(root, "admin-data"));
  await mkdir(join(state.workspace, ".git"));
  const active = await launch(installed, state, true);
  const base = "http://127.0.0.1:" + state.admin;
  const api = (path, method = "GET", body, headers) => fetch(base + path, {
    method, signal: AbortSignal.timeout(15000), body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: "Bearer " + state.config.oauth.ownerToken, "content-type": "application/json",
      origin: base, ...headers },
  });
  const settings = async () => {
    const response = await api("/api/settings");
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const page = await fetch(base + "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await page.text(), /Alink/);
  assert.equal((await fetch(base + "/api/settings")).status, 401);
  assert.equal((await api("/api/settings", "GET", undefined, { origin: "https://fixture.invalid" })).status, 403);
  assert.equal((await request(state.port, "/api/settings", undefined, state.config.oauth.ownerToken)).code, 404);
  const before = await settings();
  assert.equal(before.restartRequired, false);
  assert.equal(before.service.state, "running");
  assert.equal(before.service.controllable, true);
  assert.equal(before.system.adminListener.port, state.admin);
  assert.equal(before.system.mcpListener.port, state.port);
  assert.equal(before.system.version, version);
  assert.ok(before.active.allowedTools.includes("system_processes"));
  assert.ok(before.active.allowedTools.includes("write"));
  const issued = await api("/api/tokens", "POST", { name: "isolated admin reader", allowedTools: ["read"] });
  assert.equal(issued.status, 201);
  const { token, id } = await issued.json();
  const readAs = credential => callTool(state, "read", { path: join(state.workspace, "sample.txt") }, credential);
  assert.equal((await readAs(token)).code, 200);
  assert.equal((await callTool(state, "system_processes", {}, token)).code, 403);
  assert.equal((await api("/api/tokens/" + id, "DELETE")).status, 200);
  assert.equal((await readAs(token)).code, 401);
  assert.equal(JSON.stringify(await settings()).includes(token), false);

  const input = { revision: before.revision, roots: before.roots,
    rootRules: before.rootRules.filter(rule => before.roots.includes(rule.path)),
    allowedTools: before.allowedTools.filter(name => name !== "write"), agentsEnabled: before.agentsEnabled,
    providers: before.providers.map(({ envKeys, ...provider }) => provider),
    staticTokensEnabled: before.staticTokensEnabled, publicBaseUrl: before.publicBaseUrl ?? null,
    maxConcurrentAgents: before.maxConcurrentAgents };
  const script = join(state.workspace, "admin-busy.cjs");
  await writeFile(script, `process.stdin.once("data", () => process.exit(0));
    setTimeout(() => process.exit(2), 15000).unref();`);
  const command = await commandResult(state, "exec_command",
    commandArgs(state, "admin-active", `"${process.execPath}" "${script}"`, 100));
  assert.equal(command.running, true);
  const locks = await (await api("/api/runtime")).json();
  assert.ok(locks.available && locks.claims > 0);
  assert.equal((await api("/api/settings", "PUT", input)).status, 409);
  for (const action of ["stop", "restart"]) {
    assert.equal((await api("/api/service", "POST", { action })).status, 409);
  }
  const finished = await commandResult(state, "write_stdin", { cwd: state.workspace,
    session_id: command.session_id, execution_id: command.execution_id, chars: "continue\n", yield_time_ms: 5000 });
  assert.equal(finished.exit_code, 0);
  assert.equal((await api("/api/settings", "PUT", { ...input, roots: ["relative"] })).status, 400);
  const saved = await api("/api/settings", "PUT", input);
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await api("/api/settings", "PUT", input)).status, 409);
  const pending = await settings();
  assert.equal(pending.restartRequired, true);
  assert.equal(pending.allowedTools.includes("write"), false);
  assert.ok(pending.active.allowedTools.includes("write"));
  // This is the first mutation call in this host. Its new Node process must
  // use the active (pre-save) snapshot that Go supplies.
  assert.match(await tool(state, "write", writeArgs(state, "before-restart.txt", "pending settings", "before-restart")), /^Wrote/);
  const restarted = await api("/api/service", "POST", { action: "restart" });
  assert.equal(restarted.status, 200, await restarted.clone().text());
  assert.equal((await settings()).restartRequired, false);
  assert.equal((await settings()).active.allowedTools.includes("write"), false);
  assert.equal((await callTool(state, "write", writeArgs(state, "after.txt", "denied", "after-restart"))).code, 403);
  assert.equal((await readAs(state.credential.token)).code, 200);
  const stopped = await api("/api/service", "POST", { action: "stop" });
  assert.equal(stopped.status, 200);
  const stoppedState = await settings();
  assert.equal(stoppedState.service.state, "stopped");
  assert.equal(stoppedState.system.mcpListener, null);
  await assert.rejects(request(state.port, "/healthz"));
  const started = await api("/api/service", "POST", { action: "start" });
  assert.equal(started.status, 200, await started.clone().text());
  assert.equal((await settings()).service.state, "running");
  assert.equal((await readAs(state.credential.token)).code, 200);
  await stop(state, active);
  return { page_and_listener_isolation: true, owner_and_origin: true, owner_token_management: true,
    active_tasks_protected: true, runtime_claims_reported: true, settings_revision_conflict: true,
    old_snapshot_used_by_cold_worker: true, safe_restart_applied: true, stop_and_start_keep_admin: true };
}

async function checkCommandRecovery(installed) {
  const state = await configure(join(root, "command-data"));
  const script = join(state.workspace, "command-effect.cjs");
  await writeFile(script, `
    const fs = require("node:fs");
    const [name, gate] = process.argv.slice(2);
    fs.writeFileSync(name + ".pid", String(process.pid));
    fs.appendFileSync(name + ".started", "ONCE");
    const interval = setInterval(() => {
      if (fs.existsSync(gate)) {
        fs.writeFileSync(name + ".finished", "DONE");
        clearInterval(interval);
      }
    }, 25);
    setTimeout(() => process.exit(2), 30_000).unref();
  `);
  const db = new Database(join(state.config.stateDir, "devspace.sqlite"), { readonly: true });
  const claimRow = db.prepare("select id, owner_pid from execution_claims where kind='command' and checkout_root=?");
  const claim = cwd => claimRow.get(canonicalExecutionRoot(cwd));
  const start = async (key, yieldTimeMs = 100, signal) => {
    const cwd = join(state.workspace, key);
    await mkdir(join(cwd, ".git"), { recursive: true });
    const gate = join(cwd, "release");
    const args = commandArgs(state, key, `"${process.execPath}" "${script}" ${key} "${gate}"`, yieldTimeMs, cwd);
    const pending = callTool(state, "exec_command", args, state.credential.token, signal);
    void pending.catch(() => undefined);
    const marker = join(cwd, key + ".started");
    const owner = await waitFor(async () => await exists(marker) && claim(cwd), key + " command did not start");
    const childPID = Number(await readFile(join(cwd, key + ".pid"), "utf8"));
    assert.ok(Number.isSafeInteger(childPID) && childPID > 0);
    return { args, owner, pending, marker, gate, childPID, finished: join(cwd, key + ".finished") };
  };
  const noReplay = async ({ args, marker }) => {
    await rejectedMutation(state, "exec_command", args, /already recorded|IDEMPOTENCY_CONFLICT/);
    assert.equal(await readFile(marker, "utf8"), "ONCE");
  };
  const verifyInterrupted = async ({ args, owner, childPID }) => {
    if (windows) {
      await waitFor(async () => {
        const snapshot = await commandStatus(state, args);
        return snapshot.status === "failed" && snapshot.execution?.resource_state === "released" && !claim(args.cwd);
      }, "Windows Job proof did not settle " + args.request_key);
      assert.throws(() => process.kill(childPID, 0), { code: "ESRCH" });
      const next = await commandResult(state, "exec_command",
        commandArgs(state, args.request_key + "-fresh", "echo RECOVERED", 5000, args.cwd));
      assert.equal(next.exit_code, 0, JSON.stringify(next));
    } else {
      const result = await commandResult(state, "recover_tasks", { cwd: args.cwd, action: "recover", claim_id: owner.id });
      assert.equal(result.items[0].status, "quarantined", JSON.stringify(result));
      assert.equal(claim(args.cwd)?.id, owner.id);
    }
  };
  let host;
  try {
    host = await launch(installed, state, true);
    const disconnected = new AbortController();
    const lost = await start("lost-command", 5000, disconnected.signal);
    disconnected.abort();
    await assert.rejects(lost.pending, { name: "AbortError" });
    await writeFile(lost.gate, "");
    await waitFor(async () => (await commandStatus(state, lost.args)).status === "completed" && !claim(lost.args.cwd),
      "Disconnected command did not settle");
    assert.equal(await readFile(lost.finished, "utf8"), "DONE");
    await noReplay(lost);

    const cancelled = await start("cancel-command");
    const terminal = JSON.parse(resultOf(await cancelled.pending).content[0].text);
    assert.equal(terminal.running, true);
    const termination = await commandResult(state, "terminal_sessions", { cwd: cancelled.args.cwd, action: "terminate",
      session_id: terminal.session_id, execution_id: terminal.execution_id });
    assert.equal(termination.status, "termination_requested");
    await waitFor(async () => {
      const { sessions } = await commandResult(state, "terminal_sessions", { cwd: cancelled.args.cwd, action: "list" });
      return sessions.some(session => session.sessionId === terminal.session_id && !session.running);
    }, "Cancellation did not close the terminal");
    await verifyInterrupted(cancelled);
    await noReplay(cancelled);

    const failedWorker = await start("crash-command-worker");
    assert.ok(JSON.parse(resultOf(await failedWorker.pending).content[0].text).running);
    process.kill(failedWorker.owner.owner_pid, "SIGKILL");
    await waitFor(async () => {
      const result = resultOf(await callTool(state, "terminal_sessions", {
        cwd: failedWorker.args.cwd, action: "status", request_key: failedWorker.args.request_key,
      }));
      if (!result.isError) return true;
      assert.match(result.content[0].text, /connection closed/);
      return false;
    }, "Command status did not reconnect after the worker exited");
    await verifyInterrupted(failedWorker);
    await noReplay(failedWorker);
    if (!windows) await writeFile(failedWorker.gate, "");

    const failedHost = await start("crash-command-host");
    assert.ok(JSON.parse(resultOf(await failedHost.pending).content[0].text).running);
    assert.ok(host.child.kill("SIGKILL"));
    await host.done;
    const fallback = await launch(installed, state, false);
    await verifyInterrupted(failedHost);
    await noReplay(failedHost);
    await noReplay(failedWorker);
    const freshCwd = join(state.workspace, "node-fallback");
    await mkdir(join(freshCwd, ".git"), { recursive: true });
    const next = await commandResult(state, "exec_command", commandArgs(state, "node-fallback-command", "echo NODE-FALLBACK", 5000, freshCwd));
    assert.equal(next.exit_code, 0);
    assert.match(next.output, /NODE-FALLBACK/);
    if (windows) {
      for (const interrupted of [cancelled, failedWorker, failedHost]) assert.equal(await exists(interrupted.finished), false);
      await stop(state, fallback);
    } else {
      await waitFor(() => exists(failedWorker.finished), "macOS orphan fixture did not finish");
      assert.ok(fallback.child.kill("SIGKILL"));
      await fallback.done;
    }
  } finally { db.close(); }
  return { client_disconnect_settled: true, cancelled: true, worker_failure: true, host_failure: true,
    node_fallback: true, interrupted_claim: windows ? "job_released" : "same_boot_quarantined" };
}

async function checkMutationRecovery(installed) {
  const state = await configure(join(root, "fault-data"));
  state.env.DEVSPACE_AGENTD_IDLE_TIMEOUT_MS = "1600";
  await mkdir(join(state.workspace, ".git"));
  const gate = join(root, "release-write");
  const source = join(appDirectory(installed), "dist", "pi-tools.js");
  const original = await readFile(source, "utf8");
  const boundary = "await writeFile(path, input.content);";
  assert.ok(original.includes(boundary), "Mutation fixture could not find the real write");
  await writeFile(source, original.replace(boundary, `${boundary}
    if (input.content === "fixture-hold") {
      const { access } = await import("node:fs/promises");
      while (!await access(${JSON.stringify(gate)}).then(() => true, () => false)) {
        await new Promise(done => setTimeout(done, 25));
      }
    }`));
  const db = new Database(join(state.config.stateDir, "devspace.sqlite"), { readonly: true });
  const claim = db.prepare("select id, owner_pid from execution_claims where owner_id glob 'alink-node-mutation-v1:*'");
  const operation = db.prepare("select status from console_operations where request_key=?");
  const foreign = new ExecutionCoordinator(state.config.stateDir);
  const sibling = join(root, "unrelated-workspace");
  await mkdir(join(sibling, ".git"), { recursive: true });
  const siblingClaim = foreign.acquire({ workspaceRoot: sibling, kind: "mutation" });
  const agentScope = await liteScope(state.config, state.workspace, { authInfo: { clientId: "static:" + state.credential.id } }, "agent");
  const agentStore = new LocalAgentStore(state.config.stateDir);
  let agentId;
  try {
    const created = agentStore.createTaskResult({ workspaceRoot: agentScope.directory, workspaceId: agentScope.workspaceId,
      profileName: "fixture", provider: "pi" });
    assert.ok(created.isOk());
    agentId = created.value.record.id;
    agentStore.update(agentId, { status: "idle", latestResponse: "idle Agent fixture" });
  } finally { agentStore.close(); }
  let host;
  const begin = async (key, signal) => {
    const args = writeArgs(state, key + ".txt", "fixture-hold", key);
    const call = callTool(state, "write", args, state.credential.token, signal);
    let early;
    void call.then(reply => { early = reply.text; }, error => { early = error.message; });
    const owner = await waitFor(async () => {
      if (early !== undefined) throw new Error(`Write returned before the fixture barrier for ${key}: ${early}`);
      return await exists(join(state.workspace, args.path)) && claim.get();
    }, `The real write and its mutation claim did not appear for ${key}`);
    faultWorkers.add(owner.owner_pid);
    return { args, call, owner };
  };
  const stopWorker = ({ owner }) => {
    process.kill(owner.owner_pid, "SIGKILL");
    faultWorkers.delete(owner.owner_pid);
  };
  const noRepeats = async ({ args }) => {
    await rejectedMutation(state, "write", { ...args, content: "must not be replayed" }, /RECORDED_OPERATION/);
    assert.equal(await readFile(join(state.workspace, args.path), "utf8"), "fixture-hold");
  };
  try {
    host = await launch(installed, state, true);
    await tool(state, "agent_task", { action: "observe", cwd: state.workspace, agent_id: agentId });
    const agentPID = Number(await readFile(join(state.config.stateDir, "agentd.pid"), "utf8"));
    assert.ok(Number.isSafeInteger(agentPID) && agentPID > 0);
    const controller = new AbortController();
    const disconnected = await begin("disconnected", controller.signal);
    assert.notEqual(disconnected.owner.owner_pid, agentPID);
    controller.abort();
    await assert.rejects(disconnected.call, { name: "AbortError" });
    assert.equal((await request(state.admin, "/api/shutdown", {}, state.config.oauth.ownerToken)).code, 409);
    assert.equal(claim.get()?.id, disconnected.owner.id);
    await waitFor(async () => !await exists(join(state.config.stateDir, "agentd.lock")),
      "The Agent daemon did not finish its own idle exit");
    assert.equal(claim.get()?.id, disconnected.owner.id);
    await writeFile(gate, "");
    await waitFor(() => operation.get("write:disconnected")?.status === "completed" && !claim.get(),
      "Disconnected write did not settle and release its claim");
    faultWorkers.delete(disconnected.owner.owner_pid);
    await noRepeats(disconnected);
    await rm(gate);

    const killed = await begin("worker-killed");
    stopWorker(killed);
    assert.equal(resultOf(await killed.call).isError, true);
    await waitFor(() => !claim.get(), "Exited worker claim was not recovered");
    assert.equal(operation.get("write:worker-killed")?.status, "running");
    await noRepeats(killed);

    const orphan = await begin("host-killed");
    host.child.kill("SIGKILL");
    await host.done;
    await assert.rejects(orphan.call);
    host = await launch(installed, state, true);
    assert.equal(claim.get()?.id, orphan.owner.id);
    const read = () => callTool(state, "read", { path: join(state.workspace, orphan.args.path) });
    assert.equal(resultOf(await read()).isError, true);
    stopWorker(orphan);
    await waitFor(async () => !resultOf(await read()).isError, "Reads did not recover after the orphan worker exited");
    assert.equal(operation.get("write:host-killed")?.status, "running");
    await noRepeats(orphan);
    assert.equal(db.prepare("select id from execution_claims where id=?").get(siblingClaim.id)?.id, siblingClaim.id);
  } finally {
    siblingClaim.release();
    foreign.close();
    db.close();
  }
  await stop(state, host);
  await writeFile(source, original);
  const fallback = await launch(installed, state, false);
  await noRepeats({ args: writeArgs(state, "host-killed.txt", "ignored", "host-killed") });
  assert.match(await tool(state, "write", writeArgs(state, "resumed.txt", "recovered ✓", "node-resumed")), /^Wrote/);
  await stop(state, fallback);
  return { client_disconnect_settled: true, agent_idle_exit_isolated: true, worker_crash_recovered: true, orphan_live_claim_retained: true,
    orphan_crash_recovered: true, partial_result_not_replayed: true, unrelated_claim_preserved: true, node_fallback_resumed: true };
}

async function interruptActivation(stage, env) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", `
    const { activateAlinkInstallation } = await import(process.argv[1]);
    await activateAlinkInstallation({ ...JSON.parse(process.argv[2]), validate: async () => {
      process.stdout.write("published\\n");
      await new Promise(done => process.stdin.once("end", done).resume());
    } });
  `, maintenance, JSON.stringify(stage)], { env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "", stdout = "";
  const done = once(child, "close");
  void done.catch(() => undefined);
  running.push({ child, done });
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const published = new Promise(resolve => child.stdout.setEncoding("utf8").on("data", text => {
    stdout += text;
    if (stdout.includes("published\n")) resolve(true);
  }));
  assert.equal(await Promise.race([published, done, delay(20_000, false, { ref: false })]), true, stderr);
  assert.ok(child.kill("SIGKILL"));
  await done;
}

async function checkInstallation() {
  const state = await configure(home);
  const { directory, workspaceId } = await liteScope(state.config, state.workspace, { authInfo: { clientId: "static:" + state.credential.id } }, "agent");
  const store = new LocalAgentStore(state.config.stateDir);
  let agentId;
  try {
    const created = store.createTaskResult({ workspaceRoot: directory, workspaceId, profileName: "fixture", provider: "pi" });
    assert.ok(created.isOk());
    agentId = created.value.record.id;
    store.update(agentId, { status: "idle", latestResponse: "previous Node receipt ✓" });
  } finally { store.close(); }
  await application(destination, reference, currentVersion, false);
  const launchIdentity = windows ? { dataDirectory: home, startupShortcut: null } :
    { home, label: "com.alink.isolated-hybrid", node: process.execPath, path: process.env.PATH || "/usr/bin:/bin" };
  await writeFile(join(destination, "alink-install.json"), JSON.stringify({
    product: "Alink", schema: 1, version: currentVersion, destination, ...launchIdentity,
  }));
  const launcher = join(destination, "start-alink.vbs");
  if (windows) {
    await writeFile(launcher, `Set shell = CreateObject("WScript.Shell")\r\nshell.Environment("PROCESS")("ALINK_HOME") = "${home}"\r\nshell.Run """${nodePath(destination)}"" ""${nodeEntry(destination)}"" serve", 0, False\r\n`, "utf16le");
  }
  const options = { destination, stateDir: state.config.stateDir, currentVersion, version };
  const pending = join(options.stateDir, "alink-pending-installation.json");
  const oldConfig = await readFile(join(home, "config.jsonc"));
  const oldAuth = await readFile(join(home, "auth.json"));
  const oldLauncher = windows && await readFile(launcher);
  const checkState = async () => {
    assert.match(await tool(state, "read", { path: join(state.workspace, "sample.txt") }), /existing Alink data/);
    assert.deepEqual(JSON.parse(await tool(state, "search", { cwd: state.workspace, paths: ["sample.txt"], query: "Alink" })), {
      matches: [{ path: "sample.txt", line: 1, text: state.marker }], truncated: false,
    });
    const history = JSON.parse(await tool(state, "agent_task", { action: "observe", cwd: state.workspace, agent_id: agentId }));
    assert.equal(history.response, "previous Node receipt ✓");
  };
  const before = await launch(destination, state, false);
  const firstNodeWriteMs = await checkMutations(state, "node");
  const firstNodeCommandMs = await checkCommands(state, "node");
  const nodeDocument = await checkDocuments(state, "node");
  const nodeOAuth = await issueOAuth(state);
  const nodeOAuthResult = resultOf(await callTool(state, "document_tool", {
    cwd: state.workspace, action: "inspect", path: "node-workbook.xlsx", request_key: "oauth-document",
  }, nodeOAuth.access));
  const nodeReceipt = nodeOAuthResult.structuredContent.operation_id;
  assert.equal(nodeOAuthResult.structuredContent.durable, true);
  await checkState();
  await stop(state, before);

  async function stage(broken = false) {
    const workspace = await mkdtemp(join(dirname(destination), ".alink-update-"));
    const extracted = windows ? join(workspace, "unpacked", "alink-windows-x64") : join(workspace, "unpacked");
    await application(extracted, overlay, version, true);
    if (broken) await writeFile(nativePath(extracted), "invalid isolated host executable");
    const stage = { ...options, workspace };
    await stageAlinkInstallation(stage);
    return stage;
  }
  async function verifyUpdateRuntime(installed, env) {
    const verified = await execute(nodePath(installed), [nodeEntry(installed), "verify-update-runtime"],
      { cwd: installed, env, windowsHide: true, timeout: 30_000 });
    assert.equal(verified.stdout.trim(), version);
  }
  async function probe(installed) {
    const probeHome = await mkdtemp(join(root, "probe-"));
    const disposable = await configure(probeHome);
    await verifyUpdateRuntime(installed, disposable.env);
    const fresh = await launch(installed, disposable, true);
    assert.match(await tool(disposable, "read", { path: join(disposable.workspace, "sample.txt") }), /existing Alink data/);
    const sampler = openHostMemorySampler();
    try {
      const count = async () => (await sampler.sample(fresh.child.pid)).process_count;
      const cold = await count();
      const status = await commandStatus(disposable, commandArgs(disposable, "never-started", "unused"));
      assert.equal(status.status, "not_recorded");
      assert.equal(await count(), cold + 1);
      assert.equal((await oauthRequest(disposable, oauthPath)).status, 200);
      assert.equal(await count(), cold + 2);
      await delay(5700);
      assert.equal(await count(), cold);
    } finally { await sampler.close(); }
    await stop(disposable, fresh);
  }

  const broken = await stage(true);
  await assert.rejects(activateAlinkInstallation({ ...broken,
    validate: installed => verifyUpdateRuntime(installed, envFor(join(root, "broken-probe"))) }),
    error => /native Alink candidate failed its isolated startup check/.test(error.stderr ?? ""));
  assert.equal(await readInstalledAlinkVersion(options), currentVersion);
  assert.equal(await exists(nativePath(destination)), false);
  assert.equal(await exists(pending), false);
  const restored = await launch(destination, state, false);
  await checkState();
  await stop(state, restored);

  const interrupted = await stage();
  await interruptActivation(interrupted, state.env);
  assert.equal(await exists(pending), true);
  await assert.rejects(launch(destination, state, true, false), /Run recover-installation/);
  assert.equal(await recoverAlinkInstallation(options), true);
  assert.equal(await readInstalledAlinkVersion(options), currentVersion);
  assert.equal(await exists(nativePath(destination)), false);
  assert.equal(await exists(pending), false);

  const candidate = await stage();
  const result = await activateAlinkInstallation({ ...candidate, validate: probe });
  assert.equal(result.version, version);
  assert.equal(result.previousVersion, currentVersion);
  assert.equal(result.backupPath, null);
  assert.ok(await exists(nodeEntry(result.previousInstallation)));
  assert.equal(await exists(pending), false);
  const newReceipt = JSON.parse(await readFile(join(destination, "alink-install.json"), "utf8"));
  for (const [key, value] of Object.entries(launchIdentity)) assert.equal(newReceipt[key], value);
  if (windows) assert.deepEqual(await readFile(launcher), oldLauncher);
  const installed = await launch(destination, state, true, false);
  await assert.rejects(recoverAlinkInstallation(options), /Another Alink host or maintenance/);
  const firstGoWriteMs = await checkMutations(state, "go");
  const firstGoCommandMs = await checkCommands(state, "go");
  const goDocument = await checkDocuments(state, "go");
  const previousDocument = await documentResult(state, nodeDocument.operation);
  assert.equal(previousDocument.durable, true);
  assert.equal(previousDocument.body.backup, nodeDocument.backup);
  const goOAuth = await verifyOAuthCalls(state, nodeOAuth, nodeReceipt);
  await checkState();
  await stop(state, installed);
  const oauthFallback = await launch(destination, state, false);
  const fallbackRead = token => callTool(state, "read", { path: join(state.workspace, "sample.txt") }, token);
  assert.match(resultOf(await fallbackRead(goOAuth.access)).content[0].text, /existing Alink data/);
  assert.equal((await fallbackRead(nodeOAuth.access)).code, 401);
  await stop(state, oauthFallback);
  assert.deepEqual(await readFile(join(home, "config.jsonc")), oldConfig);
  assert.deepEqual(await readFile(join(home, "auth.json")), oldAuth);
  assert.equal(await recoverAlinkInstallation(options), false);
  const mutationRecovery = await checkMutationRecovery(destination);
  const commandRecovery = await checkCommandRecovery(destination);
  const documentRecovery = await checkDocumentRecovery(destination);
  const adminChecks = await checkAdmin(destination);
  console.log(JSON.stringify({ platform: process.platform, original: currentVersion, installed: version,
    real_directory_switch: true, failed_runtime_rolled_back: true, interrupted_activation_recovered: true, installed_native_probe: true,
    previous_installation_retained: true, data_token_and_agent_history: "preserved",
    recovery_refused_while_running: true, launcher_preserved: true, mcp_version: version, installed_search: true,
    installed_mutations: { write_and_patch_contract: true, first_write_ms: { node: firstNodeWriteMs, go: firstGoWriteMs },
      ...mutationRecovery },
    installed_commands: { empty_worker_exited: true, terminal_ownership_and_receipts: true,
      first_command_ms: { node: firstNodeCommandMs, go: firstGoCommandMs },
      ...commandRecovery },
    installed_documents: { xlsx_docx_pdf: true, previous_node_receipt: true, authorization_and_replay: true,
      first_edit_ms: { node: nodeDocument.firstWriteMs, go: goDocument.firstWriteMs },
      ...documentRecovery },
    installed_oauth: { discovery_and_challenge: true, browser_registration_cors: true, owner_consent_and_s256: true,
      code_retained_past_worker_idle: true, old_identity_and_receipt: true, client_and_scope_isolation: true,
      refresh_resource_binding_and_rotation: true, revocation_and_node_fallback: true, discovery_worker_reclaimed: true },
    installed_admin: { ...adminChecks, system_processes: true } }));
}

try {
  if (profiling) {
    const { measureInstalledRuntime, measureAdminStartup } = await import("./measure-installed-runtime.mjs");
    const prepare = async (directory, pack) => {
      await application(directory, pack, version, true);
      await writeFile(join(directory, "alink-install.json"), JSON.stringify({
        product: "Alink", schema: 1, version, destination: directory,
        ...(windows ? { dataDirectory: home } : { home, node: process.execPath }),
      }));
      return JSON.parse(await readFile(join(appDirectory(directory), "build-info.json"), "utf8"));
    };
    const build = await prepare(destination, overlay);
    const fixture = { root, destination, configure, launch, stop, request, callTool, resultOf,
      documentCall, documentResult, issueOAuth, fromPackage, build };
    if (profileAdmin) {
      const candidate = join(root, "candidate");
      const candidateBuild = await prepare(candidate, resolve(process.argv[7]));
      console.log(JSON.stringify(await measureAdminStartup(fixture, candidate, candidateBuild)));
    } else {
      console.log(JSON.stringify(await measureInstalledRuntime(fixture)));
    }
  } else {
    await checkInstallation();
  }
} finally {
  for (const pid of faultWorkers) {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  for (const process of running) {
    if (process.child.pid && process.child.exitCode === null && process.child.signalCode === null) process.child.kill("SIGKILL");
    await process.done.catch(() => undefined);
  }
  await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
}
