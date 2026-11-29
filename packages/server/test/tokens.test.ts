import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TokenStore } from '../src/auth/tokens';
import { tempDir } from './helpers';

describe('access token store', () => {
  it('verifies a new token and returns its scopes', () => {
    const store = new TokenStore(null);
    const { token, info } = store.create({
      name: 'laptop',
      scopes: ['read', 'edit'],
      expiresInDays: 30,
    });
    expect(token).toMatch(/^mxt_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    expect(store.verify(token)).toMatchObject({
      id: info.id,
      name: 'laptop',
      scopes: ['read', 'edit'],
    });
  });

  it('rejects malformed, unknown and altered tokens', () => {
    const store = new TokenStore(null);
    const { token } = store.create({ name: 'x', scopes: ['read'], expiresInDays: null });
    const altered = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    for (const bad of [undefined, '', 'mxt_', 'Bearer ' + token, altered, token + 'x']) {
      expect(store.verify(bad)).toBeNull();
    }
    const other = new TokenStore(null);
    expect(other.verify(token)).toBeNull();
  });

  it('stops accepting a token after it expires or is revoked', () => {
    const store = new TokenStore(null);
    const now = Date.parse('2026-01-01T00:00:00Z');
    const { token, info } = store.create({ name: 'x', scopes: ['read'], expiresInDays: 7 }, now);
    expect(store.verify(token, now + 6 * 86_400_000)).not.toBeNull();
    expect(store.verify(token, now + 7 * 86_400_000)).toBeNull();

    const { token: t2, info: i2 } = store.create({
      name: 'y',
      scopes: ['read'],
      expiresInDays: null,
    });
    expect(store.revoke(i2.id)).toBe(true);
    expect(store.verify(t2)).toBeNull();
    expect(store.revoke(i2.id)).toBe(false);
    expect(store.list().map((t) => t.id)).toEqual([info.id]);
  });

  it('keeps only hashes, in a mode 600 file, across restarts', () => {
    const dir = tempDir('mx-tokens-');
    const store = new TokenStore(dir);
    const { token } = store.create({ name: 'kept', scopes: ['read'], expiresInDays: null });
    const file = path.join(dir, 'tokens.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(token);
    // The secret is everything after "mxt_<id>_"; base64url may itself contain "_".
    expect(text).not.toContain(token.slice('mxt_12345678_'.length));

    const reloaded = new TokenStore(dir);
    expect(reloaded.verify(token)?.name).toBe('kept');
    // Use is recorded, at most once a minute.
    expect(reloaded.list()[0]?.lastUsedAt).not.toBeNull();
  });
});
