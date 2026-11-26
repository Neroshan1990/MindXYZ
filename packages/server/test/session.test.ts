import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SESSION_TTL_MS, createSessionValue, isSessionValueValid } from '../src/auth/session';
import { SessionStore } from '../src/auth/sessionStore';
import { tempDir } from './helpers';

const FP = 'fingerprint1';
const NOW = 1_800_000_000_000;

describe('session values', () => {
  it('accepts a fresh value of the current generation', () => {
    expect(isSessionValueValid(createSessionValue(FP, 3, NOW), FP, 3, NOW)).toBe(true);
  });

  it('rejects other generations, fingerprints, expired and malformed values', () => {
    const v = createSessionValue(FP, 3, NOW);
    expect(isSessionValueValid(v, FP, 4, NOW)).toBe(false);
    expect(isSessionValueValid(v, 'otherprint12', 3, NOW)).toBe(false);
    expect(isSessionValueValid(v, FP, 3, NOW + SESSION_TTL_MS + 1)).toBe(false);
    expect(isSessionValueValid(`v1.${NOW + 1000}.${FP}`, FP, 0, NOW)).toBe(false);
    expect(isSessionValueValid(`${v}.extra`, FP, 3, NOW)).toBe(false);
    expect(isSessionValueValid(`v2.NaN.${FP}.3`, FP, 3, NOW)).toBe(false);
  });

  it('rejects a value that claims to expire later than a fresh login would (E3)', () => {
    // Someone holding SESSION_SECRET could otherwise sign a cookie that never expires.
    const forever = `v2.${NOW + 10 * 365 * 24 * 3600 * 1000}.${FP}.0`;
    expect(isSessionValueValid(forever, FP, 0, NOW)).toBe(false);
    expect(isSessionValueValid(`v2.${NOW + SESSION_TTL_MS}.${FP}.0`, FP, 0, NOW)).toBe(true);
  });
});

describe('SessionStore', () => {
  const dir = tempDir('mx-data-');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('starts at 0, persists bumps with mode 600, and reloads them', () => {
    const a = new SessionStore(dir);
    expect(a.current).toBe(0);
    expect(a.bump()).toBe(1);
    expect(a.bump()).toBe(2);
    const file = path.join(dir, 'session.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ generation: 2 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new SessionStore(dir).current).toBe(2);
  });

  it('keeps state in memory without a data dir', () => {
    const s = new SessionStore(null);
    expect(s.bump()).toBe(1);
    expect(existsSync(path.join(dir, 'nothing'))).toBe(false);
  });
});
