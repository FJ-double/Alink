import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as z from "zod/v4";
import { liteRootRuleSchema, type LiteRootRule } from "./alink-root-policy.js";
import { canonicalPathIdentity, isPathInsideRoot } from "./roots.js";

export interface LiteRootsPolicy {
  readonly allowedRoots: readonly string[];
  readonly liteRootRules?: readonly Readonly<LiteRootRule>[];
}
export interface ActiveLiteRoots extends LiteRootsPolicy {
  readonly schema: 1;
  readonly generation: string;
  readonly revision: string;
}
const activeSchema = z.object({ schema: z.literal(1), generation: z.uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/),
  allowedRoots: z.array(z.string().refine(isAbsolute)), liteRootRules: z.array(liteRootRuleSchema.refine(rule => isAbsolute(rule.path))).optional(),
}).strict();
const fileName = "active-lite-roots.json";
const digest = (policy: Omit<ActiveLiteRoots, "revision">) => createHash("sha256").update(JSON.stringify(policy)).digest("hex");

export function createActiveLiteRoots(policy: LiteRootsPolicy, generation: string = randomUUID()): ActiveLiteRoots {
  const values = { schema: 1 as const, generation, allowedRoots: Object.freeze([...policy.allowedRoots]),
    liteRootRules: policy.liteRootRules ? Object.freeze(policy.liteRootRules.map(({ path, read, write, delete: remove, shell, agent }) => Object.freeze({ path, read, write, delete: remove, shell, agent }))) : undefined };
  return Object.freeze({ ...values, revision: digest(values) });
}

/** A private, checksummed snapshot published by the Node host, not an on-disk config reload. */
export function readActiveLiteRoots(stateDir: string): ActiveLiteRoots {
  const source = readFileSync(join(stateDir, fileName), "utf8");
  if (source.length > 4 * 1024 * 1024) throw new Error("Alink active folder policy is too large.");
  const parsed = activeSchema.parse(JSON.parse(source));
  const snapshot = createActiveLiteRoots(parsed, parsed.generation);
  if (snapshot.revision !== parsed.revision) throw new Error("Alink active folder policy failed its integrity check.");
  return snapshot;
}

export function writeActiveLiteRoots(stateDir: string, snapshot: ActiveLiteRoots): void {
  const source = JSON.stringify(snapshot) + "\n";
  if (source.length > 4 * 1024 * 1024) throw new Error("Alink active folder policy is too large.");
  const dir = mkdtempSync(join(stateDir, ".active-roots-"));
  try {
    const stage = join(dir, fileName);
    writeFileSync(stage, source, { mode: 0o600, flag: "wx" });
    renameSync(stage, join(stateDir, fileName));
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* a stale private empty stage is harmless */ } }
}

const keys = ["read", "write", "delete", "shell", "agent"] as const;
const rules = (policy: LiteRootsPolicy) => new Map(policy.allowedRoots.map(path => {
  const identity = canonicalPathIdentity(path);
  const value = policy.liteRootRules?.find(rule => canonicalPathIdentity(rule.path) === identity);
  return [identity, { path, access: keys.map(key => value ? value[key] : policy.liteRootRules === undefined) }] as const;
}));
const overlap = (a: string, b: string) => isPathInsideRoot(a, b) || isPathInsideRoot(b, a);

export function describeRootPolicyChange(previous: LiteRootsPolicy, next: LiteRootsPolicy) {
  const before = rules(previous), after = rules(next);
  // A hand-written legacy rule may shadow a subtree even though it is not listed as
  // an explicit root. Don't classify rewriting unknown geometry as an unreviewed restriction.
  const legacy = previous.liteRootRules;
  if (legacy && (legacy.length !== before.size || new Set(legacy.map(rule => canonicalPathIdentity(rule.path))).size !== before.size ||
    legacy.some(rule => !before.has(canonicalPathIdentity(rule.path)))) &&
    JSON.stringify(previous.liteRootRules) !== JSON.stringify(next.liteRootRules)) {
    return { potentialExpansion: [...next.allowedRoots], disjointAdditions: false };
  }
  const added = [...after].filter(([id]) => !before.has(id)).map(([, item]) => item.path);
  const removed = [...before].filter(([id]) => !after.has(id)).map(([, item]) => item.path);
  const enabled: string[] = [];
  let amended = false;
  for (const [id, item] of before) {
    const current = after.get(id);
    if (!current) continue;
    if (current.access.some((value, i) => value !== item.access[i])) amended = true;
    if (current.access.some((value, i) => value && !item.access[i])) enabled.push(current.path);
  }
  // Removing a deeper deny rule may expose its path through a surviving parent.
  const shadowed = removed.filter(path => [...after.values()].some(item => overlap(item.path, path)));
  const collision = added.some((path, i) => [...previous.allowedRoots, ...added.slice(0, i)].some(other => overlap(other, path)));
  return { potentialExpansion: [...new Set([...added, ...enabled, ...shadowed])],
    disjointAdditions: !removed.length && !amended && !collision };
}
