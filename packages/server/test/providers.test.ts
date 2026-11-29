import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { forClaude } from '../src/agent/anthropic';
import {
  GeminiProvider,
  geminiSchema,
  thinkingLevel,
  toGeminiContents,
  type GeminiPart,
} from '../src/agent/gemini';
import { OpenAIProvider, listOpenAIModels, toOpenAIMessages } from '../src/agent/openai';
import {
  ProviderError,
  type ContentBlock,
  type ProviderMessage,
  type TurnRequest,
} from '../src/agent/provider';

/**
 * The Gemini and OpenAI-compatible adapters against local servers that answer the way the
 * providers' docs describe (server-sent events), so the real request and stream code runs.
 */

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  /** SSE events (JSON-encoded unless strings), or a raw body for errors. */
  events?: unknown[];
  body?: string;
}

let replies: Reply[] = [];
const seen: { url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] =
  [];
let base = '';
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    seen.push({ url: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : {} });
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ object: 'list', data: [{ id: 'qwen3:8b' }, { id: 'llama3.1:8b' }] }),
      );
      return;
    }
    const r = replies.shift() ?? { status: 500, body: '{"error":{"message":"no reply scripted"}}' };
    if (r.body !== undefined) {
      res.writeHead(r.status ?? 400, { 'content-type': 'application/json', ...r.headers });
      res.end(r.body);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const e of r.events ?? [])
      res.write(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
    res.end();
  });
});

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  replies = [];
  seen.length = 0;
});

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file',
    input_schema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

const request = (messages: ProviderMessage[], over: Partial<TurnRequest> = {}): TurnRequest => ({
  model: 'gemini-4-hydrogen',
  effort: 'high',
  maxTokens: 64_000,
  system: 'You are a test.',
  tools: TOOLS,
  messages,
  compactAt: null,
  ...over,
});
const user = (text: string): ProviderMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
});
const handlers = () => {
  const out = { text: [] as string[], notes: [] as string[] };
  return {
    out,
    h: {
      onText: (t: string) => out.text.push(t),
      onNote: (t: string) => out.notes.push(t),
      signal: new AbortController().signal,
    },
  };
};

