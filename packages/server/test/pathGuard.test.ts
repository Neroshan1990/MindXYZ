import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PathGuard } from '../src/fs/pathGuard';
import { tempDir } from './helpers';

let base: string;
let root: string;
let guard: PathGuard;

beforeAll(() => {
  base = tempDir();
  root = path.join(base, 'root');
  mkdirSync(path.join(root, 'sub'), { recursive: true });
  mkdirSync(path.join(base, 'outside'));
  mkdirSync(path.join(base, 'root-sibling'));
  writeFileSync(path.join(root, 'a.txt'), 'a');
  writeFileSync(path.join(base, 'outside', 'secret.txt'), 'secret');
  symlinkSync(path.join(base, 'outside'), path.join(root, 'link-out'));
  symlinkSync(path.join(root, 'sub'), path.join(root, 'link-in'));
  symlinkSync(path.join(base, 'outside', 'missing.txt'), path.join(root, 'dangling'));
  guard = new PathGuard(root);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const rejects403 = (p: string) =>
  expect(guard.resolve(p)).rejects.toMatchObject({ statusCode: 403 });

describe('PathGuard', () => {
  it('resolves normal paths, with or without a leading slash', async () => {
    expect(await guard.resolve('')).toBe(root);
    expect(await guard.resolve('a.txt')).toBe(path.join(root, 'a.txt'));
    expect(await guard.resolve('/sub/../a.txt')).toBe(path.join(root, 'a.txt'));
    expect(await guard.resolve('sub\\new.txt')).toBe(path.join(root, 'sub', 'new.txt'));
  });

  it('allows paths that do not exist yet', async () => {
    expect(await guard.resolve('sub/new/deeper.txt')).toBe(path.join(root, 'sub/new/deeper.txt'));
  });

  it('rejects .. traversal', async () => {
    await rejects403('../outside/secret.txt');
    await rejects403('sub/../../outside');
    await rejects403('..');
  });

  it('rejects a sibling directory that shares the root name as a prefix', async () => {
    await rejects403('../root-sibling');
  });

  it('rejects symlinks that escape the root, including paths beneath them', async () => {
    await rejects403('link-out');
    await rejects403('link-out/secret.txt');
    await rejects403('link-out/new-file.txt');
  });

  it('allows symlinks that stay inside the root', async () => {
    expect(await guard.resolve('link-in')).toBe(path.join(root, 'link-in'));
  });

  it('rejects dangling symlinks (a write would create the target outside)', async () => {
    await rejects403('dangling');
  });

  it('rejects NUL bytes', async () => {
    await expect(guard.resolve('a\0b')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('converts back to client paths', () => {
    expect(guard.toRel(path.join(root, 'sub', 'x.ts'))).toBe('sub/x.ts');
    expect(guard.toRel(root)).toBe('');
  });

  it('isInside does not treat "..foo" names as traversal', () => {
    expect(guard.isInside(path.join(root, '..foo'))).toBe(true);
  });
});
