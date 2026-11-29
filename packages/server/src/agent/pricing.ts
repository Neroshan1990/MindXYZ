import { AGENT_MODEL_RATES, type AgentModelRates, type AgentUsage } from '@mindxyz/shared';

/** Spending estimates for the caps, from the list prices in AGENT_MODEL_RATES. */
type Rates = AgentModelRates;

const RATES: Record<string, Rates> = AGENT_MODEL_RATES;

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
