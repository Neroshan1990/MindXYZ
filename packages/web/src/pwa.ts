import { notify } from './store';

/**
 * Registers the service worker (production builds only; see pwa/sw.js). When a newer build's
 * worker takes over while this page runs older code, offers a reload instead of forcing one,
 * since there may be unsaved edits.
 */
export function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  // No controller yet means first install: the worker taking control is not an update.
  const hadController = !!sw.controller;

  sw.addEventListener('controllerchange', () => {
    if (hadController) void offerReloadIfStale();
  });

  window.addEventListener('load', () => {
    sw.register('/sw.js').then(
      (reg) => {
        // Long-lived tabs (and installed apps) look for a new version when brought back, and
        // hourly. A failed check (server restarting) is simply retried next time.
        const check = () => reg.update().catch(() => {});
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') void check();
        });
        setInterval(check, 60 * 60 * 1000);
      },
      (err: unknown) => console.warn('Service worker registration failed:', err),
    );
  });
}

let offered = false;

/** Resolves once the worker finished activating (its activate handler removed old caches). */
function activated(worker: ServiceWorker | null): Promise<void> {
  return new Promise((resolve) => {
    if (!worker || worker.state === 'activated' || worker.state === 'redundant') return resolve();
    worker.addEventListener('statechange', () => {
      if (worker.state === 'activated' || worker.state === 'redundant') resolve();
    });
  });
}

async function offerReloadIfStale() {
  // Controlled pages switch to a new worker as soon as it starts activating, while the previous
  // build's cache still exists; wait until only the new build's cache is left.
  await activated(navigator.serviceWorker.controller);
  // The new worker precached its own build. If this module's file is in the cache, this page
  // already runs that build (it was loaded from the network after the deploy).
  if (offered || (await caches.match(new URL(import.meta.url).pathname))) return;
  offered = true;
  notify('A new version of MindXYZ is available.', 'info', {
    label: 'Reload',
    run: () => location.reload(),
  });
}
