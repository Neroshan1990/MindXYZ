import {
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  existsSync,
  appendFileSync,
} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_SETTINGS,
  DEFAULT_PROVIDERS,
  type AgentEventRecord,
  type AgentModelInfo,
  type AgentStatus,
  type AgentRestorePreview,
  type AgentRewindResponse,
  type AgentSessionDetail,
  type AgentSettings,
  type AgentSpendingResponse,
  type AuditEntry,
} from '@mindxyz/shared';
import { FakeProvider, type FakeTurn } from '../src/agent/fake';
import { SessionStore } from '../src/agent/sessions';
import { SpendLedger } from '../src/agent/settings';
import { startServer, tempDir, type TestServer } from './helpers';

/** The fake model the server uses; each test sets its script. */
let fake = new FakeProvider([]);
/** The model the service last made a client for. */
let lastModel: AgentModelInfo | null = null;
const script = (turns: FakeTurn[]) => (fake = new FakeProvider(turns));

async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('Timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

for (const split of [false, true]) {
  describe(`agent (${split ? 'split' : 'single-process'})`, () => {
    let s: TestServer;
    const dataDir = tempDir('mx-agent-data-');

    const api = async <T = Record<string, unknown>>(
      method: string,
      url: string,
      payload?: unknown,
    ) => {
      const res = await s.call({
        method: method as 'GET',
        url,
        ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      });
      return { status: res.statusCode, body: res.json() as T };
    };
    const settings = async (patch: Partial<AgentSettings>) => {
      const res = await api('PUT', '/api/agent/settings', { ...DEFAULT_AGENT_SETTINGS, ...patch });
      expect(res.status).toBe(200);
    };
    const newSession = async (mode?: string) =>
      (await api<{ session: { id: string } }>('POST', '/api/agent/sessions', mode ? { mode } : {}))
        .body.session.id;
    const detail = async (id: string) =>
      (await api<AgentSessionDetail>('GET', `/api/agent/sessions/${id}`)).body;
    const events = async (id: string) => (await detail(id)).events.map((r) => r.event);
    const send = async (id: string, text: string) => {
      const res = await api('POST', `/api/agent/sessions/${id}/messages`, { text });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
    };
    const runs = async (id: string) => (await events(id)).filter((e) => e.type === 'run_end');
    /** Send and wait until that run has ended; returns its run_end event. */
    const runToEnd = async (id: string, text: string) => {
      const before = (await runs(id)).length;
      await send(id, text);
      return waitFor(async () => {
        const d = await detail(id);
        const ends = d.events.filter((r) => r.event.type === 'run_end');
        return ends.length > before && d.session.state === 'idle' ? ends.at(-1)!.event : undefined;
      });
    };
    const pendingCall = async (id: string) => waitFor(async () => (await detail(id)).pending[0]);
    const approve = (id: string, callId: string, extra: Record<string, unknown> = {}) =>
      api('POST', `/api/agent/sessions/${id}/approvals/${callId}`, { decision: 'allow', ...extra });
    const results = async (id: string) =>
      (await events(id)).filter((e) => e.type === 'tool_result') as Extract<
        AgentEventRecord['event'],
        { type: 'tool_result' }
      >[];
    const file = (p: string) => path.join(s.root, p);

    beforeAll(async () => {
      s = await startServer({
        split,
        dataDir,
        agentProvider: (model) => {
          lastModel = model;
          return fake;
        },
      });
      writeFileSync(file('a.txt'), 'hello\nworld\n');
      const key = await api('PUT', '/api/secrets/ANTHROPIC_API_KEY', {
        value: 'sk-ant-test-0123456789abcdef',
      });
      expect(key.status).toBe(200);
    });
    afterAll(() => s.close());
    beforeEach(() => settings({}));

    it('needs a key, then answers a question with read tools only', async () => {
      const id = await newSession();
      script([
        { note: 'Looking at the file', tools: [{ name: 'read_file', input: { path: 'a.txt' } }] },
        { text: 'It says hello world.' },
      ]);
      const end = await runToEnd(id, 'What does a.txt say?');
      expect(end).toMatchObject({ type: 'run_end', reason: 'done' });
      const ev = await events(id);
      expect(ev.find((e) => e.type === 'tool_call')).toMatchObject({
        name: 'read_file',
        decision: 'auto',
      });
      expect(ev.find((e) => e.type === 'tool_result')).toMatchObject({ ok: true });
      expect(ev.filter((e) => e.type === 'assistant').at(-1)).toMatchObject({
        text: 'It says hello world.',
      });
      expect((await detail(id)).session.title).toBe('What does a.txt say?');

      // What the model was sent: all 20 tools, a constant system prompt, the mode as a system
      // message after the user's, and the second request extends the first.
      const [r1, r2] = fake.requests;
      expect(r1!.tools).toHaveLength(20);
      expect(r1!.messages.map((m) => m.role)).toEqual(['user', 'system']);
      expect(String(r1!.messages[1]!.content)).toMatch(/Manual mode/);
      expect(r2!.system).toBe(r1!.system);
      expect(JSON.stringify(r2!.tools)).toBe(JSON.stringify(r1!.tools));
      expect(r2!.messages.slice(0, r1!.messages.length)).toEqual(r1!.messages);
      expect(r2!.messages.at(-1)).toMatchObject({ role: 'user' });
      expect(JSON.stringify(r2!.messages.at(-1))).toContain('1\\thello');
    });

    it('code tools find and read definitions; Plan mode allows them', async () => {
      mkdirSync(file('lib'), { recursive: true });
      writeFileSync(
        file('lib/shapes.ts'),
        'export class Box {\n  area(): number {\n    return 1;\n  }\n}\nexport function make() {\n  return new Box();\n}\n',
      );
      const id = await newSession('plan');
      script([
        {
          tools: [
            { name: 'find_symbol', input: { name: 'Box.area' } },
            { name: 'read_symbol', input: { path: 'lib/shapes.ts', name: 'area' } },
            { name: 'repo_map', input: { path: 'lib' } },
            { name: 'outline', input: { path: 'lib/shapes.ts' } },
          ],
        },
        { text: 'Box.area returns 1.' },
      ]);
      expect(await runToEnd(id, 'What does Box.area return?')).toMatchObject({ reason: 'done' });
      const res = await results(id);
      expect(res.map((r) => r.ok)).toEqual([true, true, true, true]);
      const sent = JSON.stringify(fake.requests[1]!.messages.at(-1));
      expect(sent).toContain('lib/shapes.ts:2-4  method Box.area');
      expect(sent).toContain('2\\t  area(): number {\\n3\\t    return 1;\\n4\\t  }');
      expect(sent).toContain('class Box [1]: area');
      expect(sent).toContain('6-8  export function make()');
      // The tool rows in the panel show what was looked up.
      const calls = (await events(id)).filter((e) => e.type === 'tool_call');
      expect(calls[0]).toMatchObject({ name: 'find_symbol', summary: { query: 'Box.area' } });
    });

    it('a conversation keeps the tools and prompt it started with', async () => {
      const fixture = (v: number) =>
        JSON.parse(
          readFileSync(path.join(import.meta.dirname, `fixtures/agent-toolset-v${v}.json`), 'utf8'),
        ) as { system: string; tools: { name: string }[] };
      const v1 = fixture(1);
      const v2 = fixture(2);
      // Conversations saved earlier: before tool sets (no toolset in the first line), and with v2.
      const at = new Date().toISOString();
      const saved = (n: string, toolset?: number) => {
        const id = `as_${'0123456789abcd'}${n}${split ? '1' : '0'}`;
        mkdirSync(path.join(dataDir, 'agent', 'sessions'), { recursive: true });
        writeFileSync(
          path.join(dataDir, 'agent', 'sessions', `${id}.jsonl`),
          [
            { k: 'meta', id, createdAt: at, mode: 'manual', ...(toolset ? { toolset } : {}) },
            { k: 'msg', msg: { role: 'user', content: [{ type: 'text', text: 'earlier' }] } },
            { k: 'msg', msg: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
          ]
            .map((l) => JSON.stringify(l))
            .join('\n') + '\n',
          { mode: 0o600 },
        );
        return id;
      };
      const old = saved('e');
      const second = saved('f', 2);
      await s.restartServer();

      for (const [id, want] of [
        [old, v1],
        [second, v2],
      ] as const) {
        script([{ text: 'still here' }]);
        await runToEnd(id, 'and now?');
        const sent = fake.requests[0]!;
        expect(sent.system).toBe(want.system);
        expect(JSON.parse(JSON.stringify(sent.tools))).toEqual(want.tools);
      }

      const fresh = await newSession();
      script([{ text: 'hi' }]);
      await runToEnd(fresh, 'hello');
      const sentNew = fake.requests[0]!;
      expect(sentNew.tools.map((t) => t.name)).toEqual([
        ...v2.tools.slice(0, 15).map((t) => t.name),
        'find_references',
        'call_hierarchy',
        'impact',
        'run_command',
        'open_in_editor',
      ]);
      // The older tools are sent to new conversations unchanged too.
      for (const t of v2.tools) {
        expect(sentNew.tools.find((n) => n.name === t.name)).toEqual(t);
      }
      expect(sentNew.system).toContain('call_hierarchy');
      expect(sentNew.system).not.toBe(v2.system);
    });

    it('Plan mode refuses changes and the file stays as it was', async () => {
      const id = await newSession('plan');
      script([
        { tools: [{ name: 'write_file', input: { path: 'plan.txt', content: 'x' } }] },
        { text: 'I would create plan.txt.' },
      ]);
      expect(await runToEnd(id, 'make plan.txt')).toMatchObject({ reason: 'done' });
      expect(existsSync(file('plan.txt'))).toBe(false);
      const call = (await events(id)).find((e) => e.type === 'tool_call');
      expect(call).toMatchObject({ decision: 'deny' });
      expect(JSON.stringify(fake.requests[1]!.messages.at(-1))).toMatch(/Plan mode/);
    });

    it('Manual mode asks; approve runs it and Undo takes it back; deny tells the model', async () => {
      const id = await newSession('manual');
      script([
        { tools: [{ name: 'write_file', input: { path: 'new.txt', content: 'new\n' } }] },
        {
          tools: [
            {
              name: 'edit_file',
              input: { path: 'a.txt', old_string: 'hello', new_string: 'HELLO' },
            },
          ],
        },
        { text: 'Done.' },
      ]);
      await send(id, 'create new.txt then edit a.txt');
      const first = await pendingCall(id);
      const call = (await events(id)).find((e) => e.type === 'tool_call');
      expect(call).toMatchObject({
        decision: 'ask',
        canUndo: true,
        summary: {
          path: 'new.txt',
          bytes: 4,
          diff: {
            newFile: true,
            added: 1,
            removed: 0,
            hunks: [{ oldStart: 1, newStart: 1, lines: ['+new'] }],
          },
        },
      });
      expect((await detail(id)).session.state).toBe('waiting');
      expect(existsSync(file('new.txt'))).toBe(false);
      expect((await approve(id, first)).status).toBe(200);

      const second = await waitFor(async () => {
        const p = (await detail(id)).pending[0];
        return p && p !== first ? p : undefined;
      });
      expect(readFileSync(file('new.txt'), 'utf8')).toBe('new\n');
      // The edit is shown as a diff of the file, in place of the bare old and new text.
      const edit = (await events(id)).find((e) => e.type === 'tool_call' && e.id === second);
      expect(edit).toMatchObject({
        summary: {
          path: 'a.txt',
          diff: {
            newFile: false,
            added: 1,
            removed: 1,
            truncated: false,
            hunks: [{ oldStart: 1, newStart: 1, lines: ['-hello', '+HELLO', ' world'] }],
          },
        },
      });
      expect(edit && edit.type === 'tool_call' && edit.summary.oldText).toBeUndefined();
      await api('POST', `/api/agent/sessions/${id}/approvals/${second}`, {
        decision: 'deny',
        reason: 'not now',
      });
      await waitFor(async () => (await detail(id)).session.state === 'idle');
      expect(readFileSync(file('a.txt'), 'utf8')).toBe('hello\nworld\n');
      expect(JSON.stringify(fake.requests[2]!.messages.at(-1))).toContain(
        'declined this action. They said: not now',
      );

      const created = (await results(id)).find((r) => r.id === first)!;
      expect(created.snapshotId).toMatch(/^snap_/);
      const undo = await api('POST', `/api/agent/snapshots/${created.snapshotId}/restore`, {});
      expect(undo.body).toEqual({ restored: ['new.txt'], conflicts: [] });
      expect(existsSync(file('new.txt'))).toBe(false);
    });

    it('auto-edit edits on its own, asks for commands; "Approve always" adds a rule', async () => {
      const id = await newSession('auto-edit');
      script([
        {
          tools: [
            {
              name: 'edit_file',
              input: { path: 'a.txt', old_string: 'world', new_string: 'there' },
            },
          ],
        },
        { tools: [{ name: 'run_command', input: { command: 'echo agent-ran' } }] },
        { tools: [{ name: 'run_command', input: { command: 'echo agent-ran' } }] },
        { text: 'ok' },
      ]);
      await send(id, 'edit and run');
      const ask = await pendingCall(id);
      expect(readFileSync(file('a.txt'), 'utf8')).toBe('hello\nthere\n');
      await approve(id, ask, { always: true });
      await waitFor(async () => (await detail(id)).session.state === 'idle');
      const calls = (await events(id)).filter((e) => e.type === 'tool_call');
      expect(calls.map((c) => c.type === 'tool_call' && c.decision)).toEqual([
        'auto',
        'ask',
        'auto',
      ]);
      const outs = await results(id);
      expect(outs.at(-1)).toMatchObject({ ok: true });
      expect(outs.at(-1)!.text).toContain('agent-ran');
      const status = await api<{ settings: AgentSettings }>('GET', '/api/agent/status');
      expect(status.body.settings.rules).toContainEqual({
        action: 'allow',
        pattern: 'run_command(echo agent-ran)',
      });
      writeFileSync(file('a.txt'), 'hello\nworld\n');
    });

    it('deny rules hold in Auto mode, for each part of a chained command', async () => {
      await settings({
        allowAuto: true,
        rules: [{ action: 'deny', pattern: 'run_command(rm *)' }],
      });
      const id = await newSession('auto');
      script([
        { tools: [{ name: 'run_command', input: { command: 'echo hi; rm -rf a.txt' } }] },
        { text: 'blocked' },
      ]);
      await runToEnd(id, 'clean up');
      expect(existsSync(file('a.txt'))).toBe(true);
      expect((await events(id)).find((e) => e.type === 'tool_call')).toMatchObject({
        decision: 'deny',
      });
    });

    it('Auto mode needs to be allowed in settings', async () => {
      const id = await newSession();
      expect((await api('POST', `/api/agent/sessions/${id}/mode`, { mode: 'auto' })).status).toBe(
        403,
      );
      await settings({ allowAuto: true });
      expect((await api('POST', `/api/agent/sessions/${id}/mode`, { mode: 'auto' })).status).toBe(
        200,
      );
    });

    it('a mode change reaches the model as a system message, history unchanged', async () => {
      const id = await newSession('manual');
      script([{ text: 'one' }, { text: 'two' }]);
      await runToEnd(id, 'first');
      await api('POST', `/api/agent/sessions/${id}/mode`, { mode: 'plan' });
      await runToEnd(id, 'second');
      const [r1, r2] = fake.requests;
      expect(r2!.messages.slice(0, r1!.messages.length)).toEqual(r1!.messages);
      expect(r2!.messages.slice(-3).map((m) => m.role)).toEqual(
        ['assistant', 'user', 'system'].slice(-3),
      );
      expect(String(r2!.messages.at(-1)!.content)).toMatch(/changed the mode.*Plan mode/);
    });

    it('caps stop a model that never finishes', async () => {
      await settings({ caps: { ...DEFAULT_AGENT_SETTINGS.caps, maxRequestsPerRun: 3 } });
      const id = await newSession();
      script([{ tools: [{ name: 'list_files', input: {} }] }]);
      const end = await runToEnd(id, 'loop forever');
      expect(end).toMatchObject({ reason: 'cap' });
      expect(fake.requests).toHaveLength(3);
    });

    it('the dollar caps stop runs, per run and per day', async () => {
      // 1M input tokens on Opus 5.5 ≈ $4 per request.
      await settings({
        caps: { ...DEFAULT_AGENT_SETTINGS.caps, maxUsdPerRun: 5, maxUsdPerDay: 1000 },
      });
      const id = await newSession();
      script([
        { tools: [{ name: 'list_files', input: {} }], usage: { input: 1_000_000, output: 0 } },
      ]);
      expect(await runToEnd(id, 'expensive')).toMatchObject({ reason: 'cap' });
      expect(fake.requests).toHaveLength(2);
      const usage = (await events(id)).filter((e) => e.type === 'usage').at(-1);
      // The meter's context row: the latest request's prompt size.
      expect(usage).toMatchObject({ run: { requests: 2, usd: 8 }, context: 1_000_000 });
      const spending = await api<AgentSpendingResponse>('GET', '/api/agent/spending');
      expect(spending.status).toBe(200);
      expect(spending.body.days).toHaveLength(30);
      // Today is last; earlier tests on this server spent a little too.
      const today = spending.body.days.at(-1)!;
      expect(today.day).toBe(SpendLedger.day());
      expect(today.usd).toBeGreaterThanOrEqual(8);
      expect(spending.body).toMatchObject({ todayUsd: today.usd, maxUsdPerDay: 1000 });
      const anon = await s.app.inject({ method: 'GET', url: '/api/agent/spending' });
      expect(anon.statusCode).toBe(401);

      await settings({ caps: { ...DEFAULT_AGENT_SETTINGS.caps, maxUsdPerDay: 1 } });
      const res = await api('POST', `/api/agent/sessions/${id}/messages`, { text: 'more' });
      expect(res.status).toBe(429);
    });

    it('long conversations are summarized server-side; the summary step is billed', async () => {
      const id = await newSession();
      script([{ text: 'short answer' }]);
      await runToEnd(id, 'first');
      expect(fake.requests.at(-1)!.compactAt).toBe(150_000);

      script([
        {
          compact: 'Summary: the user asked twice.',
          text: 'still here',
          usage: { input: 2000, output: 100 },
        },
      ]);
      await runToEnd(id, 'second');
      const ev = await events(id);
      // What is known of the size before: it had passed the trigger.
      expect(ev.find((e) => e.type === 'compacted')).toMatchObject({
        summary: 'Summary: the user asked twice.',
        atLeast: 150_000,
      });
      // Opus 5.5: the reply (2,000 in, 100 out) $0.010, plus the summary step (4,000 in, 600 out)
      // $0.028, which the API reports only in usage.iterations. Context: the summarized prompt.
      const usage = ev.filter((e) => e.type === 'usage').at(-1) as Extract<
        (typeof ev)[number],
        { type: 'usage' }
      >;
      expect(usage).toMatchObject({ context: 2000, run: { inputTokens: 6000, outputTokens: 700 } });
      expect(usage.run.usd).toBeCloseTo(0.038, 6);

      // The block goes back exactly as it came, inside the assistant turn.
      script([{ text: 'third' }]);
      await runToEnd(id, 'third');
      const sent = fake.requests
        .at(-1)!
        .messages.filter((m) => m.role === 'assistant')
        .flatMap((m) => m.content as { type: string }[])
        .find((b) => b.type === 'compaction');
      expect(sent).toEqual({
        type: 'compaction',
        content: 'Summary: the user asked twice.',
        encrypted_content: 'fake-encrypted',
        signature: 'fake-signature',
      });

      // Off in Settings: no trigger is sent. Below the API's minimum: refused.
      await settings({ compaction: { enabled: false, triggerTokens: 150_000 } });
      script([{ text: 'x' }]);
      await runToEnd(id, 'fourth');
      expect(fake.requests.at(-1)!.compactAt).toBeNull();
      const low = await api('PUT', '/api/agent/settings', {
        ...DEFAULT_AGENT_SETTINGS,
        compaction: { enabled: true, triggerTokens: 10_000 },
      });
      expect(low.status).toBe(400);
    });

    it('a conversation too large for the context window ends with a plain message', async () => {
      const id = await newSession();
      script([{ stop: 'model_context_window_exceeded' }]);
      const end = await runToEnd(id, 'too much');
      expect(end).toMatchObject({ reason: 'error' });
      expect(end && 'message' in end && end.message).toMatch(/no longer fits/);
    });

    it('other providers: a Gemini or local model runs with its own key, prices and window', async () => {
      const models = async () => (await api<AgentStatus>('GET', '/api/agent/status')).body.models;
      expect((await models()).find((m) => m.key === 'gemini:gemini-4-hydrogen')).toMatchObject({
        provider: 'gemini',
        ready: false,
        context: 1_048_576,
      });
      const id = await newSession();
      const pick = (model: string, effort = 'high') =>
        api('POST', `/api/agent/sessions/${id}/model`, { model, effort });
      expect((await pick('gemini:gemini-4-hydrogen')).status).toBe(200);
      const refused = await api('POST', `/api/agent/sessions/${id}/messages`, { text: 'hi' });
      expect(refused.status).toBe(412);
      expect(JSON.stringify(refused.body)).toContain('GEMINI_API_KEY');

      await api('PUT', '/api/secrets/GEMINI_API_KEY', { value: 'AIza-test-0123456789abcdef' });
      try {
        script([{ text: 'from gemini', usage: { input: 1_000_000, output: 0 } }]);
        await runToEnd(id, 'hi');
        expect(lastModel).toMatchObject({ provider: 'gemini', id: 'gemini-4-hydrogen' });
        // The provider's name for the model; no compaction (Claude only); Gemini's price.
        expect(fake.requests.at(-1)).toMatchObject({
          model: 'gemini-4-hydrogen',
          effort: 'high',
          compactAt: null,
        });
        const usage = (await events(id)).filter((e) => e.type === 'usage').at(-1);
        expect(usage).toMatchObject({ run: { usd: 1.5 } });
      } finally {
        await api('DELETE', '/api/secrets/GEMINI_API_KEY');
      }

      // A model on your own machine: no key, no charge, and a small window caps the output.
      await settings({
        providers: {
          ...DEFAULT_PROVIDERS,
          openai: {
            baseUrl: 'http://127.0.0.1:9/v1',
            models: [{ id: 'qwen3:8b', input: 0, cachedInput: 0, output: 0, context: 32_768 }],
          },
        },
      });
      expect((await models()).find((m) => m.key === 'openai:qwen3:8b')).toMatchObject({
        ready: true,
        effort: false,
      });
      expect((await pick('openai:qwen3:8b', 'low')).status).toBe(200);
      script([{ text: 'from qwen', usage: { input: 5000, output: 100 } }]);
      await runToEnd(id, 'again');
      expect(lastModel).toMatchObject({ provider: 'openai', id: 'qwen3:8b' });
      expect(fake.requests.at(-1)).toMatchObject({ model: 'qwen3:8b', maxTokens: 8192 });
      expect((await events(id)).filter((e) => e.type === 'usage').at(-1)).toMatchObject({
        run: { usd: 0 },
      });

      // Models that are not in the list are refused, as a choice or as the default.
      expect((await pick('openai:not-listed')).status).toBe(400);
      const bad = await api('PUT', '/api/agent/settings', {
        ...DEFAULT_AGENT_SETTINGS,
        model: 'openai:not-listed',
      });
      expect(bad.status).toBe(400);
    });

    it('never runs a tool call cut off at max_tokens', async () => {
      const id = await newSession('auto-edit');
      script([
        {
          tools: [{ name: 'write_file', input: { path: 'cut.txt', content: 'partial' } }],
          stop: 'max_tokens',
        },
        { text: 'I will do it in smaller steps.' },
      ]);
      expect(await runToEnd(id, 'write a big file')).toMatchObject({ reason: 'done' });
      expect(existsSync(file('cut.txt'))).toBe(false);
      expect(JSON.stringify(fake.requests[1]!.messages.at(-1))).toContain(
        'cut off at the token limit',
      );
    });

    it('a refusal ends the run', async () => {
      const id = await newSession();
      script([{ text: '', stop: 'refusal' }]);
      expect(await runToEnd(id, 'something')).toMatchObject({ reason: 'refusal' });
    });

    it('a dropped connection is retried; an API error ends the run with its message', async () => {
      const id = await newSession();
      let n = 0;
      fake = new FakeProvider(() => (n++ === 0 ? { fail: 'retry' } : { text: 'fine' }));
      expect(await runToEnd(id, 'hi')).toMatchObject({ reason: 'done' });
      script([{ fail: 'fatal' }]);
      expect(await runToEnd(id, 'again')).toMatchObject({
        reason: 'error',
        message: 'fake fatal failure',
      });
    });

    it('Stop during an approval leaves a valid history and the next run works', async () => {
      const id = await newSession('manual');
      script([
        { tools: [{ name: 'write_file', input: { path: 's.txt', content: 'x' } }] },
        { text: 'ok' },
      ]);
      await send(id, 'write s.txt');
      const callId = await pendingCall(id);
      expect((await api('POST', `/api/agent/sessions/${id}/stop`, {})).body).toEqual({
        stopped: true,
      });
      expect((await runs(id)).at(-1)).toMatchObject({ reason: 'stopped' });
      expect(existsSync(file('s.txt'))).toBe(false);
      script([{ text: 'hello again' }]);
      expect(await runToEnd(id, 'continue')).toMatchObject({ reason: 'done' });
      const msgs = fake.requests[0]!.messages;
      const results = msgs.filter(
        (m) => m.role === 'user' && JSON.stringify(m.content).includes(callId),
      );
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0])).toContain('stopped the agent');
    });

    it('each conversation keeps its own model and effort, from its next message on', async () => {
      await settings({ model: 'claude-sonnet-5-5', effort: 'low' });
      const id = await newSession();
      expect((await detail(id)).session).toMatchObject({
        model: 'claude-sonnet-5-5',
        effort: 'low',
      });
      // A later change to the default leaves this conversation as it was.
      await settings({ model: 'claude-opus-5-5', effort: 'high' });
      expect((await detail(id)).session).toMatchObject({ model: 'claude-sonnet-5-5' });
      script([{ text: 'one' }]);
      await runToEnd(id, 'first');
      expect(fake.requests[0]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'low' });

      const switched = await api<{ session: Record<string, unknown> }>(
        'POST',
        `/api/agent/sessions/${id}/model`,
        { model: 'claude-opus-5-5', effort: 'max' },
      );
      expect(switched.status).toBe(200);
      expect(switched.body.session).toMatchObject({ model: 'claude-opus-5-5', effort: 'max' });
      expect((await events(id)).at(-1)).toMatchObject({
        type: 'model',
        model: 'claude-opus-5-5',
        effort: 'max',
      });
      script([{ text: 'two' }]);
      await runToEnd(id, 'second');
      // The new model gets the whole conversation, unchanged (append-only across the switch).
      expect(fake.requests[0]).toMatchObject({ model: 'claude-opus-5-5', effort: 'max' });
      expect(JSON.stringify(fake.requests[0]!.messages)).toContain('first');

      const bad = await api('POST', `/api/agent/sessions/${id}/model`, {
        model: 'gpt-5',
        effort: 'low',
      });
      expect(bad.status).toBe(400);

      // Locked while a run is going: a run keeps the model it started with.
      script([{ text: 'slow', delayMs: 20_000 }]);
      await send(id, 'third');
      await waitFor(async () => fake.requests.length > 0);
      const locked = await api('POST', `/api/agent/sessions/${id}/model`, {
        model: 'claude-sonnet-5-5',
        effort: 'low',
      });
      expect(locked.status).toBe(409);
      await api('POST', `/api/agent/sessions/${id}/stop`, {});
      expect((await detail(id)).session).toMatchObject({ model: 'claude-opus-5-5' });
    });

    it('Stop ends a model request and a running command', async () => {
      await settings({ allowAuto: true });
      const id = await newSession('auto');
      script([{ text: 'thinking…', delayMs: 20_000 }]);
      await send(id, 'slow');
      await waitFor(async () => fake.requests.length > 0);
      const t0 = Date.now();
      await api('POST', `/api/agent/sessions/${id}/stop`, {});
      expect(Date.now() - t0).toBeLessThan(3000);
      expect((await runs(id)).at(-1)).toMatchObject({ reason: 'stopped' });

      script([{ tools: [{ name: 'run_command', input: { command: 'sleep 30' } }] }, { text: 'x' }]);
      await send(id, 'sleep');
      await waitFor(
        async () => (await events(id)).filter((e) => e.type === 'tool_call').length > 0,
      );
      await new Promise((r) => setTimeout(r, 300)); // let the command start
      const t1 = Date.now();
      await api('POST', `/api/agent/sessions/${id}/stop`, {});
      expect(Date.now() - t1).toBeLessThan(5000);
      expect((await results(id)).at(-1)!.text).toContain('stopped by the user');
    });

    it('undo works for edits, moves, folders and deletes, and reports later changes', async () => {
      mkdirSync(file('u/sub'), { recursive: true });
      writeFileSync(file('u/one.txt'), 'one\n');
      writeFileSync(file('u/sub/two.txt'), 'two\n');
      writeFileSync(file('u/edit.txt'), 'before\n');
      const id = await newSession('auto-edit');
      script([
        {
          tools: [
            {
              name: 'edit_file',
              input: { path: 'u/edit.txt', old_string: 'before', new_string: 'after' },
            },
          ],
        },
        { tools: [{ name: 'move', input: { from: 'u/one.txt', to: 'u/uno.txt' } }] },
        { tools: [{ name: 'create_folder', input: { path: 'u/made' } }] },
        { tools: [{ name: 'delete', input: { path: 'u/sub' } }] },
        { text: 'done' },
      ]);
      await runToEnd(id, 'reorganize');
      expect(readFileSync(file('u/edit.txt'), 'utf8')).toBe('after\n');
      expect(existsSync(file('u/uno.txt')) && !existsSync(file('u/sub'))).toBe(true);
      const snaps = (await results(id)).map((r) => r.snapshotId);
      expect(snaps.every(Boolean)).toBe(true);
      const restore = (sid: string, force = false) =>
        api<{ restored: string[]; conflicts: string[] }>(
          'POST',
          `/api/agent/snapshots/${sid}/restore`,
          { force },
        );

      for (const sid of [...snaps].reverse().slice(0, 3)) {
        expect((await restore(sid!)).body.conflicts).toEqual([]);
      }
      expect(readFileSync(file('u/sub/two.txt'), 'utf8')).toBe('two\n');
      expect(existsSync(file('u/made'))).toBe(false);
      expect(readFileSync(file('u/one.txt'), 'utf8')).toBe('one\n');

      // The user saves the file after the agent: undo leaves it alone unless forced.
      writeFileSync(file('u/edit.txt'), 'user edit\n');
      expect((await restore(snaps[0]!)).body.conflicts).toEqual(['u/edit.txt']);
      expect(readFileSync(file('u/edit.txt'), 'utf8')).toBe('user edit\n');
      expect((await restore(snaps[0]!, true)).body.conflicts).toEqual([]);
      expect(readFileSync(file('u/edit.txt'), 'utf8')).toBe('before\n');
      expect((await events(id)).filter((e) => e.type === 'restored').length).toBeGreaterThanOrEqual(
        4,
      );
    });

    it('preview shows what Undo does; rewind undoes from a change on; the model is told', async () => {
      mkdirSync(file('r'), { recursive: true });
      writeFileSync(file('r/a.txt'), 'v1\n');
      const id = await newSession('auto-edit');
      const edit = (from: string, to: string) => ({
        name: 'edit_file',
        input: { path: 'r/a.txt', old_string: from, new_string: to },
      });
      script([{ tools: [edit('v1', 'v2')] }, { text: 'first done' }]);
      await runToEnd(id, 'first');
      script([
        { tools: [edit('v2', 'v3')] },
        { tools: [{ name: 'write_file', input: { path: 'r/new.txt', content: 'new\n' } }] },
        { text: 'second done' },
      ]);
      await runToEnd(id, 'second');
      const [s1, s2, s3] = (await results(id)).map((r) => r.snapshotId!);
      expect(readFileSync(file('r/a.txt'), 'utf8')).toBe('v3\n');

      const preview = async (sid: string) =>
        (await api<AgentRestorePreview>('GET', `/api/agent/snapshots/${sid}/preview`)).body.steps;
      const [restoreA] = await preview(s2!);
      expect(restoreA).toMatchObject({ path: 'r/a.txt', action: 'restore', conflict: false });
      expect(restoreA!.diff!.hunks.flatMap((h) => h.lines)).toEqual(['-v3', '+v2']);
      expect(await preview(s3!)).toMatchObject([
        { path: 'r/new.txt', action: 'delete', conflict: false, diff: { removed: 1, added: 0 } },
      ]);

      // The user edits the new file: rewinding stops there, before touching anything.
      writeFileSync(file('r/new.txt'), 'mine\n');
      expect((await preview(s3!))[0]).toMatchObject({ conflict: true });
      const rewind = (sid: string, force = false) =>
        api<AgentRewindResponse>('POST', `/api/agent/sessions/${id}/rewind`, {
          snapshotId: sid,
          force,
        });
      expect((await rewind(s1!)).body).toEqual({
        undone: [],
        stoppedAt: s3,
        conflicts: ['r/new.txt'],
      });
      expect(readFileSync(file('r/a.txt'), 'utf8')).toBe('v3\n');
      // Forced: every change from the first on, newest first.
      expect((await rewind(s1!, true)).body).toEqual({
        undone: [s3, s2, s1],
        stoppedAt: null,
        conflicts: [],
      });
      expect(readFileSync(file('r/a.txt'), 'utf8')).toBe('v1\n');
      expect(existsSync(file('r/new.txt'))).toBe(false);
      expect((await rewind(s1!)).body.undone).toEqual([]);
      expect((await rewind('snap_0000000000000000')).status).toBe(404);

      // The next message tells the model, once, in a system message after the user's.
      script([{ text: 'noted' }]);
      await runToEnd(id, 'third');
      const last = fake.requests.at(-1)!.messages;
      expect(last.at(-2)).toMatchObject({ role: 'user' });
      expect(last.at(-1)).toMatchObject({ role: 'system' });
      const note = String(last.at(-1)!.content);
      expect(note).toMatch(/The user undid some of your file changes/);
      expect(note).toContain('r/a.txt (your edit_file call)');
      expect(note).toContain('r/new.txt (your write_file call)');
      script([{ text: 'again' }]);
      await runToEnd(id, 'fourth');
      expect(fake.requests.at(-1)!.messages.at(-1)).toMatchObject({ role: 'user' });

      // Not while the agent works.
      const busy = await newSession('manual');
      script([
        { tools: [{ name: 'write_file', input: { path: 'r/b.txt', content: 'b' } }] },
        { text: 'not written' },
      ]);
      await send(busy, 'write b');
      const callId = await pendingCall(busy);
      const refused = await api('POST', `/api/agent/sessions/${busy}/rewind`, {
        snapshotId: 'snap_0000000000000000',
      });
      expect(refused.status).toBe(409);
      await api('POST', `/api/agent/sessions/${busy}/approvals/${callId}`, { decision: 'deny' });
      await waitFor(async () => (await detail(busy)).session.state === 'idle');
    }, 30_000);

    it('binary files cannot be undone, so changing them always asks', async () => {
      writeFileSync(file('bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255]));
      await settings({ allowAuto: true });
      const id = await newSession('auto');
      script([{ tools: [{ name: 'delete', input: { path: 'bin.dat' } }] }, { text: 'x' }]);
      await send(id, 'delete it');
      const callId = await pendingCall(id);
      const call = (await events(id)).find((e) => e.type === 'tool_call');
      expect(call).toMatchObject({ decision: 'ask', canUndo: false });
      expect(call && 'reason' in call && call.reason).toMatch(/cannot be undone/);
      await api('POST', `/api/agent/sessions/${id}/approvals/${callId}`, { decision: 'deny' });
      await waitFor(async () => (await detail(id)).session.state === 'idle');
      expect(existsSync(file('bin.dat'))).toBe(true);
    });

    it('tool calls are audited as the agent; session files are private', async () => {
      const audit = await api<{ entries: AuditEntry[] }>('GET', '/api/audit?limit=200');
      const tool = audit.body.entries.find((e) => e.path === 'tool/read_file');
      expect(tool?.actor).toMatchObject({ kind: 'agent' });
      expect(audit.body.entries.some((e) => e.path.startsWith('/api/agent/sessions'))).toBe(true);
      const sessions = path.join(dataDir, 'agent', 'sessions');
      const [one] = (await api<{ sessions: { id: string }[] }>('GET', '/api/agent/sessions')).body
        .sessions;
      expect(statSync(path.join(sessions, `${one!.id}.jsonl`)).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(dataDir, 'agent', 'settings.json')).mode & 0o777).toBe(0o600);
    });

    it('streams events over SSE and resumes after Last-Event-ID', async () => {
      const id = await newSession();
      script([{ text: 'streamed reply' }]);
      await runToEnd(id, 'stream me');
      const all = (await detail(id)).events;
      const read = (headers: Record<string, string>) =>
        new Promise<string>((resolve, reject) => {
          const req = http.get(
            `http://${s.address}/api/agent/sessions/${id}/events`,
            { headers: { cookie: s.cookie, ...headers } },
            (res) => {
              expect(res.headers['content-type']).toMatch(/text\/event-stream/);
              let body = '';
              res.on('data', (d) => {
                body += String(d);
                if (body.includes('"type":"state"')) {
                  req.destroy();
                  resolve(body);
                }
              });
            },
          );
          req.on('error', (e) => (e.message.includes('socket hang up') ? undefined : reject(e)));
        });
      const full = await read({});
      expect(full).toContain('streamed reply');
      expect(full).toContain(`id: ${all.at(-1)!.seq}`);
      const resumed = await read({ 'last-event-id': String(all.at(-2)!.seq) });
      expect(resumed).not.toContain('stream me');
      expect(resumed).toContain(`id: ${all.at(-1)!.seq}`);
      // Not for other sites, and not without signing in.
      const foreign = await s.app.inject({
        method: 'GET',
        url: `/api/agent/sessions/${id}/events`,
        headers: { cookie: s.cookie, origin: 'https://evil.example' },
      });
      expect(foreign.statusCode).toBe(403);
      const anon = await s.app.inject({ method: 'GET', url: `/api/agent/sessions/${id}/events` });
      expect(anon.statusCode).toBe(401);
    });

    if (split) {
      it('the agent API is not served by the workspace host', async () => {
        const res = await s.host!.inject({ method: 'GET', url: '/api/agent/status' });
        expect(res.statusCode).toBe(404);
      });
    }

    it('rename and delete a session', async () => {
      const id = await newSession();
      expect((await api('PATCH', `/api/agent/sessions/${id}`, { title: 'Renamed' })).status).toBe(
        200,
      );
      expect((await detail(id)).session.title).toBe('Renamed');
      expect((await api('DELETE', `/api/agent/sessions/${id}`)).status).toBe(200);
      expect((await api('GET', `/api/agent/sessions/${id}`)).status).toBe(404);
    });
  });
}

