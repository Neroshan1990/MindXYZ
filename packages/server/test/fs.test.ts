import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileContent, FsEntry } from '@mindxyz/shared';
import { startServer, type TestServer } from './helpers';

let s: TestServer;
const p = (rel: string) => path.join(s.root, rel);

beforeAll(async () => {
  s = await startServer();
  mkdirSync(p('src'));
  mkdirSync(p('Zdir'));
  writeFileSync(p('package.json'), '{"name":"demo"}\n');
  writeFileSync(p('file10.txt'), '');
  writeFileSync(p('file2.txt'), '');
  writeFileSync(p('image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  writeFileSync(p('src/index.ts'), 'export {};\n');
});
afterAll(() => s.close());

const read = async (rel: string) => {
  const res = await s.call({ method: 'GET', url: `/api/fs/read?path=${encodeURIComponent(rel)}` });
  return { status: res.statusCode, body: res.json() as FileContent };
};
const write = (payload: Record<string, unknown>) =>
  s.call({ method: 'PUT', url: '/api/fs/write', payload });
const post = (op: string, payload: Record<string, unknown>) =>
  s.call({ method: 'POST', url: `/api/fs/${op}`, payload });

describe('list', () => {
  it('lists directories first, then files in natural order', async () => {
    const res = await s.call({ method: 'GET', url: '/api/fs/list?path=' });
    expect(res.statusCode).toBe(200);
    const names = (res.json() as FsEntry[]).map((e) => e.name);
    expect(names).toEqual(['src', 'Zdir', 'file2.txt', 'file10.txt', 'image.png', 'package.json']);
  });

  it('lists a subdirectory with client-relative paths', async () => {
    const res = await s.call({ method: 'GET', url: '/api/fs/list?path=src' });
    expect(res.json()).toEqual([
      expect.objectContaining({ name: 'index.ts', path: 'src/index.ts', type: 'file' }),
    ]);
  });

  it('rejects traversal outside the workspace', async () => {
    const res = await s.call({ method: 'GET', url: '/api/fs/list?path=../' });
    expect(res.statusCode).toBe(403);
  });

  it('returns 404 for a missing directory', async () => {
    const res = await s.call({ method: 'GET', url: '/api/fs/list?path=nope' });
    expect(res.statusCode).toBe(404);
  });
});

describe('read', () => {
  it('reads text files with an etag', async () => {
    const { status, body } = await read('package.json');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      content: '{"name":"demo"}\n',
      binary: false,
      etag: expect.any(String),
    });
  });

  it('returns no content for binary files', async () => {
    const { body } = await read('image.png');
    expect(body).toMatchObject({ content: null, binary: true });
  });

  it('refuses to read a directory', async () => {
    expect((await read('src')).status).toBe(400);
  });
});

