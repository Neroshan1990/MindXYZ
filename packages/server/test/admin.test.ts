import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditEntry, AuditResponse, SecretsResponse } from '@mindxyz/shared';
import { AuditLog } from '../src/audit';
import { connectWs, startServer, tempDir, type TestServer } from './helpers';

const KEY = 'sk-ant-test-0123456789abcdefXYZ1';

describe('secrets store', () => {
  let s: TestServer;
  let dataDir: string;
  beforeAll(async () => {
    dataDir = tempDir('mx-data-');
    s = await startServer({ dataDir });
  });
  afterAll(() => s.close());

  const list = async () =>
    (await s.call({ method: 'GET', url: '/api/secrets' })).json() as SecretsResponse;

  it('stores a secret and only ever shows its name and last characters', async () => {
    const put = await s.call({
      method: 'PUT',
      url: '/api/secrets/ANTHROPIC_API_KEY',
      payload: { value: `  ${KEY}\n` },
    });
    expect(put.statusCode).toBe(200);
    const res = await s.call({ method: 'GET', url: '/api/secrets' });
    expect(res.body).not.toContain(KEY);
    expect(res.json()).toMatchObject({
      secrets: [{ name: 'ANTHROPIC_API_KEY', hint: '…XYZ1' }],
      isolated: false,
      persistent: true,
    });
  });

  it('keeps secrets in a file only the server user can read, across restarts', async () => {
    const file = path.join(dataDir, 'secrets.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dataDir).mode & 0o077).toBe(0);
    // The surrounding whitespace of a pasted value is not part of the key.
    expect(JSON.parse(readFileSync(file, 'utf8')).secrets.ANTHROPIC_API_KEY.value).toBe(KEY);
    await s.restartServer();
    expect((await list()).secrets.map((x) => x.name)).toEqual(['ANTHROPIC_API_KEY']);
  });

  it('removes a secret', async () => {
    await s.call({ method: 'PUT', url: '/api/secrets/OTHER', payload: { value: 'short' } });
    expect((await list()).secrets.find((x) => x.name === 'OTHER')?.hint).toBe('');
    expect((await s.call({ method: 'DELETE', url: '/api/secrets/OTHER' })).statusCode).toBe(200);
    expect((await s.call({ method: 'DELETE', url: '/api/secrets/OTHER' })).statusCode).toBe(404);
    expect((await list()).secrets.map((x) => x.name)).toEqual(['ANTHROPIC_API_KEY']);
  });

  it('rejects bad names and empty values', async () => {
    const put = (name: string, value: string) =>
      s.call({ method: 'PUT', url: `/api/secrets/${name}`, payload: { value } });
    expect((await put('lower_case', 'x')).statusCode).toBe(400);
    expect((await put('..%2Fetc', 'x')).statusCode).toBe(400);
    expect((await put('GOOD', '   ')).statusCode).toBe(400);
  });

  it('needs a session and the CSRF header', async () => {
    const anon = await s.app.inject({ method: 'GET', url: '/api/secrets' });
    expect(anon.statusCode).toBe(401);
    const noHeader = await s.app.inject({
      method: 'PUT',
      url: '/api/secrets/X',
      headers: { cookie: s.cookie },
      payload: { value: 'v' },
    });
    expect(noHeader.statusCode).toBe(403);
  });
});

describe('secrets in split mode', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer({ split: true });
  });
  afterAll(() => s.close());

  it('are served by the server itself, never by the workspace host', async () => {
    await s.call({ method: 'PUT', url: '/api/secrets/TOKEN', payload: { value: KEY } });
    const res = await s.call({ method: 'GET', url: '/api/secrets' });
    expect(res.json()).toMatchObject({ isolated: true, persistent: false });
    // The host has no such route: the terminal user cannot ask it for secrets.
    const fromHost = await s.host!.inject({ method: 'GET', url: '/api/secrets' });
    expect(fromHost.statusCode).toBe(404);
  });
});

