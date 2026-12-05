import { useMemo, useState } from 'react';
import type { FlowEdge, FlowFunction, FlowTreeNode } from '@mindxyz/shared';
import { baseName } from '../store';
import { fnLabel, slotVar } from './Graph';
import { formatMs } from './Timeline';

const MAX_ROWS = 3000;

interface Item {
  key: string;
  fn: number;
  depth: number;
  calls: number | null;
  totalMs: number | null;
  selfMs: number | null;
  open: boolean | null;
}

/**
 * The call tree as an indented list: every call path with its counts and times (for a
 * recording), or every possible call (for a possible flow). The accessible view of the graph.
 */
export function Tree({
  functions,
  tree,
  edges,
  slotOf,
  selected,
  onSelect,
}: {
  functions: FlowFunction[];
  /** A recording's call tree; null for a possible flow (built from its edges). */
  tree: FlowTreeNode[] | null;
  edges: FlowEdge[];
  slotOf: (f: FlowFunction) => number;
  selected: number | null;
  onSelect: (fn: number) => void;
}) {
  // A possible flow has no tree: walk its edges from the entry, each function once.
  const nodes = useMemo<FlowTreeNode[]>(() => {
    if (tree) return tree;
    const out: FlowTreeNode[] = [];
    const seen = new Set<number>();
    const walk = (fn: number, parent: number | null) => {
      const id = out.length;
      out.push({ id, fn, parent, calls: 0, totalMs: 0, selfMs: 0 });
      if (seen.has(fn)) return;
      seen.add(fn);
      for (const e of edges) if (e.from === fn && e.to !== fn) walk(e.to, id);
    };
    for (const e of edges) if (e.from < 0) walk(e.to, null);
    return out;
  }, [tree, edges]);

  const children = useMemo(() => {
    const map = new Map<number | null, FlowTreeNode[]>();
    for (const n of nodes) {
      if (!map.has(n.parent)) map.set(n.parent, []);
      map.get(n.parent)!.push(n);
    }
    return map;
  }, [nodes]);

  // Open the first two levels to start with.
  const [open, setOpen] = useState<Set<number>>(() => {
    const roots = new Set(nodes.filter((n) => n.parent === null).map((n) => n.id));
    return new Set([
      ...roots,
      ...nodes.filter((n) => n.parent !== null && roots.has(n.parent)).map((n) => n.id),
    ]);
  });

  const rows: Item[] = [];
  const add = (n: FlowTreeNode, depth: number) => {
    if (rows.length >= MAX_ROWS) return;
    const kids = children.get(n.id) ?? [];
    const isOpen = open.has(n.id);
    rows.push({
      key: String(n.id),
      fn: n.fn,
      depth,
      calls: tree ? n.calls : null,
      totalMs: tree ? n.totalMs : null,
      selfMs: tree ? n.selfMs : null,
      open: kids.length ? isOpen : null,
    });
    if (isOpen) for (const k of kids) add(k, depth + 1);
  };
  for (const n of children.get(null) ?? []) add(n, 0);

  const toggle = (id: number) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="flow-tree" role="tree" aria-label="Call tree">
      <div className="flow-tree-head" aria-hidden>
        <span>Function</span>
        {tree && (
          <>
            <span>Calls</span>
            <span>Total</span>
            <span>Self</span>
          </>
        )}
      </div>
      {rows.map((r) => {
        const f = functions[r.fn]!;
        return (
          <div
            key={r.key}
            role="treeitem"
            aria-expanded={r.open ?? undefined}
            aria-selected={selected === r.fn}
            className={`flow-tree-row${selected === r.fn ? ' selected' : ''}`}
            tabIndex={0}
            onClick={() => onSelect(r.fn)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onSelect(r.fn);
              if (
                (e.key === 'ArrowRight' && r.open === false) ||
                (e.key === 'ArrowLeft' && r.open)
              ) {
                toggle(Number(r.key));
              }
            }}
          >
            <span className="flow-tree-name" style={{ paddingLeft: r.depth * 14 }}>
              <button
                className="flow-tree-toggle"
                aria-hidden
                tabIndex={-1}
                style={{ visibility: r.open === null ? 'hidden' : 'visible' }}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(Number(r.key));
                }}
              >
                {r.open ? '▾' : '▸'}
              </button>
              <span className="flow-swatch" style={{ background: slotVar(slotOf(f)) }} />
              <span className="flow-tree-fn">{fnLabel(f)}</span>
              <span className="muted-text small">
                {f.kind === 'workspace' ? `${baseName(f.path)}:${f.line}` : f.kind}
              </span>
            </span>
            {r.calls !== null && (
              <>
                <span className="num">{r.calls.toLocaleString()}</span>
                <span className="num">{formatMs(r.totalMs!)}</span>
                <span className="num">{formatMs(r.selfMs!)}</span>
              </>
            )}
          </div>
        );
      })}
      {rows.length >= MAX_ROWS && (
        <p className="muted-text small">Showing the first {MAX_ROWS.toLocaleString()} rows.</p>
      )}
    </div>
  );
}
