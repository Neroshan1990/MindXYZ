/**
 * Registry of things that cover the workbench (dialogs, menus, sheets, the palette), so the
 * mobile Back button can close the topmost one instead of leaving the app.
 */
export interface Overlay {
  /** Higher closes first. */
  priority: number;
  isOpen: () => boolean;
  close: () => void;
  subscribe: (listener: () => void) => () => void;
}

const overlays: Overlay[] = [];
const listeners = new Set<() => void>();

export function registerOverlay(overlay: Overlay) {
  overlays.push(overlay);
  overlays.sort((a, b) => b.priority - a.priority);
  overlay.subscribe(() => listeners.forEach((l) => l()));
}

export const anyOverlayOpen = () => overlays.some((o) => o.isOpen());

/** Closes the topmost open overlay; returns false if none was open. */
export function closeTopOverlay(): boolean {
  const top = overlays.find((o) => o.isOpen());
  top?.close();
  return !!top;
}

export function onOverlayChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
