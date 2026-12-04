// Synthetic loopback witness only. No app, provider, account or external requests.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { PILOT, TTL, syntheticPilotGrants } from "../alink-chatgpt-pilot-grants/grants.mjs";
import { MAX_BODY, startSyntheticPilotMcp } from "../alink-chatgpt-pilot-sdk/mcp-fixture.mjs";

const id = () => randomBytes(32).toString("hex");
const syntheticId = /^[a-f0-9]{64}$/;
const oneHeader = (req, name) => req.headersDistinct[name]?.length === 1 ? req.headersDistinct[name][0] : undefined;
const protectedPath = "/.well-known/oauth-protected-resource/mcp";
const issuerPath = "/.well-known/oauth-authorization-server";
const fixed = { clientId: PILOT.clientId, redirectUri: PILOT.redirectUri, resource: PILOT.resource };

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
function no(res, status = 400, error = "invalid_request") {
  if (status === 413 || status === 415) res.setHeader("Connection", "close");
  return json(res, status, { error });
}
const fields = (params, ...required) => params.size === required.length && required.every(key => params.getAll(key).length === 1);
export const exactHost = (req, origin) => req.socket.remoteAddress === "127.0.0.1" &&
  oneHeader(req, "host") === new URL(origin).host && !req.headersDistinct.origin;

export async function listenLoopback(handler, port = 0) {
  let closing;
  const server = createServer({
    requestTimeout: 5_000, headersTimeout: 3_000, connectionsCheckingInterval: 1_000, maxHeaderSize: 4096,
  }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    void Promise.resolve().then(() => handler(req, res)).catch(() => {
      if (!res.headersSent) no(res, 500, "server_error");
      else res.end();
    });
  });
  server.maxConnections = 12;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.off("error", reject); resolve();
    });
  });
  return Object.freeze({
    origin: "http://127.0.0.1:" + server.address().port,
    close() {
      return closing ??= new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  });
}

function readBody(req, mediaType) {
  const type = oneHeader(req, "content-type")?.toLowerCase().split(";").map(part => part.trim());
  if (type?.[0] !== mediaType || type.length > 2 || (type.length === 2 && type[1] !== "charset=utf-8") ||
      req.headersDistinct["content-encoding"])
    return Promise.resolve({ status: 415 });
  if (Number(oneHeader(req, "content-length") ?? 0) > MAX_BODY) return Promise.resolve({ status: 413 });
  return new Promise(resolve => {
    const chunks = [];
    let size = 0, done = false;
    const finish = result => { if (!done) { done = true; resolve(result); } };
    req.on("data", part => {
      if (done) return;
      size += part.length;
      if (size > MAX_BODY) { chunks.length = 0; finish({ status: 413 }); }
      else chunks.push(part);
    });
    req.on("end", () => { if (!done) finish({ body: Buffer.concat(chunks) }); });
    req.on("aborted", () => finish({ status: 400 }));
    req.on("error", () => finish({ status: 400 }));
  });
}

