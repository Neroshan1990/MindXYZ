import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GitFileResponse, GitStatusResponse, TasksResponse } from '@mindxyz/shared';
import { parsePorcelain } from '../src/git/status';
import { detectTasks, parseMakeTargets } from '../src/tasks/detect';
import { startServer, tempDir, type TestServer } from './helpers';

const write = (root: string, rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};

describe('task detection', () => {
  const root = tempDir();
  beforeAll(() => {
    write(root, 'package.json', JSON.stringify({ scripts: { dev: 'vite', test: 'vitest run' } }));
    write(root, 'pnpm-lock.yaml', '');
    write(root, 'packages/api/package.json', JSON.stringify({ scripts: { start: 'node .' } }));
    write(
      root,
      'Makefile',
      '.PHONY: all\nall: build\nbuild:\n\tgo build\nCC := gcc\n%.o: %.c\n\t$(CC)\ndeploy/prod: build\n',
    );
    write(root, 'svc/build.gradle.kts', '');
    write(root, 'svc/gradlew', '#!/bin/sh');
    write(root, 'java/pom.xml', '<project/>');
    write(root, 'rust/Cargo.toml', '[package]');
    write(root, 'gosvc/go.mod', 'module x');
    write(root, 'py/pyproject.toml', '[project]\nname="x"');
    write(root, 'py/uv.lock', '');
    write(root, 'compose.yaml', 'services: {}');
    write(root, 'node_modules/dep/package.json', JSON.stringify({ scripts: { evil: 'x' } }));
  });

  it('parses Makefile targets, skipping specials, patterns and assignments', () => {
    expect(
      parseMakeTargets('.PHONY: a\nall: b\nCC := x\nX ::= y\n%.o: %.c\nfoo/bar: baz\n\techo: no\n'),
    ).toEqual(['all', 'foo/bar']);
  });

  it('finds tasks for common build tools, with the right runners and folders', async () => {
    const tasks = await detectTasks(root);
    const cmd = (cwd: string, label: string) =>
      tasks.find((t) => t.cwd === cwd && t.label === label)?.command;
    expect(cmd('', 'dev')).toBe('pnpm run dev');
    expect(cmd('packages/api', 'start')).toBe('pnpm run start'); // lockfile found in a parent
    expect(cmd('', 'build')).toBe('make build');
    expect(cmd('', 'deploy/prod')).toBe('make deploy/prod');
    expect(cmd('svc', 'build')).toBe('./gradlew build');
    expect(cmd('java', 'test')).toBe('mvn test');
    expect(cmd('rust', 'test')).toBe('cargo test');
    expect(cmd('gosvc', 'test')).toBe('go test ./...');
    expect(cmd('py', 'test')).toBe('uv run pytest');
    expect(cmd('', 'up')).toBe('docker compose up -d');
    expect(tasks.find((t) => t.label === 'evil')).toBeUndefined(); // node_modules skipped
    expect(tasks.find((t) => t.label === 'dev')?.detail).toBe('vite');
  });
});

describe('git status', () => {
  it('parses porcelain output including renames and untracked files', () => {
    const out = [
      ' M src/a.ts',
      'A  new.ts',
      'R  b.ts',
      'old-b.ts',
      '?? notes/',
      'UU conflict.ts',
      ' D gone.ts',
      '',
    ].join('\0');
    expect(Object.fromEntries(parsePorcelain(out))).toEqual({
      'src/a.ts': 'M',
      'new.ts': 'A',
      'b.ts': 'R',
      notes: 'U',
      'conflict.ts': 'C',
      'gone.ts': 'D',
    });
  });

  let s: TestServer;
  beforeAll(async () => {
    s = await startServer();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: s.root, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    write(s.root, 'tracked.txt', 'v1');
    git('add', 'tracked.txt');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'add');
    write(s.root, 'tracked.txt', 'v2');
    write(s.root, 'dir/untracked.txt', 'x');
  });
  afterAll(() => s.close());

  it('reports branch and per-file status relative to the workspace', async () => {
    const res = await s.call({ method: 'GET', url: '/api/git/status' });
    expect(res.json()).toEqual<GitStatusResponse>({
      repo: true,
      branch: 'main',
      repos: [{ path: '', branch: 'main' }],
      files: { 'tracked.txt': 'M', 'dir/untracked.txt': 'U' },
    });
  });

  it('says repo: false outside a repository', async () => {
    const plain = await startServer();
    try {
      const res = await plain.call({ method: 'GET', url: '/api/git/status' });
      expect(res.json()).toMatchObject({ repo: false, repos: [] });
    } finally {
      await plain.close();
    }
  });

  it('covers top-level repositories in a folder of projects', async () => {
    const projects = await startServer();
    try {
      for (const name of ['app', 'lib']) {
        const dir = path.join(projects.root, name);
        write(projects.root, `${name}/README.md`, 'v1');
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
        git('init', '-q', '-b', name === 'app' ? 'main' : 'dev');
        git('add', '.');
        git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
      }
      write(projects.root, 'app/README.md', 'v2');
      write(projects.root, 'lib/new.ts', 'x');
      write(projects.root, 'loose.txt', 'not in a repo');

      const res = await projects.call({ method: 'GET', url: '/api/git/status' });
      const body = res.json() as GitStatusResponse;
      expect(body).toMatchObject({ repo: true, branch: null });
      expect(body.repos).toEqual(
        expect.arrayContaining([
          { path: 'app', branch: 'main' },
          { path: 'lib', branch: 'dev' },
        ]),
      );
      expect(body.files).toEqual({ 'app/README.md': 'M', 'lib/new.ts': 'U' });

      // The diff view finds each file's own repository.
      const file = await projects.call({ method: 'GET', url: '/api/git/file?path=app/README.md' });
      expect(file.json()).toMatchObject({ repo: true, tracked: true, content: 'v1' });
    } finally {
      await projects.close();
    }
  });

  it('serves a file as it is in the last commit', async () => {
    const get = async (p: string) =>
      (
        await s.call({ method: 'GET', url: `/api/git/file?path=${encodeURIComponent(p)}` })
      ).json() as GitFileResponse;
    expect(await get('tracked.txt')).toEqual<GitFileResponse>({
      path: 'tracked.txt',
      repo: true,
      tracked: true,
      content: 'v1',
      binary: false,
      tooLarge: false,
    });
    expect(await get('dir/untracked.txt')).toMatchObject({
      repo: true,
      tracked: false,
      content: null,
    });

    const plain = await startServer();
    try {
      write(plain.root, 'a.txt', 'x');
      const res = await plain.call({ method: 'GET', url: '/api/git/file?path=a.txt' });
      expect(res.json()).toMatchObject({ repo: false, tracked: false, content: null });
      const outside = await plain.call({ method: 'GET', url: '/api/git/file?path=../etc/passwd' });
      expect(outside.statusCode).toBe(403);
    } finally {
      await plain.close();
    }
  });

  it('serves detected tasks', async () => {
    write(s.root, 'package.json', JSON.stringify({ scripts: { hello: 'echo hi' } }));
    const res = await s.call({ method: 'GET', url: '/api/tasks' });
    expect((res.json() as TasksResponse).tasks).toEqual([
      expect.objectContaining({ label: 'hello', command: 'npm run hello', cwd: '', source: 'npm' }),
    ]);
  });
});

