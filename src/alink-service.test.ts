import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer as netServer } from "node:net";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
import { describeRootPolicyChange, readActiveLiteRoots } from "./alink-active-roots.js";
import { loadDevspaceFiles } from "./user-config.js";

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
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-service-")));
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
  let settings = await (await api("settings")).json();
  assert.equal(settings.system.mcpListener.port, port);
  assert.ok(settings.system.uptimeSeconds >= 0);
  const other = join(root, "other-workspace");
  await mkdir(other);
  const generation = readActiveLiteRoots(config.stateDir).generation;
  const newRule = { path: other, read: true, write: false, delete: false, shell: false, agent: false };
  const foldersWhileBusy = { revision: settings.revision, activeRootsRevision: settings.activeRootsRevision, rules: [...settings.rootRules, newRule] };
  const needsReview = await api("roots", foldersWhileBusy, "PUT");
  assert.equal(needsReview.status, 409);
  const { review } = await needsReview.json();
  const addWhileBusy = await api("roots", { ...foldersWhileBusy, accessReview: review.id }, "PUT");
  assert.equal(addWhileBusy.status, 200, addWhileBusy.ok ? undefined : await addWhileBusy.clone().text());
  assert.equal(readActiveLiteRoots(config.stateDir).generation, generation);
  settings = await (await api("settings")).json();
  const removeBusy = await api("roots", { revision: settings.revision, activeRootsRevision: settings.activeRootsRevision, rules: [newRule] }, "PUT");
  assert.equal(removeBusy.status, 409);
  assert.match(await removeBusy.text(), /Wait for active or queued work/);
  assert.ok(service.status().rootPolicy?.allowedRoots.includes(cwd));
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

