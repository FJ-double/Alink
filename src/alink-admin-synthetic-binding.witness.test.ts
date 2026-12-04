import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { Agent, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { createAlinkAdmin } from "./alink-admin.js";
import { localUiLaunchUrl } from "./alink-local-ui.js";
import { loadConfig } from "./config.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";
import { loadDevspaceFiles } from "./user-config.js";

const fixturePath = "/api/experiments/synthetic-device-binding";
const code = "ALINK-TEST-0123456789ABCDEF";
const otherCode = "ALINK-TEST-AAAAAAAAAAAAAAAA";
const detail = "ALINK-SYNTHETIC-ADAPTER-PRIVATE-DETAIL";
const device = "synthetic-device-A";

test("private synthetic device-binding witness uses the real local dispatcher", {
  skip: process.env.ALINK_RUN_SYNTHETIC_BINDING_WITNESS !== "1",
  timeout: 20_000,
}, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "alink-binding-witness-")));
  const opened: { server: Server; admin: ReturnType<typeof createAlinkAdmin> }[] = [];
  // Avoid inherited proxy settings or redirects. Only origins from our own listeners are used.
  const direct = new Agent();
  t.after(async () => {
    direct.destroy();
    try {
      await Promise.all(opened.map(async ({ server, admin }) => {
        try {
          if (server.listening) await new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            server.closeAllConnections();
          });
        } finally { admin.close(); }
      }));
    } finally { await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });

  const logged: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => { logged.push(inspect(args)); });
  }
  const transaction = (origin: string, path: string, method: "POST" | "GET", body?: string,
    headers: Record<string, string> = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const payloadHeaders = body === undefined ? {} :
      { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) };
    const req = request(origin + path, { method, agent: direct, signal: AbortSignal.timeout(2500),
      headers: { ...payloadHeaders, ...headers } }, async res => {
      try {
        let output = "";
        for await (const segment of res.setEncoding("utf8")) {
          output += segment;
          if (Buffer.byteLength(output) > 65536) throw new Error("Witness response exceeded its bound");
        }
        resolve({ status: res.statusCode ?? 0, body: output });
      } catch (error) { res.destroy(); reject(error); }
    });
    req.once("error", reject);
    req.end(body);
  });

  // Mock durable device identity mapping across retries; mutable state is in-memory only.
  const identities = new Map([[code, device]]);
  const bindings = new Map<string, string>();
  let attempts = 0, faults = false;
  const adapter = {
    bindSyntheticFixture(input: string): "bound" | "already-bound" | "rejected" {
      attempts++;
      if (faults) throw new Error(detail);
      const id = identities.get(input);
      if (!id) return "rejected";
      if (bindings.has(id)) return "already-bound";
      bindings.set(id, "synthetic-binding-A");
      return "bound";
    },
  };

  const open = async (label: "fixture" | "default") => {
    const profile = join(home, label), sample = join(profile, "sample");
    await mkdir(sample, { recursive: true });
    const env = writeTestDevspaceConfig(join(profile, "config"), {
      storage: { stateDir: join(profile, "state") },
      workspaces: { allowedRoots: [sample] }, tools: { mode: "lite" },
      logging: { level: "silent" },
    });
    const config = loadConfig(env);
    const admin = label === "default" ? createAlinkAdmin(config) :
      createAlinkAdmin(config, undefined, undefined, undefined, undefined, adapter);
    const server = admin.app.listen(0, "127.0.0.1");
    opened.push({ server, admin });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string" && address.address === "127.0.0.1");
    const origin = "http://127.0.0.1:" + address.port;
    const launch = new URL(await localUiLaunchUrl(address.port, config.oauth.ownerToken));
    assert.equal(launch.origin, origin);
    const grant = new URLSearchParams(launch.hash.slice(1)).get("pair");
    assert.ok(grant && /^[A-Za-z0-9_-]{43}$/.test(grant), "Expected a synthetic one-use launcher grant");
    const local = { Origin: origin, "X-Alink-Local-UI": "1" };
    const paired = await transaction(origin, "/api/local-ui/exchange", "POST", JSON.stringify({ grant }), local);
    assert.equal(paired.status, 200);
    const session = (JSON.parse(paired.body) as { session?: unknown }).session;
    assert.ok(typeof session === "string" && /^[A-Za-z0-9_-]{43}$/.test(session), "Expected a paired fixture session");
    return { origin, env, local, session, grant, owner: config.oauth.ownerToken };
  };

  const live = await open("fixture"), defaultApp = await open("default");
  const authorization = { Authorization: "Bearer " + live.session };
  const ownerAuthorization = { Authorization: "Bearer " + live.owner };
  const payload = JSON.stringify({ fixtureCode: code });
  const hide = [code, otherCode, detail, device, "synthetic-binding-A",
    live.owner, live.grant, live.session, defaultApp.owner, defaultApp.grant, defaultApp.session];
  const checkRedaction = (value: string) => {
    for (const secret of hide) assert.ok(!value.includes(secret), "Response/log included a private fixture marker");
  };
  const probe = async (status: number, body: string, headers: Record<string, string>, state?: string) => {
    const response = await transaction(live.origin, fixturePath, "POST", body, headers);
    assert.equal(response.status, status);
    checkRedaction(response.body);
    if (state !== undefined) assert.deepEqual(JSON.parse(response.body), { state });
  };
  const pairedHeaders = { ...live.local, ...authorization };
  const getScope = async () => {
    const response = await transaction(live.origin, "/api/settings", "GET", undefined, ownerAuthorization);
    assert.equal(response.status, 200);
    const { revision, roots, rootRules, allowedTools, tokens, active } = JSON.parse(response.body);
    return { revision, roots, rootRules, allowedTools, tokens, active };
  };
  const original = loadDevspaceFiles(live.env).config, originalScope = await getScope();
  const disabled = await transaction(defaultApp.origin, fixturePath, "POST", payload,
    { ...defaultApp.local, Authorization: "Bearer " + defaultApp.session });
  assert.equal(disabled.status, 404);
  checkRedaction(disabled.body);
  await probe(401, payload, live.local);
  await probe(403, payload, { ...live.local, ...ownerAuthorization }, "not-paired");
  await probe(401, payload, { ...pairedHeaders, "X-Forwarded-Proto": "https" });
  await probe(403, payload, { ...pairedHeaders, Origin: "http://127.0.0.1:1" });
  await probe(401, payload, authorization);
  await probe(401, payload, { Origin: live.origin, ...authorization });
  await probe(400, '{"fixtureCode":', pairedHeaders, "invalid-request");
  await probe(400, JSON.stringify({ fixtureCode: code, extra: true }), pairedHeaders, "invalid-request");
  await probe(400, payload.slice(0, -1) + ',"fixtureCode":' + JSON.stringify(code) + "}", pairedHeaders, "invalid-request");
  await probe(413, payload + " ".repeat(256), pairedHeaders, "invalid-request");
  assert.equal(attempts, 0);
  await probe(200, payload, pairedHeaders, "synthetic-bound");
  await probe(200, payload, pairedHeaders, "synthetic-bound");
  await probe(409, JSON.stringify({ fixtureCode: otherCode }), pairedHeaders, "synthetic-rejected");
  assert.deepEqual([...bindings], [[device, "synthetic-binding-A"]]);
  faults = true;
  await probe(503, payload, pairedHeaders, "unavailable");
  faults = false;
  const logout = await transaction(live.origin, "/api/local-ui/logout", "POST", "{}", pairedHeaders);
  assert.equal(logout.status, 204);
  await probe(401, payload, pairedHeaders);
  assert.equal(attempts, 4);
  assert.deepEqual(loadDevspaceFiles(live.env).config, original);
  assert.deepEqual(await getScope(), originalScope);
  checkRedaction(logged.join("\n"));
});
