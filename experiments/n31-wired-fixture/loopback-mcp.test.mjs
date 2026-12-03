import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import Database from "better-sqlite3";
import { deviceConsent } from "../n32-device-consent/store.mjs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { AlinkPublicConnector } from "../../src/alink-public-connector.ts";
import { broker, fakeCloud, hash, secret } from "../n31-cloud-broker-prototype/mock-broker.mjs";
import { createCloudLinkDemo } from "../n31-cloud-link-prototype/model.mjs";

const MCP = "/mcp";
const WELL_KNOWN = "/.well-known/oauth-protected-resource/mcp";
const OWNER = "invited-fixture-owner";
const CLIENT = "fixture-client";
const FOLDER = "sample-project";

test("N31 mock invitation to a real scoped loopback MCP read and same-client denial after revoke", { timeout: 15000 }, async () => {
  const fixture = realpathSync.native(await mkdtemp(join(tmpdir(), "alink-n31-mcp-fixture-")));
  const folderPath = join(fixture, "sample-project");
  const file = join(folderPath, "sample.txt");
  const dbPath = join(fixture, "native-private.sqlite");
  let db, consent, durableId;
  const body = "Alink N31 synthetic sample; no personal documents.";
  const now = Date.now;
  const journal = { devices: new Map(), enrollments: new Map(), indexes: new Map(),
    invitedAccounts: new Set([OWNER]) };
  const provider = fakeCloud();
  const control = broker(journal, provider, now);
  const view = createCloudLinkDemo({ now });
  const deviceProof = secret();
  const begin = control.begin({ operation: randomBytes(16).toString("hex"), proofHash: hash(deviceProof).toString("hex") });
  let claimed, resolveFakeClosed, fakeChildStops = 0, loopbackProbe;
  const connector = new AlinkPublicConnector({
    deviceId: begin.id,
    expectedPublicHost: "d-" + begin.id + ".connect.alink.invalid",
    // This identity check models a private authenticated channel in-process; not wire/auth code.
    validateLease: async candidate => {
      assert.ok(claimed && candidate === claimed);
      return candidate;
    },
    startOwned: async lease => {
      assert.ok(lease.token.startsWith("MOCK_ONLY_") && lease.publicHost.endsWith(".invalid"));
      const closed = new Promise(resolve => { resolveFakeClosed = resolve; });
      provider.local.set(lease.deviceId, { generation: lease.generation, expiry: lease.expiresAt, running: true });
      return {
        closed,
        async stop() {
          fakeChildStops++;
          provider.local.get(lease.deviceId).running = false;
          resolveFakeClosed();
          await closed;
        },
      };
    },
  });
  // The fake provider consumes evidence from the exact local fixture. Provider resources
  // and public reachability remain simulated; this never resolves or loads a .invalid host.
  const providerReply = provider.reply.bind(provider);
  provider.reply = (device, path, time) => {
    const synthetic = providerReply(device, path, time);
    if (!loopbackProbe || (synthetic.resource && synthetic.resource !== loopbackProbe.resource)) return { status: 503 };
    return loopbackProbe[path] === synthetic.status ? synthetic : { status: 503 };
  };

  const bearer = secret(); // Deliberately independent from the broker/connector lease credential.
  let grantId, authority, resource, allowedFileReads = 0, requestCount = 0;
  const gateway = createServer((req, res) => {
    requestCount++;
    res.setHeader("Cache-Control", "no-store");
    if (!authority || req.headers.host !== authority) { res.writeHead(404).end(); return; }
    if (req.url === WELL_KNOWN && req.method === "GET") {
      // Metadata shape test only. No OAuth issuer, registration, authorization or token endpoint.
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ resource }));
      return;
    }
    if (req.url !== MCP || req.method !== "POST") { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== "Bearer " + bearer || !grantId) {
      res.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="' + resource.replace(/\/mcp$/, WELL_KNOWN) + '"' }).end();
      return;
    }
    // Re-evaluate current local consent for every request, not once at SDK initialization.
    if (!consent?.active(durableId, CLIENT, resource) ||
        !view.status().endpoint.verified) { res.writeHead(403).end(); return; }
    const mcp = new McpServer({ name: "alink-n31-loopback-fixture-only", version: "1.0.0" });
    mcp.registerTool("read_sample", { description: "Read one fixed synthetic fixture",
      inputSchema: { folder: z.string() } }, async ({ folder }) => {
      if (folder !== FOLDER || !consent?.allows(durableId, CLIENT, resource, folder, "read", folderPath)) {
        return { isError: true, content: [{ type: "text", text: "Fixture scope denied" }] };
      }
      const sample = await readFile(file, "utf8"); // No path from the client is used.
      allowedFileReads++;
      return { content: [{ type: "text", text: sample }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void mcp.close().catch(() => {}); });
    void (async () => {
      try {
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    })();
  });
  const sdk = new Client({ name: "n31-test-sdk-client", version: "1.0.0" });
  try {
    await mkdir(folderPath, { mode: 0o700 });
    await writeFile(file, body, { flag: "wx", mode: 0o600 });
    await new Promise((resolve, reject) => {
      gateway.once("error", reject);
      gateway.listen(0, "127.0.0.1", resolve);
    });
    assert.equal(gateway.address().address, "127.0.0.1");
    authority = "127.0.0.1:" + gateway.address().port;
    const local = "http://" + authority;
    const localFetch = (input, init = {}) => {
      const target = new URL(input instanceof Request ? input.url : input);
      assert.equal(target.origin, local, "fixture must not make an outside request");
      return fetch(input, { ...init, redirect: "error" });
    };

    assert.throws(() => control.approveBrowser("not-invited", begin.comparisonCode), /invitation required/);
    assert.equal(provider.tunnels.size, 0);
    control.approveBrowser(OWNER, begin.comparisonCode);
    assert.throws(() => control.claim(begin.id, secret()), /authentication failed/);
    claimed = control.claim(begin.id, deviceProof).privateLease;
    resource = "https://" + claimed.publicHost + MCP;
    assert.equal((await connector.connect(claimed)).phase, "running");
    assert.equal(connector.status().publicReady, false);
    view.observeConnector(connector.status().phase);
    view.observeBroker(control.acknowledge(begin.id, deviceProof, claimed.generation));
    assert.equal(view.status().endpoint.verified, false);
    assert.equal(view.status().endpoint.publicMcpUrl, undefined);
    assert.throws(() => view.request({ clientId: CLIENT, actions: ["read"] }), /端点验证/);

    const [anonymous, metadata, admin, tokenRoute] = await Promise.all([
      localFetch(local + MCP, { method: "POST", signal: AbortSignal.timeout(3000) }),
      localFetch(local + WELL_KNOWN, { signal: AbortSignal.timeout(3000) }),
      localFetch(local + "/api/settings", { signal: AbortSignal.timeout(3000) }),
      localFetch(local + "/oauth/token", { signal: AbortSignal.timeout(3000) }),
    ]);
    assert.equal(anonymous.status, 401);
    assert.equal(metadata.status, 200);
    const metadataDoc = await metadata.json();
    assert.equal(metadataDoc.resource, resource);
    assert.ok(anonymous.headers.get("www-authenticate")?.includes(claimed.publicHost + WELL_KNOWN));
    assert.equal(admin.status, 404);
    assert.equal(tokenRoute.status, 404);
    loopbackProbe = { resource: metadataDoc.resource, [MCP]: anonymous.status,
      [WELL_KNOWN]: metadata.status, "/api/settings": admin.status };

    const observed = control.heartbeat(begin.id, deviceProof, claimed.generation);
    assert.equal(observed.mode, "mock");
    view.observeBroker(observed);
    assert.equal(view.status().endpoint.publicMcpUrl, resource);
    assert.equal(connector.status().publicReady, false, "fixture proof is not public readiness");
    assert.ok(!JSON.stringify({ observed, view: view.status(), connector: connector.status() }).includes(claimed.token));
    assert.ok(!control.claim(begin.id, deviceProof).privateLease);

    const pending = view.request({ clientId: CLIENT, actions: ["read", "list_directory"] });
    const stillNotGranted = await localFetch(local + MCP, { method: "POST",
      headers: { Authorization: "Bearer " + bearer }, signal: AbortSignal.timeout(3000) });
    assert.equal(stillNotGranted.status, 401);
    const allowed = view.approve({ id: pending.id, verificationCode: pending.verificationCode,
      scopes: [{ folderId: FOLDER, actions: ["read"] }] });
    grantId = allowed.id;
    const binding = { deviceId: begin.id, proof: deviceProof, resource };
    db = new Database(dbPath);
    consent = deviceConsent(db, binding);
    consent.enroll();
    durableId = consent.approve(CLIENT, allowed.scopes.map(scope => {
      assert.equal(scope.folderId, FOLDER); // local picker, never take a path from the remote caller
      return { ...scope, localPath: folderPath };
    }));
    assert.equal(view.tryFixtureCall({ id: grantId, folderId: FOLDER, action: "list_directory" }).allowed, false);

    await sdk.connect(new StreamableHTTPClientTransport(new URL(local + MCP), {
      fetch: localFetch,
      requestInit: { headers: { Authorization: "Bearer " + bearer } },
    }));
    assert.deepEqual((await sdk.listTools()).tools.map(tool => tool.name), ["read_sample"]);
    const before = await sdk.callTool({ name: "read_sample", arguments: { folder: FOLDER } });
    assert.deepEqual(before.content, [{ type: "text", text: body }]);
    assert.equal((await sdk.callTool({ name: "read_sample", arguments: { folder: "sample-notes" } })).isError, true);
    assert.equal(allowedFileReads, 1);
    // Deny a database outage rather than using cached approval or aborting the HTTP handler.
    db.close();
    const requestsWhileAvailable = requestCount;
    await assert.rejects(sdk.callTool({ name: "read_sample", arguments: { folder: FOLDER } }),
      error => error instanceof StreamableHTTPError && error.code === 403);
    assert.ok(requestCount > requestsWhileAvailable);
    assert.equal(allowedFileReads, 1, "no file access while the store is unavailable");
    // A fresh DB connection has no in-memory grant cache. Same authenticated client still works.
    db = new Database(dbPath);
    consent = deviceConsent(db, binding);
    const afterRestart = await sdk.callTool({ name: "read_sample", arguments: { folder: FOLDER } });
    assert.deepEqual(afterRestart.content, [{ type: "text", text: body }]);
    assert.equal(allowedFileReads, 2);
    // Independent owner-local connection commits revocation; running gateway sees it on next request.
    const ownerDb = new Database(dbPath);
    try { assert.ok(deviceConsent(ownerDb, binding).revoke(durableId)); } finally { ownerDb.close(); }
    assert.ok(view.status().grants.some(g => g.id === grantId && g.status === "approved"),
      "stale UI must not allow access after durable local revocation");
    const requestsBefore = requestCount;
    await assert.rejects(sdk.callTool({ name: "read_sample", arguments: { folder: FOLDER } }), error => error instanceof StreamableHTTPError && error.code === 403);
    assert.ok(requestCount > requestsBefore, "same initialized client's request was checked by real HTTP gateway");
    assert.equal(allowedFileReads, 2, "no file access happens after revoke");

    await connector.disconnect();
    assert.equal(fakeChildStops, 1);
    assert.equal(connector.status().phase, "idle");
    view.observeConnector(connector.status().phase);
    view.observeBroker(control.disableLocal(begin.id, deviceProof));
    assert.equal(view.status().endpoint.publicMcpUrl, undefined);
    assert.equal(provider.tunnels.size + provider.ingress.size + provider.dns.size, 0);
  } finally {
    await Promise.allSettled([sdk.close(), connector.disconnect()]);
    try {
      if (gateway.listening) {
        await new Promise((resolve, reject) => {
          gateway.close(error => error ? reject(error) : resolve());
          gateway.closeAllConnections();
        });
      }
    } finally {
      if (db?.open) db.close();
      await rm(fixture, { recursive: true, force: true });
    }
  }
});
