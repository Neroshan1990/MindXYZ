import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitStatusCode, GitStatusResponse } from '@mindxyz/shared';
import type { PathGuard } from '../fs/pathGuard';

const run = promisify(execFile);

/** Map a porcelain v1 XY code to one letter for the explorer. */
export function statusCode(xy: string): GitStatusCode | null {
  if (xy === '??') return 'U';
  if (xy === '!!') return null;
  const [x, y] = [xy[0], xy[1]];
  if (x === 'U' || y === 'U' || xy === 'AA' || xy === 'DD') return 'C';
  if (x === 'R' || x === 'C') return 'R';
  if (x === 'A') return 'A';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'M' || y === 'M' || x === 'T' || y === 'T') return 'M';
  return null;
}

/** Parse `git status --porcelain=v1 -z` output into repo-relative path -> code. */
export function parsePorcelain(out: string): Map<string, GitStatusCode> {
  const result = new Map<string, GitStatusCode>();
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const file = entry.slice(3);
    // Renames/copies are followed by the original path as a separate field.
    if (xy[0] === 'R' || xy[0] === 'C') i++;
    const code = statusCode(xy);
    if (code) result.set(file.replace(/\/$/, ''), code);
  }
  return result;
}

export async function gitStatus(guard: PathGuard): Promise<GitStatusResponse> {
  const opts = { cwd: guard.root, maxBuffer: 32 * 1024 * 1024, timeout: 10_000 };
  let top: string;
  try {
    top = (await run('git', ['rev-parse', '--show-toplevel'], opts)).stdout.trim();
  } catch {
    return { repo: false, branch: null, files: {} };
  }
  const [{ stdout }, branch] = await Promise.all([
    run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], opts),
    run('git', ['branch', '--show-current'], opts).then(
      (r) => r.stdout.trim() || null,
      () => null,
    ),
  ]);

  const files: Record<string, GitStatusCode> = {};
  for (const [repoRel, code] of parsePorcelain(stdout)) {
    const abs = path.join(top, repoRel);
    if (guard.isInside(abs)) files[guard.toRel(abs)] = code;
  }
  return { repo: true, branch, files };
}
