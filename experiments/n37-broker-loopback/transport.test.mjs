import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { enrollmentFlow } from "../n36-broker-enrollment/flow.mjs";
import { MAX_BODY_BYTES, startEnrollmentFixture } from "./transport.mjs";

async function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "alink-n37-transport-")));
  let peer, localDb, brokerDb;
  t.after(async () => {
    try { await peer?.close(); }
    finally {
      localDb?.close(); brokerDb?.close();
      rmSync(root, { force: true, recursive: true });
    }
  });
  const folders = new Map(Object.entries({ sample: join(root, "sample"), notes: join(root, "notes") }));
  for (const directory of folders.values()) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, "sample.txt"), "fixture " + directory.split(/[\\/]/).at(-1), { mode: 0o600 });
  }
  const device = "3".repeat(32);
  const audience = "https://d-" + device + ".connect.alink.invalid/mcp";
  const proof = randomBytes(32).toString("base64url");
  const owner = "fixture-owner";
  const client = "fixture-client";
  localDb = new Database(join(root, "native.sqlite"));
  brokerDb = new Database(join(root, "broker.sqlite"));
  const flow = enrollmentFlow({ localDb, brokerDb, binding: { deviceId: device, proof, resource: audience }, ownerId: owner,
    localRegistry: folders });
  flow.install();
  const reads = [];
  let failRead = false;
  peer = await startEnrollmentFixture({ flow, owner, device, client, audience, folders: folders.keys(),
    readFixture(folder) {
      if (failRead) throw Error("synthetic filesystem failure at " + folders.get(folder));
      reads.push(folder);
      return readFileSync(join(folders.get(folder), "sample.txt"), "utf8");
    } });
  const fetchLocal = (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.ok(url.origin === peer.origin, "fixture must not make a non-loopback request");
    return fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(3000) });
  };
  const post = (path, role, body, options = {}) => fetchLocal(peer.origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(role ? { Authorization: "Bearer " + peer.credentials[role] } : {}),
      ...(options.headers || {}) },
    body: options.raw ? body : JSON.stringify(body),
  });
  return { ...peer, client, audience, proof, root, reads, post, fetchLocal, failFixtureRead() { failRead = true; } };
}

test("N37 localhost device pairing, owner consent and cloud MCP SDK scoped read followed by revoke", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const begin = await f.post("/fixture/begin", "device", { client: f.client });
  assert.equal(begin.status, 201);
  assert.equal(begin.headers.get("cache-control"), "no-store");
  const { id, code, expiresAt } = await begin.json();
  assert.ok(expiresAt > Date.now());
  assert.equal((await f.post("/fixture/redeem", "client", { id, code })).status, 403, "unconfirmed device");
  assert.equal((await f.post("/fixture/approve", "client", { id, code, folder: "sample" })).status, 403);
  assert.equal((await f.post("/fixture/approve", "owner", { id, code, folder: "sample" })).status, 200);
  const ready = await f.post("/fixture/redeem", "client", { id, code });
  assert.equal(ready.status, 201);
  const { mode, resource, fixtureSession } = await ready.json();
  assert.equal(mode, "mock");
  assert.equal(resource, f.audience);
  assert.equal((await f.post("/fixture/redeem", "client", { id, code })).status, 403, "consumed code");
  assert.equal((await f.post("/mcp", "client", { jsonrpc: "2.0", id: 1, method: "initialize" })).status, 403);

  const sdk = new Client({ name: "fixture-sdk-client", version: "0.0.0" });
  try {
    await sdk.connect(new StreamableHTTPClientTransport(new URL(f.origin + "/mcp"), {
      fetch: f.fetchLocal,
      requestInit: { headers: { Authorization: "Bearer " + fixtureSession } },
    }));
    assert.deepEqual((await sdk.listTools()).tools.map(tool => tool.name), ["read_sample"]);
    assert.deepEqual((await sdk.callTool({ name: "read_sample", arguments: { folder: "sample" } })).content,
      [{ type: "text", text: "fixture sample" }]);
    assert.ok((await sdk.callTool({ name: "read_sample", arguments: { folder: "notes" } })).isError);
    await assert.rejects(sdk.callTool({ name: "read_sample", arguments: { folder: "sample", path: "sample.txt" } }),
      error => error instanceof StreamableHTTPError && error.code === 400);
    const marker = "synthetic-n37-private-marker";
    const rpc = { jsonrpc: "2.0", id: 700, method: "tools/call" };
    const tool = { name: "read_sample", arguments: { folder: "sample" } };
    for (const [body, unsafeHeaders] of [
      [{ ...rpc, params: { ...tool, name: marker } }],
      [{ ...rpc, params: { ...tool, arguments: { ...tool.arguments, [marker]: "fixture" } } }],
      [{ ...rpc, params: tool, id: marker }],
      [{ ...rpc, method: marker, params: tool }],
      [{ ...rpc, params: tool }, { "Mcp-Protocol-Version": marker }],
    ]) {
      const denied = await f.post("/mcp", undefined, body, { headers: {
        Authorization: "Bearer " + fixtureSession, Accept: "application/json, text/event-stream", ...unsafeHeaders,
      } });
      assert.equal(denied.status, 400);
      const text = await denied.text();
      assert.ok(!text.includes(marker));
      assert.deepEqual(JSON.parse(text), { error: "invalid request" });
    }
    assert.deepEqual(f.reads, ["sample"]);
    f.failFixtureRead();
    const unavailable = await sdk.callTool({ name: "read_sample", arguments: { folder: "sample" } });
    assert.ok(unavailable.isError);
    assert.deepEqual(unavailable.content, [{ type: "text", text: "Fixture unavailable" }]);
    assert.equal((await f.post("/fixture/revoke", "device", { id })).status, 403);
    assert.equal((await f.post("/fixture/revoke", "owner", { id })).status, 200);
    await assert.rejects(sdk.callTool({ name: "read_sample", arguments: { folder: "sample" } }),
      error => error instanceof StreamableHTTPError && error.code === 403);
    await assert.rejects(sdk.listTools(), error => error instanceof StreamableHTTPError && error.code === 403);
    assert.deepEqual(f.reads, ["sample"]);
  } finally { await sdk.close(); }
});

