import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PILOT, TTL, syntheticPilotGrants } from "../alink-chatgpt-pilot-grants/grants.mjs";
import { exactHost, listenLoopback, startOAuthLoopback } from "./oauth-loopback.mjs";

const opaque = () => randomBytes(32).toString("hex");
const callbackPath = "/fixture-callback";
const tool = { name: "read_fixture", arguments: {} };
const requestBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: tool });
const denyStatus = status => error => error instanceof StreamableHTTPError && error.code === status;
const localTimeout = other => other ? AbortSignal.any([other, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500);

test("HTTP discovery, exact S256 callback and token exchange, then real SDK marker/read revocation", { timeout: 12_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-pilot-http-"));
  const path = join(root, "fixture.sqlite");
  let db = new DatabaseSync(path);
  let ownerDb, edge, clientListener, sdk;
  t.after(async () => {
    try {
      const results = await Promise.allSettled([sdk?.close(), edge?.close(), clientListener?.close()]);
      if (results.some(result => result.status === "rejected")) throw Error("fixture teardown did not complete");
    }
    finally { ownerDb?.close(); db.close(); await rm(root, { recursive: true, force: true }); }
  });
  const owner = Object.freeze({});
  let time = 10_000;
  const endsAt = time + TTL.pilot;
  const options = { owner, endsAt, now: () => time };

  // The synthetic OAuth client owns this second, exact loopback callback.
  const expectedState = opaque();
  let returnedCode;
  clientListener = await listenLoopback((req, res) => {
    if (!exactHost(req, clientListener.origin) || req.method !== "GET" || !req.url.startsWith(callbackPath + "?"))
      return res.writeHead(404).end();
    const url = new URL(req.url, clientListener.origin);
    const values = url.searchParams;
    if (returnedCode || values.size !== 3 || values.getAll("code").length !== 1 || values.getAll("state").length !== 1 ||
        values.getAll("iss").length !== 1 || values.get("state") !== expectedState || values.get("iss") !== edge.origin ||
        !/^MOCK_PILOT_CODE_[a-f0-9]{64}$/.test(values.get("code"))) return res.writeHead(400).end();
    returnedCode = values.get("code");
    res.writeHead(204).end();
  });
  const callback = clientListener.origin + callbackPath;
  const marker = "ALINK_SYNTHETIC_PILOT_" + randomBytes(16).toString("hex");
  edge = await startOAuthLoopback({ ...options, db, callback, marker });
  const resource = edge.origin + "/mcp";
  const allowed = new Set([edge.origin, clientListener.origin]);
  const localFetch = (input, init = {}) => {
    const target = new URL(input instanceof Request ? input.url : input);
    assert.ok(allowed.has(target.origin), "no non-loopback connections in this fixture");
    const headers = new Headers(init.headers);
    headers.set("Connection", "close");
    return fetch(input, { ...init, headers, redirect: "manual", signal: localTimeout(init.signal) });
  };
  const postMcp = () => localFetch(resource, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: requestBody });
  const anonymous = await postMcp();
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), "no-store");
  const metadata = anonymous.headers.get("www-authenticate")?.match(/^Bearer resource_metadata="([^"]+)"$/)?.[1];
  assert.equal(metadata, edge.origin + "/.well-known/oauth-protected-resource/mcp");
  const protectedResource = await (await localFetch(metadata)).json();
  assert.equal(protectedResource.resource, resource);
  assert.deepEqual(protectedResource.authorization_servers, [edge.origin]);
  const info = await (await localFetch(protectedResource.authorization_servers[0] + "/.well-known/oauth-authorization-server")).json();
  assert.equal(info.issuer, edge.origin);
  assert.equal(info.authorization_endpoint, edge.origin + "/authorize");
  assert.equal(info.token_endpoint, edge.origin + "/token");
  assert.deepEqual(info.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(info.grant_types_supported, ["authorization_code"]);
  assert.equal(info.authorization_response_iss_parameter_supported, true);

  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const request = { response_type: "code", client_id: PILOT.clientId, redirect_uri: callback, resource,
    scope: PILOT.scope, state: expectedState, code_challenge_method: "S256", code_challenge: codeChallenge };
  const authorize = data => localFetch(info.authorization_endpoint + "?" + new URLSearchParams(data).toString());
  for (const invalid of [
    { client_id: "other-test-client" }, { resource: resource + "/other" }, { redirect_uri: callback + "/other" },
    { code_challenge_method: "plain" },
  ]) {
    const rejected = await authorize({ ...request, ...invalid });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get("location"), null);
  }
  const staged = await authorize(request);
  assert.equal(staged.status, 200);
  assert.equal(staged.headers.get("location"), null);
  const pending = await staged.json();
  assert.deepEqual(Object.keys(pending).sort(), ["continuation", "mode", "status"]);
  assert.equal(pending.status, "pending_consent");
  assert.equal((await authorize({ continuation: pending.continuation })).status, 403);
  assert.ok(edge.approveLocal({}, pending.continuation) === false);
  const family = edge.approveLocal(owner, pending.continuation);
  assert.ok(family);
  const redirect = await authorize({ continuation: pending.continuation });
  assert.equal(redirect.status, 302);
  const location = new URL(redirect.headers.get("location"));
  assert.equal(location.origin + location.pathname, callback);
  assert.equal(location.searchParams.get("iss"), info.issuer);
  // Exercise an ordinary stale client transaction without forwarding its code.
  const stale = new URL(callback);
  stale.searchParams.set("state", opaque());
  stale.searchParams.set("iss", info.issuer);
  stale.searchParams.set("code", "MOCK_PILOT_CODE_" + "0".repeat(64));
  assert.equal((await localFetch(stale)).status, 400);
  assert.equal(returnedCode, undefined);
  stale.searchParams.set("state", expectedState);
  stale.searchParams.set("iss", clientListener.origin);
  assert.equal((await localFetch(stale)).status, 400);
  assert.equal(returnedCode, undefined);
  assert.equal((await localFetch(location)).status, 204);
  assert.equal((await localFetch(location)).status, 400);
  assert.ok(returnedCode);
  assert.equal((await authorize({ continuation: pending.continuation })).status, 403);

  const exchange = { grant_type: "authorization_code", client_id: PILOT.clientId, redirect_uri: callback,
    resource, code: returnedCode, code_verifier: codeVerifier };
  const redeem = data => localFetch(info.token_endpoint, { method: "POST", body: new URLSearchParams(data) });
  for (const invalid of [
    { client_id: "other-test-client" }, { resource: resource + "/other" }, { redirect_uri: callback + "/other" },
    { code_verifier: randomBytes(32).toString("base64url") },
  ]) {
    const bad = await redeem({ ...exchange, ...invalid });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: "invalid_grant" });
  }
  const minted = await redeem(exchange);
  assert.equal(minted.status, 200);
  assert.equal(minted.headers.get("cache-control"), "no-store");
  const token = await minted.json();
  assert.ok(token?.access_token && token.token_type === "Bearer", "bearer issued only after valid callback and verifier");
  assert.equal(token.scope, PILOT.scope);
  assert.equal(token.expires_in, TTL.access / 1_000);
  assert.equal(token.refresh_token, undefined);
  assert.equal((await redeem(exchange)).status, 400);
  assert.equal((await localFetch(edge.origin + "/register", { method: "POST" })).status, 404);
  assert.equal((await localFetch(edge.origin + "/api/settings")).status, 404);

  sdk = new Client({ name: PILOT.clientId, version: "0.0.0" });
  await sdk.connect(new StreamableHTTPClientTransport(new URL(resource), {
    fetch: localFetch, requestInit: { headers: { Authorization: "Bearer " + token.access_token } },
  }));
  assert.deepEqual((await sdk.listTools()).tools.map(item => item.name), ["read_fixture"]);
  assert.ok((await sdk.callTool(tool)).content[0].text === marker, "only the harmless fixture marker is returned");
  assert.equal(edge.readCount(), 1);
  const issuerOrigin = edge.origin;
  await edge.close();
  db.close();
  db = new DatabaseSync(path);
  edge = await startOAuthLoopback({ ...options, db, callback, marker, issuerOrigin });
  assert.equal(edge.origin, issuerOrigin);
  assert.ok((await sdk.callTool(tool)).content[0].text === marker,
    "the original SDK bearer still works after reopening exact issuer, resource and callback");
  ownerDb = new DatabaseSync(path);
  assert.ok(syntheticPilotGrants({ ...options, db: ownerDb }).revoke(owner, family));
  await assert.rejects(sdk.callTool(tool), denyStatus(403));
  await assert.rejects(sdk.listTools(), denyStatus(403));
  assert.equal(edge.readCount(), 1);

  time = endsAt;
  assert.equal((await postMcp()).status, 404);
  assert.equal((await localFetch(metadata)).status, 404);
  await assert.rejects(sdk.callTool(tool), denyStatus(404));
  await edge.close();
  await assert.rejects(postMcp(), error => error instanceof TypeError);
  assert.equal(edge.readCount(), 1);
});

