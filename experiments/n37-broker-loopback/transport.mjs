// Source-only loopback experiment. Nothing imports this from the production app.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { parseTree } from "jsonc-parser";
import { z } from "zod";

export const MAX_BODY_BYTES = 4096;
const MAX_SESSIONS = 16;
const actor = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/);
const id = z.string().regex(/^[a-f0-9]{32}$/);
const code = z.string().regex(/^[a-f0-9]{24}$/);
const empty = z.strictObject({});
const toolInput = z.strictObject({ folder: actor });
const rpc = { jsonrpc: z.literal("2.0"), id: z.number().int().min(0).max(2_147_483_647) };
const mcpEnvelope = z.discriminatedUnion("method", [
  z.strictObject({ ...rpc, method: z.literal("initialize"), params: z.strictObject({
    protocolVersion: z.literal(LATEST_PROTOCOL_VERSION), capabilities: empty, clientInfo: z.strictObject({
      name: actor, version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,63}$/),
    }),
  }) }),
  z.strictObject({ jsonrpc: rpc.jsonrpc, method: z.literal("notifications/initialized") }),
  z.strictObject({ ...rpc, method: z.literal("tools/list"), params: empty.optional() }),
  z.strictObject({ ...rpc, method: z.literal("tools/call"), params: z.strictObject({
    name: z.literal("read_sample"), arguments: toolInput,
  }) }),
]);
const routes = new Map([
  ["/fixture/begin", { role: "device", schema: z.strictObject({ client: actor }) }],
  ["/fixture/approve", { role: "owner", schema: z.strictObject({ id, code, folder: actor }) }],
  ["/fixture/redeem", { role: "client", schema: z.strictObject({ id, code }) }],
  ["/fixture/revoke", { role: "owner", schema: z.strictObject({ id }) }],
]);
const secret = () => randomBytes(32).toString("base64url");
const header = (req, name) => req.headersDistinct[name]?.length === 1 ? req.headersDistinct[name][0] : undefined;

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

// Reject duplicate keys as well as unknown fields. The parsed body, not a
// second read of the HTTP stream, is passed to the SDK.
function checkTree(node, depth = 0) {
  if (!node || depth > 20) return false;
  const children = node.children ?? [];
  if (node.type === "object" && new Set(children.map(prop => prop.children[0].value)).size !== children.length) return false;
  return children.every(child => checkTree(child, depth + 1));
}

function readJson(req) {
  const mime = header(req, "content-type");
  if (!mime || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(mime) ||
      req.headersDistinct["content-encoding"]) return Promise.resolve({ status: 415 });
  const declared = header(req, "content-length");
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    return Promise.resolve({ status: 413 });
  }
  return new Promise(resolve => {
    const chunks = [];
    let size = 0, complete = false;
    function finish(result) {
      if (!complete) { complete = true; resolve(result); }
    }
    req.on("data", chunk => {
      if (complete) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { chunks.length = 0; finish({ status: 413 }); }
      else chunks.push(chunk);
    });
    req.on("end", () => {
      if (complete) return;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
        const errors = [];
        const tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
        if (errors.length || tree?.type !== "object" || !checkTree(tree)) return finish({ status: 400 });
        finish({ body: JSON.parse(text) });
      } catch { finish({ status: 400 }); }
    });
    req.on("aborted", () => finish({ status: 400 }));
    req.on("error", () => finish({ status: 400 }));
  });
}

