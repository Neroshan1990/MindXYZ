import { describe, expect, it } from 'vitest';
import { lineDiff, splitLines } from '../src/agent/diff';
import { previewDiff } from '../src/agent/service';
import type { Capture } from '../src/agent/snapshots';
import { planEdit } from '../src/tools/fsTools';

const lines = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${i + from}`);
const text = (ls: string[]) => ls.map((l) => `${l}\n`).join('');

describe('splitLines', () => {
  it('drops line endings and a final empty line only', () => {
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a')).toEqual(['a']);
    expect(splitLines('a\n')).toEqual(['a']);
    expect(splitLines('a\r\nb')).toEqual(['a', 'b']);
    expect(splitLines('a\n\n')).toEqual(['a', '']);
  });
});

describe('lineDiff', () => {
  it('no change gives no hunks', () => {
    expect(lineDiff('a\nb\n', 'a\nb\n')).toEqual({
      newFile: false,
      added: 0,
      removed: 0,
      truncated: false,
      hunks: [],
    });
  });

  it('keeps three lines of context around a change, with line numbers', () => {
    const before = lines(20);
    const after = [...before];
    after[9] = 'changed';
    const d = lineDiff(text(before), text(after));
    expect(d).toMatchObject({ added: 1, removed: 1, truncated: false });
    expect(d.hunks).toEqual([
      {
        oldStart: 7,
        newStart: 7,
        lines: [
          ' line 7',
          ' line 8',
          ' line 9',
          '-line 10',
          '+changed',
          ' line 11',
          ' line 12',
          ' line 13',
        ],
      },
    ]);
  });

  it('splits far-apart changes into hunks, and numbers the second after an insert', () => {
    const before = lines(30);
    const after = ['new first', ...before];
    after[25] = 'changed'; // was line 25
    const d = lineDiff(text(before), text(after));
    expect(d.hunks).toHaveLength(2);
    expect(d.hunks[0]).toEqual({
      oldStart: 1,
      newStart: 1,
      lines: ['+new first', ' line 1', ' line 2', ' line 3'],
    });
    expect(d.hunks[1]!.oldStart).toBe(22);
    expect(d.hunks[1]!.newStart).toBe(23);
    expect(d.hunks[1]!.lines).toContain('-line 25');
    expect(d.hunks[1]!.lines).toContain('+changed');
  });

  it('joins changes whose context would overlap', () => {
    const before = lines(20);
    const after = [...before];
    after[4] = 'x';
    after[10] = 'y';
    expect(lineDiff(text(before), text(after)).hunks).toHaveLength(1);
  });

  it('a new file is all added lines; an emptied file is all removed', () => {
    expect(lineDiff(null, 'a\nb\n')).toEqual({
      newFile: true,
      added: 2,
      removed: 0,
      truncated: false,
      hunks: [{ oldStart: 1, newStart: 1, lines: ['+a', '+b'] }],
    });
    expect(lineDiff(null, '')).toMatchObject({ newFile: true, added: 0, hunks: [] });
    expect(lineDiff('a\nb\n', '').hunks).toEqual([
      { oldStart: 1, newStart: 1, lines: ['-a', '-b'] },
    ]);
  });

  it('finds the matching lines inside a changed block', () => {
    const d = lineDiff('a\nb\nc\nd\n', 'a\nX\nc\nY\n');
    expect(d.hunks[0]!.lines).toEqual([' a', '-b', '+X', ' c', '-d', '+Y']);
  });

  it('ignores Windows line endings when comparing', () => {
    expect(lineDiff('a\r\nb\r\n', 'a\nb\n').hunks).toEqual([]);
  });

  it('cuts a long change, but counts all of it', () => {
    const d = lineDiff(null, text(lines(50)), { maxLines: 10 });
    expect(d).toMatchObject({ added: 50, truncated: true });
    expect(d.hunks[0]!.lines).toHaveLength(10);
  });

  it('shortens very long lines', () => {
    const d = lineDiff('', 'x'.repeat(1000), { maxLineLength: 20 });
    expect(d.hunks[0]!.lines[0]).toBe(`+${'x'.repeat(20)}…`);
  });

  it('shows a very large rewrite as replaced, without comparing every pair', () => {
    const d = lineDiff(text(lines(1200)), text(lines(1200, 5000)), { maxLines: 5000 });
    expect(d).toMatchObject({ added: 1200, removed: 1200 });
    expect(d.hunks[0]!.lines[0]).toBe('-line 1');
    expect(d.hunks[0]!.lines[1200]).toBe('+line 5000');
  });
});

describe('planEdit', () => {
  it('replaces one match, or all with replaceAll', () => {
    expect(planEdit('a b a', 'f', 'b', 'B')).toEqual({ ok: true, content: 'a B a', n: 1 });
    expect(planEdit('a b a', 'f', 'a', 'A', true)).toEqual({ ok: true, content: 'A b A', n: 2 });
  });

  it('refuses a missing, repeated or no-op change', () => {
    expect(planEdit('abc', 'f', 'x', 'y')).toMatchObject({ ok: false, message: /not found in f/ });
    expect(planEdit('a a', 'f', 'a', 'b')).toMatchObject({ ok: false, message: /appears 2 times/ });
    expect(planEdit('a', 'f', 'a', 'a')).toMatchObject({ ok: false, message: /are the same/ });
  });

  it('matches \\n text in a file with Windows line endings, and keeps them', () => {
    expect(planEdit('one\r\ntwo\r\n', 'f', 'one\ntwo', 'ONE\nTWO')).toEqual({
      ok: true,
      content: 'ONE\r\nTWO\r\n',
      n: 1,
    });
  });

  it('does not treat $ in the new text as a replacement pattern', () => {
    expect(planEdit('price', 'f', 'price', "$& and $'")).toMatchObject({
      content: "$& and $'",
    });
  });
});

describe('previewDiff', () => {
  const saw = (content: string | null): Capture => ({
    ok: true,
    entries: [
      { kind: 'file', path: 'a.txt', blob: content === null ? null : 'h', etagAfter: null },
    ],
    blobs: new Map(content === null ? [] : [['h', content]]),
  });

  it('previews a write over an existing file and a new one', () => {
    expect(previewDiff('write_file', { path: 'a.txt', content: 'b\n' }, saw('a\n'))).toMatchObject({
      newFile: false,
      hunks: [{ lines: ['-a', '+b'] }],
    });
    expect(previewDiff('write_file', { path: 'a.txt', content: 'b\n' }, saw(null))).toMatchObject({
      newFile: true,
      added: 1,
    });
  });

  it('previews an edit exactly as edit_file would apply it', () => {
    const input = { path: 'a.txt', old_string: 'two', new_string: 'TWO' };
    expect(previewDiff('edit_file', input, saw('one\ntwo\n'))?.hunks[0]!.lines).toEqual([
      ' one',
      '-two',
      '+TWO',
    ]);
  });

  it('gives nothing when it cannot know the change', () => {
    const edit = { path: 'a.txt', old_string: 'zzz', new_string: 'y' };
    expect(previewDiff('edit_file', edit, saw('abc'))).toBeUndefined(); // would fail anyway
    expect(previewDiff('edit_file', edit, saw(null))).toBeUndefined(); // no such file
    expect(previewDiff('write_file', { path: 'a.txt', content: 'x' }, null)).toBeUndefined();
    expect(
      previewDiff('write_file', { path: 'a.txt', content: 'x' }, { ok: false, why: 'binary' }),
    ).toBeUndefined();
    expect(previewDiff('delete', { path: 'a.txt' }, saw('a'))).toBeUndefined();
  });
});
