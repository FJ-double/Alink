import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import * as z from "zod/v4";
import { createLocalAgentClient, type LocalAgentClient } from "../local-agent-client.js";
import { readAgentUsage } from "../agent-usage.js";
import type { LocalAgentRecord, LocalAgentStatus, LocalAgentWorkspaceScope } from "../local-agent-store.js";
import { WorkLedger } from "../work-ledger.js";
import { jsonReply, textPage } from "../bounded-reply.js";
import { liteScope } from "./lite-scope.js";
import { currentLiteRootPolicy } from "../alink-root-policy.js";
import type { ToolRegistrationContext } from "./types.js";

type Client = Pick<LocalAgentClient, "start" | "continue" | "get" | "list" | "control" | "cancelQueued" | "wait">;
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const active = (record: LocalAgentRecord) => ["starting", "queued", "running"].includes(record.status);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type AgentCommandStatus = "queued" | "running" | "completed" | "failed" | "stopped";

function presentAgentStatus(status: LocalAgentStatus): AgentCommandStatus {
  switch (status) {
    case "queued":
      return "queued";
    case "starting":
    case "running":
      return "running";
    case "idle":
      return "completed";
    case "error":
      return "failed";
    case "stopped":
      return "stopped";
  }
}

export function registerLiteAgentTool({ server, config, processSessions }: ToolRegistrationContext, client?: Client): void {
  const agents = client ?? createLocalAgentClient(config, config.liteRootPolicy ? () => {
    const current = currentLiteRootPolicy(config);
    if (!current) throw new Error("The applied directory policy is unavailable.");
    return current.revision;
  } : undefined);
  const database = processSessions.executionCoordinator?.sharedDatabaseHandle;
  const usage = (record: LocalAgentRecord) => {
    const ledger = new WorkLedger(config.stateDir, database);
    try {
      const observed = readAgentUsage(ledger.db, record.id);
      const latest = observed.observations.at(-1);
      const turnId = ledger.latestExecution(record.id)?.provider_turn_id;
      const current = turnId ? observed.observations.find(entry =>
        entry.turnId === turnId && entry.threadId === record.providerSessionId) : undefined;
      return { status: observed.status, provider: record.provider,
        scope: observed.scope, threads: observed.threads, latest_observation: latest,
        current_turn: current ? { status: "observed", turn_id: turnId, growth: current.growth, basis: current.basis }
          : { status: "unknown", turn_id: turnId ?? undefined },
        note: observed.note };
    } finally { ledger.close(); }
  };
  const readResponse = (record: LocalAgentRecord, scope: LocalAgentWorkspaceScope, useSuppliedResponse = false) => {
    if (active(record)) return undefined;
    const ledger = new WorkLedger(config.stateDir, database);
    try {
      return ledger.db.transaction(() => {
        const latest = ledger.latestExecution(record.id);
        if (latest) {
          ledger.requireScope(latest.run_id, scope.workspaceRoot, scope.workspaceId);
          const saved = ledger.latestSuccessfulResponse(record.id, latest.run_id);
          if (saved && saved.response !== null) return {
            text: saved.response, kind: saved.executionId === latest.id ? "latest_success" : "previous_success",
          };
        }
        if (record.status !== "idle") return undefined;
        const legacy = useSuppliedResponse || record.latestResponse !== undefined
          ? { response: record.latestResponse }
          : ledger.db.prepare(`select latest_response as response from local_agent_sessions
              where id=? and workspace_id is ? and workspace_root=? and status='idle' and updated_at=?`)
              .get(record.id, record.workspaceId ?? null, record.workspaceRoot, record.updatedAt) as
                { response: string | null } | undefined;
        if (!legacy) return null; // The session changed after the daemon authorized the snapshot.
        return typeof legacy.response === "string" ? { text: legacy.response, kind: "latest_success" } : undefined;
      })();
    } finally { ledger.close(); }
  };
  const receipt = (record: LocalAgentRecord) => ({
    agent_id: record.id, status: presentAgentStatus(record.status),
    provider: record.provider, model: record.model, effort: record.effort,
    provider_turn_id: record.providerTurnId,
    control: { state: record.controlState, actions: record.status === "queued" ? ["cancel"] :
      record.controlState === "devspace_active" && record.providerTurnId ?
        (record.provider === "pi" || record.provider === "opencode" ? ["cancel"] : ["steer", "cancel"]) : [] },
    usage: usage(record),
  });
  server.registerTool("agent_task", {
    description: "Invoke a configured local Agent in an authorized absolute cwd. No project setup required. Start and continue use stable request_key. Observe/list/usage do not invoke inference. Cancel queued work or the exact active provider turn when supported. Agents run with configured OS permissions, not a filesystem sandbox. Usage contains provider observations only, unknown if unavailable.",
    inputSchema: {
      cwd: z.string(), action: z.enum(["providers", "start", "continue", "observe", "list", "usage", "cancel", "steer"]),
      provider: z.string().optional(), agent_id: z.string().optional(),
      prompt: z.string().min(1).max(120_000).optional(), request_key: key.optional(),
      read_only: z.boolean().optional(), model: z.string().optional(), effort: z.string().optional(),
      expected_turn_id: z.string().min(1).max(256).optional(),
      wait_ms: z.number().int().min(0).max(25_000).default(0),
      include_response: z.boolean().default(true), response_offset: z.number().int().nonnegative().default(0),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (input, extra) => {
    if (["start", "continue", "steer"].includes(input.action)) config.liteAgentAdmission?.();
    const s = await liteScope(config, input.cwd, extra, "agent");
    const scope = { workspaceId: s.workspaceId, workspaceRoot: s.directory };
    const reply = (value: Record<string, unknown>, error = false) => ({ ...jsonReply(value, true), ...(error ? { isError: true } : {}) });
    const failure = (error: { code: string; message: string; retryable?: boolean }) =>
      reply({ code: error.code, message: textPage(error.message, 0, 2000).text, retryable: error.retryable }, true);
    if (input.action === "providers") return reply({ providers: config.subagents.providers
      .filter(provider => config.subagents.enabled && provider.enabled)
      .map(provider => ({ id: provider.id, model: provider.model, effort: provider.effort, write_mode: provider.writeMode })) });
    if (input.action === "list") {
      const found = await agents.list(scope, 101);
      if (found.isErr()) return failure(found.error);
      return reply({ agents: found.value.slice(0, 100).map(record => ({ agent_id: record.id,
        status: presentAgentStatus(record.status), provider: record.provider })), truncated: found.value.length > 100 });
    }
    if (input.action === "start") {
      if (!input.provider || !input.prompt || !input.request_key) throw new Error("provider, prompt and request_key are required.");
      if (!config.subagents.enabled || !config.subagents.providers.some(p => p.id === input.provider && p.enabled))
        throw new Error("Provider is not enabled.");
      const item = "lite-agent-" + hash([s.workspaceId, input.provider, input.request_key]);
      const ledger = new WorkLedger(config.stateDir, database);
      let runId: string;
      try {
        runId = ledger.begin({ root: s.directory, workspaceId: s.workspaceId, workItemId: item,
          runKey: "lite-agent", title: "Alink agent execution",
          origin: { entryPoint: "other_mcp", evidence: "server_entry", clientIdHash: s.clientHash } }).id;
      } finally { ledger.close(); }
      const result = await agents.start({ ...scope, target: input.provider, prompt: input.prompt,
        taskKey: input.request_key, workItemId: item, workRunId: runId, freshContext: true,
        model: input.model, effort: input.effort, writeMode: input.read_only ? "read_only" : undefined });
      return result.isErr() ? failure(result.error) : reply(receipt(result.value));
    }
    if (!input.agent_id) throw new Error("agent_id is required.");
    const isObservation = input.action === "observe";
    const found = await agents.get(input.agent_id, scope, isObservation ? extra.signal : undefined, true);
    if (found.isErr()) return failure(found.error);
    let record = found.value;
    if (input.action === "usage") return reply({ agent_id: record.id, usage: usage(record) });
    if (input.action === "cancel" && record.status === "queued") {
      const result = await agents.cancelQueued(record.id, scope);
      return result.isErr() ? failure(result.error) : reply(receipt(result.value));
    }
    if (input.action === "continue" || input.action === "cancel" || input.action === "steer") {
      if (!input.request_key) throw new Error("request_key is required.");
      if (input.action !== "cancel" && !input.prompt) throw new Error("prompt is required.");
      const ledger = new WorkLedger(config.stateDir, database);
      let runId: string;
      try {
        const execution = ledger.latestExecution(record.id);
        if (!execution) throw new Error("No recorded Agent execution; reconcile before continuing.");
        runId = ledger.requireScope(execution.run_id, s.directory, s.workspaceId).id;
      } finally { ledger.close(); }
      if (input.action === "continue") {
        const result = await agents.continue(record.id, input.prompt!, {
          requestKey: input.request_key, workRunId: runId, model: input.model, effort: input.effort,
          writeMode: input.read_only ? "read_only" : undefined,
        }, scope);
        return result.isErr() ? failure(result.error) : reply(receipt(result.value));
      }
      if (!input.expected_turn_id) throw new Error("expected_turn_id is required for active-turn control.");
      const result = await agents.control({ agentId: record.id, action: input.action === "cancel" ? "interrupt" : "steer",
        workRunId: runId, requestKey: input.request_key, expectedTurnId: input.expected_turn_id,
        prompt: input.prompt, scope });
      if (result.isErr()) return failure(result.error);
      const current = await agents.get(record.id, scope, undefined, true);
      if (current.isErr()) return failure(current.error);
      return reply({ ...receipt(current.value), control_accepted: result.value.accepted });
    }
    if (active(record) && input.wait_ms > 0) {
      const deadline = performance.now() + input.wait_ms;
      const awaited = await agents.wait([record.id], scope, input.wait_ms,
        { signal: extra.signal, omitResponse: true });
      if (awaited.isErr() && awaited.error.code !== "AGENT_STORE_ERROR") return failure(awaited.error);
      // Poll only when the daemon cannot await the durable turn, or a newer turn is active.
      let refreshImmediately = awaited.isOk();
      do {
        if (!refreshImmediately) await delay(Math.min(500, Math.max(0, deadline - performance.now())), undefined, { signal: extra.signal });
        refreshImmediately = false;
        const current = await agents.get(record.id, scope, extra.signal, true);
        if (current.isErr()) return failure(current.error);
        record = current.value;
      } while (active(record) && performance.now() < deadline);
    }
    let body = input.include_response ? readResponse(record, scope) : undefined;
    if (body === null) {
      const refreshed = await agents.get(record.id, scope, extra.signal);
      if (refreshed.isErr()) return failure(refreshed.error);
      record = refreshed.value;
      body = readResponse(record, scope, true);
    }
    const response = body && textPage(body.text, input.response_offset);
    return reply({ ...receipt(record), response: response?.text, next_response_offset: response?.nextOffset,
      response_kind: body?.kind, error: record.error ? textPage(record.error, 0, 2000).text : undefined,
      error_code: record.errorCode });
  });
}
