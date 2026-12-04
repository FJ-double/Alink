import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { join, parse } from "node:path";
import { tmpdir } from "node:os";
import { Script } from "node:vm";
import { request } from "node:http";
import type { Server } from "node:http";
import { loadConfig } from "./config.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";
import { loadDevspaceFiles, setDevspaceConfigValues } from "./user-config.js";
import { createAlinkAdmin } from "./alink-admin.js";
import { createAlinkServer as createServer } from "./alink-server.js";
import { ALINK_ADMIN_HTML } from "./alink-admin-page.js";
import { DEVSPACE_VERSION } from "./version.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac, randomBytes } from "node:crypto";
import { initAlink, loadAlinkConfig, loadAlinkConfigSnapshot } from "./alink-home.js";
import { AlinkService } from "./alink-service.js";
import { localUiPairing } from "./alink-local-ui.js";
import { isRestrictedSetupDirectory } from "./alink-first-run.js";

const execFileAsync = promisify(execFile);

test("Alink GUI script parses", () => {
  const script = ALINK_ADMIN_HTML.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new Script(script));
});

test("Alink local administration saves settings and issues scoped credentials without exposing secrets", async t => {
  // macOS tmpdir can use a /var alias; seed the same physical root the API will store.
  const root = await realpath(await mkdtemp(join(tmpdir(), "alink-admin-")));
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
  assert.equal(data.setupAvailable, false);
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

test("Alink launch CLI pairs only with its own profile; first-run setup is read-only and one-time", { timeout: 30000 }, async t => {
  const parent = await realpath(process.env.ALINK_TEST_TEMP_PARENT || (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) || tmpdir());
  assert.ok(!isRestrictedSetupDirectory(join(parent, "alink-fixture")), "Set ALINK_TEST_TEMP_PARENT to an approved disposable directory outside protected locations");
  const root = await realpath(await mkdtemp(join(parent, "alink-onboarding-")));
  const home = join(root, "setup"), wrongHome = join(root, "other");
  const cleanup = { recursive: true, force: true, maxRetries: 12, retryDelay: 100 } as const;
  let admin: Awaited<ReturnType<typeof listenFixtureServer>> | undefined;
  t.after(async () => {
    try { await admin?.close(); }
    finally { await rm(root, cleanup); }
  });
  const selected = await realpath(await mkdtemp(join(root, "alink-onboarding-fixture-")));
  const samples = join(root, "samples");
  await mkdir(samples);
  admin = await listenFixtureServer(home, samples);
  const { origin, port, config, env } = admin;
  initAlink({ ALINK_HOME: wrongHome });
  setDevspaceConfigValues([{ path: ["ui","liteAdminPort"], value: port }], { DEVSPACE_CONFIG_DIR: wrongHome });
  const command = (ALINK_HOME: string) => execFileAsync(process.execPath, ["bin/alink.js", "local-ui-url"],
    { cwd: new URL("../", import.meta.url), env: { ...process.env, ALINK_HOME }, windowsHide: true, timeout: 10000 });
  await assert.rejects(command(wrongHome), (error: any) => error.stdout === "" && /not ready/.test(error.stderr));
  const { stdout, stderr } = await command(home);
  const url = new URL(stdout.trim());
  assert.equal(stderr, "");
  assert.equal(url.origin, origin);
  assert.equal(url.search, "");
  assert.match(url.hash, /^#pair=[A-Za-z0-9_-]{43}$/);
  assert.ok(!stdout.includes(config.oauth.ownerToken));
  const browser = { "Content-Type": "application/json", "X-Alink-Local-UI": "1", Origin: origin };
  const post = (path: string, value: unknown, headers = browser) => fetch(origin + path, { method: "POST", headers, body: JSON.stringify(value) });
  const grant = url.hash.slice(6);
  assert.equal((await post("/api/local-ui/exchange", { grant }, { ...browser, Origin: "https://example.test" })).status, 403);
  assert.equal((await post("/api/local-ui/exchange", { grant }, { ...browser, "X-Alink-Local-UI": "" })).status, 401);
  const responses = await Promise.all([post("/api/local-ui/exchange", { grant }), post("/api/local-ui/exchange", { grant })]);
  assert.deepEqual(responses.map(x => x.status).sort(), [200, 401]);
  const paired = responses.find(x => x.ok)!;
  assert.equal(paired.headers.get("cache-control"), "no-store");
  assert.equal(paired.headers.get("set-cookie"), null);
  const { session } = await paired.json() as { session: string };
  assert.notEqual(session, grant);
  assert.notEqual(session, config.oauth.ownerToken);
  const authentication = { ...browser, Authorization: "Bearer " + session };
  const getSettings = (headers = authentication) => fetch(origin + "/api/settings", { headers });
  assert.equal((await getSettings({ ...authentication, "X-Alink-Local-UI": "" })).status, 401);
  const settings = await (await getSettings()).json();
  assert.equal(settings.setupAvailable, true);
  assert.deepEqual(settings.roots, []);
  const before = await readFile(join(home, "config.jsonc"));
  const legacy = join(home, "legacy-sample");
  await mkdir(legacy);
  for (const directory of ["./", parse(selected).root, home, legacy]) {
    assert.equal((await post("/api/setup", { revision: settings.revision, directory }, authentication)).status, 400);
  }
  assert.equal((await post("/api/setup", { revision: settings.revision, directory: selected }, { ...authentication, Origin: "" })).status, 401);
  assert.deepEqual(await readFile(join(home, "config.jsonc")), before);
  assert.equal((await post("/api/tokens", { name: "pre-existing first-run client", allowedTools: ["read"] }, authentication)).status, 201);
  const firstRun = { revision: settings.revision, directory: selected };
  const unreviewed = await post("/api/setup", firstRun, authentication);
  assert.equal(unreviewed.status, 409);
  const firstReview = await unreviewed.json();
  assert.equal(firstReview.code, "ROOT_ACCESS_REVIEW_REQUIRED");
  assert.deepEqual(firstReview.review.tokenNames, ["pre-existing first-run client"]);
  assert.equal(firstReview.review.oauthClients, true);
  assert.deepEqual(await readFile(join(home, "config.jsonc")), before);
  assert.equal((await post("/api/setup", { revision: settings.revision, accessReview: firstReview.review.id }, authentication)).status, 409);
  const success = await post("/api/setup", { ...firstRun, accessReview: firstReview.review.id }, authentication);
  assert.equal(success.status, 200, success.ok ? undefined : await success.clone().text());
  assert.deepEqual(await success.json(), { root: selected, restartRequired: true });
  assert.equal((await post("/api/setup", { revision: settings.revision }, authentication)).status, 409);
  const saved = loadDevspaceFiles(env).config;
  assert.deepEqual(saved.tools.liteAllowedTools, ["list_roots", "list_directory", "read", "search"]);
  assert.deepEqual(saved.workspaces.liteRootRules, [{ path: selected, read: true, write: false, delete: false, shell: false, agent: false }]);
  assert.equal(saved.subagents.enabled, false);
  assert.equal(saved.server.publicBaseUrl, null);
  assert.equal((await (await getSettings()).json()).setupAvailable, false);
  assert.equal((await post("/api/local-ui/logout", {}, authentication)).status, 204);
  assert.equal((await getSettings()).status, 401);
});

async function listenFixtureServer(home: string, samples: string) {
  const env = { ALINK_HOME: home, DEVSPACE_CONFIG_DIR: home };
  initAlink(env);
  const config = loadAlinkConfig(env);
  const service = new AlinkService(config, env, loadAlinkConfigSnapshot);
  const admin = createAlinkAdmin(config, service, undefined, undefined, samples);
  const listener = admin.app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert(address && typeof address !== "string");
  setDevspaceConfigValues([{ path: ["ui","liteAdminPort"], value: address.port }], env);
  return { port: address.port, origin: "http://127.0.0.1:" + address.port, config, env, async close() {
    listener.closeAllConnections();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    admin.close();
  } };
}

test("Alink launcher challenge, unused grant and tab session expire at their own limits", () => {
  const owner = "local-fixture-owner-key-which-is-not-a-live-credential", origin = "http://127.0.0.1:7687";
  let time = 0;
  const pairing = localUiPairing(owner, () => time);
  const nonce = randomBytes(32).toString("base64url");
  const challenge = () => pairing.challenge(origin, nonce)!.challenge;
  const offer = (value: string) => pairing.offer(origin, value, createHmac("sha256", owner)
    .update(JSON.stringify(["Alink local UI v1", "offer", origin, nonce, value])).digest("base64url"));
  const first = challenge();
  time = 15000;
  assert.equal(offer(first), undefined);
  const { grant } = offer(challenge())!;
  time += 60000;
  assert.equal(pairing.exchange(grant), undefined);
  const { session } = pairing.exchange(offer(challenge())!.grant)!;
  time += 30 * 60000 - 1;
  assert.equal(pairing.session(session), true);
  time++;
  assert.equal(pairing.session(session), false);
});

test("Alink folder setup rejects protected ancestors and complete mounts without blocking dedicated fixtures", () => {
  const fakeAliases: Record<string, string> = { "/etc": "/private/etc", "/tmp": "/private/tmp", "/Library": "/FixtureOS/SystemLibrary" };
  const physicalAlias = (path: string) => fakeAliases[path] ?? path;
  const mac = (path: string) => isRestrictedSetupDirectory(path, "darwin", {}, physicalAlias);
  for (const path of ["/", "/private", "/PRIVATE/ETC/config", "/private/var", "/private/var/folders", "/private/tmp", "/tmp", "/Volumes", "/System/Volumes/Data/private", "/System/Volumes/Data/Volumes", "/Volumes/Fixture Disk", "/Users", "/FixtureOS", "/FixtureOS/SystemLibrary/preferences"]) {
    assert.equal(mac(path), true, path);
  }
  for (const path of ["/private/tmp/alink-fixture", "/private/var/folders/abc/fixture", "/Volumes/Fixture Disk/alink-fixture", "/Users/Fixture/Documents/alink-fixture", "/FixtureOS/SampleFiles", "/FixtureOS-other"]) {
    assert.equal(mac(path), false, path);
  }
  const windows = (path: string) => isRestrictedSetupDirectory(path, "win32", {
    SystemDrive: "C:", LOCALAPPDATA: "C:/Users/Fixture/AppData/Local", ProgramData: "D:/Fixture/ProgramData",
  }, source => source);
  for (const path of ["C:/", "c:/wIndows/System32", "C:/Users", "C:/Users/Fixture/AppData", "D:/Fixture", "D:/Fixture/ProgramData/data"]) {
    assert.equal(windows(path), true, path);
  }
  for (const path of ["C:/AlinkFixture", "C:/Users/Fixture/Documents/Alink", "D:/Fixture/Sample", "D:/Fixture-other"]) {
    assert.equal(windows(path), false, path);
  }
});