describe('audit log', () => {
  for (const split of [false, true]) {
    describe(split ? 'separate workspace host' : 'single process', () => {
      let s: TestServer;
      let dataDir: string;
      beforeAll(async () => {
        dataDir = tempDir('mx-data-');
        s = await startServer({ split, dataDir });
      });
      afterAll(() => s.close());

      const recent = async () =>
        ((await s.call({ method: 'GET', url: '/api/audit' })).json() as AuditResponse).entries;

      it('records changes with what was changed, but never contents', async () => {
        const res = await s.call({
          method: 'PUT',
          url: '/api/fs/write',
          payload: { path: 'notes.txt', content: 'top secret contents', etag: null },
        });
        expect(res.statusCode).toBe(200);
        // The detail travels in a header that must never reach the browser.
        expect(res.headers['x-mindxyz-audit']).toBeUndefined();

        const [entry] = await recent();
        expect(entry).toMatchObject({
          method: 'PUT',
          path: '/api/fs/write',
          status: 200,
          detail: { path: 'notes.txt', bytes: 19 },
        });
        expect(JSON.stringify(await recent())).not.toContain('top secret');
      });

      it('records refused changes and failed logins, without the password', async () => {
        await s.call({
          method: 'PUT',
          url: '/api/fs/write',
          payload: { path: 'notes.txt', content: 'x', etag: 'stale' },
        });
        await s.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { 'x-requested-with': 'mindxyz' },
          payload: { password: 'wrong guess' },
        });
        const entries = await recent();
        expect(entries[0]).toMatchObject({ path: '/api/auth/login', status: 401 });
        expect(entries[1]).toMatchObject({ path: '/api/fs/write', status: 409 });
        expect(JSON.stringify(entries)).not.toContain('wrong guess');
      });

      it('does not record reads', async () => {
        const before = (await recent()).length;
        await s.call({ method: 'GET', url: '/api/fs/list' });
        await s.call({ method: 'GET', url: '/api/fs/read?path=notes.txt' });
        expect((await recent()).length).toBe(before);
      });

      it('appends to a file only the server user can read', () => {
        const file = path.join(dataDir, 'audit.jsonl');
        expect(statSync(file).mode & 0o777).toBe(0o600);
        const paths = readFileSync(file, 'utf8')
          .trim()
          .split('\n')
          .map((l) => (JSON.parse(l) as AuditEntry).path);
        // Oldest first: the test's own login, then the changes above.
        expect(paths.slice(0, 2)).toEqual(['/api/auth/login', '/api/fs/write']);
      });
    });
  }

  it('moves a full log aside and keeps one older file', async () => {
    const dir = tempDir('mx-audit-');
    const log = new AuditLog(dir, () => {}, 200);
    const entry = (i: number): AuditEntry => ({
      ts: new Date().toISOString(),
      ip: '127.0.0.1',
      method: 'POST',
      path: `/api/x/${i}`,
      status: 200,
      ms: 1,
    });
    for (let i = 0; i < 10; i++) await log.record(entry(i));
    expect(statSync(path.join(dir, 'audit.1.jsonl')).size).toBeGreaterThan(200);
    const recent = await log.recent(3);
    expect(recent.map((e) => e.path)).toEqual(['/api/x/9', '/api/x/8', '/api/x/7']);
  });
});

describe('changes made through the IDE reach every client', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer({ split: true });
  });
  afterAll(() => s.close());

  it('even when no client watches that folder', async () => {
    const ws = await connectWs(s);
    try {
      // This client has not asked to watch anything.
      await s.call({
        method: 'POST',
        url: '/api/fs/create',
        payload: { path: 'deep', type: 'dir' },
      });
      await s.call({
        method: 'PUT',
        url: '/api/fs/write',
        payload: { path: 'deep/a.txt', content: '1', etag: null },
      });
      expect(await ws.next((m) => m.type === 'fs:changed' && m.path === 'deep/a.txt')).toEqual({
        type: 'fs:changed',
        path: 'deep/a.txt',
        kind: 'add',
      });
      await s.call({
        method: 'POST',
        url: '/api/fs/rename',
        payload: { from: 'deep/a.txt', to: 'deep/b.txt' },
      });
      const kinds = [
        await ws.next((m) => m.type === 'fs:changed' && m.kind === 'unlink'),
        await ws.next((m) => m.type === 'fs:changed' && m.path === 'deep/b.txt'),
      ];
      expect(kinds.map((m) => [m.path, m.kind])).toEqual([
        ['deep/a.txt', 'unlink'],
        ['deep/b.txt', 'add'],
      ]);
      await s.call({ method: 'POST', url: '/api/fs/delete', payload: { path: 'deep' } });
      expect(await ws.next((m) => m.type === 'fs:changed' && m.kind === 'unlinkDir')).toMatchObject(
        { path: 'deep' },
      );
    } finally {
      ws.close();
    }
  });
});
