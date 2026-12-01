import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { TokenCounts } from "./agent-usage.js";
import { discoverHostAgents } from "./host-agents.js";
import { AgentProviderCancelledError, AgentProviderExecutionError, AgentProviderProtocolError, captureAgentProviderResult } from "./local-agent-errors.js";
import type { LocalAgentDriver, LocalAgentRunInput, LocalAgentRuntime, LocalAgentRuntimeContext } from "./local-agent-runtime.js";
import { terminateProcessTree } from "./process-platform.js";

const spawn = createRequire(import.meta.url)("cross-spawn") as typeof import("node:child_process").spawn;

/** Claude's MCP server exposes tools, not a constrained model turn. Run the user's CLI directly. */
function claudePrintArgs(input: LocalAgentRunInput, sessionId: string): string[] {
  const readOnly = input.writeMode === "read_only";
  const args = [
    "--print", "--output-format", "json", "--restricted",
    "--strict-mcp-config", "--disallowedTools", "mcp__*", "--permission-prompts", "none",
    "--permission-mode", readOnly ? "plan" : "acceptEdits",
    "--tools", readOnly ? "Read,Glob,Grep" : "Read,Glob,Grep,Edit,Write",
  ];
  args.push(input.providerSessionId ? "--resume" : "--session-id", sessionId);
  if (input.model) args.push("--model", input.model);
  if (input.effort) args.push("--effort", input.effort);
  if (input.profileInstructions) args.push("--append-system-prompt", input.profileInstructions);
  args.push("--", input.prompt);
  return args;
}

function claudeUsage(value: unknown): TokenCounts | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const counters = value as Record<string, unknown>;
  const input = counters.input_tokens, output = counters.output_tokens;
  const creation = counters.cache_creation_input_tokens, read = counters.cache_read_input_tokens;
  const verified = (count: unknown): count is number => typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
  if (!verified(input) || !verified(output) || !verified(creation) || !verified(read)) return;
  const inputTokens = input + creation + read;
  const totalTokens = inputTokens + output;
  if (!Number.isSafeInteger(totalTokens) || totalTokens === 0) return;
  return { inputTokens, outputTokens: output, cacheWriteInputTokens: creation, cachedInputTokens: read, totalTokens };
}

export function claudePrintResult(output: string, exitCode = 0, stderr = ""): {
  response: string; sessionId: string | null; usage?: TokenCounts;
} {
  let value: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(output);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed as Record<string, unknown>;
  } catch { /* A CLI failure may have emitted only stderr. */ }

  if (exitCode !== 0 || value?.is_error === true || value?.subtype === "error") {
    const details = [stderr, value?.result, ...(Array.isArray(value?.errors) ? value.errors : [])]
      .filter((entry): entry is string => typeof entry === "string");
    let message = "Claude Code CLI reported an execution failure.";
    if (details.some(detail => /\b401\b|unauthori[sz]ed|not logged in|authenticat|invalid api key/i.test(detail))) {
      message = "Claude Code authentication was rejected.";
    } else if (details.some(detail => /\b(?:402|429)\b|rate limit|quota|billing|credit balance/i.test(detail))) {
      message = "Claude Code reported a quota or billing limit.";
    }
    throw new AgentProviderExecutionError({
      code: "PROVIDER_EXECUTION_ERROR", provider: "claude", operation: "run", retryable: false, message,
    });
  }
  if (value?.type !== "result" || typeof value.result !== "string") {
    throw new AgentProviderProtocolError({
      code: "PROVIDER_PROTOCOL_ERROR", provider: "claude", operation: "run", retryable: false,
      message: "Claude Code CLI did not return a valid result.",
    });
  }
  const usage = claudeUsage(value.usage);
  return { response: value.result, sessionId: typeof value.session_id === "string" && value.session_id ? value.session_id : null,
    ...(usage ? { usage } : {}) };
}

