import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config';

const noop = () => {};

describe('loadConfig', () => {
  it('uses defaults in development and generates an ephemeral secret', () => {
    const warnings: string[] = [];
    const config = loadConfig({}, (m) => warnings.push(m));
    expect(config.port).toBe(3000);
    expect(config.host).toBe('127.0.0.1');
    expect(config.sessionSecret.length).toBeGreaterThanOrEqual(32);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('refuses to start in production without secrets', () => {
    expect(() => loadConfig({ NODE_ENV: 'production' }, noop)).toThrow(ConfigError);
    expect(() =>
      loadConfig({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(40) }, noop),
    ).toThrow(/AUTH_PASSWORD_HASH/);
  });

  it('accepts production config when secrets are present', () => {
    const config = loadConfig(
      { NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(40), AUTH_PASSWORD_HASH: '$argon2id$x' },
      noop,
    );
    expect(config.env).toBe('production');
  });

  it('trusts only local and private-network proxies by default in production', () => {
    const prod = {
      NODE_ENV: 'production',
      SESSION_SECRET: 'x'.repeat(40),
      AUTH_PASSWORD_HASH: 'h',
    };
    expect(loadConfig(prod, noop).trustProxy).toEqual(['loopback', 'uniquelocal']);
    expect(loadConfig({}, noop).trustProxy).toBe(false);
    expect(loadConfig({ ...prod, TRUST_PROXY: 'false' }, noop).trustProxy).toBe(false);
    expect(loadConfig({ ...prod, TRUST_PROXY: '10.0.0.5, 127.0.0.1' }, noop).trustProxy).toEqual([
      '10.0.0.5',
      '127.0.0.1',
    ]);
  });

  it('rejects an invalid port', () => {
    expect(() => loadConfig({ PORT: 'abc' }, noop)).toThrow(ConfigError);
  });
});
