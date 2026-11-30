import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ServerConfig } from "../config.js";
import { canonicalPathIdentity } from "../roots.js";
import { authorizeLitePath, type LitePermission } from "../alink-root-policy.js";

export async function liteScope(config: ServerConfig, cwd: string, extra: { authInfo?: { clientId: string } }, permission?: LitePermission) {
  if (!isAbsolute(cwd)) throw new Error("An absolute cwd is required.");
  const directory = await authorizeLitePath(config, cwd, cwd, permission);
  if (!(await stat(directory)).isDirectory()) throw new Error("cwd must be a directory.");
  const client = extra.authInfo?.clientId ?? "in-process";
  const identity = createHash("sha256").update(JSON.stringify([client, canonicalPathIdentity(directory)])).digest("hex");
  return { directory, workspaceId: "lite_" + identity, clientHash: identity };
}
