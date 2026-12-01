import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Script } from "node:vm";
import { request } from "node:http";
import type { Server } from "node:http";
import { loadConfig } from "./config.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";
import { loadDevspaceFiles } from "./user-config.js";
import { createAlinkAdmin } from "./alink-admin.js";
import { createAlinkServer as createServer } from "./alink-server.js";
import { ALINK_ADMIN_HTML } from "./alink-admin-page.js";
import { DEVSPACE_VERSION } from "./version.js";

test("Alink GUI script parses", () => {
  const script = ALINK_ADMIN_HTML.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new Script(script));
});

test("Alink local administration saves settings and issues scoped credentials without exposing secrets", async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-admin-"));
  const cwd = join(root, "allowed");
  await mkdir(cwd);
  const env = writeTestDevspaceConfig(join(root, "config"), {
    storage: { stateDir: join(root, "state") },
    workspaces: { allowedRoots: [cwd] }, tools: { mode: "lite" },
    staticTokens: { enabled: true }, logging: { level: "silent" },
    subagents: { enabled: true, instructions: "on-demand", providers: [
      { id: "codex", enabled: true, env: { PRIVATE_FIXTURE_KEY: "never-return-this-value" } },
    ] },
  });
  const config = loadConfig(env);
  const admin = createAlinkAdmin(config);
  const listener = admin.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  let mcp: ReturnType<typeof createServer> | undefined;
  let publicListener: Server | undefined;
  t.after(async () => {
    for (const server of [listener, publicListener]) if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    await mcp?.close(); admin.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const api = (path: string, method = "GET", body?: unknown, headers: Record<string,string> = {}) =>
    fetch(base + path, { method, headers: { Authorization: "Bearer " + config.oauth.ownerToken,
      "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal((await fetch(base + "/")).status, 200);
  assert.equal((await fetch(base + "/api/settings")).status, 401);
  assert.equal((await api("/api/settings", "GET", undefined, { Origin: "https://untrusted.example" })).status, 403);
  const invalidHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(base + "/api/settings", { headers: {
      Host: "untrusted.example", Authorization: "Bearer " + config.oauth.ownerToken,
    } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject); req.end();
  });
  assert.equal(invalidHostStatus, 403);
  const response = await api("/api/settings");
  const raw = await response.text();
  assert.equal(response.status, 200);
  assert.ok(!raw.includes("never-return-this-value"));
  assert.ok(!raw.includes(config.oauth.ownerToken));
  const data = JSON.parse(raw);
  assert.equal(data.restartRequired, false);
  assert.equal(data.system.version, DEVSPACE_VERSION);
  assert.equal(data.system.platform, process.platform);
  assert.equal(data.system.arch, process.arch);
  assert.equal(data.system.adminListener.port, address.port);
  const input = { revision: data.revision, roots: [cwd], rootRules: [
    { path: cwd, read: true, write: false, delete: false, shell: false, agent: false },
  ], allowedTools: ["read", "list_roots"],
    agentsEnabled: false, providers: data.providers.map(({ envKeys, ...provider }: { envKeys: string[]; id: string }) =>
      provider.id === "codex" ? { ...provider, envSet: { EXTRA_FIXTURE: "new-secret-value" } } : provider), staticTokensEnabled: true,
    publicBaseUrl: null, maxConcurrentAgents: 1 };
  assert.equal((await api("/api/settings", "PUT", { ...input, roots: ["relative"] })).status, 400);
  assert.equal((await api("/api/settings", "PUT", input)).status, 200);
  assert.equal((await api("/api/settings", "PUT", input)).status, 409);
  const saved = loadDevspaceFiles(env).config;
  assert.deepEqual(saved.tools.liteAllowedTools, ["read", "list_roots"]);
  assert.equal(saved.subagents.providers.find(p => p.id === "codex")?.env?.PRIVATE_FIXTURE_KEY, "never-return-this-value");
  assert.equal(saved.subagents.providers.find(p => p.id === "codex")?.env?.EXTRA_FIXTURE, "new-secret-value");
  assert.equal(saved.workspaces.liteRootRules?.[0]?.write, false);
  const next = await (await api("/api/settings")).json() as typeof data;
  assert.equal(next.restartRequired, true);
  assert.ok(!JSON.stringify(next).includes("new-secret-value"));
  const removal = { ...input, revision: next.revision, providers: next.providers.map(({ envKeys, ...provider }: { envKeys: string[]; id: string }) =>
    provider.id === "codex" ? { ...provider, envRemove: ["EXTRA_FIXTURE"] } : provider) };
  assert.equal((await api("/api/settings", "PUT", removal)).status, 200);
  assert.equal(loadDevspaceFiles(env).config.subagents.providers.find(p => p.id === "codex")?.env?.EXTRA_FIXTURE, undefined);
  assert.equal(saved.subagents.enabled, false);
  assert.equal((await api("/api/tokens", "POST", { name: "invalid", allowedTools: ["exec_command"] })).status, 400);
  const issued = await api("/api/tokens", "POST", { name: "reader", allowedTools: ["read"] });
  assert.equal(issued.status, 201);
  const token = await issued.json() as { id: string; token: string };
  assert.ok(token.token);
  assert.ok(!(await (await api("/api/settings")).text()).includes(token.token));
  mcp = createServer(loadConfig(env));
  const runtime = await (await api("/api/runtime")).json() as { available: boolean; claims: number; agents: unknown[] };
  assert.equal(runtime.available, true);
  assert.equal(runtime.claims, 0);
  assert.deepEqual(runtime.agents, []);
  publicListener = mcp.app.listen(0, "127.0.0.1");
  await once(publicListener, "listening");
  const mcpAddress = publicListener.address();
  assert(mcpAddress && typeof mcpAddress !== "string");
  const publicBase = "http://127.0.0.1:" + mcpAddress.port;
  const post = async (method: string, params: object) => fetch(publicBase + "/mcp", {
    method: "POST", headers: { Authorization: "Bearer " + token.token, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal((await fetch(publicBase + "/api/settings", { headers: { Authorization: "Bearer " + config.oauth.ownerToken } })).status, 404);
  const listed = await post("tools/list", {});
  assert.equal(listed.status, 200);
  const listing = await listed.text();
  assert.ok(listing.includes('"name":"read"'));
  assert.ok(!listing.includes('"name":"exec_command"'));
  assert.equal((await post("tools/call", { name: "exec_command", arguments: { cwd, cmd: "echo denied", request_key: "no" } })).status, 403);
  assert.equal((await api("/api/tokens/" + token.id, "DELETE")).status, 200);
  assert.equal((await post("tools/list", {})).status, 401);
});
