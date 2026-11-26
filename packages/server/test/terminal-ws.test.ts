import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectWs, startServer, type TestServer, type WsClient } from './helpers';

let s: TestServer;
beforeAll(async () => {
  s = await startServer();
  mkdirSync(path.join(s.root, 'app'));
});
afterAll(() => s.close());

/** Wait until the concatenated term:data output for `id` matches. */
async function waitOutput(c: WsClient, id: string, re: RegExp, timeoutMs = 5000) {
  let out = '';
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const msg = await c.next((m) => m.type === 'term:data' && m.id === id, end - Date.now());
    out += String(msg.data);
    if (re.test(out)) return out;
  }
  throw new Error(`no match for ${re}`);
}

describe('terminals over /ws', () => {
  it('creates a terminal, runs a command, and broadcasts the session list', async () => {
    const a = await connectWs(s);
    const b = await connectWs(s);
    a.send({ type: 'term:create', cols: 100, rows: 30, cwd: 'app', requestId: 'r1' });
    const created = await a.next((m) => m.type === 'term:created');
    expect(created).toMatchObject({ requestId: 'r1', id: expect.any(String) });
    const id = String(created.id);

    const list = await b.next((m) => m.type === 'term:sessions');
    expect(list.sessions).toEqual([expect.objectContaining({ id, cwd: 'app', exited: false })]);

    a.send({ type: 'term:input', id, data: 'echo "ws-$((1+1))"; pwd\r' });
    const out = await waitOutput(a, id, /ws-2[\s\S]*\/app\r?\n/);
    expect(out).toContain(path.join(s.root, 'app'));

    // A second client attaching gets the scrollback as a replay.
    b.send({ type: 'term:attach', id });
    const replay = await b.next((m) => m.type === 'term:data' && m.id === id);
    expect(replay).toMatchObject({ replay: true });
    expect(String(replay.data)).toContain('ws-2');

    a.send({ type: 'term:kill', id });
    const after = await b.next((m) => m.type === 'term:sessions');
    expect(after.sessions).toEqual([]);
    a.close();
    b.close();
  });

  it('keeps the terminal running after the client disconnects', async () => {
    const a = await connectWs(s);
    a.send({ type: 'term:create', cols: 80, rows: 24 });
    const id = String((await a.next((m) => m.type === 'term:created')).id);
    a.send({ type: 'term:input', id, data: 'sleep 0.3; echo survived-disconnect\r' });
    a.close();

    await new Promise((r) => setTimeout(r, 600));
    const b = await connectWs(s);
    b.send({ type: 'term:list' });
    const list = await b.next((m) => m.type === 'term:sessions');
    expect(list.sessions).toEqual([expect.objectContaining({ id, exited: false })]);
    b.send({ type: 'term:attach', id });
    const replay = await b.next((m) => m.type === 'term:data' && m.id === id);
    expect(String(replay.data)).toContain('survived-disconnect');
    b.send({ type: 'term:kill', id });
    b.close();
  });

  it('refuses a working directory outside the workspace', async () => {
    const a = await connectWs(s);
    a.send({ type: 'term:create', cols: 80, rows: 24, cwd: '../' });
    expect(await a.next((m) => m.type === 'error')).toMatchObject({
      message: expect.stringContaining('outside the workspace'),
    });
    a.close();
  });

  it('reports unknown terminal ids as errors', async () => {
    const a = await connectWs(s);
    a.send({ type: 'term:input', id: 'nope', data: 'x' });
    expect(await a.next((m) => m.type === 'error')).toMatchObject({
      message: 'Terminal not found',
    });
    a.close();
  });
});
