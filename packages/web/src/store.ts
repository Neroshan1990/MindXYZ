import { create } from 'zustand';
import type { FsEntry, MeResponse } from '@mindxyz/shared';

export type MobileView = 'files' | 'editor' | 'terminal' | 'search' | 'agent';
export type SidebarView = 'files' | 'search' | 'agent';

export interface Tab {
  path: string;
  status: 'loading' | 'ready' | 'binary' | 'tooLarge' | 'error';
  error?: string;
  /** etag of the version on disk the editor content is based on (null = not on disk). */
  etag: string | null;
  dirty: boolean;
  saving: boolean;
  /** Set when the file changed or vanished on disk while open. */
  conflict: null | 'changed' | 'deleted';
  /** Shown instead of the editor while set (see editor/DiffPane). */
  diff?: TabDiff | null;
}

/**
 * - head: the editor's text against the last commit (read-only).
 * - disk: a save conflict; the editor's text against what is on disk now, change by change.
 */
export interface TabDiff {
  kind: 'head' | 'disk';
  /** The other side: the committed or on-disk text. */
  original: string;
  /** For 'disk': the etag of `original`, which a save of the merged text is based on. */
  etag: string | null;
}

export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error';
  action?: { label: string; run: () => void };
}

export interface MenuItem {
  label: string;
  action: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export interface State {
  /** 'offline': the server could not be reached when the app started. */
  auth: 'checking' | 'out' | 'in' | 'offline';
  me: MeResponse | null;
  mobileView: MobileView;
  sidebarView: SidebarView;
  /** Loaded directory listings keyed by client path ('' = root). */
  dirs: Record<string, FsEntry[]>;
  dirErrors: Record<string, string>;
  expanded: Record<string, true>;
  tabs: Tab[];
  activePath: string | null;
  wrap: boolean;
  toasts: Toast[];
  menu: { x: number; y: number; title?: string; items: MenuItem[] } | null;
  /**
   * The Function flow tab, pinned first in the editor's tab bar: closed, shown, or open behind
   * a file tab. It is not a file, so it is kept apart from `tabs`.
   */
  flowTab: 'closed' | 'shown' | 'open';
}

const isMobileWidth = () =>
  typeof matchMedia !== 'undefined' && matchMedia('(max-width: 767.98px)').matches;

export const useStore = create<State>()(() => ({
  auth: 'checking',
  me: null,
  mobileView: 'files',
  sidebarView: 'files',
  dirs: {},
  dirErrors: {},
  expanded: {},
  tabs: [],
  activePath: null,
  wrap: isMobileWidth(),
  toasts: [],
  menu: null,
  flowTab: 'closed',
}));

export const getState = useStore.getState;
export const setState = useStore.setState;

/** Show the Function flow tab (on a phone, in the editor view). */
export const showFlowTab = () =>
  setState({ flowTab: 'shown', ...(isMobileWidth() ? { mobileView: 'editor' as const } : {}) });

/** A file tab was picked: the Flow tab, if open, goes behind it. */
export const hideFlowTab = () => {
  if (getState().flowTab === 'shown') setState({ flowTab: 'open' });
};

export function patchTab(path: string, patch: Partial<Tab>) {
  setState((s) => ({ tabs: s.tabs.map((t) => (t.path === path ? { ...t, ...patch } : t)) }));
}

export const findTab = (path: string) => getState().tabs.find((t) => t.path === path);

let toastId = 0;
export const dismissToast = (id: number) =>
  setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));

/** Shows a toast. Toasts with an action stay until used or dismissed. */
export function notify(
  message: string,
  kind: Toast['kind'] = 'info',
  action?: Toast['action'],
): number {
  const id = ++toastId;
  setState((s) => ({ toasts: [...s.toasts, { id, message, kind, action }].slice(-4) }));
  if (!action) setTimeout(() => dismissToast(id), kind === 'error' ? 6000 : 3000);
  return id;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Parent directory of a client path ('' for top-level entries). */
export const parentOf = (p: string) => {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
};

export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** True if `p` is `ancestor` or lies beneath it. */
export const isWithin = (p: string, ancestor: string) =>
  ancestor === '' || p === ancestor || p.startsWith(ancestor + '/');

// ---- Persist UI state across reloads (open tabs, expanded folders) ----
const STORAGE_KEY = 'mindxyz:ui';

interface Persisted {
  expanded: string[];
  tabs: string[];
  activePath: string | null;
  wrap: boolean;
}

export function loadPersisted(): Persisted | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Persisted) : null;
  } catch {
    return null;
  }
}

useStore.subscribe((s, prev) => {
  if (s.auth !== 'in') return;
  if (
    s.expanded === prev.expanded &&
    s.tabs === prev.tabs &&
    s.activePath === prev.activePath &&
    s.wrap === prev.wrap
  ) {
    return;
  }
  const data: Persisted = {
    expanded: Object.keys(s.expanded),
    tabs: s.tabs.map((t) => t.path),
    activePath: s.activePath,
    wrap: s.wrap,
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    /* storage full or disabled */
  }
});
