import * as z from "zod/v4";
import { logEvent } from "../logger.js";
import { createHash } from "node:crypto";
import type { ServerConfig } from "../config.js";
import type { ToolContent, ToolLogFields } from "./types.js";

export const compactReplyOption = z.boolean().optional().describe("Send the body once in content[0].text. Omit for compatibility.");

export function resultOutputSchema(extra: z.ZodRawShape = {}, supportsCompact = false): z.ZodRawShape {
  const result = z.string().describe("Model-readable result text. Compact replies put the text in content[0].text.");
  return {
    operation_id: z.string().optional(), work_run_id: z.string().optional(), host_acknowledgment: z.literal("unknown").optional(),
    result: supportsCompact ? result.optional()
      : z.string().describe("Model-readable result text for follow-up reasoning and plain MCP hosts."),
    ...extra,
  };
}

export function logToolCall(config: ServerConfig, fields: ToolLogFields): void {
  if (!config.logging.toolCalls) return;

  const { command, path, workingDirectory, error, ...safeFields } = fields;
  try { logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
    ...safeFields,
    argumentFingerprint: createHash("sha256").update(JSON.stringify({ command, path, workingDirectory })).digest("hex"),
    errorFingerprint: error ? createHash("sha256").update(error).digest("hex") : undefined,
  }); } catch { /* Diagnostics must never turn a successful mutation into a failed tool. */ }
}

export async function runLoggedToolOperation<T>(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  startedAt: number,
  operation: () => Promise<T>,
  resultFields?: (result: T) => Partial<ToolLogFields>,
): Promise<T> {
  try {
    const result = await operation();
    const resultMetadata = resultFields?.(result);
    logToolCall(config, {
      ...fields,
      ...resultMetadata,
      success: resultMetadata?.success ?? true,
      durationMs: Math.round(performance.now() - startedAt),
    });
    return result;
  } catch (error) {
    logToolCall(config, {
      ...fields,
      success: false,
      durationMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export function textBlock(text: string): ToolContent {
  return { type: "text", text };
}
