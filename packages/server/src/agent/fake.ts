import { readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  ProviderError,
  type ContentBlock,
  type Provider,
  type TurnHandlers,
  type TurnRequest,
  type TurnResult,
} from './provider';

/**
 * A scripted stand-in for the model, for tests: no network, no key, no cost. Each turn says what
 * the "model" answers; the requests it got are kept so tests can check them (that history is only
 * appended to, that system prompt and tools never change).
 */
export const FakeTurn = z.object({
  text: z.string().optional(),
  /** A progress note, sent as a thinking block like Claude's updates. */
  note: z.string().optional(),
  tools: z
    .array(z.object({ name: z.string(), input: z.record(z.string(), z.unknown()) }))
    .optional(),
  stop: z.enum(['end_turn', 'max_tokens', 'refusal', 'model_context_window_exceeded']).optional(),
  /**
   * Answer as after server-side compaction: a `compaction` block with this summary first, and a
   * compaction step in `usage.iterations` (4,000 in, 600 out; billed, not in the top-level usage).
   */
  compact: z.string().optional(),
  /** Throw instead of answering: retry (a dropped connection) or fatal (an API error). */
  fail: z.enum(['retry', 'fatal']).optional(),
  /** Wait before answering, to test Stop. */
  delayMs: z.number().int().min(0).max(60_000).optional(),
  usage: z.object({ input: z.number(), output: z.number() }).optional(),
});
export type FakeTurn = z.infer<typeof FakeTurn>;

/** Scenarios for the browser tests: the first whose `when` occurs in the last user message. */
export const FakeScript = z.object({
  scenarios: z.array(z.object({ when: z.string(), turns: z.array(FakeTurn).min(1) })),
});
export type FakeScript = z.infer<typeof FakeScript>;

type TurnSource = (req: TurnRequest, index: number) => FakeTurn;

export class FakeProvider implements Provider {
  readonly requests: TurnRequest[] = [];
  private next = 0;
  private ids = 0;

  constructor(private readonly source: FakeTurn[] | TurnSource) {}

  async turn(req: TurnRequest, h: TurnHandlers): Promise<TurnResult> {
    this.requests.push(structuredClone(req));
    const index = this.next++;
    const t = Array.isArray(this.source)
      ? (this.source[Math.min(index, this.source.length - 1)] ?? { text: 'done' })
      : this.source(req, index);
    if (t.delayMs) await abortableDelay(t.delayMs, h.signal);
    if (h.signal.aborted) throw new ProviderError('Stopped', 'aborted');
    if (t.fail) throw new ProviderError(`fake ${t.fail} failure`, t.fail);

    const content: ContentBlock[] = [];
    if (t.compact) {
      content.push({
        type: 'compaction',
        content: t.compact,
        encrypted_content: 'fake-encrypted',
        signature: 'fake-signature',
      });
    }
    if (t.note) {
      h.onNote(t.note);
      content.push({ type: 'thinking', thinking: t.note, signature: 'fake' });
    }
    if (t.text) {
      for (const piece of t.text.match(/.{1,12}/gs) ?? []) h.onText(piece);
      content.push({ type: 'text', text: t.text });
    }
    for (const tool of t.tools ?? []) {
      content.push({
        type: 'tool_use',
        id: `toolu_fake${++this.ids}`,
        name: tool.name,
        input: tool.input,
      });
    }
    const stopReason = t.stop ?? (t.tools?.length ? 'tool_use' : 'end_turn');
    const message = { input_tokens: t.usage?.input ?? 1000, output_tokens: t.usage?.output ?? 100 };
    return {
      content,
      stopReason,
      usage: t.compact
        ? {
            ...message,
            iterations: [
              { type: 'compaction', input_tokens: 4000, output_tokens: 600 },
              { type: 'message', ...message },
            ],
          }
        : message,
      model: req.model,
      ...(stopReason === 'refusal'
        ? { refusal: { category: 'cyber', explanation: 'fake refusal' } }
        : {}),
    };
  }
}

function abortableDelay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const lastUserText = (req: TurnRequest): string => {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    const text = (m.content as ContentBlock[]).find((b) => b.type === 'text');
    if (text) return String(text.text);
  }
  return '';
};

/** Index of the request within the current user message (0 for the first). */
const turnWithinMessage = (req: TurnRequest): number => {
  let n = 0;
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role === 'assistant') n++;
    if (m.role === 'user' && Array.isArray(m.content)) {
      if ((m.content as ContentBlock[]).some((b) => b.type === 'text')) break;
    }
  }
  return n;
};

/** The browser tests' fake, from a JSON file (MINDXYZ_AGENT_FAKE). */
export function scriptedProvider(file: string): FakeProvider {
  const script = FakeScript.parse(JSON.parse(readFileSync(file, 'utf8')));
  return new FakeProvider((req) => {
    const text = lastUserText(req);
    const scenario = script.scenarios.find((s) => text.includes(s.when));
    if (!scenario) return { text: `(fake model) No scenario for: ${text.slice(0, 80)}` };
    return scenario.turns[Math.min(turnWithinMessage(req), scenario.turns.length - 1)]!;
  });
}
