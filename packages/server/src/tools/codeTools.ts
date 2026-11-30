import { z } from 'zod';
import {
  SYMBOL_KINDS,
  type CodeCallsResponse,
  type CodeImpactResponse,
  type CodeMapResponse,
  type CodeOutlineResponse,
  type CodeReferencesResponse,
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

const SYNTACTIC =
  'Matched by name from the syntax, not by type: a call to save() on any object counts, so check the code before relying on it.';

export const findReferences = defineTool({
  name: 'find_references',
  title: 'Find references',
  description:
    'Where a function, method or class is called or imported, across the workspace: path:line, ' +
    'the line, and the definition each call is in. Matched by name (obj.save() counts for every ' +
    'save), so it can include unrelated uses of the same name; search_text finds other mentions.',
  tag: 'read',
  input: z.object({
    name: z
      .string()
      .min(1)
      .max(256)
      .describe('The name, or Container.name (only the name is matched)'),
    path: relPath.default('').describe('Only references under this folder'),
    limit: z.number().int().min(1).max(500).optional().describe('How many (default 100)'),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ name, path }) => ({ name, ...(path ? { path } : {}) }),
  run: async (ctx, { name, path, limit = 100 }) => {
    const res = await workspaceCall<CodeReferencesResponse>(
      ctx,
      'GET',
      `/api/code/references?${query({ q: name, path, limit })}`,
      undefined,
      { 404: `${path} does not exist.` },
    );
    const lines = res.results.map((r) =>
      r.kind === 'import'
        ? `${r.path}:${r.line}  import  ${r.text}`
        : `${r.path}:${r.line}  in ${r.caller ?? '(top level)'}  ${r.text}`,
    );
    const more = res.total > res.results.length ? `, ${res.total - res.results.length} more` : '';
    return {
      text: lines.length
        ? `${lines.join('\n')}\n\n(${res.results.length} shown${more}. ${SYNTACTIC})${incomplete(res.complete)}`
        : `No calls or imports of "${name}" found. search_text finds other mentions.${incomplete(res.complete)}`,
      structured: { results: res.results, total: res.total, complete: res.complete },
    };
  },
});

export const callHierarchy = defineTool({
  name: 'call_hierarchy',
  title: 'Call hierarchy',
  description:
    'Who calls a definition (callers), or what it calls (callees), up to 3 levels, as an indented ' +
    'tree with path:line. Callees are matched to definitions by name; several matches are all ' +
    'listed and marked. Calls into libraries show as "not in the workspace".',
  tag: 'read',
  input: z.object({
    path: relPath.min(1).describe('The file the definition is in'),
    name: z.string().min(1).max(256).describe('Its name, or Class.method'),
    direction: z.enum(['callers', 'callees']).default('callers'),
    depth: z.number().int().min(1).max(3).default(1).describe('Levels (default 1)'),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ path, name, direction }) => ({ path, name, direction }),
  run: async (ctx, { path, name, direction, depth }) => {
    const res = await workspaceCall<CodeCallsResponse>(
      ctx,
      'GET',
      `/api/code/calls?${query({ path, name, direction, depth })}`,
      undefined,
      { 404: `${path} does not exist.` },
    );
    if (!res.target)
      throw new ToolError(`No definition named "${name}" in ${path}; outline lists them.`, 404);
    const head = `${direction === 'callers' ? 'Callers of' : 'Calls made by'} ${res.target.symbol} (${res.target.path}:${res.target.line})`;
    const lines = res.nodes.map((n) => {
      const pad = '  '.repeat(n.depth);
      if (!n.path) return `${pad}${n.symbol}  (not in the workspace)`;
      const where = `${n.path}:${n.line}`;
      if (direction === 'callers') return `${pad}${n.symbol ?? '(top level)'}  ${where}  ${n.text}`;
      return `${pad}${n.symbol}  ${where}${n.ambiguous ? '  (one of several with this name)' : ''}`;
    });
    return {
      text: `${head}\n${lines.length ? lines.join('\n') : '  (none found)'}${
        res.truncated ? '\n(cut at 150 entries; use depth 1)' : ''
      }\n\n(${SYNTACTIC})${incomplete(res.complete)}`,
      structured: { target: res.target, nodes: res.nodes, truncated: res.truncated },
    };
  },
});

export const impactTool = defineTool({
  name: 'impact',
  title: 'What a change affects',
  description:
    'Before changing a file or a definition in it: the files that import it (3 levels), the ' +
    'definitions that call it (with name; 3 levels), and the test files among them, to know what ' +
    'to check and which tests to run.',
  tag: 'read',
  input: z.object({
    path: relPath.min(1).describe('The file to change'),
    name: z.string().min(1).max(256).optional().describe('A definition in it, for its callers'),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ path, name }) => ({ path, ...(name ? { name } : {}) }),
  run: async (ctx, { path, name }) => {
    const res = await workspaceCall<CodeImpactResponse>(
      ctx,
      'GET',
      `/api/code/impact?${query({ path, name })}`,
      undefined,
      { 404: `${path} does not exist.` },
    );
    const parts: string[] = [];
    parts.push(
      res.importers.length
        ? `Imported by:\n${res.importers.map((i) => `${'  '.repeat(i.depth)}${i.path}:${i.line}`).join('\n')}`
        : 'Imported by: nothing in the workspace.',
    );
    if (name) {
      parts.push(
        res.callers.length
          ? `Called by:\n${res.callers
              .map(
                (c) => `${'  '.repeat(c.depth)}${c.symbol ?? '(top level)'}  ${c.path}:${c.line}`,
              )
              .join('\n')}`
          : `Called by: no calls of ${name} found.`,
      );
    }
    parts.push(
      res.tests.length
        ? `Tests to run:\n${res.tests.map((t) => `  ${t}`).join('\n')}`
        : 'Tests: none found through imports or calls.',
    );
    return {
      text: `${parts.join('\n\n')}${res.truncated ? '\n(cut at 150 entries)' : ''}\n\n(${SYNTACTIC})${incomplete(res.complete)}`,
      structured: {
        importers: res.importers.length,
        callers: res.callers.length,
        tests: res.tests,
      },
    };
  },
});

export const codeTools = [
  outlineTool,
  findSymbol,
  repoMap,
  readSymbol,
  findReferences,
  callHierarchy,
  impactTool,
];