describe('write', () => {
  it('saves when the etag matches and returns a new etag', async () => {
    const { body } = await read('src/index.ts');
    const res = await write({
      path: 'src/index.ts',
      content: 'export const x = 1;\n',
      etag: body.etag,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().etag).not.toBe(body.etag);
    expect(readFileSync(p('src/index.ts'), 'utf8')).toBe('export const x = 1;\n');
  });

  it('returns 409 with the current etag when the file changed on disk', async () => {
    const { body } = await read('src/index.ts');
    writeFileSync(p('src/index.ts'), 'changed elsewhere, longer content\n');
    const res = await write({ path: 'src/index.ts', content: 'mine', etag: body.etag });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'File changed on disk', etag: expect.any(String) });
    expect(readFileSync(p('src/index.ts'), 'utf8')).toBe('changed elsewhere, longer content\n');

    const forced = await write({
      path: 'src/index.ts',
      content: 'mine',
      etag: body.etag,
      force: true,
    });
    expect(forced.statusCode).toBe(200);
    expect(readFileSync(p('src/index.ts'), 'utf8')).toBe('mine');
  });

  it('detects a same-length change whose old mtime was restored (R4)', async () => {
    writeFileSync(p('version.txt'), '1.2.3\n');
    const { body } = await read('version.txt');
    // Same size, same mtime: what cp -p, rsync -t or tar x can produce. Use a whole-second mtime
    // so it can be restored exactly.
    const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    utimesSync(p('version.txt'), mtime, mtime);
    const { body: same } = await read('version.txt');
    expect(same.etag).toBe(body.etag);
    writeFileSync(p('version.txt'), '1.2.4\n');
    utimesSync(p('version.txt'), mtime, mtime);
    expect(statSync(p('version.txt')).mtimeMs).toBe(mtime.getTime());

    const res = await write({ path: 'version.txt', content: '9.9.9\n', etag: body.etag });
    expect(res.statusCode).toBe(409);
    expect(readFileSync(p('version.txt'), 'utf8')).toBe('1.2.4\n');
  });

  it('lets only one of two saves based on the same version win', async () => {
    writeFileSync(p('race.txt'), 'base\n');
    const { body } = await read('race.txt');
    const results = await Promise.all([
      write({ path: 'race.txt', content: 'first\n', etag: body.etag }),
      write({ path: 'race.txt', content: 'second\n', etag: body.etag }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  it('returns 409 when the file was deleted on disk', async () => {
    const res = await write({ path: 'gone.txt', content: 'x', etag: 'stale' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ etag: null });
  });

  it('creates a new file when etag is null', async () => {
    const res = await write({ path: 'new.txt', content: 'hello', etag: null });
    expect(res.statusCode).toBe(200);
    expect(readFileSync(p('new.txt'), 'utf8')).toBe('hello');
  });

  it('preserves file mode and leaves no temp files behind', async () => {
    writeFileSync(p('run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    const { body } = await read('run.sh');
    await write({ path: 'run.sh', content: '#!/bin/sh\necho hi\n', etag: body.etag });
    expect(statSync(p('run.sh')).mode & 0o777).toBe(0o755);
    const list = await s.call({ method: 'GET', url: '/api/fs/list?path=' });
    expect((list.json() as FsEntry[]).some((e) => e.name.includes('.mindxyz-'))).toBe(false);
  });

  it('writes through an in-workspace symlink without replacing the link', async () => {
    writeFileSync(p('src/real.txt'), 'real');
    symlinkSync(p('src/real.txt'), p('alias.txt'));
    const { body } = await read('alias.txt');
    await write({ path: 'alias.txt', content: 'via alias', etag: body.etag });
    expect(lstatSync(p('alias.txt')).isSymbolicLink()).toBe(true);
    expect(readFileSync(p('src/real.txt'), 'utf8')).toBe('via alias');
  });

  it('requires the CSRF header', async () => {
    const res = await s.call({
      method: 'PUT',
      url: '/api/fs/write',
      headers: { 'x-requested-with': '' },
      payload: { path: 'x.txt', content: '', etag: null },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('create / rename / delete', () => {
  it('creates files and folders, and refuses to overwrite', async () => {
    expect((await post('create', { path: 'docs', type: 'dir' })).statusCode).toBe(200);
    expect((await post('create', { path: 'docs/readme.md', type: 'file' })).statusCode).toBe(200);
    expect(existsSync(p('docs/readme.md'))).toBe(true);
    expect((await post('create', { path: 'docs/readme.md', type: 'file' })).statusCode).toBe(409);
  });

  it('renames, refusing to clobber an existing entry', async () => {
    expect(
      (await post('rename', { from: 'docs/readme.md', to: 'docs/README.md' })).statusCode,
    ).toBe(200);
    expect(existsSync(p('docs/README.md'))).toBe(true);
    expect((await post('rename', { from: 'docs/README.md', to: 'package.json' })).statusCode).toBe(
      409,
    );
    expect((await post('rename', { from: 'docs', to: 'docs/inner' })).statusCode).toBe(400);
  });

  it('deletes files and folders but never the root', async () => {
    expect((await post('delete', { path: 'docs' })).statusCode).toBe(200);
    expect(existsSync(p('docs'))).toBe(false);
    expect((await post('delete', { path: '/' })).statusCode).toBe(400);
    expect((await post('delete', { path: '../x' })).statusCode).toBe(403);
  });
});
