import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Agent, request } from "node:http";
import type { Request } from "express";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const newToken = () => randomBytes(32).toString("base64url");
const secretMatches = (actual: unknown, expected: string) => typeof actual === "string" && tokenPattern.test(actual) &&
  timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
const sign = (owner: string, phase: "challenge" | "offer" | "grant", host: string, ...fields: string[]) =>
  createHmac("sha256", owner).update(JSON.stringify(["Alink local UI v1", phase, host, ...fields])).digest("base64url");

// Do not let the native bridge, dev proxy, or forwarded Host become trusted loopback.
export function directLocalUiOrigin(req: Request): string | undefined {
  const host = "127.0.0.1:" + req.socket.localPort;
  if (req.socket.localAddress !== "127.0.0.1" || req.socket.remoteAddress !== "127.0.0.1" ||
    req.headers.host !== host || Object.keys(req.headers).some(x => x === "forwarded" || x === "via" || x.startsWith("x-forwarded-"))) return;
  return "http://" + host;
}

function expiring<T>(lifetime: number, limit: number, now: () => number) {
  const entries = new Map<string, { value: T; until: number }>();
  const clean = () => { for (const [key, entry] of entries) if (entry.until <= now()) entries.delete(key); };
  return {
    add(key: string, value: T) {
      clean();
      if (entries.size >= limit) return false;
      entries.set(key, { value, until: now() + lifetime });
      return true;
    },
    get(key: string, consume = false) {
      clean();
      const entry = entries.get(key);
      if (entry && consume) entries.delete(key);
      return entry?.value;
    },
    remove(key: string) { entries.delete(key); },
  };
}

export function localUiPairing(owner: string, now = () => performance.now()) {
  const challenges = expiring<string>(15_000, 64, now);
  const grants = expiring<boolean>(60_000, 64, now);
  const sessions = expiring<boolean>(30 * 60_000, 64, now);
  return {
    challenge(origin: string, nonce: unknown) {
      if (typeof nonce !== "string" || !tokenPattern.test(nonce)) return;
      const challenge = newToken();
      if (!challenges.add(challenge, nonce)) return;
      return { challenge, proof: sign(owner, "challenge", origin, nonce, challenge) };
    },
    offer(origin: string, challenge: unknown, proof: unknown) {
      if (typeof challenge !== "string" || !tokenPattern.test(challenge)) return;
      const nonce = challenges.get(challenge, true);
      if (!nonce || !secretMatches(proof, sign(owner, "offer", origin, nonce, challenge))) return;
      const grant = newToken();
      if (!grants.add(grant, true)) return;
      return { grant, proof: sign(owner, "grant", origin, nonce, challenge, grant) };
    },
    exchange(grant: unknown) {
      if (typeof grant !== "string" || !tokenPattern.test(grant) || !grants.get(grant, true)) return;
      const session = newToken();
      if (!sessions.add(session, true)) return;
      return { session };
    },
    session(token: string) { return tokenPattern.test(token) && sessions.get(token) === true; },
    logout(token: string) { sessions.remove(token); },
  };
}

/** Only opens a URL from the expected Alink process; never sends the reusable Owner Token. */
export async function localUiLaunchUrl(port: number, owner: string): Promise<string> {
  const origin = "http://127.0.0.1:" + port, nonce = newToken();
  // An explicit direct agent avoids ambient HTTP proxy configuration and redirects.
  const agent = new Agent();
  const post = (action: string, body: Record<string, string>) => new Promise<{ challenge?: unknown; grant?: unknown; proof?: unknown }>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request(origin + "/api/local-ui/" + action, { agent, method: "POST", signal: AbortSignal.timeout(2000),
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, async response => {
      try {
        if (response.statusCode !== 200 || !response.headers["content-type"]?.startsWith("application/json")) throw new Error();
        let text = "";
        for await (const chunk of response.setEncoding("utf8")) {
          text += chunk;
          if (text.length > 1024) throw new Error();
        }
        resolve(JSON.parse(text));
      } catch (error) { response.destroy(); reject(error); }
    });
    req.once("error", reject);
    req.end(payload);
  });
  try {
    const { challenge, proof: serverProof } = await post("challenge", { nonce });
    if (typeof challenge !== "string" || !tokenPattern.test(challenge) ||
      !secretMatches(serverProof, sign(owner, "challenge", origin, nonce, challenge))) throw new Error();
    const { grant, proof } = await post("offer", { challenge, proof: sign(owner, "offer", origin, nonce, challenge) });
    if (typeof grant !== "string" || !tokenPattern.test(grant) ||
      !secretMatches(proof, sign(owner, "grant", origin, nonce, challenge, grant))) throw new Error();
    return origin + "/#pair=" + grant;
  } catch {
    throw new Error("Alink local management is not ready for this data directory. Check the configured management port or reopen Alink.");
  } finally { agent.destroy(); }
}