test("Hot folder updates are immediately visible to the same client, review access, and retain cold settings", { timeout: 35000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-hot-folders-")));
  const oldRoot = join(root, "before"), addedRoot = join(root, "added"), rejectedRoot = join(root, "not-approved");
  for (const path of [oldRoot, addedRoot, rejectedRoot]) {
    await mkdir(path);
    await writeFile(join(path, "example.txt"), path === addedRoot ? "new synthetic folder" : "fixture");
  }
  const reserved = netServer().listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const address = reserved.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => reserved.close(error => error ? reject(error) : resolve()));
  const rule = (path: string) => ({ path, read: true, write: false, delete: false, shell: false, agent: false });
  const oldRule = rule(oldRoot), addedRule = rule(addedRoot);
  const env = writeTestDevspaceConfig(join(root, "config"), { server: { host: "127.0.0.1", port },
    storage: { stateDir: join(root, "state") }, workspaces: { allowedRoots: [oldRoot], liteRootRules: [oldRule] },
    tools: { mode: "lite", liteAllowedTools: ["read", "list_roots"] }, staticTokens: { enabled: true }, logging: { level: "silent" } });
  const config = loadConfig(env), service = new AlinkService(config, env), admin = createAlinkAdmin(config, service);
  const manager = admin.app.listen(0, "127.0.0.1");
  await once(manager, "listening");
  const listening = manager.address();
  assert.ok(listening && typeof listening !== "string");
  const local = "http://127.0.0.1:" + listening.port, mcpUrl = "http://127.0.0.1:" + port + "/mcp";
  t.after(async () => {
    await service.change("stop").catch(() => undefined);
    manager.closeAllConnections();
    await new Promise<void>((resolve, reject) => manager.close(error => error ? reject(error) : resolve()));
    admin.close();
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 });
  });
  const api = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST", token = config.oauth.ownerToken) => fetch(local + "/api/" + path, {
    method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  await service.change("start");
  const firstListener = service.status().listener;
  const { token } = await (await api("tokens", { name: "existing-reader", allowedTools: ["list_roots", "read"] })).json();
  const sendMcp = (name: string, args: object) => fetch(mcpUrl, { method: "POST", headers: {
    Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), signal: AbortSignal.timeout(10000) });
  const before = await (await api("settings")).json(), file = join(addedRoot, "example.txt");
  const initialDisk = readActiveLiteRoots(config.stateDir);
  assert.equal(initialDisk.revision, before.activeRootsRevision);
  assert.ok(Object.isFrozen(initialDisk.allowedRoots));
  assert.match(await (await sendMcp("read", { path: file })).text(), /outside allowed roots/);
  assert.doesNotMatch(await (await sendMcp("list_roots", {})).text(), /added/);
  const proposal = { revision: before.revision, activeRootsRevision: before.activeRootsRevision, rules: [oldRule, addedRule] };
  assert.equal((await api("roots", proposal, "PUT", token)).status, 401);
  const unapproved = await api("roots", proposal, "PUT");
  assert.equal(unapproved.status, 409);
  const review = await unapproved.json();
  assert.equal(review.code, "ROOT_ACCESS_REVIEW_REQUIRED");
  assert.deepEqual(review.review.paths, [addedRoot]);
  assert.deepEqual(review.review.tokenNames, ["existing-reader"]);
  assert.equal(review.review.oauthClients, true);
  assert.equal(readActiveLiteRoots(config.stateDir).revision, initialDisk.revision);
  assert.equal((await api("roots", { ...proposal, rules: [oldRule, addedRule, rule(rejectedRoot)], accessReview: review.review.id }, "PUT")).status, 409);
  assert.equal((await api("tokens", { name: "another-reader", allowedTools: ["read"] })).status, 201);
  const outdated = await api("roots", { ...proposal, accessReview: review.review.id }, "PUT");
  assert.equal(outdated.status, 409);
  const updated = await outdated.json();
  assert.deepEqual(updated.review.tokenNames.sort(), ["another-reader", "existing-reader"]);
  const result = await api("roots", { ...proposal, accessReview: updated.review.id }, "PUT");
  assert.equal(result.status, 200, result.ok ? undefined : await result.clone().text());
  const granted = await result.json();
  assert.equal(granted.applied, true);
  assert.equal(granted.restartRequired, false);
  assert.deepEqual(granted.roots, [oldRoot, addedRoot]);
  const activeDisk = readActiveLiteRoots(config.stateDir);
  assert.equal(activeDisk.generation, initialDisk.generation);
  assert.equal(activeDisk.revision, granted.activeRootsRevision);
  assert.notEqual(activeDisk.revision, initialDisk.revision);
  assert.deepEqual(service.status().listener, firstListener);
  assert.match(await (await sendMcp("read", { path: file })).text(), /new synthetic folder/);
  assert.match(await (await sendMcp("list_roots", {})).text(), /added/);
  assert.equal((await sendMcp("write", { cwd: addedRoot, path: "example.txt", content: "never", request_key: "not-authorized" })).status, 403);
  let status = await (await api("settings")).json();
  const cold = { revision: status.revision, roots: status.roots, rootRules: status.rootRules,
    allowedTools: ["read"], agentsEnabled: status.agentsEnabled, providers: status.providers.map(({ envKeys, ...p }: { envKeys: string[] }) => p),
    staticTokensEnabled: status.staticTokensEnabled, publicBaseUrl: status.publicBaseUrl, maxConcurrentAgents: 1 };
  assert.equal((await api("settings", cold, "PUT")).status, 200);
  status = await (await api("settings")).json();
  assert.equal(status.restartRequired, true);
  const revoked = await api("roots", { revision: status.revision, activeRootsRevision: status.activeRootsRevision, rules: [oldRule] }, "PUT");
  assert.equal(revoked.status, 200, revoked.ok ? undefined : await revoked.clone().text());
  assert.equal((await revoked.json()).restartRequired, true);
  assert.deepEqual(service.status().listener, firstListener);
  assert.equal(readActiveLiteRoots(config.stateDir).generation, initialDisk.generation);
  assert.match(await (await sendMcp("read", { path: file })).text(), /outside allowed roots/);
  assert.doesNotMatch(await (await sendMcp("list_roots", {})).text(), /added/);
  status = await (await api("settings")).json();
  assert.deepEqual(status.active.allowedTools, ["read", "list_roots"]);
  assert.deepEqual(loadDevspaceFiles(env).config.tools.liteAllowedTools, ["read"]);
  const stable = readActiveLiteRoots(config.stateDir);
  await assert.rejects(service.applyRootPolicy({ allowedRoots: [oldRoot, rejectedRoot], liteRootRules: [oldRule, rule(rejectedRoot)] },
    stable.revision, () => () => { throw new Error("fixture commit failed"); }), /fixture commit failed/);
  assert.deepEqual(readActiveLiteRoots(config.stateDir), stable);
  assert.deepEqual(service.status().rootPolicy, stable);

  // Both managed staging routes need the same explicit access review while stopped.
  await service.change("stop");
  const stopped = await (await api("settings")).json();
  assert.equal(stopped.activeRootsRevision, null);
  const stagedRoots = { revision: stopped.revision, activeRootsRevision: null, rules: [oldRule, addedRule] };
  const blockedStopped = await api("roots", stagedRoots, "PUT");
  assert.equal(blockedStopped.status, 409);
  const stoppedReview = await blockedStopped.json();
  assert.equal(stoppedReview.code, "ROOT_ACCESS_REVIEW_REQUIRED");
  assert.equal(stoppedReview.review.oauthClients, true);
  assert.deepEqual(stoppedReview.review.tokenNames.sort(), ["another-reader", "existing-reader"]);
  const legacy = { ...cold, revision: stopped.revision, roots: [oldRoot, addedRoot], rootRules: [oldRule, addedRule] };
  const blockedLegacy = await api("settings", { ...legacy, accessReview: stoppedReview.review.id }, "PUT");
  assert.equal(blockedLegacy.status, 409);
  const legacyReview = await blockedLegacy.json();
  assert.equal(legacyReview.code, "ROOT_ACCESS_REVIEW_REQUIRED");
  assert.equal(legacyReview.review.oauthClients, true);
  assert.deepEqual(legacyReview.review.tokenNames.sort(), ["another-reader", "existing-reader"]);
  assert.deepEqual(loadDevspaceFiles(env).config.workspaces.allowedRoots, [oldRoot]);
  assert.deepEqual(readActiveLiteRoots(config.stateDir), stable);
  const savedStopped = await api("roots", { ...stagedRoots, accessReview: stoppedReview.review.id }, "PUT");
  assert.equal(savedStopped.status, 200, savedStopped.ok ? undefined : await savedStopped.clone().text());
  const staged = await savedStopped.json();
  assert.equal(staged.applied, false);
  assert.equal(staged.activeRootsRevision, null);
  assert.deepEqual(readActiveLiteRoots(config.stateDir), stable);
  await service.change("start");
  assert.match(await (await sendMcp("read", { path: file })).text(), /new synthetic folder/);
  const live = await (await api("settings")).json();
  const legacyNew = { ...legacy, revision: live.revision, roots: [oldRoot, addedRoot, rejectedRoot], rootRules: [oldRule, addedRule, rule(rejectedRoot)] };
  const newReview = await api("settings", legacyNew, "PUT");
  assert.equal(newReview.status, 409);
  const { review: legacyGrant } = await newReview.json();
  const approvedLegacy = await api("settings", { ...legacyNew, accessReview: legacyGrant.id }, "PUT");
  assert.equal(approvedLegacy.status, 200, approvedLegacy.ok ? undefined : await approvedLegacy.clone().text());
  assert.ok(!service.status().rootPolicy?.allowedRoots.includes(rejectedRoot));
  assert.deepEqual(loadDevspaceFiles(env).config.workspaces.allowedRoots, [oldRoot, addedRoot, rejectedRoot]);
});

