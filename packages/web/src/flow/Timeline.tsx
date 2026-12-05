import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { FlowData, FlowFunction, FlowSpan } from '@mindxyz/shared';
import { onThemeChange } from '../settings';
import { fnLabel } from './Graph';

const AXIS = 22;
const HEAD = 18;
const ROW = 18;

/** 1, 2, 5 × 10^n: a tick step giving about `count` ticks over `span` ms. */
export function tickStep(span: number, count: number): number {
  const raw = span / Math.max(1, count);
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

export const formatMs = (ms: number) =>
  ms >= 1000
    ? `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)} s`
    : ms >= 1
      ? `${+ms.toFixed(1)} ms`
      : `${Math.round(ms * 1000)} µs`;

interface Row {
  track: number;
  depth: number;
  top: number;
  spans: FlowSpan[];
}

/**
 * The timeline: one band per process (and Python thread), calls stacked by depth, time left to
 * right. Wheel zooms around the pointer, drag pans, double-click shows it all.
 */
export function Timeline({
  data,
  slotOf,
  selected,
  onSelect,
}: {
  data: FlowData;
  slotOf: (f: FlowFunction) => number;
  selected: number | null;
  onSelect: (fn: number | null) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const end = useMemo(
    () => Math.max(1, data.run.durationMs ?? 0, ...data.spans.map((s) => s.end)),
    [data],
  );
  // From the program's first call: before it, the shell and the runtime were starting.
  const begin = useMemo(
    () => Math.max(0, Math.min(end, ...data.spans.map((s) => s.start)) - 1),
    [data, end],
  );
  const [range, setRange] = useState<[number, number]>([begin, end]);
  useEffect(() => setRange([begin, end]), [begin, end]);
  const [width, setWidth] = useState(600);
  const [tip, setTip] = useState<{ x: number; y: number; span: FlowSpan } | null>(null);
  const [theme, setTheme] = useState(0);
  useEffect(() => {
    const off = onThemeChange(() => setTheme((n) => n + 1));
    return () => void off();
  }, []);

  // Rows: per track, per depth, spans by start (for drawing and hit-testing).
  const { rows, tracks, height } = useMemo(() => {
    const depthOf = new Map<number, number>();
    for (const s of data.spans) depthOf.set(s.track, Math.max(depthOf.get(s.track) ?? 0, s.depth));
    const rows: Row[] = [];
    const tracks: { label: string; top: number }[] = [];
    let top = AXIS;
    data.tracks.forEach((t, i) => {
      tracks.push({ label: t.label, top });
      top += HEAD;
      const depth = depthOf.get(i);
      if (depth === undefined) return;
      for (let d = 0; d <= depth; d++)
        rows.push({ track: i, depth: d, top: top + d * ROW, spans: [] });
      top += (depth + 1) * ROW + 6;
    });
    const at = new Map(rows.map((r) => [`${r.track}:${r.depth}`, r]));
    for (const s of data.spans) at.get(`${s.track}:${s.depth}`)?.spans.push(s);
    for (const r of rows) r.spans.sort((a, b) => a.start - b.start);
    return { rows, tracks, height: top };
  }, [data]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const [t0, t1] = range;
  const scale = width / Math.max(1e-6, t1 - t0);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(width * dpr);
    c.height = Math.round(height * dpr);
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(c);
    const v = (name: string) => css.getPropertyValue(name).trim();
    const series = Array.from({ length: 8 }, (_, i) => v(`--series-${i + 1}`));
    const neutral = v('--series-none');
    const muted = v('--muted');
    const grid = v('--border');
    ctx.clearRect(0, 0, width, height);
    ctx.font = `11px ${v('--font-ui') || 'system-ui'}`;
    ctx.textBaseline = 'middle';

    // Time axis.
    const step = tickStep(t1 - t0, Math.max(2, Math.floor(width / 110)));
    ctx.fillStyle = muted;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
      const x = Math.round((t - t0) * scale) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, AXIS - 6);
      ctx.lineTo(x, height);
      ctx.stroke();
      ctx.fillText(formatMs(t), x + 3, AXIS / 2);
    }
    for (const t of tracks) {
      ctx.fillStyle = muted;
      ctx.fillText(t.label, 4, t.top + HEAD / 2);
    }

    for (const r of rows) {
      for (const s of r.spans) {
        if (s.end < t0 || s.start > t1) continue;
        const x = (s.start - t0) * scale;
        const w = Math.max(1, (s.end - s.start) * scale);
        const f = data.functions[s.fn]!;
        const slot = slotOf(f);
        ctx.globalAlpha = selected === null || selected === s.fn ? 1 : 0.28;
        ctx.fillStyle = slot >= 0 ? series[slot]! : neutral;
        // A 1px gap between neighbouring calls, 2px between rows.
        ctx.fillRect(x, r.top + 1, Math.max(1, w - 1), ROW - 2);
        if (w >= 40) {
          ctx.fillStyle = slot === 3 ? '#0b0b0b' : '#ffffff'; // dark text on the yellow slot
          const label = fnLabel(f);
          const max = Math.floor((w - 8) / 6.2);
          ctx.fillText(
            label.length > max ? `${label.slice(0, Math.max(1, max - 1))}…` : label,
            Math.max(x, 0) + 4,
            r.top + ROW / 2,
          );
        }
      }
    }
    ctx.globalAlpha = 1;
  }, [rows, tracks, height, width, t0, t1, scale, selected, slotOf, data.functions, theme]);

  const spanAt = (x: number, y: number): FlowSpan | null => {
    const r = rows.find((row) => y >= row.top && y < row.top + ROW);
    if (!r) return null;
    const t = t0 + x / scale;
    const slack = 2 / scale; // 2px either side, for thin calls
    let lo = 0;
    let hi = r.spans.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (r.spans[mid]!.start <= t + slack) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    for (let i = found; i >= 0 && i > found - 50; i--) {
      const s = r.spans[i]!;
      if (s.end >= t - slack) return s;
    }
    return null;
  };

  // Wheel zooms around the pointer.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        setRange(([a, b]) => {
          const d = (e.deltaX / width) * (b - a);
          const na = Math.min(Math.max(0, a + d), end - (b - a));
          return [na, na + (b - a)];
        });
        return;
      }
      // Ctrl/⌘ + wheel (and trackpad pinch) zooms; the plain wheel scrolls the page.
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width;
      setRange(([a, b]) => {
        const span = b - a;
        const next = Math.min(end, Math.max(end / 1e6, span * Math.exp(e.deltaY * 0.002)));
        const at = a + px * span;
        let na = at - px * next;
        na = Math.min(Math.max(0, na), end - next);
        return [na, na + next];
      });
    };
    c.addEventListener('wheel', onWheel, { passive: false });
    return () => c.removeEventListener('wheel', onWheel);
  }, [end, width]);

  const drag = useRef<{ x: number; range: [number, number]; moved: boolean } | null>(null);
  const local = (e: PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onDown = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, range, moved: false };
  };
  const onMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (d) {
      const dx = e.clientX - d.x;
      if (Math.abs(dx) > 3) d.moved = true;
      if (d.moved) {
        const [a, b] = d.range;
        const shift = -dx / scale;
        const na = Math.min(Math.max(0, a + shift), end - (b - a));
        setRange([na, na + (b - a)]);
        setTip(null);
        return;
      }
    }
    const p = local(e);
    const span = spanAt(p.x, p.y);
    setTip(span ? { x: p.x, y: p.y, span } : null);
  };
  const onUp = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved) return;
    const p = local(e);
    const span = spanAt(p.x, p.y);
    onSelect(span ? span.fn : null);
  };

  const tipFn = tip ? data.functions[tip.span.fn] : null;
  return (
    <div className="flow-timeline" ref={wrap}>
      <canvas
        ref={canvas}
        style={{ width: '100%', height }}
        role="img"
        aria-label={`Timeline of ${data.spans.length.toLocaleString()} calls over ${formatMs(end)}. The tree lists them as text.`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerLeave={() => setTip(null)}
        onDoubleClick={() => setRange([begin, end])}
      />
      {tip && tipFn && (
        <div
          className="flow-tip"
          role="tooltip"
          style={{ left: Math.min(tip.x + 12, width - 220), top: tip.y + 14 }}
        >
          <b>{fnLabel(tipFn)}</b>
          <span>{tipFn.kind === 'workspace' ? `${tipFn.path}:${tipFn.line}` : tipFn.kind}</span>
          <span>
            {formatMs(tip.span.start)} → {formatMs(tip.span.end)} (
            {formatMs(tip.span.end - tip.span.start)})
          </span>
        </div>
      )}
      {(t0 > begin + 1e-6 || t1 < end - 1e-6) && (
        <button className="btn small flow-reset" onClick={() => setRange([begin, end])}>
          Show all
        </button>
      )}
    </div>
  );
}
