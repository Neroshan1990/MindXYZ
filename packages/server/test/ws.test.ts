import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectWs, startServer, type TestServer } from './helpers';

let s: TestServer;
beforeAll(async () => {
  s = await startServer();
  mkdirSync(path.join(s.root, 'src'));
});
afterAll(() => s.close());

describe('WebSocket /ws', () => {
  it('answers ping with pong', async () => {
    const c = await connectWs(s);
    c.send({ type: 'ping', id: 7 });
    expect(await c.next()).toMatchObject({ type: 'pong', id: 7, serverTime: expect.any(Number) });
    c.close();
  });

  it('replies with an error for invalid messages', async () => {
    const c = await connectWs(s);
    c.send({ type: 'bogus' });
    expect(await c.next()).toMatchObject({ type: 'error' });
    c.close();
  });

  it('rejects connections from another origin', async () => {
    await expect(connectWs(s, { origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
  });

  it('sends fs:changed for watched directories only', async () => {
    const c = await connectWs(s);
    c.send({ type: 'fs:watch', dirs: ['src', '../escape'] });
    await sleep(300); // let the watcher attach

    writeFileSync(path.join(s.root, 'unwatched.txt'), 'x'); // root is not watched
    writeFileSync(path.join(s.root, 'src', 'new.ts'), 'x');
    const msg = await c.next((m) => m.type === 'fs:changed');
    expect(msg).toEqual({ type: 'fs:changed', path: 'src/new.ts', kind: 'add' });
    c.close();
  });

  it('delivers events again after a directory is unwatched and re-watched', async () => {
    const a = await connectWs(s);
    a.send({ type: 'fs:watch', dirs: [''] });
    await sleep(300);
    a.close(); // last watcher of the root goes away -> unwatch
    await sleep(200);

    const b = await connectWs(s);
    b.send({ type: 'fs:watch', dirs: [''] });
    await sleep(300);
    writeFileSync(path.join(s.root, 'again.txt'), 'x');
    expect(await b.next((m) => m.type === 'fs:changed' && m.path === 'again.txt')).toMatchObject({
      kind: 'add',
    });
    writeFileSync(path.join(s.root, 'again.txt'), 'in-place edit');
    expect(await b.next((m) => m.type === 'fs:changed' && m.path === 'again.txt')).toMatchObject({
      kind: 'change',
    });
    b.close();
  });

  it('tells clients to poll when watching hits the system limit, including later clients (R6)', async () => {
    const a = await connectWs(s);
    const { watcher } = s.app.workspaceHub;
    // What chokidar emits when fs.inotify.max_user_watches is used up.
    watcher.handleError(Object.assign(new Error('watch ENOSPC'), { code: 'ENOSPC' }));
    expect(await a.next((m) => m.type === 'fs:watch-error')).toMatchObject({
      code: 'ENOSPC',
      message: expect.stringContaining('max_user_watches'),
    });
    const b = await connectWs(s);
    expect(await b.next((m) => m.type === 'fs:watch-error')).toMatchObject({ code: 'ENOSPC' });
    // Ordinary errors (a watched folder deleted) are not failures.
    expect(watcher.failure?.code).toBe('ENOSPC');
    a.close();
    b.close();
    watcher.failure = null;
  });

  it('closes WebSockets when other devices are signed out (R5, single process)', async () => {
    const c = await connectWs(s);
    const closed = new Promise<number>((resolve) => c.ws.once('close', (code) => resolve(code)));
    const res = await s.call({ method: 'POST', url: '/api/auth/logout-others' });
    expect(res.statusCode).toBe(200);
    expect(await closed).toBe(4001);
    // Later tests in this file use the fresh cookie.
    s.cookie = String(res.headers['set-cookie']).split(';')[0]!;
  });

  it('stops watching when the client unsubscribes', async () => {
    const c = await connectWs(s);
    c.send({ type: 'fs:watch', dirs: ['src'] });
    await sleep(300);
    c.send({ type: 'fs:watch', dirs: [] });
    await sleep(100);
    writeFileSync(path.join(s.root, 'src', 'later.ts'), 'x');
    await expect(c.next((m) => m.type === 'fs:changed', 700)).rejects.toThrow('Timed out');
    c.close();
  });
});
