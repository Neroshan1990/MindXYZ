import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  CodeCallsQuery,
  CodeImpactQuery,
  CodeMapQuery,
  CodeOutlineQuery,
  CodeReferencesQuery,
  CodeSymbolsQuery,
  type CodeCallsResponse,
  type CodeImpactResponse,
  type CodeMachineResponse,
  type CodeMapResponse,
  type CodeOutlineResponse,
  type CodeReferencesResponse,
  type CodeSymbolsResponse,
} from '@mindxyz/shared';
import type { PathGuard } from '../fs/pathGuard';
import { HttpError, parseInput } from '../http';
import type { FileLister } from '../search/fileList';
import { CodeIndex, MAX_OUTLINE_FILE_BYTES, type CodeIndexOptions } from './index';
import { matchSymbols, twoLevels } from './match';
import { OUTLINE_EXTENSIONS, codeLanguageOf } from './outline';
import { detectMachine, type CodeIntelRuntime } from './runtime';

const SUPPORTED = OUTLINE_EXTENSIONS.map((e) => `.${e}`).join(', ');

/** Answer while code intelligence is off (the settings route is the server's, in single-process mode). */
const ALWAYS_ON = new Set(['/api/code/machine', '/api/code/settings', '/api/code/trust']);

/** Strips "./", leading and trailing slashes from a folder query. */
const cleanPrefix = (p: string) =>
  p
    .replaceAll('\\', '/')
    .replace(/^(\.\/|\/)+/, '')
    .replace(/\/+$/, '')
    .replace(/^\.$/, '');

/**
 * The code index and graph routes (/api/code/*), on the workspace host. They answer 409 while
 * the owner has code intelligence off; /api/code/machine always answers.
 */
export function registerCodeRoutes(
  app: FastifyInstance,
  guard: PathGuard,
  files: FileLister,
  runtime: CodeIntelRuntime,
  opts: CodeIndexOptions = {},
) {
  const index = new CodeIndex(guard, files, opts);
  // Turning it off gives the parsed outlines' memory back; the SQLite file stays for next time.
  runtime.onChange((v) => {
    if (v.engine === 'off') index.release();
  });
  app.addHook('onRequest', async (req) => {
    const url = req.url.split('?')[0] ?? '';
    if (url.startsWith('/api/code/') && !ALWAYS_ON.has(url)) runtime.assertOn();
  });

  app.get('/api/code/machine', async (): Promise<CodeMachineResponse> => detectMachine(guard.root));

  /** A folder or file to search under: '' for the whole workspace; 404 when it is not there. */
  const scope = async (raw: string) => {
    const prefix = cleanPrefix(raw);
    if (prefix) {
      const abs = await guard.resolve(prefix);
      if (!(await fs.stat(abs).catch(() => null))) throw new HttpError(404, 'Not found');
      return guard.toRel(abs);
    }
    return '';
  };

  app.get('/api/code/outline', async (req): Promise<CodeOutlineResponse> => {
    const { path } = parseInput(CodeOutlineQuery, req.query);
    const abs = await guard.resolve(path);
    const st = await fs.stat(abs).catch(() => null);
    if (!st) throw new HttpError(404, 'Not found');
    if (!st.isFile()) throw new HttpError(400, 'Not a file');
    const rel = guard.toRel(abs);
    if (!codeLanguageOf(rel)) {
      throw new HttpError(415, `No outline for this kind of file. Outlines cover ${SUPPORTED}.`);
    }
    if (st.size > MAX_OUTLINE_FILE_BYTES) throw new HttpError(413, 'File too large for an outline');
    const outline = await index.outline(rel);
    if (!outline) throw new HttpError(415, 'No outline for this kind of file');
    return { path: rel, ...outline };
  });

  app.get('/api/code/symbols', async (req): Promise<CodeSymbolsResponse> => {
    const q = parseInput(CodeSymbolsQuery, req.query);
    const scan = await index.scan(await scope(q.path));
    const { results, total } = matchSymbols(scan.files, q.q, { kind: q.kind, limit: q.limit });
    return { results, total, filesIndexed: scan.files.length, complete: scan.complete };
  });

  app.get('/api/code/map', async (req): Promise<CodeMapResponse> => {
    const q = parseInput(CodeMapQuery, req.query);
    const scan = await index.scan(await scope(q.path));
    return {
      files: scan.files.slice(0, q.limit).map((f) => ({ ...f, symbols: twoLevels(f.symbols) })),
      total: scan.total,
      complete: scan.complete && scan.files.length <= q.limit,
    };
  });

  /** A code file in the workspace, as the graph knows it (404, 400, 415 like the outline). */
  const codeFile = async (raw: string) => {
    const rel = await scope(raw);
    if (!rel) throw new HttpError(400, 'Name a file');
    const st = await fs.stat(await guard.resolve(rel));
    if (!st.isFile()) throw new HttpError(400, 'Not a file');
    if (!codeLanguageOf(rel)) throw new HttpError(415, `Not a source file. Covered: ${SUPPORTED}.`);
    return rel;
  };

  app.get('/api/code/references', async (req): Promise<CodeReferencesResponse> => {
    const q = parseInput(CodeReferencesQuery, req.query);
    return index.references(q.q, await scope(q.path), q.limit);
  });

  app.get('/api/code/calls', async (req): Promise<CodeCallsResponse> => {
    const q = parseInput(CodeCallsQuery, req.query);
    return index.calls(await codeFile(q.path), q.name, q.direction, q.depth);
  });

  app.get('/api/code/impact', async (req): Promise<CodeImpactResponse> => {
    const q = parseInput(CodeImpactQuery, req.query);
    return index.impact(await codeFile(q.path), q.name);
  });

  app.addHook('onClose', async () => index.store.close());
  return index;
}

/** The index's SQLite file for a workspace: one per workspace root, in `dir`. */
export const codeStoreFile = (dir: string | null, root: string) =>
  dir
    ? path.join(dir, `code-${createHash('sha256').update(root).digest('hex').slice(0, 16)}.sqlite`)
    : null;
