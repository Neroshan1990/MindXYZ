import fs from 'node:fs/promises';
import type { CodeLanguage, CodeSymbol } from '@mindxyz/shared';
import type { PathGuard } from '../fs/pathGuard';
import type { FileLister } from '../search/fileList';
import { codeLanguageOf, outlineOf, type Outline } from './outline';

/**
 * The workspace's code index: each source file's outline, kept in memory and refreshed on demand.
 * A query lists the files (rg --files, so .gitignore applies), re-parses only those whose size or
 * modification time changed, and answers from the rest. Nothing is watched or written to disk;
 * the workspace host keeps the cache for as long as it runs.
 */

/** Files above this are skipped by workspace-wide queries (an outline of one still works). */
export const MAX_INDEX_FILE_BYTES = 1024 * 1024;
/** Outline requests for single files stop here. */
export const MAX_OUTLINE_FILE_BYTES = 5 * 1024 * 1024;

export interface CodeIndexOptions {
  /** Code files looked at per query at most. */
  maxFiles?: number;
  /** A query stops parsing after this long and answers with what it has. */
  timeBudgetMs?: number;
}

interface Entry {
  mtimeMs: number;
  size: number;
  outline: Outline | null;
}

export interface IndexedFile {
  path: string;
  language: CodeLanguage;
  symbols: CodeSymbol[];
}

export interface ScanResult {
  files: IndexedFile[];
  /** Code files under the path, including those not looked at. */
  total: number;
  complete: boolean;
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Minified or generated: long lines on average. Its outline is noise. */
const looksMinified = (text: string) => {
  if (text.length < 20_000) return false;
  let lines = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  return text.length / lines > 300;
};

export const underPath = (file: string, prefix: string) =>
  prefix === '' || file === prefix || file.startsWith(`${prefix}/`);

export class CodeIndex {
  private readonly cache = new Map<string, Entry>();
  private readonly maxFiles: number;
  private readonly timeBudgetMs: number;
  /** Scans run one at a time, so two queries never parse the same files twice. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly guard: PathGuard,
    private readonly listFiles: FileLister,
    opts: CodeIndexOptions = {},
  ) {
    this.maxFiles = opts.maxFiles ?? 20_000;
    this.timeBudgetMs = opts.timeBudgetMs ?? 20_000;
  }

  /** One file's outline (any size up to MAX_OUTLINE_FILE_BYTES), cached like the rest. */
  async outline(rel: string): Promise<Outline | null> {
    const abs = await this.guard.resolve(rel);
    const st = await fs.stat(abs);
    const key = this.guard.toRel(abs);
    const hit = this.cache.get(key);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.outline)
      return hit.outline;
    const outline = outlineOf(key, await fs.readFile(abs, 'utf8'));
    this.cache.set(key, { mtimeMs: st.mtimeMs, size: st.size, outline });
    return outline;
  }

  /** The outlines of every code file under a folder (or one file), files sorted by path. */
  scan(prefix: string): Promise<ScanResult> {
    const run = this.queue.then(() => this.doScan(prefix));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async doScan(prefix: string): Promise<ScanResult> {
    const started = performance.now();
    const all = await this.listFiles();
    const code = all.filter((p) => underPath(p, prefix) && codeLanguageOf(p)).sort();
    if (prefix === '') {
      // Forget files that are gone or now ignored.
      const keep = new Set(code);
      for (const k of this.cache.keys()) if (!keep.has(k)) this.cache.delete(k);
    }
    const files: IndexedFile[] = [];
    let complete = code.length <= this.maxFiles;
    let slice = performance.now();
    for (const rel of code.slice(0, this.maxFiles)) {
      if (performance.now() - started > this.timeBudgetMs) {
        complete = false;
        break;
      }
      // Parsing is synchronous; give terminals and other requests a turn now and then.
      if (performance.now() - slice > 15) {
        await yieldToLoop();
        slice = performance.now();
      }
      const outline = await this.entry(rel);
      if (outline) files.push({ path: rel, language: outline.language, symbols: outline.symbols });
    }
    return { files, total: code.length, complete };
  }

  private async entry(rel: string): Promise<Outline | null> {
    let abs: string;
    let st: { mtimeMs: number; size: number; isFile(): boolean };
    try {
      abs = await this.guard.resolve(rel);
      st = await fs.stat(abs);
    } catch {
      this.cache.delete(rel);
      return null;
    }
    if (!st.isFile()) return null;
    const hit = this.cache.get(rel);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.outline;
    let outline: Outline | null = null;
    if (st.size <= MAX_INDEX_FILE_BYTES) {
      try {
        const text = await fs.readFile(abs, 'utf8');
        outline = looksMinified(text) ? null : outlineOf(rel, text);
      } catch {
        outline = null;
      }
    }
    this.cache.set(rel, { mtimeMs: st.mtimeMs, size: st.size, outline });
    return outline;
  }
}
