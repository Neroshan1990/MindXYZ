import path from 'node:path';
import {
  FLOW_MAX_SPANS,
  type FlowEdge,
  type FlowFunction,
  type FlowFunctionKind,
  type FlowProcess,
  type FlowSpan,
  type FlowTrack,
  type FlowTreeNode,
} from '@mindxyz/shared';

/**
 * Turns what the tracers write (trace/node-preload.mjs, trace/python/sitecustomize.py) into the
 * flow data the view draws. The files come from the traced program's own process, so nothing in
 * them is trusted: every field is checked and every index bounds-checked; a file that does not
 * fit is skipped.
 */

export interface NodeRaw {
  runtime: 'node';
  pid: number;
  main: string;
  startEpochMs: number;
  durationMs: number;
  ended: string;
  /** [name, file, line (1-based), column] */
  frames: [string, string, number, number][];
  nodeFrame: number[];
  nodeParent: number[];
  /** [node, microseconds, ...] */
  samples: number[];
  /** [frame, count, ...] */
  counts: number[];
}

export interface PythonRaw {
  runtime: 'python';
  pid: number;
  main: string;
  startEpochMs: number;
  durationMs: number;
  ended: string;
  truncated: boolean;
  /** [qualified name, file, first line] */
  frames: [string, string, number][];
  /** [kind (0 call, 1 return), frame, thread, microseconds, ...] */
  events: number[];
  /** [frame, calls, ...] */
  counts: number[];
}

export type RawTrace = NodeRaw | PythonRaw;

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const str = (x: unknown): x is string => typeof x === 'string';
const ints = (x: unknown): x is number[] => Array.isArray(x) && x.every((n) => Number.isInteger(n));

/** A tracer file, checked; null when it is not one. */
export function parseRaw(x: unknown): RawTrace | null {
  if (!isObj(x) || x.v !== 1) return null;
  const base =
    num(x.pid) && str(x.main) && num(x.startEpochMs) && num(x.durationMs) && str(x.ended);
  if (!base || !Array.isArray(x.frames)) return null;
  if (x.runtime === 'node') {
    const frames = x.frames.every(
      (f) => Array.isArray(f) && f.length === 4 && str(f[0]) && str(f[1]) && num(f[2]) && num(f[3]),
    );
    if (!frames || !ints(x.nodeFrame) || !ints(x.nodeParent) || !ints(x.samples)) return null;
    if (!ints(x.counts) || x.samples.length % 2 || x.counts.length % 2) return null;
    return x as unknown as NodeRaw;
  }
  if (x.runtime === 'python') {
    const frames = x.frames.every(
      (f) => Array.isArray(f) && f.length === 3 && str(f[0]) && str(f[1]) && num(f[2]),
    );
    if (!frames || !ints(x.events) || !ints(x.counts) || typeof x.truncated !== 'boolean') {
      return null;
    }
    if (x.events.length % 4 || x.counts.length % 2) return null;
    return x as unknown as PythonRaw;
  }
  return null;
}

export interface Converted {
  functions: FlowFunction[];
  edges: FlowEdge[];
  tree: FlowTreeNode[];
  tracks: FlowTrack[];
  spans: FlowSpan[];
  spansTruncated: boolean;
  processes: FlowProcess[];
  calls: number;
}

const RUNTIME_NAME = 'Node.js';
const OUTSIDE = '(outside the workspace)';

/** The package a node_modules path belongs to: `fastify`, `@scope/name`. */
export function packageOf(file: string): string {
  const parts = file.split('/');
  const i = parts.lastIndexOf('node_modules');
  if (i < 0) return OUTSIDE;
  const first = parts[i + 1] ?? '';
  if (first.startsWith('.')) return parts[i + 2] ?? first; // pnpm's .pnpm/<name>@<version>/...
  return first.startsWith('@') ? `${first}/${parts[i + 2] ?? ''}` : first;
}

/** Sorts out every function the tracers saw and gives each one id. */
class Functions {
  readonly list: FlowFunction[] = [];
  private readonly ids = new Map<string, number>();

  id(kind: FlowFunctionKind, rel: string, line: number, name: string): number {
    const key = `${kind}\0${rel}\0${line}\0${name}`;
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.list.length;
      this.list.push({
        id,
        name,
        path: rel,
        line,
        symbol: null,
        kind,
        calls: 0,
        totalMs: 0,
        selfMs: 0,
      });
      this.ids.set(key, id);
    }
    return id;
  }
}

