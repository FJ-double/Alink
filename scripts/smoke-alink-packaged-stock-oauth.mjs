// Packaged stock OAuth/PKCE witness. No public transport or buyer activation.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function witnessPackagedOAuth({ lab, app, admin, mcp, localGrant, fixtureOwner, stage, folderRemoval }) {
  for (const address of [admin, mcp]) {
    const u = new URL(address);
    assert.ok(u.protocol === "http:" && u.hostname === "127.0.0.1" && u.origin === address, "Non-loopback witness endpoint");
  }
  assert.ok(admin !== mcp, "Fixture endpoints must be distinct");
  const allowed = join(lab, "oauth-read-fixture"), path = join(allowed, "sentinel.txt");
  const outside = join(lab, "outside-approval.txt");
  const marker = "ALINK_OAUTH_FIXTURE_" + randomBytes(16).toString("hex");
  const outsideMarker = "ALINK_OAUTH_OUTSIDE_" + randomBytes(16).toString("hex");
  await mkdir(allowed, { mode: 0o700 });
  await writeFile(path, marker, { mode: 0o600, flag: "wx" });
  await writeFile(outside, outsideMarker, { mode: 0o600, flag: "wx" });
  assert.ok(await realpath(allowed) === allowed && await realpath(path) === path && await realpath(outside) === outside,
    "Expected physical synthetic files");

  const req = async (input, init = {}, expectedOrigin, manual = false) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.ok(url.origin === expectedOrigin && !url.username && !url.password && !url.hash, "Unapproved fixture destination");
    const time = AbortSignal.timeout(3500);
    try {
      return await fetch(input, { ...init, redirect: manual ? "manual" : "error", signal: init.signal ? AbortSignal.any([init.signal,time]) : time });
    } catch { throw Error("Packaged OAuth fixture request did not complete"); }
  };
  const responseJson = async (res, status) => {
    assert.equal(res.status, status, "Fixture response status did not match");
    return res.json();
  };
  stage("stock-folder-consent");
  const pair = async acquire => {
    const grant = new URL(acquire());
    assert.ok(grant.origin === admin && grant.pathname === "/" && !grant.search && /^#pair=[A-Za-z0-9_-]{24,256}$/.test(grant.hash),
      "Fixture pairing grant invalid");
    const uiHeaders = { Origin: admin, "X-Alink-Local-UI": "1", "Content-Type": "application/json" };
    const { session } = await responseJson(await req(admin + "/api/local-ui/exchange", { method: "POST",
      headers: uiHeaders, body: JSON.stringify({ grant: grant.hash.slice(6) }) }, admin), 200);
    assert.ok(typeof session === "string" && session.length >= 16, "Fixture management session unavailable");
    return async (route, method = "GET", body, status = 200) => responseJson(await req(admin + "/api/" + route, {
    method, headers: { ...uiHeaders, Authorization: "Bearer " + session },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, admin), status);
  };
  const api = await pair(localGrant);
  const initial = await api("settings");
  assert.ok(initial.setupAvailable && initial.active.roots.length === 0, "Expected unused fixture profile");
  const choice = { revision: initial.revision, directory: allowed };
  const preview = await api("setup", "POST", choice, 409);
  assert.ok(preview.code === "ROOT_ACCESS_REVIEW_REQUIRED" && preview.review.oauthClients && typeof preview.review.id === "string",
    "Expected explicit stock OAuth file-scope confirmation");
  const save = await api("setup", "POST", { ...choice, accessReview: preview.review.id });
  assert.equal(save.restartRequired, true);
  await api("service", "POST", { action: "restart" });
  const readOnly = ["list_directory", "list_roots", "read", "search"];
  const granted = await api("settings");
  const rule = granted.rootRules.length === 1 ? granted.rootRules[0] : {};
  assert.ok(granted.restartRequired === false && granted.agentsEnabled === false &&
    granted.active.roots.length === 1 && granted.active.roots[0] === allowed && rule.path === allowed &&
    rule.read === true && [rule.write, rule.delete, rule.shell, rule.agent].every(v => v === false), "Fixture root is not exclusively read-only");
  assert.deepEqual([...granted.active.allowedTools].sort(), readOnly);

  stage("stock-oauth-discovery-and-registration");
  const resource = mcp + "/mcp";
  const metadataUrl = mcp + "/.well-known/oauth-protected-resource/mcp";
  const loggedOut = await req(resource, { method: "POST", headers: {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }, mcp);
  assert.equal(loggedOut.status, 401);
  assert.ok((loggedOut.headers.get("www-authenticate") ?? "").includes('resource_metadata="' + metadataUrl + '"'),
    "Protected-resource discovery challenge missing");
  const metadata = await responseJson(await req(metadataUrl, {}, mcp), 200);
  assert.ok(metadata.resource === resource && metadata.authorization_servers.length === 1 && metadata.authorization_servers[0] === mcp + "/",
    "Protected-resource identity mismatch");
  const issuer = await responseJson(await req(mcp + "/.well-known/oauth-authorization-server", {}, mcp), 200);
  assert.ok(issuer.issuer === mcp + "/" && issuer.authorization_endpoint === mcp + "/authorize" &&
    issuer.token_endpoint === mcp + "/token" && issuer.registration_endpoint === mcp + "/register" &&
    issuer.token_endpoint_auth_methods_supported.includes("none") && issuer.code_challenge_methods_supported.includes("S256"),
    "Stock OAuth discovery did not match expected local endpoints");
  const scope = issuer.scopes_supported[0];
  assert.ok(typeof scope === "string" && scope.length > 0 && metadata.scopes_supported.includes(scope), "Missing stock OAuth scope");
  // Fixed logical client callback. Never contacted: verify the Location value in memory.
  const callback = "http://127.0.0.1:49152/alink-stock-fixture-callback";
  const registration = await responseJson(await req(issuer.registration_endpoint, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [callback], client_name: "isolated packaged OAuth fixture",
      token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  }, mcp), 201);
  assert.ok(typeof registration.client_id === "string" && registration.redirect_uris.length === 1 &&
    registration.redirect_uris[0] === callback && registration.token_endpoint_auth_method === "none",
    "Stock registration did not return the exact fixture client");

  stage("stock-owner-approval-and-pkce");
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const params = { response_type: "code", client_id: registration.client_id, redirect_uri: callback,
    resource, scope, state, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") };
  const auth = (payload, method = "GET") => req(method === "GET" ? issuer.authorization_endpoint + "?" + new URLSearchParams(payload) :
    issuer.authorization_endpoint, method === "GET" ? {} : { method, body: new URLSearchParams(payload) }, mcp, true);
  const redirect = res => {
    assert.equal(res.status, 302);
    const u = new URL(res.headers.get("location") ?? "");
    assert.ok(u.origin + u.pathname === callback && !u.username && !u.password && !u.hash, "Unexpected OAuth redirect target");
    return u.searchParams;
  };
  const plain = redirect(await auth({ ...params, code_challenge_method: "plain" }));
  assert.ok(plain.get("error") === "invalid_request" && !plain.has("code"), "Stock authorization accepted plain PKCE");
  const page = await auth(params);
  assert.equal(page.status, 200);
  assert.ok((page.headers.get("content-type") ?? "").startsWith("text/html") &&
    (await page.text()).includes('name="owner_token"'), "Stock owner approval page did not render");
  const rejected = await auth({ ...params, owner_token: randomBytes(32).toString("base64url") }, "POST");
  assert.equal(rejected.status, 401);
  assert.ok(!rejected.headers.has("location"), "Wrong fixture owner got a code redirect");
  const landing = redirect(await auth({ ...params, owner_token: fixtureOwner() }, "POST"));
  const code = landing.get("code");
  assert.ok(landing.get("state") === state && typeof code === "string" && code.startsWith("code-") && !landing.has("error"),
    "Approved fixture redirect lacks expected state and code");
  const exchange = candidate => req(issuer.token_endpoint, { method: "POST", body: new URLSearchParams({
    grant_type: "authorization_code", client_id: registration.client_id, code, redirect_uri: callback,
    resource, code_verifier: candidate,
  }) }, mcp);
  const mismatch = await responseJson(await exchange(randomBytes(32).toString("base64url")), 400);
  assert.ok(mismatch.error === "invalid_grant" && !mismatch.access_token, "Mismatched PKCE verifier was not rejected");
  const approved = await responseJson(await exchange(verifier), 200);
  assert.ok(typeof approved.access_token === "string" && approved.access_token.length >= 16 &&
    approved.token_type.toLowerCase() === "bearer", "Stock OAuth issuance did not return a bearer token");

  stage("stock-oauth-mcp-read-only");
  const bearer = { Authorization: "Bearer " + approved.access_token };
  const lib = name => import(pathToFileURL(join(app, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "client", name)).href);
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([lib("index.js"), lib("streamableHttp.js")]);
  const withClient = async check => {
    const client = new Client({ name: "isolated stock OAuth MCP client", version: "1.0.0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
        fetch: (input, init) => req(input, init, mcp), requestInit: { headers: bearer },
      }), { timeout: 5000 });
      await check(client);
    } finally { await client.close(); }
  };
  const readRoots = async client => {
    const result = await client.callTool({ name: "list_roots", arguments: {} }, undefined, { timeout: 5000 });
    assert.ok(!result.isError && Array.isArray(result.structuredContent?.roots), "OAuth directory scope response invalid");
    return result.structuredContent.roots;
  };
  const confirmBearerNoRoots = async client => {
    assert.ok((await readRoots(client)).length === 0, "Same OAuth bearer did not return empty directory scope");
    const denied = await client.callTool({ name: "read", arguments: { path } }, undefined, { timeout: 5000 });
    assert.ok(denied.isError === true && !JSON.stringify(denied).includes(marker) &&
      await readFile(path, "utf8") === marker, "Existing fixture read was not denied after scope removal");
  };
  const exactEmpty = settings => assert.ok(settings.service.state === "running" &&
    settings.restartRequired === false && typeof settings.revision === "string" &&
    typeof settings.activeRootsRevision === "string" && settings.roots.length === 0 &&
    settings.rootRules.length === 0 && settings.active.roots.length === 0 &&
    settings.agentsEnabled === false, "Fixture scope removal was not confirmed");
  let removed;
  const removeLive = async client => {
    stage("stock-oauth-remove-folder");
    assert.ok(granted.hotRootsSupported && typeof granted.revision === "string" &&
      typeof granted.activeRootsRevision === "string", "Live stock scope revision unavailable");
    removed = await api("roots", "PUT", { revision: granted.revision,
      activeRootsRevision: granted.activeRootsRevision, rules: [] });
    assert.ok(removed.applied === true && removed.restartRequired === false &&
      typeof removed.revision === "string" && removed.revision !== granted.revision &&
      typeof removed.activeRootsRevision === "string" && removed.activeRootsRevision !== granted.activeRootsRevision &&
      removed.roots.length === 0 && removed.rules.length === 0, "Stock live scope removal was not applied");
    const live = await api("settings");
    exactEmpty(live);
    assert.ok(live.revision === removed.revision && live.activeRootsRevision === removed.activeRootsRevision,
      "Applied scope revision did not match stock settings");
    await confirmBearerNoRoots(client);
  };
  await withClient(async client => {
    const available = (await client.listTools(undefined, { timeout: 5000 })).tools.map(x => x.name).sort();
    assert.deepEqual(available, readOnly);
    const callRead = path => client.callTool({ name: "read", arguments: { path } }, undefined, { timeout: 5000 });
    const read = await callRead(path);
    assert.ok(!read.isError && JSON.stringify(read).includes(marker), "OAuth MCP did not read permitted fixture");
    const denied = await callRead(outside);
    assert.ok(denied.isError === true && !JSON.stringify(denied).includes(outsideMarker), "OAuth MCP did not reject the unrelated fixture");
    // Authorization discovery proves commands and writes are absent; no payload
    // is submitted to either capability. The same valid bearer cannot read admin.
    const adminDenied = await req(admin + "/api/settings", { headers: bearer }, admin);
    assert.equal(adminDenied.status, 401);
    if (folderRemoval) {
      const known = await readRoots(client);
      assert.ok(known.length === 1 && known[0] === allowed, "OAuth initial root was not the exact fixture");
      await removeLive(client);
    }
  });
  if (folderRemoval) {
    stage("stock-oauth-restart-removed-scope");
    await folderRemoval.restart();
    const restartedApi = await pair(folderRemoval.localGrant);
    const restarted = await restartedApi("settings");
    exactEmpty(restarted);
    assert.ok(restarted.revision === removed.revision && restarted.activeRootsRevision !== removed.activeRootsRevision,
      "Expected the same durable settings revision and a new active runtime generation");
    await withClient(confirmBearerNoRoots);
    console.log("ALINK_PACKAGED_STOCK_OAUTH_FOLDER_REMOVAL_OK: same bearer; empty roots and denied read before and after owned restart");
    return;
  }
  console.log("ALINK_PACKAGED_STOCK_OAUTH_LOOPBACK_OK: stock owner approval and S256; approved read only; no public route");
}