describe('upload / download / raw', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer();
    write(s.root, 'docs/a.txt', 'alpha');
    write(s.root, 'docs/sub/b.txt', 'beta');
    write(
      s.root,
      'logo.svg',
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
  });
  afterAll(() => s.close());

  const multipart = (files: { name: string; content: string }[]) => {
    const boundary = '----mindxyz' + Math.random().toString(16).slice(2);
    const body =
      files
        .map(
          (f) =>
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n${f.content}\r\n`,
        )
        .join('') + `--${boundary}--\r\n`;
    return {
      payload: body,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    };
  };

  it('uploads files into a folder and skips existing names unless overwrite=1', async () => {
    const up = (q: string, files: { name: string; content: string }[]) =>
      s.call({ method: 'POST', url: `/api/fs/upload?${q}`, ...multipart(files) });

    const res = await up('dir=docs', [
      { name: 'new.txt', content: 'fresh' },
      { name: 'a.txt', content: 'should not overwrite' },
    ]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ saved: ['docs/new.txt'], skipped: ['docs/a.txt'] });
    expect(readFileSync(path.join(s.root, 'docs/a.txt'), 'utf8')).toBe('alpha');

    const over = await up('dir=docs&overwrite=1', [{ name: 'a.txt', content: 'replaced' }]);
    expect(over.json()).toEqual({ saved: ['docs/a.txt'], skipped: [] });
    expect(readFileSync(path.join(s.root, 'docs/a.txt'), 'utf8')).toBe('replaced');
  });

  it('strips directory parts from uploaded file names', async () => {
    const res = await s.call({
      method: 'POST',
      url: '/api/fs/upload?dir=docs',
      ...multipart([{ name: '../../escape.txt', content: 'x' }]),
    });
    expect(res.json()).toEqual({ saved: ['docs/escape.txt'], skipped: [] });
    expect(existsSync(path.join(s.root, '..', 'escape.txt'))).toBe(false);
  });

  it('refuses uploads outside the workspace and without the CSRF header', async () => {
    const outside = await s.call({
      method: 'POST',
      url: '/api/fs/upload?dir=..',
      ...multipart([{ name: 'x', content: 'x' }]),
    });
    expect(outside.statusCode).toBe(403);
    const noCsrf = await s.call({
      method: 'POST',
      url: '/api/fs/upload?dir=docs',
      ...multipart([{ name: 'x', content: 'x' }]),
      headers: { ...multipart([]).headers, 'x-requested-with': '' },
    });
    expect(noCsrf.statusCode).toBe(403);
  });

  it('downloads a file as an attachment', async () => {
    const res = await s.call({ method: 'GET', url: '/api/fs/download?path=docs/sub/b.txt' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="b.txt"/);
    expect(res.body).toBe('beta');
  });

  it('downloads a folder as a .tar.gz containing its files', async () => {
    const res = await s.call({ method: 'GET', url: '/api/fs/download?path=docs' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toContain('docs.tar.gz');
    const tar = gunzipSync(res.rawPayload).toString('latin1');
    expect(tar).toContain('docs/sub/b.txt');
    expect(tar).toContain('beta');
  });

  it('serves images for preview, sandboxing SVG', async () => {
    const res = await s.call({ method: 'GET', url: '/api/fs/raw?path=logo.svg' });
    expect(res.headers['content-type']).toContain('image/svg+xml');
    expect(res.headers['content-security-policy']).toContain('sandbox');
    const txt = await s.call({ method: 'GET', url: '/api/fs/raw?path=docs/a.txt' });
    expect(txt.statusCode).toBe(415);
  });
});
