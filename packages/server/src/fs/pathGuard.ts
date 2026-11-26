import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../http';

/**
 * Maps client paths (relative to the workspace root, '/'-separated) to absolute
 * paths and guarantees they stay inside the root, including through symlinks.
 */
export class PathGuard {
  readonly root: string;

  constructor(root: string) {
    this.root = realpathSync(root);
  }

  /** True when `abs` is the root or below it. */
  isInside(abs: string): boolean {
    const rel = path.relative(this.root, abs);
    return (
      rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
    );
  }

  /** Lexical check only: normalise and reject paths that leave the root. */
  toAbs(rel: string): string {
    if (rel.includes('\0')) throw new HttpError(400, 'Invalid path');
    const cleaned = rel.replace(/\\/g, '/').replace(/^\/+/, '');
    const abs = path.resolve(this.root, cleaned);
    if (!this.isInside(abs)) throw new HttpError(403, 'Path is outside the workspace');
    return abs;
  }

  /**
   * Full check: lexical, then resolve symlinks on the path (or its nearest existing
   * ancestor, for paths about to be created) and make sure the real location is inside too.
   */
  async resolve(rel: string): Promise<string> {
    const abs = this.toAbs(rel);
    let probe = abs;
    for (;;) {
      try {
        const real = await fs.realpath(probe);
        if (!this.isInside(real)) {
          throw new HttpError(403, 'Path leads outside the workspace through a symlink');
        }
        return abs;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        // A dangling symlink would let a write create a file wherever it points.
        const isLink = await fs.lstat(probe).then(
          (s) => s.isSymbolicLink(),
          () => false,
        );
        if (isLink) throw new HttpError(403, 'Path goes through a broken symlink');
        const parent = path.dirname(probe);
        if (parent === probe) return abs;
        probe = parent;
      }
    }
  }

  /** Absolute path -> client path ('' for the root). */
  toRel(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }
}