describe('Gemini', () => {
  const gemini = () => new GeminiProvider('test-gemini-key', `${base}/v1beta`);

  it('streams text and thought summaries; keeps the parts verbatim; maps usage', async () => {
    replies.push({
      events: [
        {
          candidates: [
            { content: { role: 'model', parts: [{ text: 'Checking the file.', thought: true }] } },
          ],
        },
        { candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }] },
        {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'lo', thoughtSignature: 'sigEnd' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 1200,
            cachedContentTokenCount: 200,
            candidatesTokenCount: 30,
            thoughtsTokenCount: 50,
          },
        },
      ],
    });
    const { out, h } = handlers();
    const r = await gemini().turn(request([user('hi')]), h);

    const sent = seen[0]!;
    expect(sent.url).toBe('/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse');
    expect(sent.headers['x-goog-api-key']).toBe('test-gemini-key');
    expect(sent.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'You are a test.' }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: {
        maxOutputTokens: 64_000,
        thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true },
      },
    });
    const decl = (
      sent.body.tools as { functionDeclarations: { parametersJsonSchema: object }[] }[]
    )[0]!.functionDeclarations[0]!;
    expect(decl.parametersJsonSchema).toEqual({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    });
    expect(sent.body).not.toHaveProperty('generationConfig.temperature');

    expect(out.notes).toEqual(['Checking the file.']);
    expect(out.text).toEqual(['Hel', 'lo']);
    expect(r.stopReason).toBe('end_turn');
    expect(r.content.filter((b) => b.type !== 'provider_native')).toEqual([
      { type: 'thinking', thinking: 'Checking the file.', origin: 'gemini' },
      { type: 'text', text: 'Hello', origin: 'gemini' },
    ]);
    // The signed part is not merged into the text before it.
    const native = r.content.find((b) => b.type === 'provider_native') as unknown as {
      parts: GeminiPart[];
    };
    expect(native.parts).toEqual([
      { text: 'Checking the file.', thought: true },
      { text: 'Hel' },
      { text: 'lo', thoughtSignature: 'sigEnd' },
    ]);
    expect(r.usage).toEqual({
      input_tokens: 1000,
      output_tokens: 80,
      cache_read_input_tokens: 200,
    });
  });

  it('parallel calls: the signature on the first only; replayed exactly, results batched after', async () => {
    const parts = [
      {
        functionCall: { id: 'c1', name: 'read_file', args: { path: 'a.txt' } },
        thoughtSignature: 'sigA',
      },
      { functionCall: { id: 'c2', name: 'read_file', args: { path: 'b.txt' } } },
    ];
    replies.push({
      events: [{ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] }],
    });
    const { h } = handlers();
    const r = await gemini().turn(request([user('read both')]), h);
    expect(r.stopReason).toBe('tool_use');
    const calls = r.content.filter((b) => b.type === 'tool_use');
    expect(calls.map((b) => [b.id, b.input])).toEqual([
      ['c1', { path: 'a.txt' }],
      ['c2', { path: 'b.txt' }],
    ]);

    const history: ProviderMessage[] = [
      user('read both'),
      { role: 'assistant', content: r.content },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'c1', content: 'A' },
          { type: 'tool_result', tool_use_id: 'c2', content: 'nope', is_error: true },
        ],
      },
      { role: 'system', content: 'The user changed the mode.' },
    ];
    expect(toGeminiContents(history)).toEqual([
      { role: 'user', parts: [{ text: 'read both' }] },
      { role: 'model', parts },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'c1', name: 'read_file', response: { result: 'A' } } },
          { functionResponse: { id: 'c2', name: 'read_file', response: { error: 'nope' } } },
          { text: 'System note: The user changed the mode.' },
        ],
      },
    ]);
  });

  it("another model's turns: text and calls only, the calls marked as not Gemini's", () => {
    const claude: ProviderMessage = {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'secret', signature: 'claude-sig' },
        { type: 'text', text: 'Reading it.' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
      ],
    };
    const contents = toGeminiContents([user('go'), claude]);
    expect(contents[1]).toEqual({
      role: 'model',
      parts: [
        { text: 'Reading it.' },
        {
          functionCall: { id: 'toolu_1', name: 'read_file', args: { path: 'a.txt' } },
          thoughtSignature: 'skip_thought_signature_validator',
        },
      ],
    });
  });

  it('effort, schemas and stops', async () => {
    expect(thinkingLevel('gemini-4-hydrogen', 'max')).toBe('XHIGH');
    expect(thinkingLevel('gemini-3.8-flash', 'xhigh')).toBe('HIGH');
    expect(thinkingLevel('gemini-3.8-flash', 'low')).toBe('LOW');
    expect(
      geminiSchema({ $schema: 'x', anyOf: [{ additionalProperties: true, type: 'string' }] }),
    ).toEqual({
      anyOf: [{ type: 'string' }],
    });

    replies.push({
      events: [{ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }],
    });
    const refused = await gemini().turn(request([user('x')]), handlers().h);
    expect(refused).toMatchObject({ stopReason: 'refusal', refusal: { category: 'safety' } });

    replies.push({
      events: [
        { candidates: [{ content: { parts: [{ text: 'cut' }] }, finishReason: 'MAX_TOKENS' }] },
      ],
    });
    expect((await gemini().turn(request([user('x')]), handlers().h)).stopReason).toBe('max_tokens');

    replies.push({ events: [{ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }] });
    const bad = await gemini()
      .turn(request([user('x')]), handlers().h)
      .catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(ProviderError);
    expect(bad).toMatchObject({ kind: 'retry' });
  });

  it('retries a rate limit, and explains a bad key', async () => {
    replies.push({
      status: 429,
      headers: { 'retry-after': '1' },
      body: '{"error":{"code":429,"message":"Slow down","status":"RESOURCE_EXHAUSTED"}}',
    });
    replies.push({
      events: [{ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }],
    });
    const r = await gemini().turn(request([user('x')]), handlers().h);
    expect(seen).toHaveLength(2);
    expect(r.content[0]).toMatchObject({ text: 'ok' });

    replies.push({
      status: 400,
      body: JSON.stringify({
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
        },
      }),
    });
    const err = await gemini()
      .turn(request([user('x')]), handlers().h)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'fatal' });
    expect((err as Error).message).toMatch(/refused the key.*GEMINI_API_KEY/);

    replies.push({
      status: 500,
      body: '{"error":{"code":500,"message":"Your input context is too long.","status":"INTERNAL"}}',
    });
    const big = await gemini()
      .turn(request([user('x')]), handlers().h)
      .catch((e: unknown) => e);
    expect((big as Error).message).toMatch(/no longer fits/);
    expect(seen).toHaveLength(4); // not retried
  });
});

