import type { AgentDiff, AgentDiffHunk } from '@mindxyz/shared';

/**
 * Line diffs for approval previews: what a write or an edit would change, with a few lines of
 * context. Small and exact for the usual case (one change in a file): the common start and end
 * are trimmed first, and the middle is compared line by line while that stays cheap.
 */

export interface DiffOptions {
  /** Unchanged lines kept around each change. */
  context?: number;
  /** Most lines shown in all hunks together; the rest is cut (`truncated`). */
  maxLines?: number;
  /** Longest line shown; longer ones are shortened. */
  maxLineLength?: number;
}

/** The middle part is compared line by line only up to this many line pairs. */
const MAX_CELLS = 1_000_000;

type Op = { k: ' ' | '-' | '+'; t: string };

/** Lines of a text, without line endings; a final line break does not add an empty line. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Longest common subsequence of two line lists, as edit operations. */
function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((t) => ({ k: '+', t }));
  if (m === 0) return a.map((t) => ({ k: '-', t }));
  if (n * m > MAX_CELLS) {
    // Too big to compare: show it as replaced.
    return [...a.map((t): Op => ({ k: '-', t })), ...b.map((t): Op => ({ k: '+', t }))];
  }
  // len[i][j] = LCS length of a[i..] and b[j..], stored row by row.
  const w = m + 1;
  const len = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      len[i * w + j] =
        a[i] === b[j]
          ? len[(i + 1) * w + j + 1]! + 1
          : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ k: ' ', t: a[i]! });
      i++;
      j++;
    } else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) {
      ops.push({ k: '-', t: a[i++]! });
    } else {
      ops.push({ k: '+', t: b[j++]! });
    }
  }
  while (i < n) ops.push({ k: '-', t: a[i++]! });
  while (j < m) ops.push({ k: '+', t: b[j++]! });
  return ops;
}

/** All lines of the change, unchanged ones included. */
function diffOps(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return [
    ...a.slice(0, start).map((t): Op => ({ k: ' ', t })),
    ...lcsOps(a.slice(start, endA), b.slice(start, endB)),
    ...a.slice(endA).map((t): Op => ({ k: ' ', t })),
  ];
}

/**
 * The diff from `before` to `after`. `before` null = a new file.
 */
export function lineDiff(before: string | null, after: string, opts: DiffOptions = {}): AgentDiff {
  const context = opts.context ?? 3;
  const maxLines = opts.maxLines ?? 400;
  const maxLen = opts.maxLineLength ?? 400;
  const clipLine = (t: string) => (t.length > maxLen ? `${t.slice(0, maxLen)}…` : t);
  const ops = diffOps(splitLines(before ?? ''), splitLines(after));

  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.k === '+') added++;
    else if (o.k === '-') removed++;
  }

  // Each op's line numbers, and which ops are near a change.
  const oldNo: number[] = [];
  const newNo: number[] = [];
  let on = 1;
  let nn = 1;
  for (const o of ops) {
    oldNo.push(on);
    newNo.push(nn);
    if (o.k !== '+') on++;
    if (o.k !== '-') nn++;
  }
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.k === ' ') return;
    for (let d = Math.max(0, i - context); d <= Math.min(ops.length - 1, i + context); d++) {
      keep[d] = true;
    }
  });

  const hunks: AgentDiffHunk[] = [];
  let shown = 0;
  let truncated = false;
  let cur: AgentDiffHunk | null = null;
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) {
      cur = null;
      continue;
    }
    if (shown >= maxLines) {
      truncated = true;
      break;
    }
    if (!cur) {
      cur = { oldStart: oldNo[i]!, newStart: newNo[i]!, lines: [] };
      hunks.push(cur);
    }
    cur.lines.push(ops[i]!.k + clipLine(ops[i]!.t));
    shown++;
  }
  return { newFile: before === null, added, removed, truncated, hunks };
}
