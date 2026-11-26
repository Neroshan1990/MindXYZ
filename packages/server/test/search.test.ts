import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileSearchResponse, TextSearchResponse } from '@mindxyz/shared';
import { fuzzyMatch, rankPaths } from '../src/search/fuzzy';
import { startServer, type TestServer } from './helpers';

describe('fuzzyMatch', () => {
  it('requires the query as a subsequence', () => {
    expect(fuzzyMatch('pkj', 'package.json')).not.toBeNull();
    expect(fuzzyMatch('xyz', 'package.json')).toBeNull();
  });

  it('ranks file-name prefix matches above scattered path matches', () => {
    const ranked = rankPaths(
      'app',
      ['src/components/AppHeader.tsx', 'src/app.ts', 'docs/a/p/p.md'],
      3,
    );
    expect(ranked.map((r) => r.path)).toEqual([
      'src/app.ts',
      'src/components/AppHeader.tsx',
      'docs/a/p/p.md',
    ]);
  });

  it('prefers word-boundary matches (camelCase and separators)', () => {
    const ranked = rankPaths('ep', ['src/editor/EditorPane.tsx', 'src/deep.ts'], 2);
    expect(ranked[0]!.path).toBe('src/editor/EditorPane.tsx');
  });

  it('still matches when the boundary-preferring pass would fail', () => {
    // Jumping to the "a" at a boundary ("/abc") would leave no "b" before it.
    expect(fuzzyMatch('ab', 'xab/abc')).not.toBeNull();
  });

  it('returns positions for highlighting', () => {
    const m = fuzzyMatch('rdm', 'README.md')!;
    expect(
      m.positions
        .map((p) => 'README.md'[p])
        .join('')
        .toLowerCase(),
    ).toBe('rdm');
  });

  it('ignores spaces in the query', () => {
    expect(fuzzyMatch('src app', 'src/app.ts')).not.toBeNull();
  });
});

describe('search routes', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer();
    const w = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(s.root, rel)), { recursive: true });
      writeFileSync(path.join(s.root, rel), text);
    };
    w('src/app.ts', 'const greeting = "héllo wörld";\nexport function main() {}\n');
    w('src/util.ts', 'export const TODO = 1; // todo: fix\n');
    w('notes/todo.md', '- [ ] TODO write docs\n');
    w('.gitignore', 'ignored/\n');
    w('ignored/secret.ts', 'TODO hidden by gitignore\n');
    w('.env', 'TODO_VAR=1\n'); // hidden files are searched
    mkdirSync(path.join(s.root, '.git'));
    w('.git/config', 'TODO never searched\n');
  });
  afterAll(() => s.close());

  const text = async (params: Record<string, string>) => {
    const res = await s.call({
      method: 'GET',
      url: `/api/search/text?${new URLSearchParams(params)}`,
    });
    return { status: res.statusCode, body: res.json() as TextSearchResponse & { error?: string } };
  };

  it('lists files for quick open, honouring .gitignore and skipping .git', async () => {
    const res = await s.call({ method: 'GET', url: '/api/search/files?q=apts' });
    const body = res.json() as FileSearchResponse;
    expect(body.results[0]!.path).toBe('src/app.ts');
    const all = await s.call({ method: 'GET', url: '/api/search/files?q=&limit=200' });
    const paths = (all.json() as FileSearchResponse).results.map((r) => r.path);
    expect(paths).toContain('.env');
    expect(paths.some((p) => p.startsWith('ignored/') || p.startsWith('.git/'))).toBe(false);
  });

  it('finds text with smart case, honouring .gitignore and skipping .git', async () => {
    const { body } = await text({ q: 'todo' });
    expect(body.files.map((f) => f.path).sort()).toEqual(['.env', 'notes/todo.md', 'src/util.ts']);
    expect(body.matchCount).toBe(3); // matching lines
    const util = body.files.find((f) => f.path === 'src/util.ts')!;
    expect(util.matches[0]!.ranges).toHaveLength(2); // "TODO" and "todo" on one line
  });

  it('reports character (not byte) ranges for non-ASCII lines', async () => {
    const { body } = await text({ q: 'wörld' });
    const m = body.files[0]!.matches[0]!;
    expect(m.text.slice(m.ranges[0]![0], m.ranges[0]![1])).toBe('wörld');
  });

  it('supports case-sensitive, whole-word and regex options', async () => {
    expect((await text({ q: 'todo', case: '1' })).body.matchCount).toBe(1);
    expect(
      (await text({ q: 'TODO', word: '1', case: '1' })).body.files.map((f) => f.path).sort(),
    ).toEqual(['notes/todo.md', 'src/util.ts']);
    expect((await text({ q: 'func\\w+ main', regex: '1' })).body.files[0]!.path).toBe('src/app.ts');
  });

  it('treats the query as literal text unless regex is on', async () => {
    expect((await text({ q: '[ ]' })).body.files.map((f) => f.path)).toEqual(['notes/todo.md']);
  });

  it('filters by include/exclude globs', async () => {
    const { body } = await text({ q: 'todo', glob: 'src/**' });
    expect(body.files.map((f) => f.path)).toEqual(['src/util.ts']);
    const excl = await text({ q: 'todo', glob: '!*.md' });
    expect(excl.body.files.map((f) => f.path)).not.toContain('notes/todo.md');
  });

  it('does not let a query starting with "-" act as an rg flag', async () => {
    const { status } = await text({ q: '--files' });
    expect(status).toBe(200);
  });

  it('returns 400 with rg message for an invalid regex', async () => {
    const { status, body } = await text({ q: '(unclosed', regex: '1' });
    expect(status).toBe(400);
    expect(body.error).toMatch(/regex|unclosed|group/i);
  });
});
