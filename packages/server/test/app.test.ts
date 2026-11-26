import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isSameOrigin } from '../src/app';
import { startServer, type TestServer } from './helpers';

let server: TestServer;

beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.close());

describe('HTTP', () => {
  it('GET /api/health is public and does not leak the workspace path', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      version: expect.any(String),
      workspace: 'in-process',
    });
  });

  it('sets a Content-Security-Policy header', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('returns JSON 404 for unknown API routes', async () => {
    const res = await server.call({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
  });
});

describe('isSameOrigin', () => {
  it('matches host and port', () => {
    expect(isSameOrigin('http://localhost:5173', 'localhost:5173')).toBe(true);
    expect(isSameOrigin('http://localhost:5173', 'localhost:3000')).toBe(false);
    expect(isSameOrigin(undefined, 'localhost:3000')).toBe(false);
    expect(isSameOrigin('not a url', 'localhost')).toBe(false);
  });
});
