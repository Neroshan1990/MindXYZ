/*
 * MindXYZ service worker: caches the app shell only (HTML, JS, CSS, icons) so the IDE starts
 * fast and can be installed to the home screen. API calls and the WebSocket are never touched,
 * so no file contents or other private data end up in the cache.
 *
 * Generated at build time by pwa/plugin.ts, which fills in the version and the file list.
 */

const VERSION = '__VERSION__';
const PRECACHE = self.__PRECACHE__;
const CACHE = `mindxyz-shell-${VERSION}`;
const SHELL = '/index.html';
/** How long a page load waits for the network before falling back to the cached shell. */
const NAVIGATION_TIMEOUT_MS = 4000;

const precached = new Set(PRECACHE);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // cache: 'reload' bypasses the HTTP cache so we store what the server has now.
      await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('mindxyz-shell-') && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  if (req.mode === 'navigate') {
    event.respondWith(navigate(req));
  } else if (precached.has(url.pathname)) {
    event.respondWith(fromCache(req, url.pathname));
  }
});

/** Pages: network first, so a deploy is picked up at once; cached shell when offline or slow. */
async function navigate(req) {
  const network = fetch(req);
  network.catch(() => {}); // a late failure after the timeout is not an error
  try {
    const res = await Promise.race([
      network,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), NAVIGATION_TIMEOUT_MS),
      ),
    ]);
    if (res.ok) return res;
  } catch {
    // Offline or slow: fall through to the cache.
  }
  const cached = await caches.match(SHELL, { cacheName: CACHE });
  return cached ?? network;
}

/** Hashed build files never change, so the cached copy is always right. */
async function fromCache(req, pathname) {
  const cached = await caches.match(pathname, { cacheName: CACHE });
  return cached ?? fetch(req);
}