test("wire registrations are distinct and durable; an unbound ledger cannot import prior families",
    { timeout: 12_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "alink-pilot-wire-binding-"));
  const people = [{ owner: {} }, { owner: {} }, { owner: {} }];
  const marker = "ALINK_SYNTHETIC_PILOT_" + randomBytes(16).toString("hex");
  const now = () => 10_000;
  const endsAt = now() + TTL.pilot;
  t.after(async () => {
    try {
      const settled = await Promise.allSettled(people.flatMap(f => [f.edge?.close(), f.callbackServer?.close()]));
      if (settled.some(result => result.status === "rejected")) throw Error("fixture teardown did not complete");
    } finally {
      for (const f of people) if (f.db?.isOpen) f.db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  for (const [index, f] of people.entries()) {
    f.path = join(root, "fixture" + index + ".sqlite");
    f.db = new DatabaseSync(f.path);
    f.callbackServer = await listenLoopback((_req, res) => res.writeHead(404).end());
    f.callback = f.callbackServer.origin + callbackPath;
  }
  const options = (f, extra = {}) => ({ db: f.db, owner: f.owner, callback: f.callback, marker, now, endsAt, ...extra });
  const [first, second, legacy] = people;
  first.edge = await startOAuthLoopback(options(first));
  second.edge = await startOAuthLoopback(options(second));
  const firstOrigin = first.edge.origin;
  assert.notEqual(firstOrigin, second.edge.origin);
  assert.notEqual(first.callback, second.callback);
  await first.edge.close();
  first.db.close();
  first.db = new DatabaseSync(first.path);

  await assert.rejects(startOAuthLoopback(options(first, { issuerOrigin: second.edge.origin })),
    /wire registration mismatch/);
  await assert.rejects(startOAuthLoopback(options(first, { issuerOrigin: firstOrigin, callback: second.callback })),
    /wire registration mismatch/);
  await assert.rejects(startOAuthLoopback(options(first)), /wire registration mismatch/);
  first.edge = await startOAuthLoopback(options(first, { issuerOrigin: firstOrigin }));
  assert.equal(first.edge.origin, firstOrigin);

  const firstGrants = syntheticPilotGrants(options(first));
  const fixed = { clientId: PILOT.clientId, redirectUri: PILOT.redirectUri, resource: PILOT.resource };
  const verifier = randomBytes(32).toString("base64url");
  const request = { ...fixed, scope: PILOT.scope, codeChallengeMethod: "S256",
    codeChallenge: createHash("sha256").update(verifier).digest("base64url") };
  const pending = firstGrants.prepare(request);
  const { code } = firstGrants.approve(first.owner, { ...pending, deviceId: PILOT.deviceId,
    folderKey: PILOT.folderKey, scope: PILOT.scope });
  const { accessToken } = firstGrants.exchange({ ...fixed, code, codeVerifier: verifier });
  const readWithFirstBearer = edge => fetch(edge.origin + "/mcp", { method: "POST", body: requestBody,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      Authorization: "Bearer " + accessToken }, signal: localTimeout(), redirect: "error" });
  assert.equal((await readWithFirstBearer(first.edge)).status, 200);
  assert.equal((await readWithFirstBearer(second.edge)).status, 403);
  assert.equal(second.edge.readCount(), 0);

  const grants = syntheticPilotGrants(options(legacy));
  assert.ok(grants.prepare({ clientId: PILOT.clientId, redirectUri: PILOT.redirectUri,
    resource: PILOT.resource, scope: PILOT.scope, codeChallengeMethod: "S256",
    codeChallenge: createHash("sha256").update(opaque()).digest("base64url") }));
  await assert.rejects(startOAuthLoopback(options(legacy)), /unbound grant store is not empty/);
});
