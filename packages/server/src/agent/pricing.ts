import { AGENT_MODEL_RATES, type AgentModelRates, type AgentUsage } from '@mindxyz/shared';

/** Spending estimates for the caps, from the list prices in AGENT_MODEL_RATES. */
type Rates = AgentModelRates;

const RATES: Record<string, Rates> = AGENT_MODEL_RATES;

/**
 * A model not in the table (a refusal fallback can answer with another model): priced high on
 * purpose, so the caps stop early rather than late.
 */
const UNKNOWN: Rates = { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 };

interface TokenCounts {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** The usage numbers the API reports for one response. */
export interface ResponseUsage extends TokenCounts {
  /**
   * Per-step usage. A `compaction` entry is the summarizing step of server-side compaction: its
   * tokens are billed but NOT included in the top-level numbers. `message` entries are sampling
   * steps; the last one gives the size of the context the reply was made from.
   */
  iterations?: ({ type: string } & TokenCounts)[] | null;
}

const compactions = (u: ResponseUsage) =>
  (u.iterations ?? []).filter((i) => i.type === 'compaction');

const price = (r: Rates, u: TokenCounts) =>
  (u.input_tokens * r.input +
    u.output_tokens * r.output +
    (u.cache_creation_input_tokens ?? 0) * r.cacheWrite +
    (u.cache_read_input_tokens ?? 0) * r.cacheRead) /
  1_000_000;

export function costUsd(model: string, u: ResponseUsage): number {
  const r = RATES[model] ?? UNKNOWN;
  return price(r, u) + compactions(u).reduce((sum, c) => sum + price(r, c), 0);
}

/** The prompt the reply was made from, in tokens: after a compaction, the summarized one. */
export function contextTokens(u: ResponseUsage): number {
  const last = (u.iterations ?? []).filter((i) => i.type === 'message').at(-1) ?? u;
  return (
    last.input_tokens +
    (last.cache_read_input_tokens ?? 0) +
    (last.cache_creation_input_tokens ?? 0)
  );
}

export const emptyUsage = (): AgentUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  usd: 0,
  requests: 0,
});

/** Adds a response, compaction steps included (they are billed like any other tokens). */
export function addUsage(total: AgentUsage, model: string, u: ResponseUsage): AgentUsage {
  const parts: TokenCounts[] = [u, ...compactions(u)];
  const sum = (f: (p: TokenCounts) => number | null | undefined) =>
    parts.reduce((n, p) => n + (f(p) ?? 0), 0);
  return {
    inputTokens: total.inputTokens + sum((p) => p.input_tokens),
    outputTokens: total.outputTokens + sum((p) => p.output_tokens),
    cacheReadTokens: total.cacheReadTokens + sum((p) => p.cache_read_input_tokens),
    cacheWriteTokens: total.cacheWriteTokens + sum((p) => p.cache_creation_input_tokens),
    usd: total.usd + costUsd(model, u),
    requests: total.requests + 1,
  };
}

/** Every token the run sent or received, cached or not. */
export const totalTokens = (u: AgentUsage) =>
  u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