test("N37 bounds JSON, enforces roles and rejects caller-chosen identities or origins without echo", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const begin = async (role, body, options) => f.post("/fixture/begin", role, body, options);
  const generic = async (response, status, error) => {
    const r = await response;
    assert.equal(r.status, status);
    assert.deepEqual(await r.json(), { error });
  };
  await generic(begin(null, { client: f.client }), 401, "fixture identity required");
  await generic(begin(null, { client: f.client }, { headers: { Authorization: "Bearer wrong-fixture-id" } }),
    401, "fixture identity required");
  await generic(begin("owner", { client: f.client }), 403, "denied");
  await generic(begin("device", { client: "different-client" }), 403, "denied");
  await generic(begin("device", { client: f.client, owner: "other-owner" }), 400, "invalid request");
  await generic(begin("device", { client: f.client }, { headers: { Origin: "http://example.invalid" } }), 404, "not found");
  await generic(begin("device", { client: f.client }, { headers: { "Content-Type": "text/plain" } }), 415, "invalid request");
  await generic(begin("device", '{"client":', { raw: true }), 400, "invalid request");
  await generic(begin("device", '{"client":"fixture-client","client":"fixture-client"}', { raw: true }), 400, "invalid request");
  await generic(begin("device", { client: "s".repeat(MAX_BODY_BYTES) }), 413, "invalid request");

  // Chunked uploads have no declared length; the same byte bound applies.
  const chunked = await new Promise((resolve, reject) => {
    const req = request(new URL("/fixture/begin", f.origin), { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + f.credentials.device } }, res => {
      let body = ""; res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve([res.statusCode, JSON.parse(body)]));
    });
    req.on("error", reject);
    req.write(" ".repeat(MAX_BODY_BYTES)); req.end("{}");
  });
  assert.deepEqual(chunked, [413, { error: "invalid request" }]);

  const ready = await begin("device", { client: f.client });
  assert.equal(ready.status, 201, "server remains available after invalid requests");
  const { id, code } = await ready.json();
  await generic(f.post("/fixture/approve", "owner", { id, code, folder: "sample", path: f.root }), 400, "invalid request");
  await generic(f.post("/fixture/redeem", "client", { id, code, proof: f.proof }), 400, "invalid request");
  await generic(f.post("/fixture/approve", "owner", { id, code, folder: "missing" }), 403, "denied");
  await generic(f.post("/fixture/redeem", "client", { id, code }), 403, "denied");
  assert.deepEqual(f.reads, []);
});
