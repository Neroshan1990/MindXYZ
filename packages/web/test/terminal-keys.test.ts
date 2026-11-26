import { describe, expect, it } from 'vitest';
import { applyModifiers } from '../src/terminal/keys';

describe('applyModifiers (mobile key bar latches)', () => {
  it('turns Ctrl+letter into the control code', () => {
    expect(applyModifiers('c', true, false)).toBe('\x03');
    expect(applyModifiers('C', true, false)).toBe('\x03');
    expect(applyModifiers('d', true, false)).toBe('\x04');
    expect(applyModifiers('[', true, false)).toBe('\x1b');
    expect(applyModifiers(' ', true, false)).toBe('\x00');
  });

  it('prefixes Escape for Alt', () => {
    expect(applyModifiers('b', false, true)).toBe('\x1bb');
    expect(applyModifiers('x', true, true)).toBe('\x1b\x18');
  });

  it('leaves multi-character input alone except for Alt', () => {
    expect(applyModifiers('\x1b[A', true, false)).toBe('\x1b[A');
    expect(applyModifiers('ls', false, false)).toBe('ls');
  });
});
