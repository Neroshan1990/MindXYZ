import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadHostConfig } from '../src/config';
import { forwardHeaders } from '../src/proxy';
import { connectWs, startServer, type TestServer, type WsClient } from './helpers';

/** Wait until the concatenated term:data output for `id` matches. */
async function waitOutput(c: WsClient, id: string, re: RegExp, timeoutMs = 8000) {
  let out = '';
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const msg = await c
      .next((m) => m.type === 'term:data' && m.id === id, end - Date.now())
      .catch(() => {
        throw new Error(`no match for ${re} in output: ${JSON.stringify(out)}`);
      });
    out += String(msg.data);
    if (re.test(out)) return out;
  }
  throw new Error(`no match for ${re} in output: ${JSON.stringify(out)}`);
}

describe('workspace host config', () => {
  it('refuses to start with the server secrets in its environment (R2)', () => {
    const base = { WORKSPACE_ROOT: '/', HOST_SOCKET: '/tmp/x.sock' };
    expect(() => loadHostConfig({ ...base, SESSION_SECRET: 'x'.repeat(40) })).toThrow(ConfigError);
    expect(() => loadHostConfig({ ...base, AUTH_PASSWORD_HASH: '$argon2id$x' })).toThrow(
      /must not be set for the workspace host/,
    );
    expect(loadHostConfig(base).socketPath).toBe('/tmp/x.sock');
  });

  it('requires a socket path', () => {
    expect(() => loadHostConfig({ WORKSPACE_ROOT: '/' })).toThrow(ConfigError);
  });
});

describe('proxy headers', () => {
  it('never forwards credentials or hop-by-hop headers to the host', () => {
    const out = forwardHeaders({
      cookie: 'mx_session=secret',
      authorization: 'Bearer x',
      connection: 'keep-alive',
      'transfer-encoding': 'chunked',
      'content-type': 'application/json',
      'x-requested-with': 'mindxyz',
    });
    expect(out).toEqual({ 'content-type': 'application/json', 'x-requested-with': 'mindxyz' });
  });
});

describe('split mode: server in front of a separate workspace host', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer({ split: true });
    mkdirSync(path.join(s.root, 'app'));
    writeFileSync(path.join(s.root, 'hello.txt'), 'hi\n');
  });
  afterAll(() => s.close());

  it('reports the host in /api/health and the workspace in /api/auth/me', async () => {
    const health = await s.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.json()).toMatchObject({ ok: true, workspace: 'ok' });
    const me = await s.call({ method: 'GET', url: '/api/auth/me' });
    expect(me.json()).toMatchObject({ workspaceRoot: s.root });
  });

  it('still requires a session and the CSRF header in front of the host', async () => {
    const noCookie = await s.app.inject({ method: 'GET', url: '/api/fs/list?path=' });
    expect(noCookie.statusCode).toBe(401);
    const noCsrf = await s.app.inject({
      method: 'PUT',
      url: '/api/fs/write',
      headers: { cookie: s.cookie },
      payload: { path: 'x.txt', content: '', etag: null },
    });
    expect(noCsrf.statusCode).toBe(403);
  });

  it('proxies reads, writes (JSON bodies) and errors from the host', async () => {
    const list = await s.call({ method: 'GET', url: '/api/fs/list?path=' });
    expect(list.statusCode).toBe(200);
    expect(list.json().map((e: { name: string }) => e.name)).toEqual(['app', 'hello.txt']);
    expect(list.headers['x-content-type-options']).toBe('nosniff'); // server's helmet headers kept

    const read = await s.call({ method: 'GET', url: '/api/fs/read?path=hello.txt' });
    const write = await s.call({
      method: 'PUT',
      url: '/api/fs/write',
      payload: { path: 'hello.txt', content: 'proxied\n', etag: read.json().etag },
    });
    expect(write.statusCode).toBe(200);
    expect(readFileSync(path.join(s.root, 'hello.txt'), 'utf8')).toBe('proxied\n');

    const missing = await s.call({ method: 'GET', url: '/api/fs/read?path=nope.txt' });
    expect(missing.statusCode).toBe(404);
    const outside = await s.call({ method: 'GET', url: '/api/fs/list?path=../' });
    expect(outside.statusCode).toBe(403);
  });

  it('streams multipart uploads through to the host', async () => {
    const boundary = 'mxboundary';
    const payload =
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="up.txt"\r\n` +
      `Content-Type: text/plain\r\n\r\nuploaded through the proxy\r\n--${boundary}--\r\n`;
    const res = await s.call({
      method: 'POST',
      url: '/api/fs/upload?dir=app',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(readFileSync(path.join(s.root, 'app/up.txt'), 'utf8')).toBe(
      'uploaded through the proxy',
    );
  });

  it('rejects WebSocket upgrades without a session or from another origin', async () => {
    await expect(connectWs(s, { cookie: '' })).rejects.toThrow('HTTP 401');
    await expect(connectWs(s, { origin: 'https://evil.example' })).rejects.toThrow('HTTP 403');
  });

  it('runs terminals in the host, and they survive a server restart (R3)', async () => {
    const a = await connectWs(s);
    a.send({ type: 'term:create', cols: 80, rows: 24, cwd: 'app' });
    const id = String((await a.next((m) => m.type === 'term:created')).id);
    a.send({ type: 'term:input', id, data: 'sleep 1; echo "after-$((40+2))"\r' });
    // Wait for the echo so the keystrokes are not still in flight when the server goes away.
    await waitOutput(a, id, /after-\$/);

    const oldClosed = new Promise<void>((resolve) => a.ws.once('close', () => resolve()));
    await s.restartServer();
    await oldClosed; // the old tunnel closed with the old server; the terminal did not

    const b = await connectWs(s);
    b.send({ type: 'term:list' });
    const list = await b.next((m) => m.type === 'term:sessions');
    expect(list.sessions).toEqual([expect.objectContaining({ id, exited: false })]);
    b.send({ type: 'term:attach', id });
    await waitOutput(b, id, /after-42/);
    b.send({ type: 'term:kill', id });
    b.close();
  }, 20_000);

  it('closes open WebSockets when other devices are signed out (R5)', async () => {
    const c = await connectWs(s);
    const closed = new Promise<void>((resolve) => c.ws.once('close', () => resolve()));
    const res = await s.call({ method: 'POST', url: '/api/auth/logout-others' });
    expect(res.statusCode).toBe(200);
    await closed;
    // The old cookie no longer works anywhere; the fresh one does.
    expect((await s.call({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
    const fresh = String(res.headers['set-cookie']).split(';')[0]!;
    const me = await s.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: fresh },
    });
    expect(me.statusCode).toBe(200);
    await expect(connectWs(s)).rejects.toThrow('HTTP 401');
    (await connectWs(s, { cookie: fresh })).close();
  });
});

describe('split mode with the host down', () => {
  it('answers 502 and reports the host as down', async () => {
    const s = await startServer({ split: true });
    try {
      await s.host!.close();
      const health = await s.app.inject({ method: 'GET', url: '/api/health' });
      expect(health.json()).toMatchObject({ ok: true, workspace: 'down' });
      const res = await s.call({ method: 'GET', url: '/api/fs/list?path=' });
      expect(res.statusCode).toBe(502);
      expect(existsSync(s.config.hostSocket!)).toBe(false);
    } finally {
      await s.app.close();
    }
  });
});
