/**
 * Fuzzy path matching for quick open. The query must appear as a subsequence of the path
 * (case-insensitive, spaces ignored). Matches in the file name, at word starts, and in
 * consecutive runs score higher; shorter paths win ties.
 */
export interface FuzzyResult {
  score: number;
  positions: number[];
}

const isBoundary = (prev: string | undefined, ch: string) =>
  prev === undefined ||
  prev === '/' ||
  prev === '_' ||
  prev === '-' ||
  prev === '.' ||
  prev === ' ' ||
  (prev >= 'a' && prev <= 'z' && ch >= 'A' && ch <= 'Z');

/**
 * Subsequence match of `q` (lower-case) in `text` starting at `from`. With `preferBoundary`,
 * a character that does not continue a run jumps to its next word-boundary occurrence;
 * that can fail where plain greedy succeeds, so callers try both.
 */
function matchFrom(
  q: string,
  text: string,
  lower: string,
  from: number,
  preferBoundary: boolean,
): number[] | null {
  const positions: number[] = [];
  let i = from;
  for (const ch of q) {
    let next = lower.indexOf(ch, i);
    if (next < 0) return null;
    const prevPos = positions[positions.length - 1];
    if (preferBoundary && (prevPos === undefined || next !== prevPos + 1)) {
      for (let j = next; j >= 0 && j < lower.length; j = lower.indexOf(ch, j + 1)) {
        if (isBoundary(text[j - 1], text[j]!)) {
          next = j;
          break;
        }
      }
    }
    positions.push(next);
    i = next + 1;
  }
  return positions;
}

function scorePositions(text: string, positions: number[], baseStart: number): number {
  let score = 0;
  positions.forEach((p, k) => {
    score += 1;
    if (p >= baseStart) score += 2; // in the file name
    if (isBoundary(text[p - 1], text[p]!)) score += 6;
    if (p === baseStart) score += 8;
    if (k > 0 && positions[k - 1] === p - 1) score += 5;
  });
  return score - text.length * 0.02;
}

export function fuzzyMatch(query: string, path: string): FuzzyResult | null {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return { score: -path.length * 0.02, positions: [] };
  const lower = path.toLowerCase();
  const baseStart = path.lastIndexOf('/') + 1;

  // Plain greedy over the whole path decides whether it matches at all.
  if (!matchFrom(q, path, lower, 0, false)) return null;
  // Then score the alternatives: inside the file name only, or across the path,
  // each with and without jumping to word boundaries.
  const candidates = [
    matchFrom(q, path, lower, baseStart, true),
    matchFrom(q, path, lower, baseStart, false),
    matchFrom(q, path, lower, 0, true),
    matchFrom(q, path, lower, 0, false),
  ].filter((p): p is number[] => p !== null);

  let best: FuzzyResult | null = null;
  for (const positions of candidates) {
    let score = scorePositions(path, positions, baseStart);
    if (lower.slice(baseStart).startsWith(q)) score += 20; // file name starts with the query
    if (!best || score > best.score) best = { score, positions };
  }
  return best;
}

export function rankPaths(query: string, paths: string[], limit: number) {
  const out: { path: string; score: number; positions: number[] }[] = [];
  for (const path of paths) {
    const m = fuzzyMatch(query, path);
    if (m) out.push({ path, ...m });
  }
  out.sort(
    (a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );
  return out.slice(0, limit);
}