export class ClaudeCliDriver implements LocalAgentDriver {
  readonly provider = "claude" as const;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}
  runtimeKey(context: LocalAgentRuntimeContext): string { return `claude:cli:${context.workspaceRoot}`; }
  createRuntime(context: LocalAgentRuntimeContext) {
    return captureAgentProviderResult({ provider: this.provider, operation: "create_runtime", run: async (): Promise<LocalAgentRuntime> => {
      const executable = discoverHostAgents(this.env).find(agent => agent.id === "claude");
      if (!executable?.installed || !executable.command) throw new Error("Claude Code CLI is not installed.");
      const wrapped = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable.command);
      const terminate = (child: ReturnType<typeof spawn>) => wrapped
        ? terminateProcessTree(child, "SIGTERM", false)
        : child.kill();
      let alive = true;
      let active: {
        child: ReturnType<typeof spawn>;
        closed: Promise<{ code: number; signal: NodeJS.Signals | null }>;
        cancelRequested: boolean;
      } | undefined;
      const stop = async (execution: NonNullable<typeof active>) => {
        const { child, closed } = execution;
        if (child.pid && child.exitCode === null && child.signalCode === null) terminate(child);
        await closed;
      };
      const sessions = new Map<string, { mode: string; usage?: TokenCounts }>();
      return {
        provider: this.provider, isAlive: () => alive,
        releaseSession: async () => undefined,
        close: async () => { alive = false; if (active) await stop(active); },
        run: (input, callbacks) => captureAgentProviderResult({ provider: this.provider, operation: "run", run: async () => {
          const mode = input.writeMode ?? "allowed";
          const sessionId = input.providerSessionId ?? randomUUID();
          const prior = sessions.get(sessionId);
          const savedMode = input.providerSessionWriteMode;
          if (input.providerSessionId &&
            ((savedMode ?? prior?.mode) !== mode || (prior !== undefined && prior.mode !== mode))) {
            callbacks?.onNotRequested?.();
            throw new Error("Cannot resume Claude CLI with a changed or unknown permission mode.");
          }
          if (!alive || active) throw new Error("Claude CLI runtime is closed or occupied.");
          await callbacks?.onSessionId?.(sessionId);
          await callbacks?.onRequest?.();
          if (!alive || active) throw new Error("Claude CLI runtime is closed or occupied.");
          if (prior) sessions.set(sessionId, { mode });
          const command = spawn(executable.command!, claudePrintArgs(input, sessionId), {
            cwd: context.workspaceRoot, env: this.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
          });
          const closed = new Promise<{ code: number; signal: NodeJS.Signals | null }>((resolve) =>
            command.once("close", (code, signal) => resolve({ code: code ?? 1, signal })));
          const execution = { child: command, closed, cancelRequested: false };
          active = execution;
          const isActive = () => active === execution && !execution.cancelRequested &&
            command.pid !== undefined && command.exitCode === null && command.signalCode === null;
          let stdout = "";
          let stderr = "";
          let failure: Error | undefined;
          command.on("error", (error) => { failure ??= error; });
          command.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            if (failure) return;
            stdout += chunk;
            if (stdout.length > 8_000_000) {
              failure = new Error("Claude CLI output exceeded the response limit.");
              terminate(command);
            }
          });
          command.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-1500); });
          try {
            const turnId = randomUUID();
            await callbacks?.onTurnStarted?.(turnId);
            if (isActive()) await callbacks?.onControlReady?.({
              providerThreadId: sessionId, providerTurnId: turnId, isAlive: isActive,
              steer: async () => { throw new Error("Claude Code print mode does not support active steering."); },
              interrupt: async () => {
                if (!isActive() || !terminate(command)) throw new Error("Claude Code turn is no longer active.");
                execution.cancelRequested = true;
                await closed;
              },
            });
            const { code, signal } = await closed;
            if (failure) throw failure;
            callbacks?.onProviderFinished?.();
            if (execution.cancelRequested && (signal || code !== 0)) throw new AgentProviderCancelledError({
              code: "PROVIDER_CANCELLED", provider: this.provider, operation: "run", retryable: false,
              message: "Claude Code process exited after its turn was cancelled.",
            });
            const result = claudePrintResult(stdout, code, stderr);
            if (result.sessionId) {
              if (result.sessionId !== sessionId) throw new AgentProviderProtocolError({
                code: "PROVIDER_PROTOCOL_ERROR", provider: this.provider, operation: "run", retryable: false,
                message: "Claude Code returned a different session than the one requested.",
              });
              const last = result.usage;
              let usage: TokenCounts | undefined;
              if (last && (!input.providerSessionId || prior?.usage)) {
                const before = prior?.usage;
                const totalTokens = last.totalTokens + (before?.totalTokens ?? 0);
                if (Number.isSafeInteger(totalTokens)) usage = {
                  inputTokens: last.inputTokens + (before?.inputTokens ?? 0),
                  outputTokens: last.outputTokens + (before?.outputTokens ?? 0),
                  cachedInputTokens: (last.cachedInputTokens ?? 0) + (before?.cachedInputTokens ?? 0),
                  cacheWriteInputTokens: (last.cacheWriteInputTokens ?? 0) + (before?.cacheWriteInputTokens ?? 0),
                  totalTokens,
                };
              }
              sessions.set(sessionId, { mode, usage });
              if (usage) callbacks?.onUsage?.({ threadId: sessionId, turnId, total: usage, newThread: !input.providerSessionId });
            }
            return { provider: this.provider, providerSessionId: result.sessionId,
              finalResponse: result.response, items: [{ type: "message", text: result.response }] };
          } finally {
            // A failed callback or oversized reply must not finish the turn
            // while the known CLI process is still closing.
            await stop(execution);
            active = undefined;
          }
        } }),
      };
    } });
  }
}
