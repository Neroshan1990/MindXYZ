import { describe, expect, it } from 'vitest';
import type { CodeSymbol, FlowFunction } from '@mindxyz/shared';
import type { CallRow } from '../src/code/store';
import { convert, packageOf, parseRaw, type NodeRaw, type PythonRaw } from '../src/flow/convert';
import { inferEdges } from '../src/flow/infer';
import { symbolFor } from '../src/flow/symbols';

describe("Node's loader frames and quick functions", () => {
  it('starts stacks at the program, and counts the tracer as the runtime', () => {
    const c = convert(
      [
        {
          runtime: 'node',
          pid: 1,
          main: '/ws/app.js',
          startEpochMs: 0,
          durationMs: 3,
          ended: 'exit',
          frames: [
            ['(root)', '', 1, 0],
            ['runMain', 'node:internal/modules/run_main', 10, 0],
            ['', '/ws/app.js', 1, 0],
            ['main', '/ws/app.js', 3, 0],
            ['start', '/opt/mx/trace/node-preload.mjs', 18, 0],
          ],
          nodeFrame: [0, 1, 2, 3, 4],
          nodeParent: [-1, 0, 1, 2, 0],
          samples: [3, 1000, 4, 1000],
          counts: [],
        },
      ],
      { root: '/ws', startedAt: 0, traceDir: '/opt/mx/trace' },
    );
    expect(c.functions.map((f) => f.name)).toEqual(['Node.js', '(top level)', 'main']);
    const roots = c.tree.filter((n) => n.parent === null).map((n) => c.functions[n.fn]!.name);
    expect(roots).toEqual(['(top level)', 'Node.js']);
  });

  const f = (id: number, name: string, calls: number, path = 'app.js') =>
    ({
      id,
      name,
      path,
      line: id + 1,
      symbol: name.startsWith('(') ? null : name,
      kind: 'workspace',
      calls,
      totalMs: 0,
      selfMs: 0,
    }) satisfies FlowFunction;
  const row = (caller: string | null, callee: string, path = 'app.js'): CallRow => ({
    path,
    caller,
    callee,
    qualifier: null,
    line: 1,
    text: '',
  });

  it('gives a function the timeline missed its caller from the code graph', () => {
    const fns = [
      f(0, '(top level)', 1),
      f(1, 'main', 1),
      f(2, 'mid', 5),
      f(3, 'leaf', 10),
      f(4, 'unused', 0),
    ];
    const sampled = [
      { from: -1, to: 0, count: 1 },
      { from: 0, to: 1, count: 1 },
    ];
    const calls: Record<string, CallRow[]> = {
      main: [row(null, 'main')],
      mid: [row('main', 'mid')],
      leaf: [row('mid', 'leaf'), row('elsewhere', 'leaf'), row('mid', 'leaf', 'other.js')],
      unused: [row('main', 'unused')],
    };
    const added = inferEdges(fns, sampled, (n) => calls[n] ?? []);
    expect(added).toEqual([
      { from: 1, to: 2, count: 5, inferred: true },
      { from: 2, to: 3, count: 10, inferred: true },
    ]);
  });

  it('shares the count when several callers ran', () => {
    const fns = [f(0, 'a', 1), f(1, 'b', 1), f(2, 'leaf', 6)];
    const added = inferEdges(fns, [], () => [row('a', 'leaf'), row('b', 'leaf')]);
    expect(added).toEqual([
      { from: 0, to: 2, count: 0, inferred: true },
      { from: 1, to: 2, count: 0, inferred: true },
    ]);
  });
});

const ROOT = '/ws';

const nodeRaw = (over: Partial<NodeRaw> = {}): NodeRaw => ({
  runtime: 'node',
  pid: 10,
  main: '/ws/app/main.js',
  startEpochMs: 1000,
  durationMs: 10,
  ended: 'exit',
  frames: [
    ['(root)', '', 1, 0], // 0
    ['main', '/ws/app/main.js', 3, 0], // 1
    ['register', '/ws/node_modules/.pnpm/fastify@5/node_modules/fastify/lib/a.js', 9, 2], // 2
    ['hook', '/ws/node_modules/.pnpm/fastify@5/node_modules/fastify/lib/b.js', 4, 2], // 3
    ['area', '/ws/app/shapes.js', 7, 2], // 4
    ['(idle)', '', 1, 0], // 5
    ['readFile', 'node:fs', 100, 0], // 6
  ],
  // root → main → register → hook → area; root → idle; main → readFile
  nodeFrame: [0, 1, 2, 3, 4, 5, 6],
  nodeParent: [-1, 0, 1, 2, 3, 0, 1],
  // [node, µs]
  samples: [1, 1000, 4, 2000, 4, 1000, 5, 5000, 6, 500, 1, 500],
  counts: [1, 1, 4, 7],
  ...over,
});

const byName = (fns: FlowFunction[], name: string) => fns.find((f) => f.name === name)!;

