import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ActiveLiteRoots } from "./alink-active-roots.js";
import type { LiteRootRule } from "./alink-root-policy.js";
import { AgentDaemonConfigChangedError } from "./local-agent-errors.js";
import { AccessDeniedError, canonicalPathIdentity, isPathInsideRoot } from "./roots.js";

export function activeRootsUnavailable(operation: string, cause?: unknown): AgentDaemonConfigChangedError {
  return new AgentDaemonConfigChangedError({
    code: "DAEMON_CONFIG_CHANGED", operation, retryable: true, cause,
    message: "The applied Agent directory policy changed or is unavailable. Retry with the current permissions.",
  });
}

export class LocalAgentActiveRoots {
  private readonly snapshots = new AsyncLocalStorage<ActiveLiteRoots>();

  constructor(private readonly read: () => ActiveLiteRoots) {}

  withSnapshot<T>(revision: string | undefined, method: string, action: () => T): T {
    let snapshot: ActiveLiteRoots;
    try { snapshot = this.read(); }
    catch (cause) { throw activeRootsUnavailable(method, cause); }
    if (snapshot.revision !== revision) throw activeRootsUnavailable(method);
    return this.snapshots.run(snapshot, action);
  }

  authorize(workspace: string, operation: string): string {
    const admitted = this.snapshots.getStore();
    // New HTTP and IPC requests are authorized against one shared revision.
    // Queue dispatch can happen later: honor the original admission AND
    // require that this same directory remains authorized on dispatch.
    if (!admitted) throw new AccessDeniedError("Agent directory admission is missing.");
    if (operation !== "run") return authorizedAgentDirectory(admitted, workspace);
    const current = this.read();
    const originally = authorizedAgentDirectory(admitted, workspace);
    const now = admitted.revision === current.revision ? originally : authorizedAgentDirectory(current, workspace);
    if (canonicalPathIdentity(resolve(workspace)) !== canonicalPathIdentity(originally) || originally !== now) {
      throw new AccessDeniedError("The Agent workspace changed after admission.");
    }
    return now;
  }
}

function authorizedAgentDirectory(policy: ActiveLiteRoots, input: string): string {
  if (!isAbsolute(input)) throw new AccessDeniedError("An absolute Agent workspace is required.");
  const logical = resolve(input);
  const physical = realpathSync.native(logical);
  if (!statSync(physical).isDirectory()) throw new AccessDeniedError("An Agent workspace must be a directory.");
  // The MCP caller normally supplies the validated physical path. Existing
  // Alink profiles may nevertheless store a logical alias (e.g. macOS /tmp).
  const alreadyPhysical = canonicalPathIdentity(physical) === canonicalPathIdentity(logical);
  const realPaths = new Map<string, string | undefined>();
  const physicalPath = (path: string) => {
    path = resolve(path);
    if (!realPaths.has(path)) {
      let canonical: string | undefined;
      try { canonical = realpathSync.native(path); } catch { /* Do not authorize an unresolved root. */ }
      realPaths.set(path, canonical);
    }
    return realPaths.get(path);
  };
  if ((!alreadyPhysical && !policy.allowedRoots.some(root => isPathInsideRoot(logical, root))) ||
      !policy.allowedRoots.some(root => {
        const canonical = physicalPath(root);
        return canonical !== undefined && isPathInsideRoot(physical, canonical);
      })) throw new AccessDeniedError("Agent workspace is outside the applied directory policy.");

  const rules = policy.liteRootRules;
  if (rules && ((!alreadyPhysical && !allowsAgent(logical, rules, rule => resolve(rule.path))) ||
    !allowsAgent(physical, rules, rule => physicalPath(rule.path)))) {
    throw new AccessDeniedError("The applied directory policy denies Agent access.");
  }
  return physical;
}

function allowsAgent(target: string, rules: readonly LiteRootRule[], pathOf: (rule: LiteRootRule) => string | undefined): boolean {
  let depth = -1, allowed = false;
  for (const rule of rules) {
    const root = pathOf(rule);
    if (root === undefined || !isPathInsideRoot(target, root)) continue;
    const length = canonicalPathIdentity(root).length;
    if (length > depth) { depth = length; allowed = rule.agent; }
    else if (length === depth) allowed &&= rule.agent;
  }
  return allowed;
}
