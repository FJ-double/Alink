import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PILOT } from "../alink-chatgpt-pilot-grants/grants.mjs";
import { listenLoopback } from "./oauth-loopback.mjs";
import { startOwnedPilotLoopback } from "./owned-loopback.mjs";

const call = { name: "read_fixture", arguments: {} };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "alink-pilot-owned-wire-"));
  const state = join(root, "fixture.sqlite");
  const db = new DatabaseSync(state);
  const owner = Object.freeze({});
  const marker = "ALINK_SYNTHETIC_PILOT_" + randomBytes(16).toString("hex");
  let listener, runner, sdk, callbackCount = 0;
  t.after(async () => {
    try { await sdk?.close(); }
    finally {
      try { await runner?.close(); }
      finally {
        try { await listener?.close(); }
        finally { db.close(); await rm(root, { recursive: true, force: true }); }
      }
    }
  });
  listener = await listenLoopback((req, res) => { callbackCount++; res.writeHead(404).end(); });
  const callback = listener.origin + "/fixture-callback";
  return { state, owner, marker, callback, callbackCount: () => callbackCount,
    async start(timing) { return runner = await startOwnedPilotLoopback({ db, owner, marker, callback, ...timing }); },
    async connect(fetchLocal, bearer) {
      sdk = new Client({ name: PILOT.clientId, version: "0.0.0" });
      await sdk.connect(new StreamableHTTPClientTransport(new URL(runner.origin + "/mcp"), {
        fetch: fetchLocal, requestInit: { headers: { Authorization: "Bearer " + bearer } },
      }));
      return sdk;
    },
  };
}
function connectOnce(origin) {
  const target = new URL(origin);
  assert.equal(target.hostname, "127.0.0.1");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(target.port) });
    socket.setTimeout(1000, () => socket.destroy(Error("fixture close probe timed out")));
    socket.once("connect", () => { socket.destroy(); resolve(); });
    socket.once("error", reject);
  });
}
async function provePhysicalClose(runner) {
  await runner.closed;
  assert.equal(runner.descriptorClosed(), true);
  await assert.rejects(access(runner.fixturePath), { code: "ENOENT" });
  for (const origin of [runner.origin, runner.innerOrigin])
    await assert.rejects(connectOnce(origin), { code: "ECONNREFUSED" });
}

test("composed OAuth S256 reaches the actual pinned file; private revoke persists before owned teardown",
    { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  let timerCount = 0;
  const now = () => 1_000_000;
  const runner = await f.start({ now, endsAt: now() + 60_000, schedule(ms) {
    assert.equal(ms, 60_000);
    timerCount++;
    return () => { timerCount--; };
  } });
  const fetchLocal = (input, init = {}) => {
    const target = new URL(input instanceof Request ? input.url : input);
    assert.equal(target.origin, runner.origin);
    const limit = AbortSignal.timeout(2500);
    return fetch(input, { ...init, redirect: "manual", signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit });
  };
  const verifier = randomBytes(32).toString("base64url"), state = randomBytes(32).toString("hex");
  const binding = { client_id: PILOT.clientId, redirect_uri: f.callback, resource: runner.origin + "/mcp" };
  const requested = new URLSearchParams({ ...binding, response_type: "code", scope: PILOT.scope, state,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  const begin = await fetchLocal(runner.origin + "/authorize?" + requested);
  assert.equal(begin.status, 200);
  const { continuation } = await begin.json();
  assert.equal(runner.approveLocal({}, continuation), false);
  const family = runner.approveLocal(f.owner, continuation);
  assert.equal(typeof family, "string");
  const redirect = await fetchLocal(runner.origin + "/authorize?" + new URLSearchParams({ continuation }));
  assert.equal(redirect.status, 302);
  const callback = new URL(redirect.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, f.callback);
  assert.equal(callback.searchParams.get("state"), state);
  assert.equal(callback.searchParams.get("iss"), runner.origin);
  const token = await fetchLocal(runner.origin + "/token", { method: "POST",
    body: new URLSearchParams({ ...binding, grant_type: "authorization_code",
      code: callback.searchParams.get("code"), code_verifier: verifier }) });
  assert.equal(token.status, 200);
  const sdk = await f.connect(fetchLocal, (await token.json()).access_token);
  assert.deepEqual((await sdk.listTools()).tools.map(tool => tool.name), ["read_fixture"]);
  assert.equal((await sdk.callTool(call)).content[0].text, f.marker);
  await writeFile(runner.fixturePath, "X".repeat(f.marker.length));
  const refused = await sdk.callTool(call);
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.content, [{ type: "text", text: "Pilot read denied" }]);
  assert.equal(runner.readCount(), 1);
  assert.equal(runner.revokeLocal({}, family), false);
  assert.equal(timerCount, 1);
  assert.equal(runner.revokeLocal(f.owner, family), true);
  assert.equal(runner.revokeLocal(f.owner, family), false);
  assert.equal(timerCount, 0);
  const reader = new DatabaseSync(f.state, { readOnly: true });
  try {
    assert.equal(reader.prepare("SELECT phase FROM pilot_grant_families WHERE family=?").get(family)?.phase, "revoked");
  } finally { reader.close(); }
  assert.equal(runner.close(), runner.close());
  await provePhysicalClose(runner);
});

test("default monotonic deadline closes both idle listeners and the descriptor with no client",
    { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const runner = await f.start({ endsAt: Date.now() + 800 });
  assert.equal(runner.descriptorClosed(), false);
  assert.equal(runner.readCount(), 0);
  // Do not send any HTTP/MCP request or call close while waiting for expiry.
  await provePhysicalClose(runner);
  assert.equal(f.callbackCount(), 0);
  assert.equal(runner.readCount(), 0);
});
