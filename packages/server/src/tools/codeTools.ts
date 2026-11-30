import { z } from 'zod';
import {
  SYMBOL_KINDS,
  type CodeMapResponse,
  type CodeOutlineResponse,
  type CodeSymbol,
  type CodeSymbolsResponse,
  type FileContent,
} from '@mindxyz/shared';
import { matchSymbols } from '../code/match';
import { ToolError, defineTool, query, workspaceCall, type ToolContext } from './registry';

/**
 * Tools over the code index: outlines of files, definitions by name, a map of a folder, and one
 * definition's source. They parse files and never run them, so they are read tools.
 */

const MAX_SYMBOL_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const DEFAULT_MAP_CHARS = 12_000;

const relPath = z.string().max(4096);

const incomplete = (complete: boolean) =>
  complete ? '' : '\n(The index stopped early on this large workspace; narrow it with path.)';

const outlineOf = (ctx: ToolContext, path: string) =>
  workspaceCall<CodeOutlineResponse>(
    ctx,
    'GET',
    `/api/code/outline?${query({ path })}`,
    undefined,
    {
      404: `${path} does not exist.`,
      400: `${path} is a folder; use repo_map for a folder.`,
    },
  );

/** "12-40 export function top(a: number): string", or the kind and name when the line lacks it. */
function describe(s: CodeSymbol): string {
  const range = s.line === s.endLine ? `${s.line}` : `${s.line}-${s.endLine}`;
  const owner = s.owner ? `${s.owner}.` : '';
  const text = s.detail.includes(s.name) ? s.detail : `${s.kind} ${owner}${s.name}`;
  return `${range}  ${text}`;
}

function outlineLines(symbols: CodeSymbol[], depth = 0, out: string[] = []): string[] {
  for (const s of symbols) {
    out.push(`${'  '.repeat(depth)}${describe(s)}`);
    if (s.children) outlineLines(s.children, depth + 1, out);
  }
  return out;
}

export const outlineTool = defineTool({
  name: 'outline',
  title: 'Outline a file',
  description:
    "A source file's definitions (classes, functions, methods, types, fields; headings in " +
    'Markdown) with their line ranges, nested as in the file. Much shorter than reading the ' +
    'file: use it to find the part to read, then read_symbol or read_file with offset and limit. ' +
    'Covers TypeScript, JavaScript, Python, Go, Rust, Java, C/C++ and Markdown.',
  tag: 'read',
  input: z.object({ path: relPath.min(1).describe('File path relative to the workspace root') }),
  annotations: { readOnlyHint: true },
  audit: ({ path }) => ({ path }),
  run: async (ctx, { path }) => {
    const res = await outlineOf(ctx, path);
    const lines = outlineLines(res.symbols);
    return {
      text: `${res.path} (${res.language}, ${res.lines} lines)\n${
        lines.length ? lines.join('\n') : '(no definitions found)'
      }`,
      structured: {
        path: res.path,
        language: res.language,
        lines: res.lines,
        symbols: res.symbols,
      },
    };
  },
});

export const findSymbol = defineTool({
  name: 'find_symbol',
  title: 'Find a definition',
  description:
    'Find where a class, function, method, type or constant is defined, by name, across the ' +
    'workspace. Exact names come first, then names that start with or contain it. Use ' +
    '"Class.method" to look inside one class. Finds definitions only; for uses, use search_text.',
  tag: 'read',
  input: z.object({
    name: z.string().min(1).max(256).describe('A name, or Container.name'),
    kind: z.enum(SYMBOL_KINDS).optional().describe('Only this kind of definition'),
    path: relPath.default('').describe('Only under this folder (default: the whole workspace)'),
    limit: z.number().int().min(1).max(200).optional().describe('How many results (default 30)'),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ name, path }) => ({ name, ...(path ? { path } : {}) }),
  run: async (ctx, { name, kind, path, limit = 30 }) => {
    const res = await workspaceCall<CodeSymbolsResponse>(
      ctx,
      'GET',
      `/api/code/symbols?${query({ q: name, kind, path, limit })}`,
      undefined,
      { 404: `${path} does not exist.` },
    );
    const lines = res.results.map((m) => {
      const where = m.container ? `${m.container}.` : '';
      const range = m.line === m.endLine ? `${m.line}` : `${m.line}-${m.endLine}`;
      return `${m.path}:${range}  ${m.kind} ${where}${m.name}  ${m.detail}`;
    });
    const more = res.total > res.results.length ? `, ${res.total - res.results.length} more` : '';
    return {
      text: lines.length
        ? `${lines.join('\n')}\n\n(${res.results.length} shown${more}; ${res.filesIndexed} files indexed)${incomplete(res.complete)}`
        : `No definition matches "${name}" (${res.filesIndexed} files indexed). For other uses of a name, try search_text.${incomplete(res.complete)}`,
      structured: { results: res.results, total: res.total, complete: res.complete },
    };
  },
});

