import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import * as z from "zod/v4";
import { AccessDeniedError, canonicalPathIdentity, isPathInsideRoot, resolveCanonicalAllowedPath } from "./roots.js";
import type { ServerConfig } from "./config.js";

export const liteRootRuleSchema = z.object({
  path: z.string().min(1),
  read: z.boolean().default(true), write: z.boolean().default(false),
  delete: z.boolean().default(false), shell: z.boolean().default(false), agent: z.boolean().default(false),
}).strict();
export type LiteRootRule = z.output<typeof liteRootRuleSchema>;
export type LitePermission = "read" | "write" | "delete" | "shell" | "agent";

export async function authorizeLitePath(config: ServerConfig, path: string, cwd: string, permission?: LitePermission): Promise<string> {
  const canonical = await resolveCanonicalAllowedPath(path, cwd, config.allowedRoots);
  if (!permission || config.liteRootRules === undefined) return canonical;
  const logical = resolve(cwd, path);
  const rules = await Promise.all(config.liteRootRules.map(async rule => ({
    rule, logical: resolve(rule.path), canonical: await realpath(rule.path).catch(() => undefined),
  })));
  const permits = (target: string, canonicalView: boolean) => {
    const matches = rules.flatMap(entry => {
      const root = canonicalView ? entry.canonical : entry.logical;
      return root && isPathInsideRoot(target, root) ? [{ rule: entry.rule, depth: canonicalPathIdentity(root).length }] : [];
    }).sort((a,b) => b.depth - a.depth);
    return matches.length > 0 && matches.filter(m => m.depth === matches[0]!.depth).every(m => m.rule[permission]);
  };
  if (!permits(logical, false) || !permits(canonical, true)) throw new AccessDeniedError("Directory policy denies " + permission + " access.");
  return canonical;
}