function wireBinding(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pilot_wire_binding (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), client TEXT NOT NULL,
    issuer TEXT NOT NULL, resource TEXT NOT NULL, callback TEXT NOT NULL
  )`);
  const fetch = db.prepare("SELECT client,issuer,resource,callback FROM pilot_wire_binding WHERE singleton=1");
  const create = db.prepare("INSERT INTO pilot_wire_binding VALUES (1,?,?,?,?)");
  const hasFamilies = db.prepare("SELECT 1 FROM pilot_grant_families LIMIT 1");
  const valid = (row, issuer, callback) => row.client === fixed.clientId && row.issuer === issuer &&
    row.resource === issuer + "/mcp" && row.callback === callback;
  return {
    precheck(origin, callback) {
      const row = fetch.get();
      if (row && !valid(row, origin, callback)) throw Error("wire registration mismatch");
      if (!row && hasFamilies.get()) throw Error("unbound grant store is not empty");
    },
    pin(issuer, callback) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = fetch.get();
        if (row) {
          if (!valid(row, issuer, callback)) throw Error("wire registration mismatch");
        } else {
          if (hasFamilies.get()) throw Error("unbound grant store is not empty");
          create.run(fixed.clientId, issuer, issuer + "/mcp", callback);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export async function startOAuthLoopback({ db, owner, callback, marker, endsAt, now, issuerOrigin, readFixture }) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/fixture-callback$/.test(callback) ||
      new URL(callback).href !== callback) throw Error("fixture requires an exact loopback callback");
  let port = 0;
  if (issuerOrigin !== undefined) {
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(issuerOrigin) ||
        new URL(issuerOrigin).origin !== issuerOrigin) throw Error("fixture requires an exact loopback issuer");
    port = Number(new URL(issuerOrigin).port);
  }
  const grants = syntheticPilotGrants({ db, owner, endsAt, now });
  const binding = wireBinding(db);
  binding.precheck(issuerOrigin, callback);
  const inner = await startSyntheticPilotMcp({ grants, marker, readFixture });
  let edge, attached = false;
  const pending = new Map();
  const alive = () => now() < endsAt;
  const prune = () => { for (const [key, value] of pending) if (value.deadline <= now()) pending.delete(key); };
  const resource = () => edge.origin + "/mcp";
  const match = params => params.get("client_id") === fixed.clientId &&
    params.get("redirect_uri") === callback && params.get("resource") === resource();

  async function dispatch(req, res) {
    if (!attached || !alive() || !exactHost(req, edge.origin) || !req.url?.startsWith("/")) return no(res, 404, "not_found");
    const url = new URL(req.url, edge.origin);
    if (url.origin !== edge.origin || url.pathname !== req.url.split("?", 1)[0]) return no(res, 404, "not_found");
    const path = url.pathname, params = url.searchParams;
    if (req.method === "GET" && !params.size && path === protectedPath) return json(res, 200, {
      resource: resource(), authorization_servers: [edge.origin], scopes_supported: [PILOT.scope],
      bearer_methods_supported: ["header"],
    });
    if (req.method === "GET" && !params.size && path === issuerPath) return json(res, 200, {
      issuer: edge.origin, authorization_endpoint: edge.origin + "/authorize", token_endpoint: edge.origin + "/token",
      response_types_supported: ["code"], grant_types_supported: ["authorization_code"], token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [PILOT.scope], code_challenge_methods_supported: ["S256"], authorization_response_iss_parameter_supported: true,
    });
    if (req.method === "GET" && path === "/authorize") {
      prune();
      if (fields(params, "continuation")) {
        const key = params.get("continuation"), request = pending.get(key);
        if (!request?.code) return no(res, 403, "consent_required");
        pending.delete(key);
        const location = new URL(callback);
        location.search = new URLSearchParams({ code: request.code, state: request.state, iss: edge.origin }).toString();
        res.writeHead(302, { Location: location.href, "Referrer-Policy": "no-referrer" }).end();
        return;
      }
      if (!fields(params, "response_type", "client_id", "redirect_uri", "resource", "scope", "state",
          "code_challenge_method", "code_challenge") || !match(params) || params.get("response_type") !== "code" ||
          !syntheticId.test(params.get("state")) || pending.size >= 8) return no(res);
      const prepared = grants.prepare({ ...fixed, scope: params.get("scope"), codeChallengeMethod: params.get("code_challenge_method"),
        codeChallenge: params.get("code_challenge") });
      if (!prepared) return no(res);
      const continuation = id();
      pending.set(continuation, { familyId: prepared.familyId, state: params.get("state"),
        deadline: Math.min(endsAt, now() + TTL.consent) });
      return json(res, 200, { mode: "mock", status: "pending_consent", continuation });
    }
    if (req.method === "POST" && !params.size && path === "/token") {
      const { status, body } = await readBody(req, "application/x-www-form-urlencoded");
      if (status) return no(res, status);
      const form = new URLSearchParams(body.toString("utf8"));
      if (!alive() || !fields(form, "grant_type", "client_id", "redirect_uri", "resource", "code", "code_verifier") ||
          form.get("grant_type") !== "authorization_code" || !match(form)) return no(res, 400, "invalid_grant");
      const token = grants.exchange({ ...fixed, code: form.get("code"), codeVerifier: form.get("code_verifier") });
      if (!token) return no(res, 400, "invalid_grant");
      return json(res, 200, { access_token: token.accessToken, token_type: "Bearer",
        scope: token.scope, expires_in: Math.floor((token.expiresAt - now()) / 1000) });
    }
    if (req.method === "POST" && !params.size && path === "/mcp") {
      const auth = oneHeader(req, "authorization");
      if (!auth?.startsWith("Bearer ")) {
        res.setHeader("WWW-Authenticate", 'Bearer resource_metadata="' + edge.origin + protectedPath + '"');
        return no(res, 401, "invalid_token");
      }
      const { status, body } = await readBody(req, "application/json");
      if (status) return no(res, status);
      if (!alive()) return no(res, 404, "not_found");
      const headers = { "Content-Type": "application/json", Authorization: auth };
      for (const name of ["accept", "mcp-protocol-version", "mcp-session-id"]) {
        if (req.headersDistinct[name] && !oneHeader(req, name)) return no(res);
        if (oneHeader(req, name)) headers[name] = oneHeader(req, name);
      }
      const upstream = await fetch(inner.origin + "/mcp", {
        method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(2500),
      });
      const response = await upstream.text();
      if (!alive()) return no(res, 404, "not_found");
      if (upstream.headers.has("content-type")) res.setHeader("Content-Type", upstream.headers.get("content-type"));
      res.writeHead(upstream.status).end(response);
      return;
    }
    return no(res, 404, "not_found");
  }
  try {
    edge = await listenLoopback(dispatch, port);
    binding.pin(edge.origin, callback);
    attached = true;
  } catch (error) {
    try { await edge?.close(); } finally { await inner.close(); }
    throw error;
  }
  return Object.freeze({
    origin: edge.origin, innerOrigin: inner.origin, readCount: inner.readCount,
    approveLocal(actor, continuation) {
      if (actor !== owner || !alive() || typeof continuation !== "string" || !syntheticId.test(continuation)) return false;
      prune();
      const request = pending.get(continuation);
      if (!request || request.code) return false;
      const result = grants.approve(owner, { familyId: request.familyId, deviceId: PILOT.deviceId,
        folderKey: PILOT.folderKey, scope: PILOT.scope });
      if (!result) return false;
      request.code = result.code;
      request.deadline = result.expiresAt;
      return request.familyId; // owner-only consent handle, not callback data
    },
    revokeLocal(actor, familyId) {
      return attached && grants.revoke(actor, familyId);
    },
    async close() {
      attached = false;
      pending.clear();
      const results = await Promise.allSettled([edge.close(), inner.close()]);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    },
  });
}