describe('converting Node recordings', () => {
  it('builds the timeline, call tree and edges from samples, folding library frames', () => {
    const c = convert([nodeRaw()], { root: ROOT, startedAt: 1000 });
    const names = c.functions.map((f) => `${f.kind}:${f.name}`);
    expect(names).toEqual(
      expect.arrayContaining([
        'workspace:main',
        'library:fastify',
        'workspace:area',
        'runtime:Node.js',
      ]),
    );
    // The two fastify frames fold into one box.
    expect(c.functions.filter((f) => f.name === 'fastify')).toHaveLength(1);
    const main = byName(c.functions, 'main');
    const area = byName(c.functions, 'area');
    const fastify = byName(c.functions, 'fastify');
    expect(main).toMatchObject({ path: 'app/main.js', line: 3, calls: 1 });
    expect(area).toMatchObject({ path: 'app/shapes.js', calls: 7 }); // exact, from coverage
    // main ran 0–4 ms, then the process was idle 5 ms, then main again with readFile.
    const mainSpans = c.spans.filter((s) => s.fn === main.id);
    expect(mainSpans.map((s) => [s.start, s.end])).toEqual([
      [0, 4],
      [9, 10],
    ]);
    const areaSpan = c.spans.find((s) => s.fn === area.id)!;
    expect(areaSpan).toMatchObject({ start: 1, end: 4, depth: 2 });
    expect(c.edges).toEqual(
      expect.arrayContaining([
        { from: -1, to: main.id, count: 2 },
        { from: main.id, to: fastify.id, count: 1 },
        { from: fastify.id, to: area.id, count: 1 },
      ]),
    );
    expect(main.totalMs).toBe(5);
    expect(main.selfMs).toBe(1.5);
    expect(c.processes).toEqual([
      expect.objectContaining({ pid: 10, runtime: 'node', main: 'app/main.js', exact: false }),
    ]);
    expect(c.tracks).toEqual([{ proc: 0, label: 'node app/main.js' }]);
  });

  it('leaves out processes that ran no workspace code (the package manager itself)', () => {
    const pnpm = nodeRaw({
      pid: 9,
      main: '/usr/lib/node_modules/pnpm/bin/pnpm.cjs',
      startEpochMs: 990,
      frames: [
        ['(root)', '', 1, 0],
        ['run', '/usr/lib/node_modules/pnpm/dist/pnpm.cjs', 1, 0],
      ],
      nodeFrame: [0, 1],
      nodeParent: [-1, 0],
      samples: [1, 5000],
      counts: [],
    });
    const c = convert([pnpm, nodeRaw()], { root: ROOT, startedAt: 980 });
    expect(c.processes.map((p) => p.pid)).toEqual([10]);
    expect(c.functions.some((f) => f.name === '(outside the workspace)')).toBe(false);
    expect(c.spans.every((s) => s.track === 0)).toBe(true);
    expect(c.processes[0]!.startMs).toBe(20);
  });

  it('names top-level code and anonymous functions', () => {
    const c = convert(
      [
        nodeRaw({
          frames: [
            ['(root)', '', 1, 0],
            ['', '/ws/a.js', 1, 0],
            ['', '/ws/a.js', 5, 12],
          ],
          nodeFrame: [0, 1, 2],
          nodeParent: [-1, 0, 1],
          samples: [2, 1000],
          counts: [],
        }),
      ],
      { root: ROOT, startedAt: 1000 },
    );
    expect(c.functions.map((f) => f.name)).toEqual(['(top level)', '(anonymous)']);
  });
});

const pyRaw = (over: Partial<PythonRaw> = {}): PythonRaw => ({
  runtime: 'python',
  pid: 20,
  main: '/ws/app.py',
  startEpochMs: 2000,
  durationMs: 50,
  ended: 'exit',
  truncated: false,
  frames: [
    ['<module>', '/ws/app.py', 1],
    ['main', '/ws/app.py', 10],
    ['fact', '/ws/app.py', 4],
    ['worker', '/ws/app.py', 20],
  ],
  // prettier-ignore
  events: [
    0, 0, 0, 0,
    0, 1, 0, 1000,
    0, 2, 0, 2000, // fact(2)
    0, 2, 0, 3000, //   fact(1): recursion
    1, 2, 0, 4000,
    1, 2, 0, 5000,
    0, 3, 1, 5500, // another thread
    1, 3, 1, 8000,
    1, 1, 0, 9000,
    1, 0, 0, 10000,
  ],
  counts: [0, 1, 1, 1, 2, 2, 3, 1],
  ...over,
});

