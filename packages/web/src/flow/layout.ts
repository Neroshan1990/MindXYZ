import type { CodeSymbol, FlowEdge, FlowFunction, FlowSpan } from '@mindxyz/shared';

const CALLABLE = new Set(['function', 'method', 'constructor']);

/** The innermost function around a line, with its qualified name (Box.area). */
export function functionAt(symbols: CodeSymbol[], line: number, prefix = ''): string | null {
  for (const s of symbols) {
    if (s.line > line || s.endLine < line) continue;
    const name = prefix ? `${prefix}.${s.name}` : s.name;
    const inner = s.children ? functionAt(s.children, line, name) : null;
    if (inner) return inner;
    if (CALLABLE.has(s.kind)) return name;
  }
  return null;
}

/**
 * Lays out a call flow to read from start to end: columns by call depth from the entry (left to
 * right), and within a column by when each function was first called (top to bottom), placed
 * near the functions that call it. No layout library: call flows are nearly trees, and a fixed
 * rule keeps the picture the same every time the same recording is opened.
 */

export const NODE_W = 184;
export const NODE_H = 46;
export const GAP_X = 72;
export const GAP_Y = 16;
export const MAX_NODES = 150;

export interface LayoutNode {
  fn: number;
  col: number;
  x: number;
  y: number;
}

export interface LayoutEdge {
  from: number;
  to: number;
  count: number;
  /** The caller comes from the code graph (Node: too quick for the timeline). */
  inferred?: boolean;
  /** forward: to a later column; back: to the same or an earlier one (a cycle). */
  kind: 'forward' | 'back';
  path: string;
  /** Where the count label goes. */
  labelX: number;
  labelY: number;
}

export interface Layout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  /** Calls of a function to itself (recursion), shown as a badge. */
  selfCalls: Map<number, number>;
  width: number;
  height: number;
  /** Functions with calls that are not drawn: past MAX_NODES, or never placed in a call. */
  hidden: number;
}

/** When each function was first called (ms), from the timeline. */
export function firstCalls(spans: FlowSpan[]): Map<number, number> {
  const first = new Map<number, number>();
  for (const s of spans) {
    const t = first.get(s.fn);
    if (t === undefined || s.start < t) first.set(s.fn, s.start);
  }
  return first;
}

