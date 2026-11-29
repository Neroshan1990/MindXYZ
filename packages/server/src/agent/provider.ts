import type { AgentEffort } from '@mindxyz/shared';
import type { ResponseUsage } from './pricing';

/**
 * One model request, in the Anthropic Messages shape (the loop keeps history in that shape; other
 * providers will translate it). Content blocks are passed back to the provider exactly as it
 * returned them.
 */
export interface ProviderTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** A message as sent to the provider: user, assistant, or a mid-conversation system message. */
export interface ProviderMessage {
  role: 'user' | 'assistant' | 'system';
  content: unknown;
}

export interface TurnRequest {
  model: string;
  effort: AgentEffort;
  maxTokens: number;
  system: string;
  tools: ProviderTool[];
  messages: ProviderMessage[];
  /**
   * Summarize the earlier conversation server-side once the input reaches this many tokens
   * (null: never). Not part of the prompt, so changing it keeps the cache and earlier thinking.
   */
  compactAt: number | null;
}

export interface ContentBlock {
  type: string;
  [key: string]: unknown;
}

export interface ToolUseBlock extends ContentBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}

export interface TurnResult {
  content: ContentBlock[];
  stopReason: string | null;
  usage: ResponseUsage;
  /** The model that answered (a refusal fallback can answer with another). */
  model: string;
  refusal?: { category: string | null; explanation: string | null };
}

export interface TurnHandlers {
  onText: (delta: string) => void;
  /** Progress notes between tool calls (thinking shown as updates). */
  onNote: (delta: string) => void;
  signal: AbortSignal;
}

export interface Provider {
  turn(req: TurnRequest, handlers: TurnHandlers): Promise<TurnResult>;
}

/**
 * kind: aborted (Stop), retry (worth re-sending the same request: a dropped connection or tool
 * input that could not be parsed), fatal (tell the user).
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: 'aborted' | 'retry' | 'fatal',
  ) {
    super(message);
  }
}

export const isToolUse = (b: ContentBlock): b is ToolUseBlock =>
  b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string';
