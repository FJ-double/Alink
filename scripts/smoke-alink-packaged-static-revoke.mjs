// Packaged stock static-token restart witness: no browser, public route or DB mutation.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function witnessPackagedStaticRevoke({ lab, app, admin, mcp, localGrant, restart }) {
  const marker = "ALINK_REVOCATION_" + randomBytes(16).toString("hex");
  const folder = join(lab, "read-only-fixture"), path = join(folder, "sentinel.txt");
  await mkdir(folder, { mode: 0o700 });
  await writeFile(path, marker, { mode: 0o600, flag: "wx" });
  assert.ok(await realpath(folder) === folder && await realpath(path) === path, "Approved fixture is not physical");
  for (const address of [admin, mcp]) {
    const u = new URL(address);
    assert.ok(u.protocol === "http:" && u.hostname === "127.0.0.1" && u.origin === address, "Non-loopback witness endpoint");
  }
  const request = async (input, init = {}, expectOrigin) => {
    const u = new URL(input instanceof Request ? input.url : input);
    assert.ok(u.origin === expectOrigin && !u.username && !u.password, "Witness refused non-loopback route");
    const options = { ...init, redirect: "error", signal: AbortSignal.timeout(3000) };
    if (init.signal) options.signal = AbortSignal.any([init.signal, options.signal]);
    try { return await fetch(input, options); } catch { throw Error("Loopback witness request failed"); }
  };
  const pair = async () => {
    const u = new URL(localGrant());
    assert.ok(u.origin === admin && u.pathname === "/" && !u.search && /^#pair=[A-Za-z0-9_-]{24,256}$/.test(u.hash), "Invalid fixture grant");
    const hs = { Origin: admin, "X-Alink-Local-UI": "1", "Content-Type": "application/json" };
    const exchanged = await request(admin + "/api/local-ui/exchange", {
      method: "POST", headers: hs, body: JSON.stringify({ grant: u.hash.slice(6) }),
    }, admin);
    assert.equal(exchanged.status, 200);
    const { session } = await exchanged.json();
    assert.ok(typeof session === "string" && session.length >= 16, "Missing isolated admin session");
    return async (route, method = "GET", body, expected = 200) => {
      const response = await request(admin + "/api/" + route, { method,
        headers: { ...hs, Authorization: "Bearer " + session },
        body: body === undefined ? undefined : JSON.stringify(body),
      }, admin);
      assert.equal(response.status, expected, "Stock admin request did not match");
      return response.json();
    };
  };
  const api = await pair();
  const settings = await api("settings");
  assert.ok(Array.isArray(settings.active.roots) && settings.active.roots.length === 0, "Initial root policy is not empty");
  const setup = { revision: settings.revision, directory: folder };
  const preview = await api("setup", "POST", setup, 409);
  assert.equal(preview.code, "ROOT_ACCESS_REVIEW_REQUIRED");
  assert.ok(preview.review.oauthClients && typeof preview.review.id === "string", "Missing exact directory review");
  const saved = await api("setup", "POST", { ...setup, accessReview: preview.review.id });
  assert.equal(saved.restartRequired, true);
  await api("service", "POST", { action: "restart" });
  const configured = async manage => {
    const settings = await manage("settings");
    assert.ok(settings.active.roots.length === 1 && settings.active.roots[0] === folder, "Unexpected active roots");
    assert.equal(settings.agentsEnabled, false);
  };
  await configured(api);
  const issue = async name => {
    const result = await api("tokens", "POST", { name, allowedTools: ["read"] }, 201);
    assert.ok(typeof result.id === "string" && typeof result.token === "string" && result.token.length >= 16, "Missing fixture credential");
    return result;
  };
  const revoked = await issue("packaged disposable revoke witness");
  const control = await issue("packaged disposable control witness");
  assert.ok(revoked.id !== control.id && revoked.token !== control.token, "Fixture credentials must be independent");
  const sdk = part => import(pathToFileURL(join(app, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "client", part)).href);
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([sdk("index.js"), sdk("streamableHttp.js")]);
  const buildClient = token => {
    const events = [];
    const client = new Client({ name: "isolated packaged MCP witness", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(mcp + "/mcp"), {
      fetch: async (input, init) => {
        const res = await request(input, init, mcp);
        events.push({ status: res.status, invalid: /^Bearer .*invalid_token/.test(res.headers.get("www-authenticate") ?? "") });
        return res;
      }, requestInit: { headers: { Authorization: "Bearer " + token } },
    });
    return { client, transport, events };
  };
  const read = async ({ client }) => {
    const tools = (await client.listTools(undefined, { timeout: 5000 })).tools.map(tool => tool.name);
    assert.deepEqual(tools, ["read"]);
    const reply = await client.callTool({ name: "read", arguments: { path } }, undefined, { timeout: 5000 });
    assert.ok(!reply.isError && JSON.stringify(reply).includes(marker), "Approved sentinel was not returned");
  };
  const connect = ({ client, transport }) => client.connect(transport, { timeout: 5000 });
  const denied = ({ events }) => assert.ok(events.some(e => e.status === 401 && e.invalid), "Fresh HTTP invalid_token challenge not observed");
  const close = ({ client }) => client.close();
  const before = [buildClient(revoked.token), buildClient(control.token)];
  try {
    for (const client of before) { await connect(client); await read(client); }
    assert.equal((await api("tokens/" + encodeURIComponent(revoked.id), "DELETE")).revoked, true);
    before[0].events.length = 0;
    await assert.rejects(before[0].client.callTool({ name: "read", arguments: { path } }, undefined, { timeout: 5000 }));
    denied(before[0]);
  } finally { await Promise.allSettled(before.map(close)); }
  await restart();
  await configured(await pair());
  const after = [buildClient(revoked.token), buildClient(control.token)];
  try {
    await connect(after[1]);
    await read(after[1]);
    await assert.rejects(connect(after[0]));
    denied(after[0]);
  } finally { await Promise.allSettled(after.map(close)); }
  console.log("ALINK_PACKAGED_STATIC_REVOKE_RESTART_OK: stock owned runtime restarted; control read and revoked HTTP 401");
}
