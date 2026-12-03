import type { SqliteDatabase } from "./db/client.js";

const countKeys = ["inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"] as const;
type CountKey = typeof countKeys[number];
export type TokenCounts = Partial<Record<CountKey, number>> & { inputTokens: number; outputTokens: number; totalTokens: number };

export function tokenGrowth(total: TokenCounts, baseline: TokenCounts, missingAsZero = false): Partial<TokenCounts> {
  const delta: Partial<TokenCounts> = {};
  for (const key of countKeys) {
    const initial = baseline[key] ?? (missingAsZero ? 0 : undefined);
    const current = total[key];
    if (initial !== undefined && current !== undefined && current >= initial) delta[key] = current - initial;
  }
  return delta;
}

export interface AgentUsageObservation {
  threadId: string;
  turnId: string;
  total: TokenCounts;
  lastRequest?: TokenCounts;
  newThread: boolean;
  providerVersion?: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function counts(value: unknown): TokenCounts | undefined {
  const source = object(value);
  if (!source) return undefined;
  const result: Partial<Record<CountKey, number>> = {};
  for (const key of countKeys) {
    if (source[key] === undefined) continue;
    if (!Number.isSafeInteger(source[key]) || (source[key] as number) < 0) return undefined;
    result[key] = source[key] as number;
  }
  if (result.inputTokens === undefined || result.outputTokens === undefined || result.totalTokens === undefined) return undefined;
  return result as TokenCounts;
}

/** Only numeric usage metadata crosses this boundary, never reasoning/prompt content. */
export function parseCodexUsage(value: unknown): Omit<AgentUsageObservation, "newThread" | "providerVersion"> | undefined {
  const event = object(value); const usage = object(event?.tokenUsage);
  const total = counts(usage?.total);
  if (!total || typeof event?.threadId !== "string" || !event.threadId || event.threadId.length > 256 ||
      typeof event.turnId !== "string" || !event.turnId || event.turnId.length > 256) return undefined;
  return { threadId: event.threadId, turnId: event.turnId, total, lastRequest: counts(usage?.last) };
}

interface UsageRow {
  agent_id: string; thread_id: string; turn_id: string;
  total_tokens: number; totals: string; last_request: string | null;
  baseline: string | null; baseline_kind: string; observed_at: string; provider_version: string | null;
}

function prepareUsageWrites(db: SqliteDatabase) {
  const readCurrent = db.prepare<[string, string, string], Pick<UsageRow, "totals" | "baseline" | "baseline_kind">>(
    `select totals, baseline, baseline_kind from agent_usage_snapshots
      where agent_id = ? and thread_id = ? and turn_id = ?`);
  const readLatest = db.prepare<[string, string], string>(`select totals from agent_usage_snapshots where agent_id = ? and thread_id = ?
    order by total_tokens desc, observed_at desc, turn_id limit 1`).pluck();
  const upsert = db.prepare(`insert into agent_usage_snapshots
    (agent_id, thread_id, turn_id, total_tokens, totals, last_request, baseline, baseline_kind, observed_at, provider_version)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(agent_id, thread_id, turn_id) do update set total_tokens=excluded.total_tokens,
      totals=excluded.totals, last_request=excluded.last_request, observed_at=excluded.observed_at,
      provider_version=excluded.provider_version`);
  const write = db.transaction((agentId: string, event: AgentUsageObservation, total: TokenCounts, totals: string) => {
    const current = readCurrent.get(agentId, event.threadId, event.turnId);
    if (current?.totals === totals) return;
    const latest = readLatest.get(agentId, event.threadId);
    if (latest !== undefined) {
      const previous = JSON.parse(latest) as TokenCounts;
      // A reset or stale cumulative notification is not an increment to add.
      if (total.totalTokens < previous.totalTokens || total.inputTokens < previous.inputTokens || total.outputTokens < previous.outputTokens) return;
    }
    let baseline = current?.baseline ?? null;
    let basis = current?.baseline_kind ?? "unknown_resumed_history";
    if (!current && latest !== undefined) { baseline = latest; basis = "since_previous_observation"; }
    else if (!current && event.newThread) {
      baseline = JSON.stringify(Object.fromEntries(Object.keys(total).map((key) => [key, 0])));
      basis = "new_thread";
    }
    const lastRequest = counts(event.lastRequest);
    upsert.run(agentId, event.threadId, event.turnId, total.totalTokens, totals, lastRequest ? JSON.stringify(lastRequest) : null,
      baseline, basis, new Date().toISOString(), event.providerVersion ?? null);
  });
  return { readCurrent, write };
}

const usageWrites = new WeakMap<SqliteDatabase, ReturnType<typeof prepareUsageWrites>>();

export function recordAgentUsage(db: SqliteDatabase, agentId: string, event: AgentUsageObservation): void {
  const total = counts(event.total);
  if (!total) throw new Error("Invalid provider token counts.");
  let queries = usageWrites.get(db);
  if (!queries) usageWrites.set(db, queries = prepareUsageWrites(db));
  const totals = JSON.stringify(total);
  // Exact duplicates never need a writer slot. Recheck changed observations inside the transaction.
  if (queries.readCurrent.get(agentId, event.threadId, event.turnId)?.totals === totals) return;
  queries.write.immediate(agentId, event, total, totals);
}

export function readAgentUsage(db: SqliteDatabase, agentId: string) {
  const all = db.prepare(`select * from agent_usage_snapshots where agent_id = ?
    order by observed_at desc, total_tokens desc, thread_id, turn_id limit 21`).all(agentId) as UsageRow[];
  const rows = all.slice(0, 20).reverse();
  const threads = new Map<string, { threadId: string; totals: TokenCounts; observedAt: string }>();
  const observations = rows.map((row) => {
    const total = JSON.parse(row.totals) as TokenCounts;
    const baseline = row.baseline ? JSON.parse(row.baseline) as TokenCounts : undefined;
    const growth = baseline ? tokenGrowth(total, baseline) : null;
    const latest = threads.get(row.thread_id);
    if (!latest || total.totalTokens >= latest.totals.totalTokens) threads.set(row.thread_id,
      { threadId: row.thread_id, totals: total, observedAt: row.observed_at });
    return { turnId: row.turn_id, threadId: row.thread_id, cumulative: total, growth,
      basis: row.baseline_kind, lastRequest: row.last_request ? JSON.parse(row.last_request) as TokenCounts : null,
      observedAt: row.observed_at, providerVersion: row.provider_version };
  });
  const owner = db.prepare("select provider from local_agent_sessions where id=?").get(agentId) as { provider: string } | undefined;
  return { status: rows.length ? "observed" : "unknown", provider: rows.length ? owner?.provider ?? null : null, scope: "thread_cumulative",
    hasMore: all.length > 20,
    threads: [...threads.values()], observations,
    note: "Provider-reported snapshots, not an invoice or subscription balance. Do not sum cumulative snapshots. Cached input and reasoning output are breakdowns, not additional totals. Growth is since the stated baseline; unobserved resumed history remains unknown." };
}
