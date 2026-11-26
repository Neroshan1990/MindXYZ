import type { TextMatch } from '@mindxyz/shared';

/** Keep long result lines readable: drop indentation, or window around the first match. */
export function excerpt(m: TextMatch): { text: string; ranges: [number, number][] } {
  const first = m.ranges[0]?.[0] ?? 0;
  const far = first > 60;
  const cut = far ? first - 30 : Math.min(first, m.text.match(/^\s*/)?.[0].length ?? 0);
  const prefix = far ? '…' : '';
  const shift = cut - prefix.length;
  return {
    text: prefix + m.text.slice(cut, cut + 240),
    ranges: m.ranges.map(([a, b]) => [a - shift, b - shift] as [number, number]),
  };
}
