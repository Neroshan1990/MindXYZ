import type { AgentUsage } from '@mindxyz/shared';

/**
 * List prices in US dollars per million tokens (Claude API, standard speed), used to estimate
 * spending for the caps. Estimates only: the Anthropic console has the real bill.
 */
interface Rates {
  input: number;
  output: number;
  /** 5-minute cache writes, the kind this agent makes. */
  cacheWrite: number;
  cacheRead: number;
}

const RATES: Record<string, Rates> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
};

/**
 * A model not in the table (a refusal fallback can answer with another model): priced high on
 * purpose, so the caps stop early rather than late.
 */
const UNKNOWN: Rates = { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 };

/** The usage numbers the API reports for one response. */
export interface ResponseUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costUsd(model: string, u: ResponseUsage): number {
  const r = RATES[model] ?? UNKNOWN;
  return (
    (u.input_tokens * r.input +
      u.output_tokens * r.output +
      (u.cache_creation_input_tokens ?? 0) * r.cacheWrite +
      (u.cache_read_input_tokens ?? 0) * r.cacheRead) /
    1_000_000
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

export function addUsage(total: AgentUsage, model: string, u: ResponseUsage): AgentUsage {
  return {
    inputTokens: total.inputTokens + u.input_tokens,
    outputTokens: total.outputTokens + u.output_tokens,
    cacheReadTokens: total.cacheReadTokens + (u.cache_read_input_tokens ?? 0),
    cacheWriteTokens: total.cacheWriteTokens + (u.cache_creation_input_tokens ?? 0),
    usd: total.usd + costUsd(model, u),
    requests: total.requests + 1,
  };
}

/** Every token the run sent or received, cached or not. */
export const totalTokens = (u: AgentUsage) =>
  u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