export async function startEnrollmentFixture({ flow, owner, device, client, audience, folders, readFixture }) {
  const availableFolders = [...folders];
  const credentials = Object.freeze({ device: secret(), owner: secret(), client: secret() });
  const tokens = new Map(Object.entries(credentials).map(([role, token]) => ["Bearer " + token, { role }]));
  const sessions = new Map();
  const contextFor = id => ({ id, owner, device, client, audience });
  let authority;
  const gateway = createServer({ requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000, maxHeaderSize: 4096 },
    (req, res) => void dispatch(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "fixture unavailable" });
      else res.end();
    }));
  gateway.maxConnections = 16;

  async function dispatch(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.socket.remoteAddress !== "127.0.0.1" || header(req, "host") !== authority ||
        req.headersDistinct.origin) return json(res, 404, { error: "not found" });
    const route = routes.get(req.url);
    const mcpPath = req.url === "/mcp";
    if (!route && !mcpPath) return json(res, 404, { error: "not found" });
    if (req.method !== "POST") return json(res, 405, { error: "method denied" });
    const authorization = header(req, "authorization");
    const caller = tokens.get(authorization) ?? sessions.get(authorization);
    if (!caller) return json(res, 401, { error: "fixture identity required" });
    if (caller.role !== (mcpPath ? "session" : route.role)) return json(res, 403, { error: "denied" });

    const { status, body } = await readJson(req);
    if (status) {
      if (status === 413 || status === 415) res.setHeader("Connection", "close");
      return json(res, status, { error: "invalid request" });
    }
    if (mcpPath) {
      const ctx = caller.context;
      if (!availableFolders.some(folder => flow.authorize(ctx, folder, "read"))) return json(res, 403, { error: "denied" });
      // SDK errors may include method/tool names, validation details, or the
      // supplied version header. Keep unsupported input outside the SDK.
      const parsed = mcpEnvelope.safeParse(body);
      if (!parsed.success || (req.headersDistinct["mcp-protocol-version"] &&
          header(req, "mcp-protocol-version") !== LATEST_PROTOCOL_VERSION) || req.headersDistinct["mcp-session-id"]) {
        return json(res, 400, { error: "invalid request" });
      }
      const message = parsed.data;
      if (message.method === "initialize") message.params.clientInfo = { name: "fixture-client", version: "0.0.0" };
      const mcp = new McpServer({ name: "alink-n37-isolated", version: "0.0.0" });
      mcp.registerTool("read_sample", {
        description: "Read one fixed synthetic fixture",
        inputSchema: toolInput,
      }, async ({ folder }) => {
        if (!availableFolders.includes(folder) || !flow.authorize(ctx, folder, "read")) {
          return { isError: true, content: [{ type: "text", text: "Fixture scope denied" }] };
        }
        try { return { content: [{ type: "text", text: readFixture(folder) }] }; }
        catch { return { isError: true, content: [{ type: "text", text: "Fixture unavailable" }] }; }
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once("close", () => { void mcp.close().catch(() => {}); });
      await mcp.connect(transport);
      return transport.handleRequest(req, res, message);
    }
    const parsed = route.schema.safeParse(body);
    if (!parsed.success) return json(res, 400, { error: "invalid request" });
    const data = parsed.data;
    if (req.url === "/fixture/begin") {
      if (data.client !== client) return json(res, 403, { error: "denied" });
      return json(res, 201, flow.request({ client }));
    }
    const ctx = contextFor(data.id);
    if (req.url === "/fixture/approve" && flow.approveLocal(ctx, data.code, data.folder)) {
      return json(res, 200, { approved: true });
    }
    if (req.url === "/fixture/revoke" && flow.revokeLocal(ctx)) return json(res, 200, { revoked: true });
    if (req.url === "/fixture/redeem" && sessions.size < MAX_SESSIONS) {
      const redeemed = flow.redeem(ctx, data.code);
      if (redeemed) {
        const token = secret();
        sessions.set("Bearer " + token, { role: "session", context: ctx });
        return json(res, 201, { ...redeemed, fixtureSession: token });
      }
    }
    return json(res, 403, { error: "denied" });
  }

  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
  });
  authority = "127.0.0.1:" + gateway.address().port;
  return Object.freeze({
    origin: "http://" + authority, credentials,
    close: () => new Promise((resolve, reject) => {
      gateway.close(error => error ? reject(error) : resolve());
      gateway.closeAllConnections();
    }),
  });
}
