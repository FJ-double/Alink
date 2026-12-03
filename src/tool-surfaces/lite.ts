import { readdir } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import * as z from "zod/v4";
import { AccessDeniedError, isPathInsideRoot, resolveAllowedPath } from "../roots.js";
import { authorizeLitePath, currentLiteRootPolicy, type LitePermission } from "../alink-root-policy.js";
import { liteScope } from "./lite-scope.js";
import { readFileTool, writeFileTool } from "../pi-tools.js";
import { applyPatch, parsePatch } from "../apply-patch.js";
import { readContextSource } from "../workspace-context.js";
import { shellToolAnnotations, WRITE_TOOL_ANNOTATIONS, type ToolRegistrationContext } from "./types.js";
import { WorkLedger } from "../work-ledger.js";
import { trackedWork } from "../tracked-operation.js";
import { argumentFingerprint } from "../mcp-request-diagnostics.js";
import { MAX_PROCESS_YIELD_MS } from "../process-platform.js";
import type { ProcessSnapshot } from "../process-sessions.js";
import { jsonReply, textPage } from "../bounded-reply.js";

const requestKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const yieldTime = z.number().int().min(0).max(MAX_PROCESS_YIELD_MS).optional();
const sessionId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
function commandReply(snapshot: ProcessSnapshot) {
  const page = textPage(snapshot.output);
  return jsonReply({
    output: page.text, output_truncated: snapshot.outputTruncated || page.nextOffset !== null,
    running: snapshot.running, phase: snapshot.phase, session_id: snapshot.sessionId,
    execution_id: snapshot.executionId, exit_code: snapshot.exitCode, signal: snapshot.signal,
    claim_id: snapshot.claimId, resource_state: snapshot.resourceState,
    wall_time_ms: snapshot.wallTimeMs, terminal_replay: snapshot.terminalReplay,
    execution: snapshot.execution,
  }, true);
}

function* matchingLines(text: string, query: string) {
  if (query.includes("\n")) return;
  let start = 0, line = 1;
  for (let found = text.indexOf(query); found !== -1;) {
    let end = text.indexOf("\n", start);
    while (end !== -1 && end < found) {
      start = end + 1;
      line++;
      end = text.indexOf("\n", start);
    }
    const contentEnd = end === -1 ? text.length : end - Number(text.charCodeAt(end - 1) === 13);
    if (found + query.length <= contentEnd) yield { line, text: text.slice(start, Math.min(start + 200, contentEnd)) };
    found = end === -1 ? -1 : text.indexOf(query, end + 1);
  }
}

export function liteInstructions(): string {
  return "Alink: discover authorized directories with list_roots. Use absolute paths for direct tools. No project registration is required. Commands run with local user permissions, not in a filesystem sandbox. Use a unique request_key per command and reuse it only for the same command in the same cwd. If a reply is lost, inspect terminal_sessions before retrying.";
}

