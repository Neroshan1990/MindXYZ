import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectWs, PASSWORD, startServer, type TestServer } from './helpers';

const CSRF = { 'x-requested-with': 'mindxyz' };

let server: TestServer;
beforeAll(async () => {
  server = await startServer({ login: false, loginRateLimit: 2 });
});
afterAll(() => server.close());

const login = (password: string, headers: Record<string, string> = CSRF) =>
  server.app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { password } });

describe('auth', () => {
  it('rejects API calls without a session', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/fs/list' });
    expect(res.statusCode).toBe(401);
    expect((await server.app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
  });

  it('rejects login without the X-Requested-With header', async () => {
    expect((await login(PASSWORD, {})).statusCode).toBe(403);
  });

  it('rejects cross-origin mutating requests', async () => {
    const res = await login(PASSWORD, {
      ...CSRF,
      origin: 'https://evil.example',
      host: 'ide.local',
    });
    expect(res.statusCode).toBe(403);
  });

  it('logs in with the right password and issues an HttpOnly SameSite=Strict cookie', async () => {
    const res = await login(PASSWORD);
    expect(res.statusCode).toBe(200);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/^mx_session=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);

    const cookie = setCookie.split(';')[0]!;
    const me = await server.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ authenticated: true, workspaceRoot: server.root });
  });

  it('rejects a tampered session cookie', async () => {
    const res = await login(PASSWORD);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const tampered = cookie.replace(/v2\.\d+/, 'v2.99999999999999');
    const me = await server.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: tampered },
    });
    expect(me.statusCode).toBe(401);
  });

  it('rejects WebSocket upgrades without a session', async () => {
    await expect(connectWs(server, { cookie: '' })).rejects.toThrow('HTTP 401');
  });

  it('rate-limits login attempts', async () => {
    // The two successful logins above used this IP's budget of 2 per minute. (Requests the
    // CSRF hook rejected never reach the rate limiter, so they do not count.)
    const res = await login('wrong password');
    expect(res.statusCode).toBe(429);
  });
});

describe('wrong password', () => {
  it('returns 401', async () => {
    const s = await startServer({ login: false });
    try {
      const res = await s.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: CSRF,
        payload: { password: 'nope' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
    } finally {
      await s.close();
    }
  });
});