export function layoutFlow(
  functions: FlowFunction[],
  edges: FlowEdge[],
  opts: { first?: Map<number, number>; maxNodes?: number; hideRuntime?: boolean } = {},
): Layout {
  const first = opts.first ?? new Map<number, number>();
  const max = opts.maxNodes ?? MAX_NODES;
  const order = (fn: number) => first.get(fn) ?? Number.MAX_SAFE_INTEGER;
  if (opts.hideRuntime) {
    const runtime = (fn: number) => functions[fn]?.kind === 'runtime';
    edges = edges.filter((e) => !runtime(e.to) && !(e.from >= 0 && runtime(e.from)));
    functions = functions.map((f) => (f.kind === 'runtime' ? { ...f, calls: 0 } : f));
  }

  // Functions in a call; the busiest when there are too many.
  const inEdges = new Set<number>();
  for (const e of edges) {
    if (e.from >= 0) inEdges.add(e.from);
    inEdges.add(e.to);
  }
  const roots = new Set(edges.filter((e) => e.from < 0).map((e) => e.to));
  let shown = [...inEdges].filter((fn) => functions[fn]);
  if (shown.length > max) {
    shown.sort(
      (a, b) =>
        Number(roots.has(b)) - Number(roots.has(a)) ||
        functions[b]!.totalMs - functions[a]!.totalMs ||
        functions[b]!.calls - functions[a]!.calls ||
        a - b,
    );
    shown = shown.slice(0, max);
  }
  const keep = new Set(shown);
  const withCalls = functions.filter((f) => f.calls > 0 || inEdges.has(f.id)).length;

  const out = new Map<number, FlowEdge[]>();
  const into = new Map<number, number[]>();
  const selfCalls = new Map<number, number>();
  for (const e of edges) {
    if (e.from < 0 || !keep.has(e.from) || !keep.has(e.to)) continue;
    if (e.from === e.to) {
      selfCalls.set(e.from, (selfCalls.get(e.from) ?? 0) + e.count);
      continue;
    }
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from)!.push(e);
    if (!into.has(e.to)) into.set(e.to, []);
    into.get(e.to)!.push(e.from);
  }

  // Columns: shortest call depth from an entry. Functions no entry reaches start their own.
  const col = new Map<number, number>();
  const bfs = (starts: number[]) => {
    const queue = [...starts];
    for (const s of starts) col.set(s, 0);
    while (queue.length) {
      const fn = queue.shift()!;
      const next = [...(out.get(fn) ?? [])].sort((a, b) => order(a.to) - order(b.to));
      for (const e of next) {
        if (col.has(e.to)) continue;
        col.set(e.to, col.get(fn)! + 1);
        queue.push(e.to);
      }
    }
  };
  const byOrder = (a: number, b: number) => order(a) - order(b) || a - b;
  bfs(shown.filter((fn) => roots.has(fn)).sort(byOrder));
  for (const fn of [...shown].sort(byOrder)) {
    if (!col.has(fn) && !(into.get(fn) ?? []).length) bfs([fn]);
  }
  for (const fn of [...shown].sort(byOrder)) if (!col.has(fn)) bfs([fn]); // cycles only

  // Rows: each column in first-call order, moved down to sit beside its callers.
  const columns: number[][] = [];
  for (const fn of shown) {
    const c = col.get(fn)!;
    (columns[c] ??= []).push(fn);
  }
  const y = new Map<number, number>();
  for (let c = 0; c < columns.length; c++) {
    const list = columns[c] ?? [];
    const target = (fn: number) => {
      const ys = (into.get(fn) ?? [])
        .filter((p) => (col.get(p) ?? Infinity) < c && y.has(p))
        .map((p) => y.get(p)!);
      return ys.length ? Math.min(...ys) : 0;
    };
    list.sort((a, b) => target(a) - target(b) || byOrder(a, b));
    let next = 0;
    for (const fn of list) {
      const at = Math.max(target(fn), next);
      y.set(fn, at);
      next = at + NODE_H + GAP_Y;
    }
  }

  const nodes: LayoutNode[] = shown.map((fn) => ({
    fn,
    col: col.get(fn)!,
    x: col.get(fn)! * (NODE_W + GAP_X),
    y: y.get(fn)!,
  }));
  const at = new Map(nodes.map((n) => [n.fn, n]));
  const height = Math.max(NODE_H, ...nodes.map((n) => n.y + NODE_H));
  const width = Math.max(NODE_W, ...nodes.map((n) => n.x + NODE_W));

  const laid: LayoutEdge[] = [];
  for (const list of out.values()) {
    for (const e of list) {
      const a = at.get(e.from)!;
      const b = at.get(e.to)!;
      if (b.col > a.col) {
        const x1 = a.x + NODE_W;
        const y1 = a.y + NODE_H / 2;
        const x2 = b.x;
        const y2 = b.y + NODE_H / 2;
        const dx = (x2 - x1) / 2;
        laid.push({
          ...e,
          kind: 'forward',
          path: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`,
          labelX: (x1 + x2) / 2,
          labelY: (y1 + y2) / 2,
        });
      } else {
        // Back to an earlier column: a loop under both boxes.
        const x1 = a.x + NODE_W / 2;
        const y1 = a.y + NODE_H;
        const x2 = b.x + NODE_W / 2 + 12;
        const y2 = b.y + NODE_H;
        const dip = Math.max(y1, y2) + 36;
        laid.push({
          ...e,
          kind: 'back',
          path: `M${x1},${y1} C${x1},${dip} ${x2},${dip} ${x2},${y2}`,
          labelX: (x1 + x2) / 2,
          labelY: dip - 8,
        });
      }
    }
  }
  return {
    nodes,
    edges: laid,
    selfCalls,
    width,
    height: height + (laid.some((e) => e.kind === 'back') ? 40 : 0),
    hidden: Math.max(0, withCalls - nodes.length),
  };
}

/**
 * A colour per file (styles.css --series-1…8, checked for colour blindness in light and dark), in
 * the order files were first called: the same file keeps its colour when the view is filtered.
 * Up to eight files; the rest, libraries and the runtime share the neutral --series-none.
 */
export function fileSlots(functions: FlowFunction[], first: Map<number, number>) {
  const files: string[] = [];
  const seen = new Set<string>();
  const byFirst = functions
    .filter((f) => f.kind === 'workspace' && f.path)
    .sort((a, b) => (first.get(a.id) ?? Infinity) - (first.get(b.id) ?? Infinity) || a.id - b.id);
  for (const f of byFirst) {
    if (!seen.has(f.path)) {
      seen.add(f.path);
      files.push(f.path);
    }
  }
  const slot = new Map<string, number>(files.slice(0, 8).map((p, i) => [p, i]));
  return {
    files,
    /** Slot 0–7, or -1 for neutral. */
    slotOf: (f: FlowFunction) => (f.kind === 'workspace' ? (slot.get(f.path) ?? -1) : -1),
    other: files.length > 8,
  };
}
