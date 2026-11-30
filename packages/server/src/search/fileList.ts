import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { HttpError } from '../http';

const MAX_LISTED_FILES = 200_000;
const FILE_LIST_TTL_MS = 10_000;

/** Shared rg flags: search hidden files but never .git; .gitignore is respected. */
export const RG_BASE_ARGS = ['--hidden', '--glob', '!.git/'];

export const rgMissing = (err: Error) =>
  (err as NodeJS.ErrnoException).code === 'ENOENT'
    ? new HttpError(
        501,
        'Search needs ripgrep (rg). Install it on the server, e.g. apt install ripgrep.',
      )
    : err;

/** Every file in the workspace as rg lists it (relative paths, .gitignore honoured). */
export type FileLister = () => Promise<string[]>;

/** Lists files with rg --files, reusing the answer for a few seconds (quick open, code index). */
export function createFileLister(rgPath: string, root: string): FileLister {
  let cache: { at: number; files: Promise<string[]> } | null = null;

  const list = (): Promise<string[]> =>
    new Promise((resolve, reject) => {
      const files: string[] = [];
      const rg = spawn(rgPath, ['--files', ...RG_BASE_ARGS], { cwd: root });
      const rl = createInterface({ input: rg.stdout });
      rl.on('line', (line) => {
        if (files.length < MAX_LISTED_FILES) files.push(line);
        else rg.kill();
      });
      rg.on('error', (err) => reject(rgMissing(err)));
      rg.on('close', () => resolve(files));
    });

  return () => {
    if (!cache || Date.now() - cache.at > FILE_LIST_TTL_MS) {
      cache = { at: Date.now(), files: list() };
      cache.files.catch(() => (cache = null));
    }
    return cache.files;
  };
}