describe('converting Python recordings', () => {
  it('gives exact calls, recursion counted once in the totals, and a track per thread', () => {
    const c = convert([pyRaw()], { root: ROOT, startedAt: 2000 });
    const fact = byName(c.functions, 'fact');
    expect(fact).toMatchObject({ calls: 2, totalMs: 3, line: 4, path: 'app.py' });
    expect(byName(c.functions, '(top level)').totalMs).toBe(10);
    expect(c.edges).toEqual(
      expect.arrayContaining([
        { from: byName(c.functions, 'main').id, to: fact.id, count: 1 },
        { from: fact.id, to: fact.id, count: 1 },
        { from: -1, to: byName(c.functions, 'worker').id, count: 1 },
      ]),
    );
    expect(c.tracks.map((t) => t.label)).toEqual(['python app.py', 'python app.py · thread 2']);
    const inner = c.spans.filter((s) => s.fn === fact.id).find((s) => s.depth === 3)!;
    expect(inner).toMatchObject({ start: 3, end: 4 });
    expect(c.processes[0]).toMatchObject({ exact: true, truncated: false });
    expect(c.calls).toBe(5);
  });

  it('closes calls still open at the end and takes counts from the counter after the cap', () => {
    const c = convert(
      [
        pyRaw({
          truncated: true,
          events: [0, 1, 0, 0, 0, 2, 0, 1000],
          counts: [1, 1, 2, 500],
        }),
      ],
      { root: ROOT, startedAt: 2000 },
    );
    expect(byName(c.functions, 'fact').calls).toBe(500);
    const spans = c.spans.map((s) => [s.depth, s.start, s.end]);
    expect(spans).toEqual([
      [0, 0, 50],
      [1, 1, 50],
    ]);
    expect(c.processes[0]!.truncated).toBe(true);
  });
});

describe('the timeline cap', () => {
  it('keeps the longest calls, callers with their callees', () => {
    const c = convert([pyRaw()], { root: ROOT, startedAt: 2000, maxSpans: 3 });
    expect(c.spansTruncated).toBe(true);
    expect(c.spans).toHaveLength(3);
    const names = c.spans.map((s) => c.functions[s.fn]!.name);
    expect(names).toEqual(['(top level)', 'main', 'fact']);
    // The call tree still has everything.
    expect(c.tree.length).toBe(5);
  });
});

describe('checking tracer files', () => {
  it('accepts what the tracers write and refuses anything else', () => {
    expect(parseRaw({ v: 1, ...nodeRaw() })).not.toBeNull();
    expect(parseRaw({ v: 1, ...pyRaw() })).not.toBeNull();
    expect(parseRaw({ ...nodeRaw() })).toBeNull(); // no version
    expect(parseRaw({ v: 1, ...nodeRaw({ samples: [1] }) })).toBeNull();
    expect(parseRaw({ v: 1, ...nodeRaw({ samples: ['1', 2] as never }) })).toBeNull();
    expect(parseRaw({ v: 1, ...pyRaw({ events: [0, 1, 0] }) })).toBeNull();
    expect(parseRaw({ v: 1, ...pyRaw({ frames: [['a', 1, 2]] as never }) })).toBeNull();
    expect(parseRaw({ v: 1, ...nodeRaw(), runtime: 'ruby' })).toBeNull();
    expect(parseRaw([1, 2])).toBeNull();
  });

  it('ignores out-of-range indexes instead of failing', () => {
    const c = convert(
      [
        nodeRaw({ samples: [99, 1000, 1, 1000], counts: [42, 3, 1, 1] }),
        pyRaw({ events: [0, 77, 0, 5, 0, 1, 0, 6] }),
      ],
      { root: ROOT, startedAt: 1000 },
    );
    // Node's main (app/main.js) and Python's (app.py), one call each.
    expect(c.functions.filter((f) => f.name === 'main').map((f) => f.calls)).toEqual([1, 1]);
  });
});

describe('library names and symbols', () => {
  it('reads the package from node_modules paths', () => {
    expect(packageOf('/a/node_modules/fastify/lib/x.js')).toBe('fastify');
    expect(packageOf('/a/node_modules/@scope/pkg/x.js')).toBe('@scope/pkg');
    expect(packageOf('/a/node_modules/.pnpm/x@1/node_modules/avvio/a.js')).toBe('avvio');
  });

  const symbols: CodeSymbol[] = [
    {
      name: 'Box',
      kind: 'class',
      line: 1,
      endLine: 10,
      detail: 'class Box',
      children: [{ name: 'area', kind: 'method', line: 4, endLine: 6, detail: 'area()' }],
    },
    { name: 'helper', kind: 'function', line: 12, endLine: 20, detail: 'function helper()' },
  ];
  const fn = (name: string, line: number) =>
    ({ name, line, path: 'a.ts', kind: 'workspace' }) as FlowFunction;

  it('finds the definition by name near the line, else the one around it', () => {
    expect(symbolFor(fn('area', 4), symbols)).toBe('Box.area');
    expect(symbolFor(fn('Box.area', 5), symbols)).toBe('Box.area'); // Python qualnames
    expect(symbolFor(fn('(anonymous)', 15), symbols)).toBeNull();
    expect(symbolFor(fn('inner', 15), symbols)).toBe('helper');
    expect(symbolFor(fn('gone', 30), symbols)).toBeNull();
  });
});
