import { randomBytes } from 'node:crypto';
import type { AgentEffort } from '@mindxyz/shared';
import { postJson, sseData } from './http';
import {
  ProviderError,
  type ContentBlock,
  type Provider,
  type ProviderMessage,
  type ProviderTool,
  type TurnHandlers,
  type TurnRequest,
  type TurnResult,
} from './provider';

/**
 * Gemini through its REST API (v1beta generateContent, streamed as server-sent events). Written
 * from Google's docs (fetched 2026-11-30):
 * - Tool calls come back as `functionCall {id, name, args}` parts; results go back as ONE `user`
 *   content with a `functionResponse {name, id, response}` part per call, after all the calls.
 * - Thinking models attach a `thoughtSignature` to the first function call of each step (or to
 *   the last part of a reply without calls). It must go back in the exact part it came in, so the
 *   model's own parts are kept verbatim (a `provider_native` block) and replayed as they were.
 * - Thought summaries (`thought: true` parts) are shown as progress notes.
 * - temperature and the like are not sent: newer models ignore them and will reject them.
 */

export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const KEY_NAME = 'GEMINI_API_KEY';
/** Gemini's default cap on output per request (more needs long decoding). */
const MAX_OUTPUT = 65_536;
/**
 * The docs' value for function-call parts the model did not make itself (here: calls from
 * Claude or another model earlier in the same conversation), so signature checks skip them.
 */
const FOREIGN_SIGNATURE = 'skip_thought_signature_validator';

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

/** The model's own parts of a reply, kept verbatim for the next request (signatures and all). */
export interface GeminiNativeBlock extends ContentBlock {
  type: 'provider_native';
  provider: 'gemini';
  parts: GeminiPart[];
}

const isNative = (b: ContentBlock): b is GeminiNativeBlock =>
  b.type === 'provider_native' && b.provider === 'gemini' && Array.isArray(b.parts);

/** Our ids for calls that came without one; never sent back as ids. */
const LOCAL_ID = 'gm_';

const LEVEL: Record<AgentEffort, string> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  xhigh: 'XHIGH',
  max: 'XHIGH',
};

/** Gemini 4 models think up to XHIGH; earlier ones up to HIGH. */
export function thinkingLevel(model: string, effort: AgentEffort): string {
  const level = LEVEL[effort];
  return level === 'XHIGH' && !/^gemini-4/.test(model) ? 'HIGH' : level;
}

/** JSON Schema for parametersJsonSchema, without keywords the docs do not mention. */
export function geminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema' || k === 'additionalProperties') continue;
    out[k] = geminiSchema(v);
  }
  return out;
}

const text = (c: unknown) =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .filter((b): b is { type: 'text'; text: string } => (b as ContentBlock)?.type === 'text')
          .map((b) => b.text)
          .join('\n')
      : '';

/** The conversation in Gemini's shape. Claude's thinking and compaction blocks are left out. */
export function toGeminiContents(messages: ProviderMessage[]): GeminiContent[] {
  const out: GeminiContent[] = [];
  const names = new Map<string, string>();
  const push = (role: GeminiContent['role'], parts: GeminiPart[]) => {
    if (parts.length === 0) return;
    const last = out.at(-1);
    // Gemini expects turns to alternate; our system notes follow a user message, so they join it.
    if (last && last.role === role && role === 'user') last.parts.push(...parts);
    else out.push({ role, parts });
  };

  for (const m of messages) {
    if (m.role === 'system') {
      push('user', [{ text: `System note: ${text(m.content)}` }]);
      continue;
    }
    const blocks = (Array.isArray(m.content) ? m.content : []) as ContentBlock[];
    if (m.role === 'user') {
      const parts: GeminiPart[] = [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          const id = String(b.tool_use_id);
          const body = typeof b.content === 'string' ? b.content : text(b.content);
          parts.push({
            functionResponse: {
              ...(id.startsWith(LOCAL_ID) ? {} : { id }),
              name: names.get(id) ?? 'unknown_tool',
              response: b.is_error ? { error: body } : { result: body },
            },
          });
        } else if (b.type === 'text' && typeof b.text === 'string') {
          parts.push({ text: b.text });
        }
      }
      if (typeof m.content === 'string') parts.push({ text: m.content });
      push('user', parts);
      continue;
    }
    // assistant
    for (const b of blocks) if (b.type === 'tool_use') names.set(String(b.id), String(b.name));
    const native = blocks.find(isNative);
    if (native) {
      push(
        'model',
        native.parts.map((p) => ({ ...p })),
      );
      continue;
    }
    // Another model's turn: its text and calls; its thinking is not readable here.
    const parts: GeminiPart[] = [];
    let first = true;
    for (const b of blocks) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text) parts.push({ text: b.text });
      if (b.type === 'tool_use') {
        parts.push({
          functionCall: {
            id: String(b.id),
            name: String(b.name),
            args: (b.input ?? {}) as Record<string, unknown>,
          },
          ...(first ? { thoughtSignature: FOREIGN_SIGNATURE } : {}),
        });
        first = false;
      }
    }
    push('model', parts.length ? parts : [{ text: '(no reply)' }]);
  }
  return out;
}

