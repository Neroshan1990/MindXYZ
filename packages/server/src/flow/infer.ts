import type { FlowEdge, FlowFunction } from '@mindxyz/shared';
import type { CallRow } from '../code/store';

/**
 * Node's timeline is sampled, so a function that ran only briefly has an exact call count but no
 * caller. The code graph knows where it is called from: when the function that makes such a call
 * also ran, that is its caller. One such caller gets the whole count; several share it unknown
 * (count 0). Matched by name, like the code graph itself.
 */
export function inferEdges(
  functions: FlowFunction[],
  edges: FlowEdge[],
  callsTo: (name: string) => CallRow[],
): FlowEdge[] {
  const called = new Set(edges.filter((e) => e.from >= 0).map((e) => e.to));
  // The functions that ran, by where they are defined: path + qualified name, and top-level code.
  const ran = new Map<string, FlowFunction>();
  for (const f of functions) {
    if (f.kind !== 'workspace' || f.calls <= 0) continue;
    if (f.name === '(top level)') ran.set(`${f.path}#`, f);
    for (const n of [f.symbol, f.name]) if (n) ran.set(`${f.path}#${n}`, f);
  }
  const added: FlowEdge[] = [];
  for (const f of functions) {
    if (f.kind !== 'workspace' || f.calls <= 0 || called.has(f.id) || f.name.startsWith('(')) {
      continue;
    }
    const simple = (f.symbol ?? f.name).split('.').pop()!;
    const callers = new Set<number>();
    for (const c of callsTo(simple)) {
      if (c.callee !== simple) continue;
      const caller = ran.get(`${c.path}#${c.caller ?? ''}`);
      if (caller && caller.id !== f.id) callers.add(caller.id);
    }
    for (const from of callers) {
      added.push({ from, to: f.id, count: callers.size === 1 ? f.calls : 0, inferred: true });
    }
  }
  return added;
}
