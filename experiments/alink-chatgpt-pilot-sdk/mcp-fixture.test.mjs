import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { PILOT, TTL, syntheticPilotGrants } from "../alink-chatgpt-pilot-grants/grants.mjs";
import { MAX_BODY, startSyntheticPilotMcp } from "./mcp-fixture.mjs";
import { openPinnedSyntheticFile } from "./pinned-fixture.mjs";

const binding = { clientId: PILOT.clientId, redirectUri: PILOT.redirectUri, resource: PILOT.resource };
const consent = { deviceId: PILOT.deviceId, scope: PILOT.scope, folderKey: PILOT.folderKey };
const call = { name: "read_fixture", arguments: {} };
const rpc = { jsonrpc: "2.0", id: 1, method: "tools/call", params: call };
const rejectCode = status => error => error instanceof StreamableHTTPError && error.code === status;
const deny = value => assert.ok(value === false, "expected generic authorization denial");

async function fixture(t, { pinMarker = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "alink-pilot-sdk-"));
  const statePath = join(directory, "fixture.sqlite");
  const db = new DatabaseSync(statePath);
  let ownerDb, server, sdk, pinned;
  t.after(async () => {
    try { await sdk?.close(); }
    finally {
      try { await server?.close(); }
      finally {
        try { await pinned?.close(); }
        finally {
          ownerDb?.close();
          db.close();
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  });
  const owner = Object.freeze({});
  let time = 100_000;
  const endsAt = time + TTL.pilot;
  const opts = { db, owner, now: () => time, endsAt };
  const grants = syntheticPilotGrants(opts);
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const pending = grants.prepare({ ...binding, scope: PILOT.scope, codeChallengeMethod: "S256", codeChallenge });
  assert.ok(pending?.familyId);
  assert.equal(Object.keys(pending).length, 2); // No code before local consent.
  const { familyId } = pending;
  deny(grants.approve({}, { ...consent, familyId }));
  const approved = grants.approve(owner, { ...consent, familyId });
  assert.ok(approved?.code);
  const exchange = { ...binding, code: approved.code, codeVerifier };
  deny(grants.exchange({ ...exchange, resource: PILOT.resource + "/unapproved" }));
  deny(grants.exchange({ ...exchange, codeVerifier: randomBytes(32).toString("base64url") }));
  const ticket = grants.exchange(exchange);
  assert.ok(ticket?.accessToken);
  deny(grants.exchange(exchange));

  const marker = "ALINK_SYNTHETIC_PILOT_" + randomBytes(16).toString("hex");
  if (pinMarker) pinned = await openPinnedSyntheticFile(marker);
  server = await startSyntheticPilotMcp({ grants, marker, readFixture: pinned?.read });
  const fetchLocal = (input, init = {}) => {
    const target = new URL(input instanceof Request ? input.url : input);
    assert.ok(target.origin === server.origin, "the pilot client must not send requests outside the loopback port");
    const signal = AbortSignal.timeout(2500);
    return fetch(input, { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
  };
  const post = (message, { path = "/mcp", token = ticket.accessToken, headers = {} } = {}) =>
    fetchLocal(server.origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
      body: typeof message === "string" ? message : JSON.stringify(message),
    });
  return {
    server, marker, post, pinned,
    advance(delta) { time += delta; },
    revoke() {
      ownerDb ??= new DatabaseSync(statePath);
      return syntheticPilotGrants({ ...opts, db: ownerDb }).revoke(owner, familyId);
    },
    async client() {
      sdk = new Client({ name: PILOT.clientId, version: "0.0.0" });
      await sdk.connect(new StreamableHTTPClientTransport(new URL(server.origin + "/mcp"), {
        fetch: fetchLocal,
        requestInit: { headers: { Authorization: "Bearer " + ticket.accessToken } },
      }));
      return sdk;
    },
  };
}

test("S256-approved grant enables SDK read on loopback only; revoke denies next read and list on the same client",
    { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.post(rpc, { token: "" })).status, 401);
  assert.equal((await f.post(rpc, { token: "fixture-inert-owner-token" })).status, 403);
  for (const path of ["/", "/api/settings", "/authorize", "/token", "/mcp?fixture=yes"]) {
    assert.equal((await f.post(rpc, { path })).status, 404);
  }
  const sdk = await f.client();
  assert.deepEqual((await sdk.listTools()).tools.map(tool => tool.name), ["read_fixture"]);
  assert.ok((await sdk.callTool(call)).content[0].text === f.marker, "SDK returns the fixed synthetic marker");
  assert.equal(f.server.readCount(), 1);

  const syntheticInput = "fixture-extra-input";
  for (const [badMessage, headers] of [
    [{ ...rpc, params: { name: "write_fixture", arguments: {} } }],
    [{ ...rpc, params: { ...call, arguments: { file: syntheticInput } } }],
    [{ ...rpc, method: syntheticInput }],
    [{ ...rpc, id: syntheticInput }],
    [rpc, { "Mcp-Protocol-Version": syntheticInput }],
  ]) {
    const response = await f.post(badMessage, { headers });
    assert.equal(response.status, 400);
    const body = await response.text();
    assert.ok(!body.includes(syntheticInput) && !body.includes(f.marker));
    assert.equal(body, '{"error":"pilot request denied"}');
  }
  assert.equal((await f.post(" ".repeat(MAX_BODY + 1))).status, 413);
  assert.equal((await f.post('{"jsonrpc":"2.0","jsonrpc":"2.0"}')).status, 400);
  assert.equal((await f.post(rpc, { headers: { "Content-Type": "text/plain" } })).status, 415);
  assert.equal((await f.post(rpc, { headers: { Origin: "https://foreign.example.invalid" } })).status, 404);
  assert.equal(f.server.readCount(), 1);
  assert.ok(f.revoke());
  await assert.rejects(sdk.callTool(call), rejectCode(403));
  await assert.rejects(sdk.listTools(), rejectCode(403));
  assert.equal(f.server.readCount(), 1);
});

test("access expiry denies the same SDK client at the exact boundary without another marker read",
    { timeout: 12_000 }, async t => {
  const f = await fixture(t);
  const sdk = await f.client();
  f.advance(TTL.access - 1);
  assert.ok((await sdk.callTool(call)).content[0].text === f.marker);
  f.advance(1);
  await assert.rejects(sdk.callTool(call), rejectCode(403));
  await assert.rejects(sdk.listTools(), rejectCode(403));
  const body = await f.post(rpc, { headers: { "Mcp-Protocol-Version": LATEST_PROTOCOL_VERSION } });
  assert.equal(body.status, 403);
  assert.equal(f.server.readCount(), 1);
});

test("SDK reads the pinned synthetic object across pathname replacement and rejects altered bytes",
    { timeout: 12_000 }, async t => {
  const f = await fixture(t, { pinMarker: true });
  const sdk = await f.client();
  assert.equal((await sdk.callTool(call)).content[0].text, f.marker);

  const original = f.pinned.path + ".original";
  await rename(f.pinned.path, original);
  await writeFile(f.pinned.path, "X".repeat(f.marker.length), { flag: "wx", mode: 0o600 });
  assert.equal((await sdk.callTool(call)).content[0].text, f.marker);
  assert.equal(f.server.readCount(), 2);

  await writeFile(original, "Y".repeat(f.marker.length));
  const denied = await sdk.callTool(call);
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.content, [{ type: "text", text: "Pilot read denied" }]);
  assert.equal(f.server.readCount(), 2);
  assert.ok(f.revoke());
  await assert.rejects(sdk.callTool(call), rejectCode(403));
  await assert.rejects(sdk.listTools(), rejectCode(403));
  assert.equal(f.server.readCount(), 2);
});
