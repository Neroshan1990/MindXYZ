import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaMessageParam,
  BetaToolUnion,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import {
  ProviderError,
  type ContentBlock,
  type Provider,
  type ProviderMessage,
  type TurnHandlers,
  type TurnRequest,
  type TurnResult,
} from './provider';

/**
 * Claude through the Anthropic API (streaming Messages, beta namespace for two features):
 * - server-side-fallback: a request a safety classifier declines is re-run on another model
 *   instead of failing (fallbacks: 'default').
 * - thinking-display-updates: Claude's short notes between tool calls come back as readable
 *   progress updates while its reasoning stays hidden.
 * - compact (when on in Settings): the API summarizes a long conversation server-side.
 * The system prompt and the tool list never change within a session and history is only ever
 * appended to, so the prompt cache keeps working and earlier thinking stays valid.
 */
const BETAS = ['server-side-fallback-2026-07-01', 'thinking-display-updates-2026-08-18'];
/** Server-side compaction: long conversations are summarized by the API (Settings → Agent). */
const COMPACTION_BETA = 'compact-2026-01-12';

export class AnthropicProvider implements Provider {
  private readonly client: Anthropic;

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey, maxRetries: 3 });
  }

  async turn(req: TurnRequest, h: TurnHandlers): Promise<TurnResult> {
    const tools: BetaToolUnion[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema as { type: 'object'; [k: string]: unknown },
      // Inputs (whole files) stream as they are written; the registry validates each one.
      eager_input_streaming: true,
    }));
    const stream = this.client.beta.messages.stream(
      {
        model: req.model,
        max_tokens: req.maxTokens,
        system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        tools,
        messages: forClaude(req.messages) as BetaMessageParam[],
        thinking: { type: 'adaptive', display: 'updates' },
        output_config: { effort: req.effort },
        // Also cache the conversation so far: each request re-reads it at the cache-read rate.
        cache_control: { type: 'ephemeral' },
        fallbacks: 'default',
        ...(req.compactAt === null
          ? { betas: BETAS }
          : {
              betas: [...BETAS, COMPACTION_BETA],
              // The API returns a `compaction` block in the reply; it goes back verbatim with
              // the rest of the content, so the history stays append-only.
              context_management: {
                edits: [
                  {
                    type: 'compact_20260112' as const,
                    trigger: { type: 'input_tokens' as const, value: req.compactAt },
                  },
                ],
              },
            }),
      },
      { signal: h.signal },
    );
    stream.on('text', (delta) => h.onText(delta));
    stream.on('thinking', (delta) => h.onNote(delta));
    try {
      const msg = await stream.finalMessage();
      return {
        content: msg.content as unknown as ContentBlock[],
        stopReason: msg.stop_reason,
        usage: msg.usage,
        model: msg.model,
        ...(msg.stop_reason === 'refusal'
          ? {
              refusal: {
                category: msg.stop_details?.category ?? null,
                explanation: msg.stop_details?.explanation ?? null,
              },
            }
          : {}),
      };
    } catch (err) {
      throw toProviderError(err);
    }
  }
}

/**
 * The conversation for Claude when other providers took part: their private blocks
 * (`provider_native`) and their thinking (no Claude signature) are left out, and the `origin`
 * marker comes off their text and tool calls. Claude's own blocks pass through untouched, so the
 * prefix it checks is the same on every request.
 */
export function forClaude(messages: ProviderMessage[]): ProviderMessage[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    const blocks = m.content as ContentBlock[];
    if (!blocks.some((b) => 'origin' in b || b.type === 'provider_native')) return m;
    const kept: ContentBlock[] = [];
    for (const b of blocks) {
      if (b.type === 'provider_native') continue;
      if (!('origin' in b)) {
        kept.push(b);
        continue;
      }
      if (b.type === 'thinking') continue;
      const rest: ContentBlock = { ...b };
      delete rest.origin;
      kept.push(rest);
    }
    return { ...m, content: kept.length ? kept : [{ type: 'text', text: '(no reply)' }] };
  });
}

export function toProviderError(err: unknown): ProviderError {
  if (err instanceof Anthropic.APIUserAbortError) return new ProviderError('Stopped', 'aborted');
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError(`Could not reach the Anthropic API: ${err.message}`, 'retry');
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return new ProviderError(
      'The Anthropic API refused the key (401). Check ANTHROPIC_API_KEY in Settings → API keys.',
      'fatal',
    );
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError(`The key may not use this model (403): ${err.message}`, 'fatal');
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new ProviderError(
      'The Anthropic API is rate limiting this key (429), even after retries. Wait a minute and try again.',
      'fatal',
    );
  }
  if (err instanceof Anthropic.APIError) {
    // The API's own sentence, not the raw JSON body the SDK puts in err.message.
    const body = err.error as { error?: { message?: unknown } } | undefined;
    const detail = typeof body?.error?.message === 'string' ? body.error.message : err.message;
    if (/credit balance/i.test(detail)) {
      return new ProviderError(
        'The Anthropic account behind this key has no API credits left. Add credits under Plans & Billing in the Anthropic Console, then send the message again.',
        'fatal',
      );
    }
    return new ProviderError(`Anthropic API error ${err.status ?? ''}: ${detail}`, 'fatal');
  }
  // Not an API error: tool input JSON that could not be parsed at all, or a stream cut off.
  return new ProviderError(`The response could not be read: ${(err as Error).message}`, 'retry');
}
