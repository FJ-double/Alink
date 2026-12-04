// Offline review only. Never imported by Alink, never binds beyond loopback.
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { parseTree } from "jsonc-parser";
import { z } from "zod";
import { PILOT } from "../alink-chatgpt-pilot-grants/grants.mjs";

export const MAX_BODY = 4_096;
const harmlessTag = /^ALINK_SYNTHETIC_PILOT_[a-f0-9]{32}$/;
const rpc = { jsonrpc: z.literal("2.0"), id: z.number().int().min(0).max(2_147_483_647) };
const empty = z.strictObject({});
const envelope = z.discriminatedUnion("method", [
  z.strictObject({ ...rpc, method: z.literal("initialize"), params: z.strictObject({
    protocolVersion: z.literal(LATEST_PROTOCOL_VERSION), capabilities: empty, clientInfo: z.strictObject({
      name: z.literal(PILOT.clientId), version: z.literal("0.0.0"),
    }),
  }) }),
  z.strictObject({ jsonrpc: rpc.jsonrpc, method: z.literal("notifications/initialized") }),
  z.strictObject({ ...rpc, method: z.literal("tools/list"), params: empty.optional() }),
  z.strictObject({ ...rpc, method: z.literal("tools/call"), params: z.strictObject({
    name: z.literal("read_fixture"), arguments: empty.optional(),
  }) }),
]);
const fixedRead = Object.freeze({
  clientId: PILOT.clientId, deviceId: PILOT.deviceId, resource: PILOT.resource,
  scope: PILOT.scope, folderKey: PILOT.folderKey, operation: PILOT.operation,
});
const unique = (req, name) => req.headersDistinct[name]?.length === 1 ? req.headersDistinct[name][0] : undefined;
function reject(res, status) {
  if (status === 401) res.setHeader("WWW-Authenticate", "Bearer");
  if (status === 413 || status === 415) res.setHeader("Connection", "close");
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end('{"error":"pilot request denied"}');
}
function uniqueKeys(node, depth = 0) {
  if (!node || depth > 16) return false;
  const children = node.children ?? [];
  if (node.type === "object" && new Set(children.map(prop => prop.children[0].value)).size !== children.length) return false;
  return children.every(child => uniqueKeys(child, depth + 1));
}
function boundedBody(req) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(unique(req, "content-type") ?? "") ||
      req.headersDistinct["content-encoding"]) return Promise.resolve({ status: 415 });
  if (Number(unique(req, "content-length") ?? 0) > MAX_BODY) return Promise.resolve({ status: 413 });
  return new Promise(resolve => {
    const buffers = [];
    let size = 0, done = false;
    const finish = value => { if (!done) { done = true; resolve(value); } };
    req.on("data", part => {
      if (done) return;
      size += part.length;
      if (size > MAX_BODY) { buffers.length = 0; finish({ status: 413 }); }
      else buffers.push(part);
    });
    req.on("aborted", () => finish({ status: 400 }));
    req.on("error", () => finish({ status: 400 }));
    req.on("end", () => {
      if (done) return;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers));
        const errors = [];
        const tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false });
        if (errors.length || tree?.type !== "object" || !uniqueKeys(tree)) return finish({ status: 400 });
        const parsed = envelope.safeParse(JSON.parse(text));
        finish(parsed.success ? { message: parsed.data } : { status: 400 });
      } catch { finish({ status: 400 }); }
    });
  });
}

export async function startSyntheticPilotMcp({ grants, marker, readFixture }) {
  if (typeof marker !== "string" || !harmlessTag.test(marker)) throw Error("invalid fixture marker");
  if (readFixture !== undefined && typeof readFixture !== "function") throw Error("invalid fixture reader");
  let authority, closing;
  let reads = 0;
  const gateway = createServer({
    requestTimeout: 5_000, headersTimeout: 3_000, connectionsCheckingInterval: 1_000, maxHeaderSize: 4096,
  }, (req, res) => void handle(req, res).catch(() => {
    if (!res.headersSent) reject(res, 500);
    else res.end();
  }));
  gateway.maxConnections = 8;

  async function handle(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.socket.remoteAddress !== "127.0.0.1" || unique(req, "host") !== authority ||
        req.headersDistinct.origin || req.url !== "/mcp") return reject(res, 404);
    if (req.method !== "POST") return reject(res, 405);
    const header = unique(req, "authorization");
    if (!header?.startsWith("Bearer ")) return reject(res, 401);
    const accessToken = header.slice(7);
    const authorized = () => !closing && grants.authorize({ ...fixedRead, accessToken });
    if (!authorized()) return reject(res, 403);
    if ((req.headersDistinct["mcp-protocol-version"] && unique(req, "mcp-protocol-version") !== LATEST_PROTOCOL_VERSION) ||
        req.headersDistinct["mcp-session-id"]) return reject(res, 400);
    const { status, message } = await boundedBody(req);
    if (status) return reject(res, status);
    // Recheck after body parsing and then again at the read operation.
    if (!authorized()) return reject(res, 403);
    const mcp = new McpServer({ name: "alink-synthetic-pilot", version: "0.0.0" });
    mcp.registerTool("read_fixture", { description: "Read the one synthetic marker", inputSchema: empty }, async () => {
      const denied = () => ({ isError: true, content: [{ type: "text", text: "Pilot read denied" }] });
      if (!authorized()) return denied();
      if (readFixture) {
        let observed;
        try { observed = await readFixture(); } catch { return denied(); }
        // Disk I/O can interleave with a private owner revocation or expiry.
        if (observed !== marker || !authorized()) return denied();
      }
      reads++; // count verified successful marker reads only; no request data
      return { content: [{ type: "text", text: marker }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void mcp.close().catch(() => {}); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, message);
  }

  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      gateway.off("error", reject);
      resolve();
    });
  });
  authority = "127.0.0.1:" + gateway.address().port;
  return Object.freeze({
    origin: "http://" + authority,
    readCount: () => reads,
    close() {
      return closing ??= new Promise((resolve, reject) => {
        gateway.close(error => error ? reject(error) : resolve());
        gateway.closeAllConnections();
      });
    },
  });
}