test("A removed overlapping deny root is not an unreviewed hot restriction", () => {
  const parent = join(tmpdir(), "fixture"), child = join(parent, "private"), independent = join(tmpdir(), "fixture-sibling");
  const rule = (path: string, read: boolean) => ({ path, read, write: false, delete: false, shell: false, agent: false });
  const initial = { allowedRoots: [parent, child], liteRootRules: [rule(parent,true), rule(child,false)] };
  const removingChild = describeRootPolicyChange(initial, { allowedRoots: [parent], liteRootRules: [rule(parent,true)] });
  assert.deepEqual(removingChild.potentialExpansion, [child]);
  assert.equal(removingChild.disjointAdditions, false);
  const newSibling = describeRootPolicyChange(initial, { allowedRoots: [...initial.allowedRoots, independent],
    liteRootRules: [...initial.liteRootRules, rule(independent,true)] });
  assert.deepEqual(newSibling.potentialExpansion, [independent]);
  assert.equal(newSibling.disjointAdditions, true);
  const legacy = { allowedRoots: [parent], liteRootRules: [rule(parent,true), rule(child,false)] };
  assert.deepEqual(describeRootPolicyChange(legacy, { allowedRoots: [parent], liteRootRules: [rule(parent,true)] }),
    { potentialExpansion: [parent], disjointAdditions: false });
});
