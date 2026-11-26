import { getState, setState, useStore, type MobileView } from './store';
import { anyOverlayOpen, closeTopOverlay, onOverlayChange } from './ui/overlays';

/**
 * Makes the phone's Back button (and the back gesture) work inside the IDE on narrow screens:
 * it first closes the open dialog, menu, sheet or palette, then returns to the previously shown
 * view (Files / Editor / Terminal / Search), and only then leaves the app.
 *
 * It keeps at most one extra "guard" history entry on top of the page's own entry. Pressing Back
 * pops the guard, which fires `popstate`; we undo one step and push the guard again if there is
 * still something to go back to. The URL never changes.
 */

const isMobile = () => matchMedia('(max-width: 767.98px)').matches;
const isGuard = (state: unknown) =>
  typeof state === 'object' && state !== null && 'mindxyzBack' in state;

/** Views shown before the current one, most recent last, without duplicates. */
let previous: MobileView[] = [];
/** True while the current history entry is our guard. */
let guarded = false;
let restoring = false;

const needsGuard = () =>
  getState().auth === 'in' && isMobile() && (previous.length > 0 || anyOverlayOpen());

function ensureGuard() {
  if (guarded || !needsGuard()) return;
  history.pushState({ mindxyzBack: true }, '');
  guarded = true;
}

function onPopState(e: PopStateEvent) {
  if (isGuard(e.state)) {
    guarded = true; // Forward onto our guard entry.
    return;
  }
  if (!guarded) return;
  guarded = false;
  if (closeTopOverlay()) {
    // Closed something.
  } else if (previous.length > 0) {
    restoring = true;
    setState({ mobileView: previous.pop()! });
    restoring = false;
  } else {
    // The guard was left over (e.g. a menu was closed by tapping). Do what Back would have done.
    history.back();
    return;
  }
  ensureGuard();
}

export function startMobileHistory() {
  // After a reload the browser may still be sitting on a guard entry from before.
  guarded = isGuard(history.state);
  window.addEventListener('popstate', onPopState);

  useStore.subscribe((s, prev) => {
    if (s.auth !== prev.auth && s.auth !== 'in') previous = [];
    if (s.mobileView !== prev.mobileView && !restoring && isMobile()) {
      previous = previous.filter((v) => v !== s.mobileView && v !== prev.mobileView);
      previous.push(prev.mobileView);
    }
    if (s.mobileView !== prev.mobileView || s.auth !== prev.auth) ensureGuard();
  });
  onOverlayChange(ensureGuard);
  matchMedia('(max-width: 767.98px)').addEventListener('change', ensureGuard);
}