export const repoMap = defineTool({
  name: 'repo_map',
  title: 'Map a folder',
  description:
    'An overview of the code under a folder: each source file with its top-level definitions ' +
    'and their members. Start here in an unfamiliar workspace or folder, then use outline or ' +
    'read_symbol for detail. Large folders are cut at maxChars; pass a subfolder to see more.',
  tag: 'read',
  input: z.object({
    path: relPath.default('').describe('Folder (default: the whole workspace)'),
    maxChars: z
      .number()
      .int()
      .min(1000)
      .max(50_000)
      .optional()
      .describe('Length of the answer at most (default 12000)'),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ path }) => ({ path }),
  run: async (ctx, { path, maxChars = DEFAULT_MAP_CHARS }) => {
    const res = await workspaceCall<CodeMapResponse>(
      ctx,
      'GET',
      `/api/code/map?${query({ path })}`,
      undefined,
      { 404: `${path || 'The workspace root'} does not exist.` },
    );
    const blocks: string[] = [];
    let used = 0;
    let shown = 0;
    let empty = 0;
    for (const f of res.files) {
      if (!f.symbols.length) {
        empty++;
        continue;
      }
      const lines = [f.path];
      for (const s of f.symbols) {
        const kids = s.children?.map((c) => c.name) ?? [];
        const owner = s.owner ? `${s.owner}.` : '';
        lines.push(
          `  ${s.kind} ${owner}${s.name} [${s.line}]${kids.length ? `: ${kids.join(', ')}` : ''}`,
        );
      }
      const block = lines.join('\n');
      if (used + block.length > maxChars && shown > 0) break;
      blocks.push(block);
      used += block.length + 1;
      shown++;
    }
    const withSymbols = res.files.length - empty;
    const notes: string[] = [];
    if (shown < withSymbols)
      notes.push(
        `${shown} of ${withSymbols} files shown; pass a subfolder as path to see the rest`,
      );
    if (empty) notes.push(`${empty} files without definitions left out`);
    if (res.total > res.files.length)
      notes.push(`${res.total - res.files.length} files not indexed`);
    const head = blocks.length ? blocks.join('\n') : 'No source files with definitions here.';
    return {
      text: `${head}${notes.length ? `\n\n(${notes.join('; ')})` : ''}${incomplete(res.complete)}`,
      structured: { files: shown, total: res.total, complete: res.complete },
    };
  },
});

export const readSymbol = defineTool({
  name: 'read_symbol',
  title: 'Read a definition',
  description:
    "Read one definition's source (a function, class, method…) from a file, with line numbers, " +
    'instead of the whole file. name is as outline shows it, or "Class.method". The answer ends ' +
    "with the file's etag, like read_file.",
  tag: 'read',
  input: z.object({
    path: relPath.min(1).describe('File path relative to the workspace root'),
    name: z.string().min(1).max(256).describe('Name, or Container.name'),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ path, name }) => ({ path, name }),
  run: async (ctx, { path, name }) => {
    const res = await outlineOf(ctx, path);
    const markdown = res.language === 'markdown';
    const { results } = matchSymbols(
      [{ path: res.path, language: res.language, symbols: res.symbols }],
      name,
      { kind: markdown ? 'heading' : undefined, limit: 50, literal: markdown },
    );
    const want = markdown ? name.trim() : (name.split(/\.|::/).at(-1) ?? name);
    const exact = results.filter((m) => m.name.toLowerCase() === want.toLowerCase());
    if (!exact.length) {
      const near = results.slice(0, 10).map((m) => (m.container ? `${m.container}.` : '') + m.name);
      const top = res.symbols.slice(0, 30).map((s) => s.name);
      throw new ToolError(
        `No definition named "${name}" in ${res.path}. ${
          near.length ? `Close: ${near.join(', ')}.` : `Top-level: ${top.join(', ') || '(none)'}.`
        } Use outline to see them all.`,
        404,
      );
    }
    const pick = exact[0]!;
    const file = await workspaceCall<FileContent>(ctx, 'GET', `/api/fs/read?${query({ path })}`);
    if (file.content === null) throw new ToolError(`${path} cannot be read as text.`);
    const all = file.content.split(/\r?\n/);
    const from = pick.line;
    const to = Math.min(pick.endLine, from + MAX_SYMBOL_LINES - 1, all.length);
    const width = String(to).length;
    const body = all
      .slice(from - 1, to)
      .map((l, i) => {
        const text = l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}… [line cut]` : l;
        return `${String(from + i).padStart(width)}\t${text}`;
      })
      .join('\n');
    const notes: string[] = [];
    if (to < pick.endLine)
      notes.push(`Cut at ${MAX_SYMBOL_LINES} lines; read_file with offset ${to + 1} reads on.`);
    if (exact.length > 1) {
      notes.push(
        `Also named ${pick.name}: ${exact
          .slice(1, 6)
          .map((m) => `${m.container ? `${m.container}.` : ''}${m.name} at line ${m.line}`)
          .join(', ')}.`,
      );
    }
    const where = pick.container ? `${pick.container}.` : '';
    return {
      text: `${res.path}: ${pick.kind} ${where}${pick.name}\n${body}\n\n[etag ${file.etag}]${
        notes.length ? ` ${notes.join(' ')}` : ''
      }`,
      structured: { path: res.path, etag: file.etag, from, to, kind: pick.kind },
    };
  },
});

export const codeTools = [outlineTool, findSymbol, repoMap, readSymbol];
