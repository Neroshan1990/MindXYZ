import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import {
  CodeMapQuery,
  CodeOutlineQuery,
  CodeSymbolsQuery,
  type CodeMapResponse,
  type CodeOutlineResponse,
  type CodeSymbolsResponse,
} from '@mindxyz/shared';
import type { PathGuard } from '../fs/pathGuard';
import { HttpError, parseInput } from '../http';
import type { FileLister } from '../search/fileList';
import { CodeIndex, MAX_OUTLINE_FILE_BYTES, type CodeIndexOptions } from './index';
import { matchSymbols, twoLevels } from './match';
import { OUTLINE_EXTENSIONS, codeLanguageOf } from './outline';

const SUPPORTED = OUTLINE_EXTENSIONS.map((e) => `.${e}`).join(', ');

/** Strips "./", leading and trailing slashes from a folder query. */
const cleanPrefix = (p: string) =>
  p
    .replaceAll('\\', '/')
    .replace(/^(\.\/|\/)+/, '')
    .replace(/\/+$/, '')
    .replace(/^\.$/, '');

/** GET /api/code/outline, /api/code/symbols and /api/code/map, on the workspace host. */
export function registerCodeRoutes(
  app: FastifyInstance,
  guard: PathGuard,
  files: FileLister,
  opts: CodeIndexOptions = {},
) {
  const index = new CodeIndex(guard, files, opts);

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

  return index;
}
