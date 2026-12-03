import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const files = new Map([
  ["/", ["text/html; charset=utf-8", "index.html"]],
  ["/app.mjs", ["text/javascript; charset=utf-8", "app.mjs"]],
  ["/style.css", ["text/css; charset=utf-8", "style.css"]],
]);
const port = Number(process.argv[2] ?? 0);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid loopback port.");
const server = createServer(async (req, res) => {
  const addr = server.address();
  res.setHeader("Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  if (!addr || req.headers.host !== "127.0.0.1:" + addr.port) {
    return res.writeHead(403).end("Loopback management only.");
  }
  if (!["GET","HEAD"].includes(req.method)) return res.writeHead(405).end();
  const file = files.get(req.url);
  if (!file) return res.writeHead(404).end();
  try {
    const data = await readFile(new URL(file[1], import.meta.url));
    res.writeHead(200, { "Content-Type":file[0] }).end(req.method === "HEAD" ? undefined : data);
  } catch { res.writeHead(500).end("Demo file unavailable."); }
});
server.listen(port, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port));
