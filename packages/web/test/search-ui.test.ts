import { describe, expect, it } from 'vitest';
import type { TextMatch } from '@mindxyz/shared';
import { parseGoTo } from '../src/palette/goto';
import { excerpt } from '../src/search/excerpt';

describe('excerpt', () => {
  const show = (m: TextMatch) => {
    const { text, ranges } = excerpt(m);
    return ranges.map(([a, b]) => text.slice(a, b));
  };

  it('keeps ranges pointing at the match after trimming indentation', () => {
    expect(show({ line: 1, text: '        const foo = 1;', ranges: [[14, 17]] })).toEqual(['foo']);
  });

  it('windows long lines around the first match with an ellipsis', () => {
    const text = 'x'.repeat(200) + 'NEEDLE' + 'y'.repeat(50);
    expect(excerpt({ line: 1, text, ranges: [[200, 206]] }).text.startsWith('…')).toBe(true);
    expect(show({ line: 1, text, ranges: [[200, 206]] })).toEqual(['NEEDLE']);
  });
});

describe('parseGoTo', () => {
  it('parses path:line[:col]', () => {
    expect(parseGoTo('src/app.ts:42')).toEqual({ path: 'src/app.ts', line: 42, col: 0 });
    expect(parseGoTo('src/app.ts:42:7')).toEqual({ path: 'src/app.ts', line: 42, col: 6 });
    expect(parseGoTo('src/app.ts')).toBeNull();
  });
});
