import { realpath } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import * as z from "zod/v4";
import { AccessDeniedError, canonicalPathIdentity, isPathInsideRoot, resolveCanonicalAllowedPath } from "./roots.js";
import type { ServerConfig } from "./config.js";
import type { ActiveLiteRoots } from "./alink-active-roots.js";

export const liteRootRuleSchema = z.object({
  path: z.string().min(1),
  read: z.boolean().default(true), write: z.boolean().default(false),
  delete: z.boolean().default(false), shell: z.boolean().default(false), agent: z.boolean().default(false),
}).strict();
export type LiteRootRule = z.output<typeof liteRootRuleSchema>;
export type LitePermission = "read" | "write" | "delete" | "shell" | "agent";

function closestRules(target: string, rules: readonly LiteRootRule[], pathOf: (rule: LiteRootRule, index: number) => string | undefined) {
  let depth = -1;
  const closest: LiteRootRule[] = [];
  rules.forEach((rule, index) => {
    const root = pathOf(rule, index);
    if (!root || !isPathInsideRoot(target, root)) return;
    const length = canonicalPathIdentity(root).length;
    if (length < depth) return;
    if (length > depth) { closest.length = 0; depth = length; }
    closest.push(rule);
  });
  return closest;
}

const requestPolicy = new AsyncLocalStorage<{ config: ServerConfig; policy: ActiveLiteRoots }>();
export function currentLiteRootPolicy(config: ServerConfig): ActiveLiteRoots | undefined {
  const request = requestPolicy.getStore();
  return request?.config === config ? request.policy : config.liteRootPolicy?.();
}
export function withLiteRootPolicy<T>(config: ServerConfig, run: () => T): T {
  const policy = config.liteRootPolicy?.();
  return policy ? requestPolicy.run({ config, policy }, run) : run();
}

export async function authorizeLitePath(config: ServerConfig, path: string, cwd: string,
  required?: LitePermission | readonly LitePermission[]): Promise<string> {
  const policy = currentLiteRootPolicy(config) ?? config;
  const rules = policy.liteRootRules;
  if (!required || rules === undefined) return resolveCanonicalAllowedPath(path, cwd, [...policy.allowedRoots]);
  const permissions = typeof required === "string" ? [required] : required;
  // Share directory resolutions only within this authorization decision.
  const roots = new Map<string, Promise<string>>();
  const resolveRoot = (path: string) => {
    let result = roots.get(path);
    if (!result) { result = realpath(path); roots.set(path, result); }
    return result;
  };
  const canonical = await resolveCanonicalAllowedPath(path, cwd, [...policy.allowedRoots], resolveRoot);
  const logicalRoots = rules.map(rule => resolve(rule.path));
  const logical = closestRules(resolve(cwd, path), rules, (_rule, index) => logicalRoots[index]);
  const physicalRoots = await Promise.all(logicalRoots.map(root => resolveRoot(root).catch(() => undefined)));
  const physical = closestRules(canonical, rules, (_rule, index) => physicalRoots[index]);
  for (const permission of permissions) {
    if (!logical.length || !physical.length || logical.some(rule => !rule[permission]) || physical.some(rule => !rule[permission])) {
      throw new AccessDeniedError("Directory policy denies " + permission + " access.");
    }
  }
  return canonical;
}
