import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  MAX_TEXT_FILE_BYTES,
  type GitDiffResponse,
  type GitFileResponse,
  type GitStatusCode,
  type GitStatusResponse,
} from '@mindxyz/shared';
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

const gitOpts = (cwd: string) => ({ cwd, maxBuffer: 32 * 1024 * 1024, timeout: 10_000 });

/** Top folder of the repository containing `dir`, or null when it is not in one. */
async function repoTop(dir: string): Promise<string | null> {
  try {
    return (await run('git', ['rev-parse', '--show-toplevel'], gitOpts(dir))).stdout.trim();
  } catch {
    return null;
  }
}

/** At most this many top-level repositories are scanned in a folder of projects. */
const MAX_CHILD_REPOS = 50;

/**
 * Top-level folders that are repositories, for a workspace that is a folder of projects
 * (like ~/projects) rather than a repository itself.
 */
async function childRepos(root: string): Promise<string[]> {
  const dirents = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(
    dirents
      .filter((d) => d.isDirectory())
      .map(async (d) => {
        const dir = path.join(root, d.name);
        const hasGit = await fs.lstat(path.join(dir, '.git')).then(
          () => true,
          () => false,
        );
        return hasGit ? dir : null;
      }),
  );
  return found.filter((d): d is string => d !== null).slice(0, MAX_CHILD_REPOS);
}

async function repoStatus(top: string) {
  const [{ stdout }, branch] = await Promise.all([
    run('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], gitOpts(top)),
    run('git', ['branch', '--show-current'], gitOpts(top)).then(
      (r) => r.stdout.trim() || null,
      () => null,
    ),
  ]);
  return { top, branch, entries: parsePorcelain(stdout) };
}

export async function gitStatus(guard: PathGuard): Promise<GitStatusResponse> {
  const own = await repoTop(guard.root);
  const tops = own ? [own] : await childRepos(guard.root);
  if (tops.length === 0) return { repo: false, branch: null, repos: [], files: {} };

  // A broken repository among many should not hide the others.
  const results = await Promise.all(tops.map((top) => repoStatus(top).catch(() => null)));
  const files: Record<string, GitStatusCode> = {};
  const repos: GitStatusResponse['repos'] = [];
  for (const r of results) {
    if (!r) continue;
    repos.push({ path: guard.isInside(r.top) ? guard.toRel(r.top) : '', branch: r.branch });
    for (const [repoRel, code] of r.entries) {
      const abs = path.join(r.top, repoRel);
      if (guard.isInside(abs)) files[guard.toRel(abs)] = code;
    }
  }
  return {
    repo: repos.length > 0,
    branch: own ? (repos[0]?.branch ?? null) : null,
    repos,
    files,
  };
}

const MAX_DIFF_BYTES = 256 * 1024;

/**
 * Unified diff of uncommitted changes (against the last commit) for a file, or for a folder: the
 * repository containing it, or each top-level repository in a folder of projects. Paths in the
 * diff are workspace-relative. Untracked files are not included (git status lists them).
 */
export async function gitDiff(guard: PathGuard, rel: string): Promise<GitDiffResponse> {
  const abs = await guard.resolve(rel);
  const st = await fs.stat(abs);
  let targets: { cwd: string; pathspec: string }[];
  if (st.isFile()) {
    targets = [{ cwd: path.dirname(abs), pathspec: path.basename(abs) }];
  } else {
    const own = await repoTop(abs);
    targets = own
      ? [{ cwd: abs, pathspec: '.' }]
      : (await childRepos(abs)).map((d) => ({ cwd: d, pathspec: '.' }));
  }

  let diff = '';
  let repo = false;
  for (const t of targets) {
    if (!(await repoTop(t.cwd))) continue;
    repo = true;
    const relDir = guard.toRel(t.cwd);
    const prefix = relDir ? `${relDir}/` : '';
    const out = await run(
      'git',
      [
        '-c',
        'core.quotepath=false',
        'diff',
        'HEAD',
        '--no-color',
        '--no-ext-diff',
        '--relative',
        `--src-prefix=a/${prefix}`,
        `--dst-prefix=b/${prefix}`,
        '--',
        t.pathspec,
      ],
      gitOpts(t.cwd),
    ).then(
      (r) => r.stdout,
      () => '', // no commits yet
    );
    diff += out;
    if (diff.length > MAX_DIFF_BYTES) break;
  }
  const truncated = diff.length > MAX_DIFF_BYTES;
  return { repo, diff: truncated ? diff.slice(0, MAX_DIFF_BYTES) : diff, truncated };
}

/** A file as it is in the last commit of its repository (for "compare with last commit"). */
export async function gitFile(guard: PathGuard, rel: string): Promise<GitFileResponse> {
  const abs = await guard.resolve(rel);
  const base = { path: guard.toRel(abs), content: null, binary: false, tooLarge: false };
  const dir = path.dirname(abs);
  if (!(await repoTop(dir))) return { ...base, repo: false, tracked: false };

  // HEAD:./name is relative to the working directory, so nested repositories work too.
  const spec = `HEAD:./${path.basename(abs)}`;
  let size: number;
  try {
    size = Number((await run('git', ['cat-file', '-s', spec], gitOpts(dir))).stdout.trim());
  } catch {
    return { ...base, repo: true, tracked: false }; // new file, or a repository with no commits
  }
  if (size > MAX_TEXT_FILE_BYTES) return { ...base, repo: true, tracked: true, tooLarge: true };

  const { stdout } = await run('git', ['cat-file', 'blob', spec], {
    ...gitOpts(dir),
    encoding: 'buffer',
  });
  if (stdout.subarray(0, 8000).includes(0)) {
    return { ...base, repo: true, tracked: true, binary: true };
  }
  return { ...base, repo: true, tracked: true, content: stdout.toString('utf8') };
}
