import { describe, expect, it } from 'vitest';
import type { CodeSymbol, FlowEdge, FlowFunction } from '@mindxyz/shared';
import {
  GAP_X,
  NODE_H,
  NODE_W,
  fileSlots,
  firstCalls,
  functionAt,
  layoutFlow,
} from '../src/flow/layout';

const fn = (id: number, name: string, path = 'a.ts', kind: FlowFunction['kind'] = 'workspace') =>
  ({
    id,
    name,
    path,
    line: id + 1,
    symbol: null,
    kind,
    calls: 1,
    totalMs: 10 - id,
    selfMs: 0,
  }) satisfies FlowFunction;

const e = (from: number, to: number, count = 1): FlowEdge => ({ from, to, count });

// main → loadConfig → readFile; main → start → listen; start → route (×12); route → route
const functions = [
  fn(0, 'main'),
  fn(1, 'loadConfig', 'config.ts'),
  fn(2, 'readFile', '', 'runtime'),
  fn(3, 'start', 'server.ts'),
  fn(4, 'listen', 'server.ts'),
  fn(5, 'route', 'server.ts'),
];
const edges = [e(-1, 0), e(0, 1), e(1, 2), e(0, 3), e(3, 5, 12), e(3, 4), e(5, 5, 3)];
// First calls: listen ran before route.
const first = new Map([
  [0, 0],
  [1, 1],
  [2, 2],
  [3, 5],
  [4, 6],
  [5, 7],
]);

describe('the flow layout', () => {
  const l = layoutFlow(functions, edges, { first });
  const at = (id: number) => l.nodes.find((n) => n.fn === id)!;

  it('puts functions in columns by call depth, left to right', () => {
    expect([0, 1, 3, 2, 4, 5].map((id) => at(id).col)).toEqual([0, 1, 1, 2, 2, 2]);
    expect(at(1).x).toBe(NODE_W + GAP_X);
  });

  it('orders each column by first call, near its caller', () => {
    expect(at(1).y).toBeLessThan(at(3).y); // loadConfig before start
    expect(at(2).y).toBe(at(1).y); // readFile beside loadConfig
    expect(at(4).y).toBeGreaterThanOrEqual(at(3).y); // start's callees at or below it
    expect(at(4).y).toBeLessThan(at(5).y); // listen first
    // No two boxes in a column overlap.
    for (const a of l.nodes) {
      for (const b of l.nodes) {
        if (a !== b && a.col === b.col) expect(Math.abs(a.y - b.y)).toBeGreaterThanOrEqual(NODE_H);
      }
    }
  });

  it('shows recursion as a badge, and draws every other call as an arrow', () => {
    expect(l.selfCalls.get(5)).toBe(3);
    expect(l.edges.map((x) => `${x.from}>${x.to}`).sort()).toEqual(
      ['0>1', '0>3', '1>2', '3>4', '3>5'].sort(),
    );
    expect(l.edges.find((x) => x.to === 5)!.count).toBe(12);
    expect(l.edges.every((x) => x.kind === 'forward')).toBe(true);
  });

  it('draws a call back to an earlier column as a loop', () => {
    const back = layoutFlow(functions, [...edges, e(4, 0)], { first });
    expect(back.edges.find((x) => x.from === 4 && x.to === 0)!.kind).toBe('back');
    expect(back.height).toBeGreaterThan(l.height);
  });

  it('is the same every time, whatever order the calls come in', () => {
    const pos = (x: typeof l) => Object.fromEntries(x.nodes.map((n) => [n.fn, [n.col, n.x, n.y]]));
    expect(pos(layoutFlow(functions, [...edges].reverse(), { first }))).toEqual(pos(l));
  });

  it('keeps the busiest functions when there are too many, and counts the rest', () => {
    const small = layoutFlow(functions, edges, { first, maxNodes: 3 });
    expect(small.nodes.map((n) => n.fn).sort()).toEqual([0, 1, 2]); // entry, then most time
    expect(small.hidden).toBe(3);
  });

  it('can leave the runtime out of the picture', () => {
    const hidden = layoutFlow(functions, edges, { first, hideRuntime: true });
    expect(hidden.nodes.map((n) => n.fn)).not.toContain(2); // readFile, the runtime
    expect(hidden.edges.some((x) => x.to === 2)).toBe(false);
    expect(hidden.hidden).toBe(0);
  });

  it('places functions no entry reaches in their own first column', () => {
    const loose = layoutFlow(functions, [e(1, 2)], { first });
    expect(loose.nodes.map((n) => [n.fn, n.col])).toEqual(
      expect.arrayContaining([
        [1, 0],
        [2, 1],
      ]),
    );
  });
});

describe('colours and first calls', () => {
  it('gives files slots in first-call order, folding past eight', () => {
    const many = Array.from({ length: 10 }, (_, i) => fn(i, `f${i}`, `f${i}.ts`));
    const s = fileSlots([...many, fn(10, 'fastify', '', 'library')], new Map());
    expect(s.slotOf(many[0]!)).toBe(0);
    expect(s.slotOf(many[7]!)).toBe(7);
    expect(s.slotOf(many[8]!)).toBe(-1);
    expect(s.other).toBe(true);
    const lib = fn(10, 'fastify', '', 'library');
    expect(s.slotOf(lib)).toBe(-1);
    const later = fileSlots(functions, first);
    expect(later.files).toEqual(['a.ts', 'config.ts', 'server.ts']);
  });

  it('finds the earliest start of each function', () => {
    const f = firstCalls([
      { fn: 1, start: 5, end: 6, depth: 0, track: 0 },
      { fn: 1, start: 2, end: 3, depth: 0, track: 1 },
      { fn: 2, start: 9, end: 9, depth: 1, track: 0 },
    ]);
    expect([...f]).toEqual([
      [1, 2],
      [2, 9],
    ]);
  });
});

describe('the function at the cursor', () => {
  const symbols: CodeSymbol[] = [
    {
      name: 'Box',
      kind: 'class',
      line: 1,
      endLine: 10,
      detail: 'class Box',
      children: [{ name: 'area', kind: 'method', line: 3, endLine: 5, detail: 'area()' }],
    },
    { name: 'main', kind: 'function', line: 12, endLine: 20, detail: 'function main()' },
    { name: 'LIMIT', kind: 'constant', line: 22, endLine: 22, detail: 'const LIMIT' },
  ];
  it('gives the innermost function, qualified', () => {
    expect(functionAt(symbols, 4)).toBe('Box.area');
    expect(functionAt(symbols, 15)).toBe('main');
    expect(functionAt(symbols, 8)).toBeNull(); // in the class, not in a method
    expect(functionAt(symbols, 22)).toBeNull();
  });
});