/** Streamed parts, joined where that is safe: never across a signature, a call, or a thought flag. */
function addPart(parts: GeminiPart[], p: GeminiPart) {
  const last = parts.at(-1);
  const plain = (x: GeminiPart) =>
    typeof x.text === 'string' &&
    !x.functionCall &&
    !x.thoughtSignature &&
    Object.keys(x).every((k) => k === 'text' || k === 'thought');
  if (last && plain(last) && plain(p) && Boolean(last.thought) === Boolean(p.thought)) {
    last.text = (last.text ?? '') + (p.text ?? '');
    return;
  }
  parts.push({ ...p });
}

const REFUSALS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'LANGUAGE',
]);

interface GeminiChunk {
  candidates?: {
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
    finishMessage?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    toolUsePromptTokenCount?: number;
  };
  error?: { message?: string };
}

export class GeminiProvider implements Provider {
  constructor(
    private readonly apiKey: string,
    private readonly base = GEMINI_BASE,
  ) {}

  async turn(req: TurnRequest, h: TurnHandlers): Promise<TurnResult> {
    const tools = req.tools.map((t: ProviderTool) => ({
      name: t.name,
      description: t.description,
      parametersJsonSchema: geminiSchema(t.input_schema),
    }));
    const res = await postJson(
      'Gemini',
      `${this.base}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`,
      { 'x-goog-api-key': this.apiKey },
      {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: toGeminiContents(req.messages),
        tools: [{ functionDeclarations: tools }],
        generationConfig: {
          maxOutputTokens: Math.min(req.maxTokens, MAX_OUTPUT),
          thinkingConfig: {
            thinkingLevel: thinkingLevel(req.model, req.effort),
            includeThoughts: true,
          },
        },
      },
      h.signal,
      KEY_NAME,
    );

    const parts: GeminiPart[] = [];
    let finish: string | null = null;
    let blocked: string | null = null;
    let usage: GeminiChunk['usageMetadata'] = {};
    for await (const data of sseData(res, h.signal)) {
      let chunk: GeminiChunk;
      try {
        chunk = JSON.parse(data) as GeminiChunk;
      } catch {
        throw new ProviderError('Gemini sent a response that could not be read', 'retry');
      }
      if (chunk.error)
        throw new ProviderError(`Gemini error: ${chunk.error.message ?? ''}`, 'fatal');
      if (chunk.promptFeedback?.blockReason) blocked = chunk.promptFeedback.blockReason;
      const cand = chunk.candidates?.[0];
      for (const p of cand?.content?.parts ?? []) {
        addPart(parts, p);
        if (typeof p.text === 'string' && p.text) (p.thought ? h.onNote : h.onText)(p.text);
      }
      if (cand?.finishReason) finish = cand.finishReason;
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
    }

    if (
      finish === 'MALFORMED_FUNCTION_CALL' ||
      finish === 'MALFORMED_RESPONSE' ||
      finish === 'UNEXPECTED_TOOL_CALL'
    ) {
      throw new ProviderError(`Gemini returned a malformed tool call (${finish})`, 'retry');
    }
    if (finish === 'MISSING_THOUGHT_SIGNATURE') {
      throw new ProviderError(
        'Gemini rejected the conversation: a thought signature is missing. Start a new conversation for this model.',
        'fatal',
      );
    }

    const content: ContentBlock[] = [];
    for (const p of parts) {
      if (p.functionCall) {
        content.push({
          type: 'tool_use',
          id: p.functionCall.id || `${LOCAL_ID}${randomBytes(6).toString('hex')}`,
          name: p.functionCall.name,
          input: p.functionCall.args ?? {},
          origin: 'gemini',
        });
      } else if (typeof p.text === 'string' && p.text) {
        const prev = content.at(-1);
        const kind = p.thought ? 'thinking' : 'text';
        if (prev && prev.type === kind && prev.origin === 'gemini') {
          prev[kind] = `${String(prev[kind])}${p.text}`;
        } else {
          content.push(
            p.thought
              ? { type: 'thinking', thinking: p.text, origin: 'gemini' }
              : { type: 'text', text: p.text, origin: 'gemini' },
          );
        }
      }
    }
    // The parts exactly as they came, for the next request; other providers skip this block.
    content.push({
      type: 'provider_native',
      provider: 'gemini',
      parts,
    } satisfies GeminiNativeBlock);

    const calls = content.some((b) => b.type === 'tool_use');
    const refusal = blocked ?? (finish && REFUSALS.has(finish) ? finish : null);
    const cached = usage?.cachedContentTokenCount ?? 0;
    return {
      content,
      stopReason: refusal
        ? 'refusal'
        : finish === 'MAX_TOKENS'
          ? 'max_tokens'
          : calls
            ? 'tool_use'
            : 'end_turn',
      usage: {
        input_tokens:
          Math.max(0, (usage?.promptTokenCount ?? 0) - cached) +
          (usage?.toolUsePromptTokenCount ?? 0),
        output_tokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
        cache_read_input_tokens: cached,
      },
      model: req.model,
      ...(refusal ? { refusal: { category: refusal.toLowerCase(), explanation: null } } : {}),
    };
  }
}
