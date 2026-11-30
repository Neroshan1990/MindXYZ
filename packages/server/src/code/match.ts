import type { CodeSymbolMatch, SymbolKind } from '@mindxyz/shared';
import type { IndexedFile } from './index';
import { flatten } from './outline';

/** Definitions people look for first; fields, variables and headings come after. */
const KIND_RANK: Partial<Record<SymbolKind, number>> = {
  class: 0,
  interface: 0,
  struct: 0,
  enum: 0,
  trait: 0,
  type: 1,
  function: 1,
  method: 2,
  constructor: 2,
  namespace: 3,
  module: 3,
  impl: 3,
  macro: 3,
  constant: 4,
  property: 5,
  field: 5,
  variable: 5,
  heading: 6,
};

/**
 * Symbols matching a query, best first: the exact name, then the name in any case, then names
 * starting with it, then names containing it. "Box.make" or "Box::make" also requires the
 * enclosing symbol (or owner) to end with Box. Headings only match when asked for by kind.
 */
export function matchSymbols(
  files: IndexedFile[],
  q: string,
  opts: { kind?: SymbolKind; limit: number; literal?: boolean },
): { results: CodeSymbolMatch[]; total: number } {
  // Headings can contain dots; they are matched as written.
  const parts = opts.literal ? [q.trim()] : q.trim().split(/\.|::/).filter(Boolean);
  const want = parts.at(-1) ?? '';
  const wantLower = want.toLowerCase();
  const scope = parts.slice(0, -1).join('.').toLowerCase();

  const scored: { score: number; m: CodeSymbolMatch }[] = [];
  for (const f of files) {
    for (const { symbol: s, container } of flatten(f.symbols)) {
      if (opts.kind ? s.kind !== opts.kind : s.kind === 'heading') continue;
      const lower = s.name.toLowerCase();
      let score: number;
      if (s.name === want) score = 0;
      else if (lower === wantLower) score = 1;
      else if (lower.startsWith(wantLower)) score = 2;
      else if (lower.includes(wantLower)) score = 3;
      else continue;
      const where = container.join('.');
      if (scope) {
        const w = where.toLowerCase();
        if (!(w === scope || w.endsWith(`.${scope}`))) continue;
      }
      scored.push({
        score: score * 10 + (KIND_RANK[s.kind] ?? 5),
        m: {
          path: f.path,
          name: s.name,
          kind: s.kind,
          container: where,
          line: s.line,
          endLine: s.endLine,
          detail: s.detail,
        },
      });
    }
  }
  scored.sort(
    (a, b) => a.score - b.score || a.m.path.localeCompare(b.m.path) || a.m.line - b.m.line,
  );
  return { results: scored.slice(0, opts.limit).map((s) => s.m), total: scored.length };
}

/** Top-level symbols with their direct children, without grandchildren: the shape of a map. */
export const twoLevels = (symbols: IndexedFile['symbols']) =>
  symbols.map((s) => ({
    ...s,
    children: s.children?.map(({ children: _drop, ...c }) => c),
  }));