export function registerLiteTools({ server, config, processSessions }: Pick<ToolRegistrationContext, "server" | "config" | "processSessions">): void {
  const database = processSessions.executionCoordinator?.sharedDatabaseHandle;
  const authorized = async (path: string): Promise<string> => {
    if (!isAbsolute(path)) throw new Error("An absolute path is required.");
    return authorizeLitePath(config, path, path, "read");
  };
  // One internal run per durable request. A recovered command can close its
  // run without poisoning all subsequent requests in the same directory.
  // Look up legacy shared-run receipts before creating any new run, so
  // upgrades cannot replay requests accepted by an earlier Alink version.
  const scope = (cwd: string, extra: { authInfo?: { clientId: string } }, permission?: LitePermission) => liteScope(config, cwd, extra, permission);
  const findRun = (ledger: WorkLedger, s: Awaited<ReturnType<typeof scope>>, kind: string, key: string) => {
    const row = ledger.db.prepare(`select r.id from console_work_runs r
      where r.workspace_id=? and (r.run_key=? or
        (r.run_key='lite-runtime' and
          (exists(select 1 from console_operations o where o.run_id=r.id and o.request_key=?) or
           exists(select 1 from managed_executions m where m.work_run_id=r.id and m.request_key=? and m.kind='command' and ?='command'))))
      order by case when r.run_key='lite-runtime' then 0 else 1 end limit 1`)
      .get(s.workspaceId, "lite-"+kind+":"+key, kind+":"+key, key, kind) as {id:string}|undefined;
    return row ? ledger.requireScope(row.id,s.directory,s.workspaceId) : undefined;
  };
  const internalRun = (s: Awaited<ReturnType<typeof scope>>, kind: string, key: string) => {
    const ledger = new WorkLedger(config.stateDir, database);
    try {
      return ledger.db.transaction(() => (findRun(ledger,s,kind,key) ?? ledger.begin({
        root:s.directory, workspaceId:s.workspaceId,workItemId:s.workspaceId,
        runKey:"lite-"+kind+":"+key,title:"Alink internal execution scope",
        origin:{entryPoint:"other_mcp",evidence:"server_entry",clientIdHash:s.clientHash},
      })).id).immediate();
    } finally { ledger.close(); }
  };
  const relativeFile = async (root: string, path: string, permission: LitePermission | readonly LitePermission[], originalCwd = root) => {
    if (isAbsolute(path) || /^[A-Za-z]:/.test(path)) throw new Error("File path must be relative to cwd.");
    resolveAllowedPath(path, root, [root]);
    const original = await authorizeLitePath(config, path, originalCwd, permission);
    const canonical = originalCwd === root ? original : await authorizeLitePath(config, path, root, permission);
    if (!isPathInsideRoot(canonical, root)) throw new AccessDeniedError(`Path is outside allowed roots: ${path}`);
    if (original !== canonical) throw new Error("Directory identity changed.");
    return canonical;
  };
  server.registerTool("list_roots", {
    description: "List directories authorized by the local owner.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const { allowedRoots: roots, liteRootRules: permissions } = currentLiteRootPolicy(config) ?? config;
    return { content: [{ type: "text", text: JSON.stringify(permissions ? { roots, permissions } : roots) }],
      structuredContent: { roots, ...(permissions ? { permissions } : {}) } };
  });
  server.registerTool("list_directory", {
    description: "List a page of entries in an authorized absolute directory.",
    inputSchema: {
      path: z.string(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().positive().max(500).default(100),
    },
    annotations: { readOnlyHint: true },
  }, async ({ path, offset, limit }) => {
    const directory = await authorized(path);
    return processSessions.readWorkspace(directory, async () => {
      const entries = (await readdir(directory, { withFileTypes: true }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const page = entries.slice(offset, offset + limit).map(entry => ({
        name: entry.name, type: entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
      }));
      const result = { entries: page, next_offset: offset + limit < entries.length ? offset + limit : null };
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    });
  });
  server.registerTool("read", {
    description: "Read an authorized absolute file path. Use offset and limit for line ranges.",
    inputSchema: {
      path: z.string(),
      offset: z.number().int().positive().optional(),
      limit: z.number().int().positive().optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ path, offset, limit }) => {
    const file = await authorized(path);
    return processSessions.readWorkspace(dirname(file), () =>
      readFileTool({ path: file, offset, limit }, { cwd: dirname(file) }));
  });
  server.registerTool("write", {
    description: "Create or overwrite a UTF-8 text file under authorized cwd. Supply a unique request_key; do not replay uncertain writes with a new key.",
    inputSchema: { cwd: z.string(), path: z.string().min(1), content: z.string().max(512 * 1024), request_key: requestKey },
    annotations: WRITE_TOOL_ANNOTATIONS,
  }, async ({ cwd, path, content, request_key }, extra) => {
    const s = await scope(cwd, extra);
    return trackedWork(config.stateDir, internalRun(s,"write",request_key), { root: s.directory, workspaceId: s.workspaceId }, "write",
      () => processSessions.mutate(s.directory, async () => {
        const file = await relativeFile(s.directory, path, "write", cwd);
        return writeFileTool({ path: file, content }, { cwd: s.directory });
      }), { requestKey: request_key, argumentFingerprint: argumentFingerprint({ path, content }), selectionCount: 1 }, database);
  });
  server.registerTool("apply_patch", {
    description: "Apply a Codex-format patch to relative paths under authorized cwd. Supply a unique request_key for each mutation.",
    inputSchema: { cwd: z.string(), patch: z.string().min(1).max(512 * 1024), request_key: requestKey },
    annotations: WRITE_TOOL_ANNOTATIONS,
  }, async ({ cwd, patch, request_key }, extra) => {
    const s = await scope(cwd, extra);
    return trackedWork(config.stateDir, internalRun(s,"apply_patch",request_key), { root: s.directory, workspaceId: s.workspaceId }, "apply_patch",
      () => processSessions.mutate(s.directory, async () => {
        const actions = parsePatch(patch);
        for (const action of actions) {
          const permissions: LitePermission[] = action.kind === "delete" ? ["delete", "read"] : ["write", "read"];
          const moveTo = action.kind === "update" ? action.moveTo : undefined;
          if (moveTo) permissions.push("delete");
          await relativeFile(s.directory, action.path, permissions, cwd);
          if (moveTo) await relativeFile(s.directory, moveTo, ["write", "read"], cwd);
        }
        return jsonReply({ ...await applyPatch(s.directory, actions) });
      }), { requestKey: request_key, argumentFingerprint: argumentFingerprint({ patch }), selectionCount: 1 }, database);
  });
  server.registerTool("search", {
    description: "Search literal text in selected UTF-8 files under authorized cwd. Use list_directory to discover files.",
    inputSchema: { cwd: z.string(), paths: z.array(z.string().min(1)).min(1).max(24),
      query: z.string().min(1).max(500), limit: z.number().int().positive().max(100).default(50) },
    annotations: { readOnlyHint: true },
  }, async ({ cwd, paths, query, limit }, extra) => {
    const s = await scope(cwd, extra);
    return processSessions.readWorkspace(s.directory, async () => {
      const matches: Array<{ path: string; line: number; text: string }> = [];
      let truncated = false;
      for (const path of paths) {
        await relativeFile(s.directory, path, "read", cwd);
        const file = readContextSource(s.directory, path);
        for (const match of matchingLines(file.bytes.toString("utf8"), query)) {
          if (matches.length === limit) { truncated = true; break; }
          matches.push({ path: file.path, ...match });
        }
        if (truncated) break;
      }
      return jsonReply({ matches, truncated }, true);
    });
  });
  server.registerTool("exec_command", {
    description: "Run a command in an authorized absolute cwd. Runs with local OS permissions, not a sandbox. Reuse request_key only to reconcile the same command.",
    inputSchema: { cwd: z.string(), cmd: z.string().min(1), request_key: requestKey, yield_time_ms: yieldTime },
    annotations: shellToolAnnotations(config),
  }, async ({ cwd, cmd, request_key, yield_time_ms }, extra) => {
    const s = await scope(cwd, extra, "shell");
    const runId = internalRun(s,"command",request_key);
    try {
      return commandReply(await processSessions.start({
        workspaceId: s.workspaceId, workspaceRoot: s.directory, cwd: s.directory,
        command: cmd, requestKey: request_key, workRunId: runId,
        yieldTimeMs: yield_time_ms, maxOutputTokens: 3000,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/RECORDED_OPERATION|RECORDED_EXECUTION/.test(message)) {
        throw new Error("Request already recorded; use terminal_sessions status with the original cwd and request_key. Command was not replayed.");
      }
      throw error;
    }
  });
  server.registerTool("write_stdin", {
    description: "Poll or send input to your own terminal session. Use the original cwd and returned execution_id when available.",
    inputSchema: { cwd: z.string(), session_id: sessionId, execution_id: z.string().optional(),
      chars: z.string().default(""), yield_time_ms: yieldTime },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async ({ cwd, session_id, execution_id, chars, yield_time_ms }, extra) => {
    const s = await scope(cwd, extra, chars ? "shell" : undefined);
    const session = processSessions.listOwnedSessions(s.workspaceId).find(item => item.sessionId === session_id);
    if (!session || session.executionId !== execution_id) throw new Error("Session identity does not match.");
    return commandReply(await processSessions.write({ workspaceId: s.workspaceId,
      sessionId: session_id, executionId: execution_id, chars, yieldTimeMs: yield_time_ms, maxOutputTokens: 3000 }));
  });
  server.registerTool("terminal_sessions", {
    description: "List or cancel your terminal sessions, or inspect a recorded command by its original request_key and see whether its claim is active or quarantined.",
    inputSchema: { cwd: z.string(), action: z.enum(["list", "terminate", "status"]),
      session_id: sessionId.optional(), execution_id: z.string().optional(), request_key: requestKey.optional() },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async ({ cwd, action, session_id, execution_id, request_key }, extra) => {
    const s = await scope(cwd, extra);
    if (action === "list") return jsonReply({ sessions: processSessions.listOwnedSessions(s.workspaceId) });
    if (action === "terminate") {
      const session = processSessions.listOwnedSessions(s.workspaceId).find(item => item.sessionId === session_id);
      if (!session || session.executionId !== execution_id) throw new Error("Session identity does not match.");
      processSessions.terminate(s.workspaceId, session.sessionId);
      return jsonReply({ status: "termination_requested" });
    }
    if (!request_key) throw new Error("request_key is required for status.");
    const ledger = new WorkLedger(config.stateDir, database);
    try {
      const run = findRun(ledger,s,"command",request_key);
      if (!run) return jsonReply({status:"not_recorded"});
      const operation = ledger.db.prepare("select id,status,created_at,finished_at from console_operations where run_id=? and request_key=?")
        .get(run.id, "command:" + request_key) as { id: string; status: string; created_at: string; finished_at: string | null } | undefined;
      const execution = ledger.db.prepare("select id,phase,outcome,resource_state from managed_executions where idempotency_scope=? and request_key=?")
        .get("command:" + run.id, request_key);
      const posixClaim = operation && process.platform === "darwin" && !execution
        ? ledger.db.prepare("select claim_id from alink_posix_command_claims where operation_id=?")
          .get(operation.id) as { claim_id: string } | undefined
        : undefined;
      const recovery = posixClaim
        ? processSessions.recoverTasks(s.directory, "inspect", posixClaim.claim_id, null).items[0]
        : undefined;
      return jsonReply({ status: operation?.status ?? "not_recorded", operation, execution, recovery });
    } finally { ledger.close(); }
  });
  server.registerTool("recover_tasks", {
    description: "Inspect command and supported Agent locks for an authorized cwd, or request proof-gated recovery of a specific interrupted claim.",
    inputSchema: { cwd: z.string(), action: z.enum(["inspect", "recover"]), claim_id: z.string().regex(/^claim_[a-f0-9]{32}$/).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, async ({ cwd, action, claim_id }, extra) => {
    const s = await scope(cwd, extra);
    if (action === "recover" && !claim_id) throw new Error("claim_id required for recover.");
    const agentScope = process.platform === "darwin"
      ? await authorizeLitePath(config, cwd, cwd, "agent").then(directory => directory === s.directory ? s.workspaceId : null, () => null)
      : null;
    return jsonReply(processSessions.recoverTasks(s.directory, action, claim_id, agentScope));
  });
}
