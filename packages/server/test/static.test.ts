import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, tempDir, type TestServer } from './helpers';

let server: TestServer;
let dist: string;

beforeAll(async () => {
  dist = tempDir('mindxyz-dist-');
  mkdirSync(path.join(dist, 'assets'));
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>shell</title>');
  writeFileSync(path.join(dist, 'sw.js'), '// worker');
  writeFileSync(path.join(dist, 'manifest.webmanifest'), '{"name":"MindXYZ"}');
  writeFileSync(path.join(dist, 'assets', 'index-abc123.js'), 'console.log(1)');
  server = await startServer({ webDist: dist, login: false });
});
afterAll(async () => {
  await server.close();
  rmSync(dist, { recursive: true, force: true });
});

const get = (url: string) => server.app.inject({ method: 'GET', url });

describe('static web build', () => {
  it('caches hashed assets forever', async () => {
    const res = await get('/assets/index-abc123.js');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('revalidates the shell, service worker and manifest', async () => {
    for (const url of ['/', '/index.html', '/sw.js', '/manifest.webmanifest']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['cache-control'], url).toBe('no-cache');
    }
  });

  it('serves the manifest with its MIME type', async () => {
    const res = await get('/manifest.webmanifest');
    expect(res.headers['content-type']).toMatch(/^application\/manifest\+json/);
  });

  it('serves the shell for client routes without a login, but not for the API', async () => {
    const page = await get('/some/client/route');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('<title>shell</title>');
    expect(page.headers['cache-control']).toBe('no-cache');

    const api = await get('/api/fs/list?path=');
    expect(api.statusCode).toBe(401);
  });

  it('answers 404, not the shell, for missing files', async () => {
    for (const url of ['/assets/index-old999.js', '/missing-icon.png', '/assets/']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.body, url).not.toContain('<title>shell</title>');
    }
  });
});
