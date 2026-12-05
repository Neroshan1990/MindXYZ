import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { FlowEdge, FlowFunction } from '@mindxyz/shared';
import { baseName } from '../store';
import { NODE_H, NODE_W, layoutFlow } from './layout';

export const fnLabel = (f: FlowFunction) => f.symbol ?? f.name;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const slotVar = (slot: number) =>
  slot >= 0 ? `var(--series-${slot + 1})` : 'var(--series-none)';

interface View {
  x: number;
  y: number;
  k: number;
}

/**
 * The call graph: functions as boxes, calls as arrows, read left to right from the entry. Drag to
 * pan, wheel or pinch to zoom; boxes take focus and Enter selects.
 */
export function Graph({
  functions,
  edges,
  first,
  slotOf,
  possible,
  selected,
  onSelect,
}: {
  functions: FlowFunction[];
  edges: FlowEdge[];
  first: Map<number, number>;
  slotOf: (f: FlowFunction) => number;
  /** Calls the code could make (dashed), not calls that were made. */
  possible: boolean;
  selected: number | null;
  onSelect: (fn: number | null) => void;
}) {
  // The runtime (Node.js itself) is in the tree and the timeline, not in this picture of calls.
  const layout = useMemo(
    () => layoutFlow(functions, edges, { first, hideRuntime: true }),
    [functions, edges, first],
  );
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [view, setView] = useState<View>({ x: 16, y: 16, k: 1 });
  /** Panned or zoomed by hand: resizing the box no longer refits. */
  const touched = useRef(false);
  const maxCount = Math.max(1, ...layout.edges.map((e) => e.count));

  const fit = useCallback(() => {
    const el = box.current;
    if (!el) return;
    touched.current = false;
    const pad = 24;
    const w = el.clientWidth - pad * 2;
    const h = el.clientHeight - pad * 2;
    // Never smaller than readable: a wide flow is panned instead.
    const k = Math.min(1, Math.max(0.55, Math.min(w / layout.width, h / layout.height)));
    setView({
      k,
      x: pad + Math.max(0, (w - layout.width * k) / 2),
      y: pad + Math.max(0, (h - layout.height * k) / 2),
    });
  }, [layout]);
  useEffect(fit, [fit]);
  // Refit when the box changes size (the details panel opens), unless moved by hand.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (!touched.current) fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  const zoomAt = useCallback(
    (px: number, py: number, factor: number) =>
      setView((v) => {
        touched.current = true;
        const k = Math.min(2.5, Math.max(0.2, v.k * factor));
        const f = k / v.k;
        return { k, x: px - (px - v.x) * f, y: py - (py - v.y) * f };
      }),
    [],
  );

  // Wheel zoom around the pointer (a non-passive listener, so the page does not scroll).
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);
  const zoomCenter = (factor: number) => {
    const el = box.current;
    if (el) zoomAt(el.clientWidth / 2, el.clientHeight / 2, factor);
  };

  // Drag to pan; two pointers pinch.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(false);
  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    if ((e.target as Element).closest('.flow-node')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved.current = false;
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const ps = pointers.current;
    const prev = ps.get(e.pointerId);
    if (!prev) return;
    const next = { x: e.clientX, y: e.clientY };
    if (ps.size === 2) {
      const [a, b] = [...ps.entries()].map(([id, p]) => (id === e.pointerId ? next : p));
      const [pa, pb] = [...ps.values()];
      const d0 = Math.hypot(pa!.x - pb!.x, pa!.y - pb!.y);
      const d1 = Math.hypot(a!.x - b!.x, a!.y - b!.y);
      const r = svg.current!.getBoundingClientRect();
      if (d0 > 0) zoomAt((a!.x + b!.x) / 2 - r.left, (a!.y + b!.y) / 2 - r.top, d1 / d0);
    } else {
      touched.current = true;
      setView((v) => ({ ...v, x: v.x + next.x - prev.x, y: v.y + next.y - prev.y }));
    }
    if (Math.abs(next.x - prev.x) + Math.abs(next.y - prev.y) > 2) moved.current = true;
    ps.set(e.pointerId, next);
  };
  const onUp = (e: PointerEvent<SVGSVGElement>) => {
    pointers.current.delete(e.pointerId);
    if (!moved.current && pointers.current.size === 0) onSelect(null);
  };

  const touches = (e: { from: number; to: number }) =>
    selected !== null && (e.from === selected || e.to === selected);
  const width = (count: number) =>
    possible ? 1.5 : 1.25 + (2.75 * Math.log(count + 1)) / Math.log(maxCount + 1);

  return (
    <div className="flow-graph" ref={box}>
      <svg
        ref={svg}
        role="group"
        aria-label={possible ? 'Possible calls' : 'Calls made'}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        data-selected={selected !== null}
      >
        <defs>
          <marker
            id="flow-arrow"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="9"
            markerHeight="9"
            markerUnits="userSpaceOnUse"
            orient="auto"
          >
            <path d="M0,0 L8,4 L0,8 z" className="flow-arrowhead" />
          </marker>
          <marker
            id="flow-arrow-hot"
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="9"
            markerHeight="9"
            markerUnits="userSpaceOnUse"
            orient="auto"
          >
            <path d="M0,0 L8,4 L0,8 z" className="flow-arrowhead hot" />
          </marker>
        </defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {layout.edges.map((e) => {
            const hot = touches(e);
            return (
              <g
                key={`${e.from}:${e.to}`}
                className={`flow-edge${hot ? ' hot' : ''}${possible ? ' possible' : ''}${e.inferred ? ' inferred' : ''}`}
              >
                {e.inferred && (
                  <title>Too quick for the timeline: its caller is from the code</title>
                )}
                <path
                  d={e.path}
                  strokeWidth={width(e.count)}
                  markerEnd={`url(#${hot ? 'flow-arrow-hot' : 'flow-arrow'})`}
                />
                {!possible && e.count > 1 && (
                  <text x={e.labelX} y={e.labelY - 4} textAnchor="middle" className="flow-count">
                    ×{e.count.toLocaleString()}
                  </text>
                )}
              </g>
            );
          })}
          {layout.nodes.map((n) => {
            const f = functions[n.fn]!;
            const slot = slotOf(f);
            const self = layout.selfCalls.get(n.fn);
            const where =
              f.kind === 'workspace'
                ? `${baseName(f.path)}:${f.line}`
                : f.kind === 'library'
                  ? 'library'
                  : 'runtime';
            const calls = possible ? '' : ` · ×${f.calls.toLocaleString()}`;
            const label = `${fnLabel(f)}, ${f.kind === 'workspace' ? `${f.path} line ${f.line}` : where}${possible ? '' : `, ${f.calls} calls`}`;
            return (
              <g
                key={n.fn}
                className={`flow-node${selected === n.fn ? ' selected' : ''}${f.kind !== 'workspace' ? ' outside' : ''}`}
                transform={`translate(${n.x},${n.y})`}
                tabIndex={0}
                role="button"
                aria-pressed={selected === n.fn}
                aria-label={label}
                data-fn={fnLabel(f)}
                onClick={() => onSelect(n.fn)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(n.fn);
                  }
                }}
              >
                <title>{label}</title>
                <rect width={NODE_W} height={NODE_H} rx={6} className="flow-box" />
                <rect
                  width={5}
                  height={NODE_H - 8}
                  x={4}
                  y={4}
                  rx={2.5}
                  style={{ fill: slotVar(slot) }}
                />
                <text x={16} y={19} className="flow-name">
                  {clip(fnLabel(f), 22)}
                </text>
                <text x={16} y={36} className="flow-where">
                  {clip(`${where}${calls}`, 28)}
                </text>
                {self !== undefined && (
                  <text x={NODE_W - 8} y={19} textAnchor="end" className="flow-self">
                    ↻{possible ? '' : ` ×${self.toLocaleString()}`}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>
      <div className="flow-zoom icon-buttons">
        <button aria-label="Zoom in" title="Zoom in" onClick={() => zoomCenter(1.25)}>
          +
        </button>
        <button aria-label="Zoom out" title="Zoom out" onClick={() => zoomCenter(0.8)}>
          −
        </button>
        <button aria-label="Fit to view" title="Fit to view" onClick={fit}>
          ⤢
        </button>
      </div>
      {layout.hidden > 0 && (
        <p className="flow-hidden muted-text small">
          {layout.hidden} more function{layout.hidden === 1 ? '' : 's'} ran but are not drawn: the
          tree lists every one.
        </p>
      )}
      {layout.nodes.length === 0 && (
        <p className="flow-hidden muted-text small">No calls between functions to draw.</p>
      )}
    </div>
  );
}
