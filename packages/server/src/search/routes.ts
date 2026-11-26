import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { FastifyInstance } from 'fastify';
import {
  FileSearchQuery,
  TextSearchQuery,
  type FileSearchResponse,
  type TextSearchFile,
  type TextSearchResponse,
} from '@mindxyz/shared';
import type { PathGuard } from '../fs/pathGuard';
import { HttpError, parseInput } from '../http';
import { rankPaths } from './fuzzy';

export interface SearchOptions {
  rgPath: string;
  /** Stop text search after this many matches. */
  maxMatches?: number;
  maxFiles?: number;
  timeoutMs?: number;
}

const MAX_LISTED_FILES = 200_000;
const FILE_LIST_TTL_MS = 10_000;

/** Shared rg flags: search hidden files but never .git; .gitignore is respected. */
const BASE_ARGS = ['--hidden', '--glob', '!.git/'];

export async function registerSearchRoutes(
  app: FastifyInstance,
  guard: PathGuard,
  opts: SearchOptions,
) {
  const maxMatches = opts.maxMatches ?? 2000;
  const maxFiles = opts.maxFiles ?? 500;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  // ---------------------------------------------------------------- file list (quick open)
  let cache: { at: number; files: Promise<string[]> } | null = null;

  const listFiles = (): Promise<string[]> =>
    new Promise((resolve, reject) => {
      const files: string[] = [];
      const rg = spawn(opts.rgPath, ['--files', ...BASE_ARGS], { cwd: guard.root });
      const rl = createInterface({ input: rg.stdout });
      rl.on('line', (line) => {
        if (files.length < MAX_LISTED_FILES) files.push(line);
        else rg.kill();
      });
      rg.on('error', (err) => reject(rgMissing(err)));
      rg.on('close', () => resolve(files));
    });

  const fileList = () => {
    if (!cache || Date.now() - cache.at > FILE_LIST_TTL_MS) {
      cache = { at: Date.now(), files: listFiles() };
      cache.files.catch(() => (cache = null));
    }
    return cache.files;
  };

  const rgMissing = (err: Error) =>
    (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? new HttpError(
          501,
          'Search needs ripgrep (rg). Install it on the server, e.g. apt install ripgrep.',
        )
      : err;

  app.get('/api/search/files', async (req): Promise<FileSearchResponse> => {
    const { q, limit } = parseInput(FileSearchQuery, req.query);
    const files = await fileList();
    return { results: rankPaths(q, files, limit), total: files.length };
  });

  // ---------------------------------------------------------------- text search
  app.get('/api/search/text', async (req): Promise<TextSearchResponse> => {
    const query = parseInput(TextSearchQuery, req.query);
    const started = Date.now();

    const args = [
      '--json',
      ...BASE_ARGS,
      '--max-columns',
      '400',
      '--max-columns-preview',
      '--max-count',
      '200',
    ];
    args.push(query.case === '1' ? '--case-sensitive' : '--smart-case');
    if (query.regex !== '1') args.push('--fixed-strings');
    if (query.word === '1') args.push('--word-regexp');
    for (const g of query.glob
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean))
      args.push('--glob', g);
    // -e keeps a query that starts with "-" from being read as a flag; "." limits the search to the root.
    args.push('-e', query.q, '.');

    const files: TextSearchFile[] = [];
    const byPath = new Map<string, TextSearchFile>();
    let matchCount = 0;
    let truncated = false;
    let stderr = '';

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const rg = spawn(opts.rgPath, args, { cwd: guard.root });
      const stop = () => {
        truncated = true;
        rg.kill();
      };
      const timer = setTimeout(stop, timeoutMs);
      // The browser cancels superseded searches; stop rg instead of finishing the work.
      const onAbort = () => rg.kill();
      req.raw.on('close', onAbort);

      rg.stderr.on('data', (d: Buffer) => {
        if (stderr.length < 4000) stderr += d.toString();
      });
      const rl = createInterface({ input: rg.stdout });
      rl.on('line', (line) => {
        if (truncated) return;
        let ev: RgEvent;
        try {
          ev = JSON.parse(line) as RgEvent;
        } catch {
          return;
        }
        if (
          ev.type !== 'match' ||
          ev.data.path.text === undefined ||
          ev.data.lines.text === undefined
        )
          return;
        const path = ev.data.path.text.replace(/^\.\//, '');
        let file = byPath.get(path);
        if (!file) {
          if (byPath.size >= maxFiles) return stop();
          file = { path, matches: [] };
          byPath.set(path, file);
          files.push(file);
        }
        const raw = ev.data.lines.text.replace(/\r?\n$/, '');
        const buf = Buffer.from(raw);
        // rg reports byte offsets; the client needs character offsets.
        const toChar = (byte: number) =>
          buf.subarray(0, Math.min(byte, buf.length)).toString().length;
        file.matches.push({
          line: ev.data.line_number,
          text: raw,
          ranges: ev.data.submatches.map(
            (m) => [toChar(m.start), toChar(m.end)] as [number, number],
          ),
        });
        if (++matchCount >= maxMatches) stop();
      });

      rg.on('error', (err) => {
        clearTimeout(timer);
        reject(rgMissing(err));
      });
      rg.on('close', (code) => {
        clearTimeout(timer);
        req.raw.off('close', onAbort);
        rl.close();
        resolve(code);
      });
    });

    // rg: 0 = matches, 1 = none, 2 = error (e.g. invalid regex). Killed runs report null.
    if (exitCode === 2 && !truncated && matchCount === 0) {
      const msg = stderr.split('\n').find((l) => l.trim()) ?? 'Search failed';
      throw new HttpError(400, msg.replace(/^rg: /, ''));
    }
    return { files, matchCount, truncated, elapsedMs: Date.now() - started };
  });
}

interface RgEvent {
  type: string;
  data: {
    path: { text?: string };
    lines: { text?: string };
    line_number: number;
    submatches: { start: number; end: number }[];
  };
}
