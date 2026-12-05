import type { CodeSymbol, FlowFunction } from '@mindxyz/shared';

const CALLABLE = new Set(['function', 'method', 'constructor', 'property', 'variable', 'constant']);

interface Flat {
  name: string;
  qualified: string;
  kind: string;
  line: number;
  endLine: number;
  depth: number;
}

function flatten(symbols: CodeSymbol[], prefix = '', depth = 0, out: Flat[] = []): Flat[] {
  for (const s of symbols) {
    if (s.kind === 'heading') continue;
    const qualified = prefix ? `${prefix}.${s.name}` : s.name;
    out.push({ name: s.name, qualified, kind: s.kind, line: s.line, endLine: s.endLine, depth });
    if (s.children) flatten(s.children, qualified, depth + 1, out);
  }
  return out;
}

/** The definition a recorded function is: same name near the line, else the innermost around it. */
export function symbolFor(fn: FlowFunction, symbols: CodeSymbol[]): string | null {
  if (fn.line <= 0 || fn.name.startsWith('(')) return null;
  const flat = flatten(symbols);
  const last = fn.name.split('.').pop()!;
  let best: Flat | null = null;
  for (const s of flat) {
    if (s.name !== last || Math.abs(s.line - fn.line) > 3) continue;
    if (!best || Math.abs(s.line - fn.line) < Math.abs(best.line - fn.line)) best = s;
  }
  if (best) return best.qualified;
  for (const s of flat) {
    if (!CALLABLE.has(s.kind) || s.line > fn.line || s.endLine < fn.line) continue;
    if (!best || s.depth > best.depth) best = s;
  }
  return best?.qualified ?? null;
}

/** Fills in `symbol` from the code index outlines, file by file; files it cannot read are skipped. */
export async function addSymbols(
  functions: FlowFunction[],
  outline: (rel: string) => Promise<{ symbols: CodeSymbol[] } | null>,
) {
  const byPath = new Map<string, FlowFunction[]>();
  for (const f of functions) {
    if (f.kind !== 'workspace' || !f.path) continue;
    let list = byPath.get(f.path);
    if (!list) byPath.set(f.path, (list = []));
    list.push(f);
  }
  for (const [rel, list] of byPath) {
    let symbols: CodeSymbol[];
    try {
      symbols = (await outline(rel))?.symbols ?? [];
    } catch {
      continue;
    }
    for (const f of list) f.symbol = symbolFor(f, symbols);
  }
}
