import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The project a workspace file belongs to, for trust: the nearest folder with .git up to the
 * workspace root; else the file's top-level folder; else '' (the root itself).
 */
export function projectOf(root: string, rel: string): string {
  const parts = rel.split('/').slice(0, -1);
  for (let n = parts.length; n >= 0; n--) {
    const dir = parts.slice(0, n).join('/');
    if (existsSync(path.join(root, dir, '.git'))) return dir;
  }
  return parts[0] ?? '';
}

/** The project of a workspace folder ('' = the root). */
export const projectOfDir = (root: string, dir: string) => projectOf(root, dir ? `${dir}/_` : '_');
