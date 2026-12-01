/** LSP positions: zero-based line and UTF-16 character, which is what JavaScript strings index. */
export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

/** One entry of didChange's contentChanges: a range edit, or the whole text when `range` is missing. */
export interface ContentChange {
  range?: Range;
  text: string;
}

/** Offset of a position in `text`, clamped to the text (as servers do). */
export function offsetAt(text: string, pos: Position): number {
  let offset = 0;
  for (let line = 0; line < pos.line; line++) {
    const nl = text.indexOf('\n', offset);
    if (nl < 0) return text.length;
    offset = nl + 1;
  }
  const lineEnd = text.indexOf('\n', offset);
  const max = lineEnd < 0 ? text.length : lineEnd;
  return Math.min(offset + Math.max(0, pos.character), max);
}

/** Applies didChange edits in order, each against the text the previous one produced. */
export function applyChanges(text: string, changes: readonly ContentChange[]): string {
  let out = text;
  for (const c of changes) {
    if (!c.range) {
      out = c.text;
      continue;
    }
    const from = offsetAt(out, c.range.start);
    const to = Math.max(from, offsetAt(out, c.range.end));
    out = out.slice(0, from) + c.text + out.slice(to);
  }
  return out;
}