/** The call tree and the timeline, built from calls opening and closing. */
class Builder {
  readonly tree: FlowTreeNode[] = [];
  readonly spans: FlowSpan[] = [];
  private readonly children = new Map<string, number>();

  /** Open a call to `fn` under tree node `parent` (null at the top); returns its tree node. */
  open(parent: number | null, fn: number): number {
    const key = `${parent ?? ''}:${fn}`;
    let id = this.children.get(key);
    if (id === undefined) {
      id = this.tree.length;
      this.tree.push({ id, fn, parent, calls: 0, totalMs: 0, selfMs: 0 });
      this.children.set(key, id);
    }
    this.tree[id]!.calls++;
    return id;
  }

  close(node: number, fn: number, start: number, end: number, depth: number, track: number) {
    const ms = Math.max(0, end - start);
    this.tree[node]!.totalMs += ms;
    this.spans.push({ fn, start, end: Math.max(start, end), depth, track });
  }
}

interface Open {
  fn: number;
  node: number;
  start: number;
}

export function convert(
  raws: RawTrace[],
  opts: {
    root: string;
    startedAt: number;
    maxSpans?: number;
    /** The tracers' folder: their own frames count as the runtime. */
    traceDir?: string;
  },
): Converted {
  const fns = new Functions();
  const b = new Builder();
  const tracks: FlowTrack[] = [];
  const processes: FlowProcess[] = [];
  /** Exact call counts, where a tracer counted them. */
  const exact = new Map<number, number>();
  const root = opts.root.endsWith('/') ? opts.root : `${opts.root}/`;
  const rel = (file: string) => file.slice(root.length);
  const inside = (file: string) => file.startsWith(root) && !file.includes('/node_modules/');
  const mainOf = (m: string) => (m.startsWith(root) ? rel(m) : path.basename(m));

  // Earliest first, so tracks and process numbers follow the order processes started.
  const sorted = [...raws].sort((a, b2) => a.startEpochMs - b2.startEpochMs);
  for (const raw of sorted) {
    const offset = Math.max(0, raw.startEpochMs - opts.startedAt);
    const proc = processes.length;
    // A process that ran nothing of the workspace (pnpm itself, say) is left out.
    const kept =
      raw.runtime === 'node' ? nodeProcess(raw, proc, offset) : pythonProcess(raw, proc, offset);
    if (!kept) continue;
    processes.push({
      pid: raw.pid,
      runtime: raw.runtime,
      main: mainOf(raw.main),
      startMs: offset,
      durationMs: raw.durationMs,
      exact: raw.runtime === 'python',
      truncated: raw.runtime === 'python' && raw.truncated,
      ended: raw.ended,
    });
  }

  function nodeProcess(raw: NodeRaw, proc: number, offset: number): boolean {
    // Each profiler frame as [kind, path, line, name], or: undefined for the tree's root, null
    // for idle time.
    type Desc = [FlowFunctionKind, string, number, string];
    const desc = raw.frames.map(([name, file, line, col]): Desc | null | undefined => {
      if (name === '(root)' && file === '') return undefined;
      if (name === '(program)' || name === '(idle)') return null;
      if (
        name === '(garbage collector)' ||
        !file.startsWith('/') ||
        (opts.traceDir && file.startsWith(`${opts.traceDir}/`))
      ) {
        return ['runtime', '', 0, RUNTIME_NAME];
      }
      if (file.includes('/node_modules/')) return ['library', '', 0, packageOf(file)];
      if (!inside(file)) return ['library', '', 0, OUTSIDE];
      const label = name || (line === 1 && col === 0 ? '(top level)' : '(anonymous)');
      return ['workspace', rel(file), line, label];
    });
    const workspaceFrame = (fi: number | undefined) =>
      fi !== undefined && desc[fi]?.[0] === 'workspace';

    // Did any of the workspace's code run? Sampled, or counted by coverage.
    const counted = (): boolean => {
      for (let i = 0; i < raw.counts.length; i += 2) {
        if (workspaceFrame(raw.counts[i]) && raw.counts[i + 1]! > 0) return true;
      }
      return false;
    };
    const sampled = (): boolean => {
      const hit = new Map<number, boolean>();
      const has = (node: number): boolean => {
        const path: number[] = [];
        let n = node;
        let found = false;
        while (n >= 0 && n < raw.nodeFrame.length && path.length < 10_000) {
          const known = hit.get(n);
          if (known !== undefined) {
            found = known;
            break;
          }
          path.push(n);
          if (workspaceFrame(raw.nodeFrame[n])) {
            found = true;
            break;
          }
          n = raw.nodeParent[n] ?? -1;
        }
        for (const p of path) hit.set(p, found);
        return found;
      };
      for (let i = 0; i < raw.samples.length; i += 2) if (has(raw.samples[i]!)) return true;
      return false;
    };
    if (!counted() && !sampled()) return false;

    const frameFn = desc.map((d) => (d ? fns.id(...d) : d));
    const isWorkspace = (fn: number) => fns.list[fn]!.kind === 'workspace';

    // The stack of every profile node, root first; library and runtime frames that follow one
    // another fold into one. null: the process was idle.
    const stacks = new Map<number, number[] | null>();
    const stackOf = (node: number): number[] | null => {
      const known = stacks.get(node);
      if (known !== undefined) return known;
      const chain: number[] = [];
      for (
        let n = node, guard = 0;
        n >= 0 && guard < 10_000;
        n = raw.nodeParent[n] ?? -1, guard++
      ) {
        chain.push(n);
      }
      let stack: number[] | null = [];
      for (let i = chain.length - 1; i >= 0; i--) {
        const fi = raw.nodeFrame[chain[i]!];
        const fn = fi === undefined ? undefined : frameFn[fi];
        if (fn === undefined) continue;
        if (fn === null) {
          stack = null;
          break;
        }
        const top = stack[stack.length - 1];
        if (top === fn && !isWorkspace(fn)) continue;
        stack.push(fn);
      }
      // Node's own frames that load the program (module loader, the tracer) come before its
      // first line: start the stack at the program.
      const firstOwn = stack ? stack.findIndex(isWorkspace) : -1;
      if (stack && firstOwn > 0) stack = stack.slice(firstOwn);
      stacks.set(node, stack);
      return stack;
    };

    const open: Open[] = [];
    const track = tracks.length;
    tracks.push({ proc, label: `node ${mainOf(raw.main)}`.trim() });
    let t = offset;
    for (let i = 0; i < raw.samples.length; i += 2) {
      const node = raw.samples[i]!;
      const dt = Math.max(0, raw.samples[i + 1]!) / 1000;
      const stack = node >= 0 && node < raw.nodeFrame.length ? (stackOf(node) ?? []) : [];
      let same = 0;
      while (same < open.length && same < stack.length && open[same]!.fn === stack[same]) same++;
      while (open.length > same) {
        const o = open.pop()!;
        b.close(o.node, o.fn, o.start, t, open.length, track);
      }
      for (let d = same; d < stack.length; d++) {
        const fn = stack[d]!;
        const parent = d > 0 ? open[d - 1]!.node : null;
        open.push({ fn, node: b.open(parent, fn), start: t });
      }
      t += dt;
    }
    while (open.length) {
      const o = open.pop()!;
      b.close(o.node, o.fn, o.start, t, open.length, track);
    }

    for (let i = 0; i < raw.counts.length; i += 2) {
      const fn = frameFn[raw.counts[i]!];
      if (typeof fn !== 'number' || !isWorkspace(fn)) continue;
      exact.set(fn, (exact.get(fn) ?? 0) + Math.max(0, raw.counts[i + 1]!));
    }
    return true;
  }

  function pythonProcess(raw: PythonRaw, proc: number, offset: number): boolean {
    const known = raw.frames.map(([, file]) => inside(file));
    const used = (fi: number | undefined) => fi !== undefined && known[fi] === true;
    let ran = false;
    for (let i = 1; i < raw.events.length && !ran; i += 4) ran = used(raw.events[i]);
    for (let i = 0; i < raw.counts.length && !ran; i += 2) ran = used(raw.counts[i]);
    if (!ran) return false;
    const frameFn = raw.frames.map(([name, file, line]) =>
      inside(file)
        ? fns.id('workspace', rel(file), line, name === '<module>' ? '(top level)' : name)
        : -1,
    );
    const threadTrack = new Map<number, number>();
    const stacks = new Map<number, Open[]>();
    const trackOf = (thread: number) => {
      let tr = threadTrack.get(thread);
      if (tr === undefined) {
        tr = tracks.length;
        const who = thread === 0 ? '' : ` · thread ${thread + 1}`;
        tracks.push({ proc, label: `python ${mainOf(raw.main)}${who}` });
        threadTrack.set(thread, tr);
      }
      return tr;
    };
    let last = offset;
    for (let i = 0; i < raw.events.length; i += 4) {
      const kind = raw.events[i]!;
      const fn = frameFn[raw.events[i + 1]!];
      const thread = raw.events[i + 2]!;
      const t = offset + raw.events[i + 3]! / 1000;
      last = Math.max(last, t);
      if (fn === undefined || fn < 0) continue;
      const track = trackOf(thread);
      let stack = stacks.get(thread);
      if (!stack) stacks.set(thread, (stack = []));
      if (kind === 0) {
        const parent = stack.length ? stack[stack.length - 1]!.node : null;
        stack.push({ fn, node: b.open(parent, fn), start: t });
      } else {
        // Usually the top; a missed event leaves frames above it, which end here too.
        let at = stack.length - 1;
        while (at >= 0 && stack[at]!.fn !== fn) at--;
        if (at < 0) continue;
        while (stack.length > at) {
          const o = stack.pop()!;
          b.close(o.node, o.fn, o.start, t, stack.length, track);
        }
      }
    }
    const end = Math.max(last, offset + raw.durationMs);
    for (const [thread, stack] of stacks) {
      while (stack.length) {
        const o = stack.pop()!;
        b.close(o.node, o.fn, o.start, end, stack.length, trackOf(thread));
      }
    }
    for (let i = 0; i < raw.counts.length; i += 2) {
      const fn = frameFn[raw.counts[i]!];
      if (fn === undefined || fn < 0) continue;
      exact.set(fn, (exact.get(fn) ?? 0) + Math.max(0, raw.counts[i + 1]!));
    }
    if (threadTrack.size === 0) trackOf(0);
    return true;
  }

  // Self time, and each function's totals. Recursive calls count once: a call inside a call of
  // the same function is already inside the outer one's time.
  const kids = new Map<number, number[]>();
  for (const n of b.tree) {
    if (n.parent !== null) {
      let list = kids.get(n.parent);
      if (!list) kids.set(n.parent, (list = []));
      list.push(n.id);
    }
  }
  // Depth-first without recursion: a deeply recursive app gives a deep tree.
  const onPath = new Map<number, number>();
  const todo: [number, boolean][] = [];
  for (const n of b.tree) if (n.parent === null) todo.push([n.id, false]);
  while (todo.length) {
    const [id, leaving] = todo.pop()!;
    const n = b.tree[id]!;
    if (leaving) {
      onPath.set(n.fn, onPath.get(n.fn)! - 1);
      continue;
    }
    const children = kids.get(id) ?? [];
    n.selfMs = Math.max(0, n.totalMs - children.reduce((s, c) => s + b.tree[c]!.totalMs, 0));
    const f = fns.list[n.fn]!;
    if (!onPath.get(n.fn)) f.totalMs += n.totalMs;
    f.selfMs += n.selfMs;
    f.calls += n.calls;
    onPath.set(n.fn, (onPath.get(n.fn) ?? 0) + 1);
    todo.push([id, true]);
    for (let i = children.length - 1; i >= 0; i--) todo.push([children[i]!, false]);
  }
  for (const [fn, count] of exact) fns.list[fn]!.calls = count;

  const edgeCount = new Map<string, number>();
  for (const n of b.tree) {
    const from = n.parent === null ? -1 : b.tree[n.parent]!.fn;
    const key = `${from}:${n.fn}`;
    edgeCount.set(key, (edgeCount.get(key) ?? 0) + n.calls);
  }
  const edges: FlowEdge[] = [...edgeCount].map(([key, count]) => {
    const [from, to] = key.split(':').map(Number) as [number, number];
    return { from, to, count };
  });

  const round = (x: number) => Math.round(x * 1000) / 1000;
  for (const f of fns.list) {
    f.totalMs = round(f.totalMs);
    f.selfMs = round(f.selfMs);
  }
  for (const n of b.tree) {
    n.totalMs = round(n.totalMs);
    n.selfMs = round(n.selfMs);
  }

  const max = opts.maxSpans ?? FLOW_MAX_SPANS;
  let spans = b.spans;
  const spansTruncated = spans.length > max;
  if (spansTruncated) {
    // The longest calls: a call is never shorter than one it made, so callers stay with callees.
    spans = [...spans].sort((x, y) => y.end - y.start - (x.end - x.start)).slice(0, max);
  }
  spans = spans
    .map((s) => ({ ...s, start: round(s.start), end: round(s.end) }))
    .sort((x, y) => x.track - y.track || x.start - y.start || x.depth - y.depth);

  const calls = fns.list.reduce((s, f) => s + (f.kind === 'workspace' ? f.calls : 0), 0);
  return {
    functions: fns.list,
    edges,
    tree: b.tree,
    tracks,
    spans,
    spansTruncated,
    processes,
    calls,
  };
}