describe('agent sessions on disk', () => {
  it('a restart in the middle of a run answers open tool calls and closes the run', () => {
    const dir = tempDir('mx-agent-restart-');
    const store = new SessionStore(dir, () => {});
    const s = store.create('manual');
    s.emit({ type: 'run_start', at: new Date().toISOString() });
    s.addMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
    s.addMessage({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_x', name: 'list_files', input: {} }],
    });
    // A line cut off by a crash is skipped.
    appendFileSync(path.join(dir, 'sessions', `${s.id}.jsonl`), '{"k":"ev","seq":');

    const again = new SessionStore(dir, () => {}).get(s.id)!;
    expect(again.messages).toHaveLength(3);
    expect(again.messages[2]).toMatchObject({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_x', is_error: true }],
    });
    expect(again.events.at(-1)!.event).toMatchObject({ type: 'run_end', reason: 'interrupted' });
    // Repaired once: loading again adds nothing.
    expect(new SessionStore(dir, () => {}).get(s.id)!.messages).toHaveLength(3);
  });

  it('a conversation keeps its model and effort across a restart; older files follow Settings', () => {
    const dir = tempDir('mx-agent-model-');
    const store = new SessionStore(dir, () => {});
    const a = store.create('manual', undefined, { model: 'claude-sonnet-5-5', effort: 'low' });
    const b = store.create('manual', undefined, { model: 'claude-sonnet-5-5', effort: 'low' });
    b.emit({
      type: 'model',
      model: 'claude-opus-5-5',
      effort: 'xhigh',
      at: new Date().toISOString(),
    });
    const old = store.create('manual'); // as written before sessions had a model

    const again = new SessionStore(dir, () => {});
    const defaults = { model: 'claude-opus-5-5', effort: 'medium' } as const;
    expect(again.get(a.id)!.info(defaults)).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'low',
    });
    expect(again.get(b.id)!.info(defaults)).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'xhigh',
    });
    expect(again.get(old.id)!.info(defaults)).toMatchObject(defaults);
    expect(again.get(old.id)!.choice).toBeNull();
  });

  it('a conversation keeps its tool set across a restart', () => {
    const dir = tempDir('mx-agent-toolset-');
    const store = new SessionStore(dir, () => {});
    const v2 = store.create('manual', undefined, undefined, 2);
    const v1 = store.create('manual');
    const again = new SessionStore(dir, () => {});
    expect(again.get(v2.id)!.toolset).toBe(2);
    expect(again.get(v1.id)!.toolset).toBe(1);
  });
});

describe('spending history', () => {
  it('lists the last days oldest first, with days without spending as 0', () => {
    const dir = tempDir('mx-agent-ledger-');
    const ledger = new SpendLedger(dir, () => {});
    const now = Date.parse('2026-11-30T12:00:00Z');
    const day = 86_400_000;
    ledger.add(1.5, now);
    ledger.add(0.25, now);
    ledger.add(2, now - 2 * day);
    ledger.add(9, now - 40 * day); // outside the window
    const h = ledger.history(5, now);
    expect(h).toEqual([
      { day: '2026-11-26', usd: 0 },
      { day: '2026-11-27', usd: 0 },
      { day: '2026-11-28', usd: 2 },
      { day: '2026-11-29', usd: 0 },
      { day: '2026-11-30', usd: 1.75 },
    ]);
    // Kept on disk.
    expect(new SpendLedger(dir, () => {}).history(1, now)).toEqual([
      { day: '2026-11-30', usd: 1.75 },
    ]);
  });
});
