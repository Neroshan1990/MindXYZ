import type { ClientMessage, ServerMessage } from '@mindxyz/shared';
import { ReconnectingSocket, wsUrl, type ConnectionStatus } from './api/ws';
import { checkDisk, openAt } from './editor/session';
import { loadDir, pruneDir, refreshVisible, visibleDirs } from './explorer/tree';
import { findTab, getState, notify, parentOf, useStore } from './store';
import { create } from 'zustand';

/** Live connection status for the top bar. */
export const useConnection = create<{ status: ConnectionStatus }>()(() => ({ status: 'closed' }));

/** How often visible folders and open files are re-read when the server cannot watch files. */
export const POLL_INTERVAL_MS = 5000;

/**
 * Set when the server reports that file watching stopped (e.g. the inotify watch limit was
 * reached): fs:changed events no longer arrive, so what is on screen is polled instead.
 */
export const useLiveUpdates = create<{ paused: string | null }>()(() => ({ paused: null }));
let pollTimer: ReturnType<typeof setInterval> | null = null;

function pollVisible() {
  refreshVisible();
  for (const t of getState().tabs) void checkDisk(t.path);
}

function onWatchError(msg: Extract<ServerMessage, { type: 'fs:watch-error' }>) {
  useLiveUpdates.setState({ paused: msg.message });
  if (!pollTimer) pollTimer = setInterval(pollVisible, POLL_INTERVAL_MS);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  useLiveUpdates.setState({ paused: null });
}

let socket: ReconnectingSocket | null = null;
let cleanup: (() => void) | null = null;

// A small bus that outlives individual sockets (logout/login creates a new one), so
// feature modules such as terminals can subscribe once at import time.
const messageListeners = new Set<(msg: ServerMessage) => void>();
const openListeners = new Set<() => void>();

/** Receive every server message. */
export function onServerMessage(listener: (msg: ServerMessage) => void) {
  messageListeners.add(listener);
  return () => messageListeners.delete(listener);
}

/** Called each time the connection (re)opens. */
export function onConnected(listener: () => void) {
  openListeners.add(listener);
  return () => openListeners.delete(listener);
}

/** Send to the server; queued while reconnecting, dropped when logged out. */
export function sendMessage(msg: ClientMessage) {
  socket?.send(msg);
}

export const isConnected = () => socket?.status === 'open';
/** JSON of the last dirs sent; null = nothing sent on this connection yet. */
let lastWatch: string | null = null;
const pendingRefresh = new Map<string, ReturnType<typeof setTimeout>>();

/** Directories the server should report changes for: visible tree dirs plus folders of open files. */
function watchedDirs(): string[] {
  const dirs = new Set(visibleDirs());
  for (const t of getState().tabs) dirs.add(parentOf(t.path));
  return [...dirs].sort();
}

function syncWatch() {
  if (!socket || socket.status !== 'open') return;
  const dirs = watchedDirs();
  const key = JSON.stringify(dirs); // [''] must not look like "nothing sent"
  if (key === lastWatch) return;
  lastWatch = key;
  socket.send({ type: 'fs:watch', dirs });
}

/** Coalesce bursts of events (e.g. git checkout) into one listing per directory. */
function scheduleRefresh(dir: string) {
  if (!(dir in getState().dirs)) return;
  clearTimeout(pendingRefresh.get(dir));
  pendingRefresh.set(
    dir,
    setTimeout(() => {
      pendingRefresh.delete(dir);
      void loadDir(dir);
    }, 120),
  );
}

function onFsChanged(msg: Extract<ServerMessage, { type: 'fs:changed' }>) {
  const { path, kind } = msg;
  if (kind !== 'change') scheduleRefresh(parentOf(path));
  if (kind === 'unlinkDir') pruneDir(path);
  if ((kind === 'change' || kind === 'add' || kind === 'unlink') && findTab(path))
    void checkDisk(path);
}

export function startSync() {
  stopSync();
  socket = new ReconnectingSocket({ url: wsUrl() });
  let connectedBefore = false;

  const offStatus = socket.onStatus((status) => {
    useConnection.setState({ status });
    if (status !== 'open') return;
    // A restarted server may watch fine again; one that still cannot says so on connect.
    stopPolling();
    lastWatch = null;
    syncWatch();
    // Events may have been missed while disconnected: resync what is on screen.
    if (connectedBefore) {
      refreshVisible();
      for (const t of getState().tabs) void checkDisk(t.path);
    }
    connectedBefore = true;
    openListeners.forEach((l) => l());
  });
  const offFs = socket.on('fs:changed', onFsChanged);
  const offWatchError = socket.on('fs:watch-error', onWatchError);
  // An AI client (ui scope) points the user at a file.
  const offUiOpen = socket.on('ui:open', (msg) => {
    void openAt(msg.path, { line: msg.line ?? 1, from: 0, to: 0 });
    notify(`An AI client opened ${msg.path}${msg.line ? `:${msg.line}` : ''}`);
  });
  const offAny = socket.onAny((msg) => messageListeners.forEach((l) => l(msg)));
  const offStore = useStore.subscribe((s, prev) => {
    if (s.expanded !== prev.expanded || s.tabs !== prev.tabs) syncWatch();
  });

  socket.connect();
  const s = socket;
  cleanup = () => {
    offStatus();
    offFs();
    offWatchError();
    offUiOpen();
    offAny();
    offStore();
    s.close();
  };
}

export function stopSync() {
  cleanup?.();
  cleanup = null;
  socket = null;
  lastWatch = null;
  pendingRefresh.forEach(clearTimeout);
  pendingRefresh.clear();
  stopPolling();
  useConnection.setState({ status: 'closed' });
}
