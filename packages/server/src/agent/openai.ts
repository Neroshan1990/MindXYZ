import { randomBytes } from 'node:crypto';
import { openaiNeedsKey } from '@mindxyz/shared';
import { getJson, postJson, sseData } from './http';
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
 * Any server that speaks OpenAI's Chat Completions: OpenAI itself, or Ollama and LM Studio on
 * your own machine. Written from the OpenAI, Ollama and LM Studio docs (fetched 2026-11-30):
 * - Streamed tool calls arrive in pieces keyed by `index` (id and name once, then argument
 *   fragments); `stream_options.include_usage` adds a last chunk with the token counts.
 * - OpenAI takes `max_completion_tokens` and `reasoning_effort`; Ollama and LM Studio document
 *   `max_tokens`. Local chat templates may reject a system message after the first, so mid-
 *   conversation notes go to local servers as user messages.
 * - Some local servers send their reasoning as `reasoning_content` or `reasoning` in the delta;
 *   when they do, it is shown as progress notes.
 */

const KEY_NAME = 'OPENAI_API_KEY';

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

const joinText = (blocks: ContentBlock[]) =>
  blocks
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => String(b.text))
    .join('\n\n');

/** The conversation as Chat Completions messages. Other models' thinking is left out. */
export function toOpenAIMessages(
  system: string,
  messages: ProviderMessage[],
  official: boolean,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'system') {
      const note =
        typeof m.content === 'string' ? m.content : joinText(m.content as ContentBlock[]);
      out.push(
        official
          ? { role: 'system', content: note }
          : { role: 'user', content: `System note: ${note}` },
      );
      continue;
    }
    const blocks = (Array.isArray(m.content) ? m.content : []) as ContentBlock[];
    if (m.role === 'user') {
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue;
        const body =
          typeof b.content === 'string' ? b.content : joinText((b.content ?? []) as ContentBlock[]);
        out.push({
          role: 'tool',
          tool_call_id: String(b.tool_use_id),
          content: b.is_error ? `Error: ${body}` : body,
        });
      }
      const said = typeof m.content === 'string' ? m.content : joinText(blocks);
      if (said) out.push({ role: 'user', content: said });
      continue;
    }
    const calls = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({
        id: String(b.id),
        type: 'function' as const,
        function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) },
      }));
    const said = joinText(blocks);
    out.push({
      role: 'assistant',
      content: said || (calls.length ? null : ''),
      ...(calls.length ? { tool_calls: calls } : {}),
    });
  }
  return out;
}

interface Chunk {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: {
        index?: number;
        id?: string | null;
        function?: { name?: string | null; arguments?: string | null };
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
  } | null;
  error?: { message?: string };
}

export const chatUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

export class OpenAIProvider implements Provider {
  constructor(
    private readonly opts: { baseUrl: string; apiKey?: string; effort: boolean; name?: string },
  ) {}

  private get name() {
    return this.opts.name ?? (openaiNeedsKey(this.opts.baseUrl) ? 'OpenAI' : 'The model server');
  }

  async turn(req: TurnRequest, h: TurnHandlers): Promise<TurnResult> {
    const official = openaiNeedsKey(this.opts.baseUrl);
    const res = await postJson(
      this.name,
      chatUrl(this.opts.baseUrl),
      this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {},
      {
        model: req.model,
        messages: toOpenAIMessages(req.system, req.messages, official),
        tools: req.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.input_schema },
        })),
        stream: true,
        stream_options: { include_usage: true },
        ...(official ? { max_completion_tokens: req.maxTokens } : { max_tokens: req.maxTokens }),
        ...(this.opts.effort ? { reasoning_effort: req.effort } : {}),
      },
      h.signal,
      KEY_NAME,
    );

    let text = '';
    let notes = '';
    let finish: string | null = null;
    let usage: Chunk['usage'] = null;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    for await (const data of sseData(res, h.signal)) {
      if (data.trim() === '[DONE]') break;
      let chunk: Chunk;
      try {
        chunk = JSON.parse(data) as Chunk;
      } catch {
        throw new ProviderError(`${this.name} sent a response that could not be read`, 'retry');
      }
      if (chunk.error)
        throw new ProviderError(`${this.name} error: ${chunk.error.message ?? ''}`, 'fatal');
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      const d = choice?.delta;
      if (d) {
        const thought = d.reasoning_content ?? d.reasoning;
        if (typeof thought === 'string' && thought) {
          notes += thought;
          h.onNote(thought);
        }
        if (typeof d.content === 'string' && d.content) {
          text += d.content;
          h.onText(d.content);
        }
        for (const tc of d.tool_calls ?? []) {
          const i = tc.index ?? calls.size;
          const call = calls.get(i) ?? { id: '', name: '', args: '' };
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.name = tc.function.name;
          if (tc.function?.arguments) call.args += tc.function.arguments;
          calls.set(i, call);
        }
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
    }

    const content: ContentBlock[] = [];
    if (notes) content.push({ type: 'thinking', thinking: notes, origin: 'openai' });
    if (text) content.push({ type: 'text', text, origin: 'openai' });
    for (const [, c] of [...calls].sort((a, b) => a[0] - b[0])) {
      let input: unknown = {};
      if (c.args.trim()) {
        try {
          input = JSON.parse(c.args);
        } catch {
          // Cut off at the output limit: the loop does not run calls from a cut-off reply.
          if (finish !== 'length') {
            throw new ProviderError(
              `${this.name}: the model's tool call was not valid JSON`,
              'retry',
            );
          }
        }
      }
      content.push({
        type: 'tool_use',
        id: c.id || `call_${randomBytes(6).toString('hex')}`,
        name: c.name,
        input,
        origin: 'openai',
      });
    }

    const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const hasCalls = calls.size > 0;
    return {
      content,
      stopReason:
        finish === 'length'
          ? 'max_tokens'
          : finish === 'content_filter'
            ? 'refusal'
            : hasCalls
              ? 'tool_use'
              : 'end_turn',
      usage: {
        input_tokens: Math.max(0, (usage?.prompt_tokens ?? 0) - cached),
        output_tokens: usage?.completion_tokens ?? 0,
        cache_read_input_tokens: cached,
      },
      model: req.model,
      ...(finish === 'content_filter'
        ? { refusal: { category: 'content_filter', explanation: null } }
        : {}),
    };
  }
}

/** The model names a server offers (GET {baseUrl}/models), sorted. */
export async function listOpenAIModels(baseUrl: string, apiKey?: string): Promise<string[]> {
  const body = (await getJson(
    `${baseUrl.replace(/\/+$/, '')}/models`,
    apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  )) as { data?: { id?: unknown }[] };
  return (body.data ?? [])
    .map((m) => m.id)
    .filter((id): id is string => typeof id === 'string')
    .sort();
}
