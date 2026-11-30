import { z } from 'zod';

/**
 * The code index: outlines of source files (functions, classes, methods, types…) from the same
 * Lezer parsers the editor uses. Built by the workspace host, which parses files and never runs
 * them, so it is safe for read-only callers (Plan mode, read-scoped tokens).
 */

export const CODE_LANGUAGES = [
  'typescript',
  'javascript',
  'python',
  'go',
  'rust',
  'java',
  'cpp',
  'markdown',
] as const;
export type CodeLanguage = (typeof CODE_LANGUAGES)[number];

export const SYMBOL_KINDS = [
  'class',
  'interface',
  'struct',
  'enum',
  'trait',
  'impl',
  'type',
  'namespace',
  'module',
  'function',
  'method',
  'constructor',
  'property',
  'field',
  'variable',
  'constant',
  'macro',
  'heading',
] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  /** First and last line, from 1, including decorators and doc attributes the parser joins. */
  line: number;
  endLine: number;
  /** The declaration's first line, trimmed and cut short: "export function top(a: number): string". */
  detail: string;
  /**
   * The owner when it is not the enclosing symbol: a Go method's receiver type, the class of a C++
   * method defined outside it (Foo::bar).
   */
  owner?: string;
  children?: CodeSymbol[];
}

/** GET /api/code/outline */
export const CodeOutlineQuery = z.object({ path: z.string().min(1).max(4096) });
export interface CodeOutlineResponse {
  path: string;
  language: CodeLanguage;
  symbols: CodeSymbol[];
  /** Lines in the file. */
  lines: number;
}

/** GET /api/code/symbols: definitions whose name matches, best matches first. */
export const CodeSymbolsQuery = z.object({
  /** A name, or Container.name ("Box.make"). */
  q: z.string().min(1).max(256),
  kind: z.enum(SYMBOL_KINDS).optional(),
  /** Only under this folder or file. */
  path: z.string().max(4096).default(''),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export interface CodeSymbolMatch {
  path: string;
  name: string;
  kind: SymbolKind;
  /** The enclosing symbols' names, outermost first ("Box" for a method of class Box). */
  container: string;
  line: number;
  endLine: number;
  detail: string;
}
export interface CodeSymbolsResponse {
  results: CodeSymbolMatch[];
  /** How many matched before the limit. */
  total: number;
  filesIndexed: number;
  /** False when the index stopped early (time or file limit); results may be missing. */
  complete: boolean;
}

/** GET /api/code/map: the outline of every code file under a folder, top levels only. */
export const CodeMapQuery = z.object({
  path: z.string().max(4096).default(''),
  /** Files listed at most. */
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});
export interface CodeMapFile {
  path: string;
  language: CodeLanguage;
  /** Top-level symbols, each with its children one level down (no grandchildren). */
  symbols: CodeSymbol[];
}
export interface CodeMapResponse {
  files: CodeMapFile[];
  /** Code files under the path, including any beyond the limit. */
  total: number;
  complete: boolean;
}

// ---------------------------------------------------------------- the code graph
// Edges come from syntax only: a call is matched to definitions by name, not by type.

/** GET /api/code/references: calls of a name and imports that bring it in. */
export const CodeReferencesQuery = z.object({
  q: z.string().min(1).max(256),
  /** Only references under this folder or file. */
  path: z.string().max(4096).default(''),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export interface CodeReference {
  path: string;
  line: number;
  /** The line, trimmed. */
  text: string;
  kind: 'call' | 'import';
  /** For calls: the definition the call is in ("Box.area"); null at the top of a file. */
  caller: string | null;
  /** For calls: what it was called on (obj in obj.save()). */
  qualifier: string | null;
}
export interface CodeReferencesResponse {
  results: CodeReference[];
  total: number;
  complete: boolean;
}

/** GET /api/code/calls: who calls a definition, or what it calls, a few levels deep. */
export const CodeCallsQuery = z.object({
  path: z.string().min(1).max(4096),
  /** As find_symbol takes it: name or Container.name. */
  name: z.string().min(1).max(256),
  direction: z.enum(['callers', 'callees']).default('callers'),
  depth: z.coerce.number().int().min(1).max(3).default(1),
});
export interface CodeCallNode {
  depth: number;
  /** Index of the node one level up in `nodes`; null for the first level. */
  parent: number | null;
  /** '' when the callee is not defined in the workspace (a library, a built-in). */
  path: string;
  /** Qualified name ("Box.area"); null for code at the top of a file. */
  symbol: string | null;
  /** Callers: the line of the call. Callees: the definition's line (0 when not in the workspace). */
  line: number;
  text: string;
  /** Callees defined in several places: they are all listed, each marked. */
  ambiguous?: boolean;
}
export interface CodeCallsResponse {
  target: { path: string; symbol: string; line: number; endLine: number } | null;
  nodes: CodeCallNode[];
  /** Stopped at the node limit. */
  truncated: boolean;
  complete: boolean;
}

/** GET /api/code/impact: what may break if a file, or a definition in it, changes. */
export const CodeImpactQuery = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().min(1).max(256).optional(),
});
export interface CodeImpactResponse {
  /** Files that import the file, then files importing those (depth 2, 3). */
  importers: { path: string; depth: number; line: number }[];
  /** Definitions that call the named one, transitively (with `name` only). */
  callers: { path: string; symbol: string | null; line: number; depth: number }[];
  /** Test files among all of the above. */
  tests: string[];
  truncated: boolean;
  complete: boolean;
}
