import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderServiceWorker, shellManifest } from '../pwa/plugin';

const files = [
  { name: 'index.html', content: '<html>' },
  { name: 'assets/index-a1.js', content: 'app' },
  { name: 'assets/index-a1.js.map', content: '{}' },
  { name: 'manifest.webmanifest', content: new Uint8Array([123, 125]) },
];

describe('shellManifest', () => {
  it('lists every shell file except source maps, sorted', () => {
    expect(shellManifest(files).precache).toEqual([
      '/assets/index-a1.js',
      '/index.html',
      '/manifest.webmanifest',
    ]);
  });

  it('changes the version when any file content changes, and only then', () => {
    const a = shellManifest(files).version;
    expect(shellManifest([...files].reverse()).version).toBe(a);
    const edited = files.map((f) => (f.name === 'index.html' ? { ...f, content: '<html> ' } : f));
    expect(shellManifest(edited).version).not.toBe(a);
    // Source maps are not cached, so they do not affect the version.
    const mapOnly = files.map((f) => (f.name.endsWith('.map') ? { ...f, content: '{"x":1}' } : f));
    expect(shellManifest(mapOnly).version).toBe(a);
  });
});

describe('service worker template', () => {
  const template = readFileSync(new URL('../pwa/sw.js', import.meta.url), 'utf8');
  const sw = renderServiceWorker(template, { version: 'v123', precache: ['/index.html'] });

  it('has both placeholders filled in', () => {
    expect(sw).not.toContain('__VERSION__');
    expect(sw).not.toContain('__PRECACHE__');
    expect(sw).toContain('const VERSION = "v123"');
    expect(sw).toContain('const PRECACHE = ["/index.html"]');
  });

  it('never intercepts the API or the WebSocket', () => {
    expect(sw).toMatch(/pathname\.startsWith\('\/api\/'\)[^\n]*return/);
    expect(sw).toMatch(/pathname === '\/ws'[^\n]*return/);
  });
});