describe('OpenAI-compatible', () => {
  const local = (opts: { apiKey?: string; effort?: boolean } = {}) =>
    new OpenAIProvider({ baseUrl: `${base}/v1`, effort: false, ...opts });

  it('assembles streamed tool-call fragments, reasoning, and usage', async () => {
    replies.push({
      events: [
        { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
        { choices: [{ index: 0, delta: { reasoning_content: 'Need the file.' } }] },
        { choices: [{ index: 0, delta: { content: 'Let me look.' } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 40,
            prompt_tokens_details: { cached_tokens: 100 },
          },
        },
        '[DONE]',
      ],
    });
    const { out, h } = handlers();
    const r = await local().turn(request([user('hi')], { model: 'qwen3:8b', maxTokens: 8000 }), h);

    const sent = seen[0]!;
    expect(sent.url).toBe('/v1/chat/completions');
    expect(sent.headers.authorization).toBeUndefined();
    expect(sent.body).toMatchObject({
      model: 'qwen3:8b',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 8000,
      messages: [
        { role: 'system', content: 'You are a test.' },
        { role: 'user', content: 'hi' },
      ],
      tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file' } }],
    });
    expect(sent.body).not.toHaveProperty('max_completion_tokens');
    expect(sent.body).not.toHaveProperty('reasoning_effort');

    expect(out.notes).toEqual(['Need the file.']);
    expect(out.text).toEqual(['Let me look.']);
    expect(r.stopReason).toBe('tool_use');
    expect(r.content).toEqual([
      { type: 'thinking', thinking: 'Need the file.', origin: 'openai' },
      { type: 'text', text: 'Let me look.', origin: 'openai' },
      {
        type: 'tool_use',
        id: 'call_1',
        name: 'read_file',
        input: { path: 'a.txt' },
        origin: 'openai',
      },
    ]);
    expect(r.usage).toEqual({ input_tokens: 400, output_tokens: 40, cache_read_input_tokens: 100 });
  });

  it('sends the key and the effort when set; lists models', async () => {
    replies.push({
      events: [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, '[DONE]'],
    });
    await local({ apiKey: 'sk-test', effort: true }).turn(
      request([user('x')], { model: 'm', effort: 'low' }),
      handlers().h,
    );
    expect(seen[0]!.headers.authorization).toBe('Bearer sk-test');
    expect(seen[0]!.body).toMatchObject({ reasoning_effort: 'low' });
    expect(await listOpenAIModels(`${base}/v1/`)).toEqual(['llama3.1:8b', 'qwen3:8b']);
  });

  it('history: tool results as tool messages; system notes as user notes for local servers', () => {
    const history: ProviderMessage[] = [
      user('go'),
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret', signature: 's' },
          { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'boom', is_error: true }],
      },
      { role: 'system', content: 'Plan mode now.' },
    ];
    const tail = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'toolu_1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'toolu_1', content: 'Error: boom' },
    ];
    expect(toOpenAIMessages('S', history, false)).toEqual([
      { role: 'system', content: 'S' },
      { role: 'user', content: 'go' },
      ...tail,
      { role: 'user', content: 'System note: Plan mode now.' },
    ]);
    expect(toOpenAIMessages('S', history, true).at(-1)).toEqual({
      role: 'system',
      content: 'Plan mode now.',
    });
  });

  it('bad tool JSON is retried unless the reply was cut off; errors read plainly', async () => {
    const call = (finish: string) => ({
      events: [
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: 'c', function: { name: 'read_file', arguments: '{"pa' } },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: finish }] },
        '[DONE]',
      ],
    });
    replies.push(call('tool_calls'));
    expect(
      await local()
        .turn(request([user('x')]), handlers().h)
        .catch((e: unknown) => e),
    ).toMatchObject({ kind: 'retry' });
    replies.push(call('length'));
    const cut = await local().turn(request([user('x')]), handlers().h);
    expect(cut.stopReason).toBe('max_tokens');
    expect(cut.content[0]).toMatchObject({ type: 'tool_use', input: {} });

    replies.push({
      status: 401,
      body: '{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}',
    });
    const key = await local()
      .turn(request([user('x')]), handlers().h)
      .catch((e: unknown) => e);
    expect((key as Error).message).toMatch(/refused the key.*OPENAI_API_KEY/);
    replies.push({
      status: 400,
      body: '{"error":{"message":"This model\'s maximum context length is 8192 tokens","code":"context_length_exceeded"}}',
    });
    const long = await local()
      .turn(request([user('x')]), handlers().h)
      .catch((e: unknown) => e);
    expect((long as Error).message).toMatch(/no longer fits/);
  });
});

describe('a conversation with several providers, sent to Claude', () => {
  it("drops other providers' private blocks and thinking; Claude's own blocks are untouched", () => {
    const claudeTurn = {
      role: 'assistant' as const,
      content: [
        { type: 'thinking', thinking: 'mine', signature: 'sig' },
        { type: 'text', text: 'hello' },
      ],
    };
    const geminiTurn = {
      role: 'assistant' as const,
      content: [
        { type: 'thinking', thinking: 'theirs', origin: 'gemini' },
        { type: 'tool_use', id: 'c1', name: 'read_file', input: {}, origin: 'gemini' },
        { type: 'provider_native', provider: 'gemini', parts: [] },
      ] as ContentBlock[],
    };
    const out = forClaude([user('a'), claudeTurn, geminiTurn]);
    expect(out[1]).toBe(claudeTurn); // same object: byte-identical when serialized
    expect(out[2]!.content).toEqual([{ type: 'tool_use', id: 'c1', name: 'read_file', input: {} }]);
  });
});
