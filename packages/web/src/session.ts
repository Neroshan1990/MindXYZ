import { ApiError, onUnauthorized } from './api/client';
import { api } from './api/endpoints';
import { openFile } from './editor/session';
import { expandDir, loadDir, refreshVisible } from './explorer/tree';
import { refreshGit } from './git';
import { getState, loadPersisted, setState } from './store';
import { startSync, stopSync } from './sync';

const MAX_RESTORED_TABS = 20;

function resetWorkspace() {
  setState({ dirs: {}, dirErrors: {}, expanded: {}, tabs: [], activePath: null, menu: null });
}

/** Called once logged in: load the tree and restore the previous session. */
async function enter() {
  const me = await api.me();

  // Session expired mid-work: tabs (and unsaved edits) are still in memory, so resume.
  if (getState().tabs.length > 0) {
    setState({ auth: 'in', me });
    startSync();
    refreshVisible();
    void refreshGit();
    return;
  }

  resetWorkspace();
  setState({ auth: 'in', me });
  startSync();
  void loadDir('');
  void refreshGit();

  const saved = loadPersisted();
  if (!saved) return;
  setState({ wrap: saved.wrap });
  for (const dir of saved.expanded) expandDir(dir);
  for (const path of saved.tabs.slice(0, MAX_RESTORED_TABS)) {
    void openFile(path, { activate: false, restoring: true });
  }
  if (saved.activePath && saved.tabs.includes(saved.activePath)) {
    setState({ activePath: saved.activePath });
  }
}

export async function checkSession() {
  try {
    await enter();
  } catch (err) {
    // No HTTP answer at all (offline, server down): the app shell may still have loaded from
    // the service worker cache, so say so instead of showing a login form that cannot work.
    const unreachable = !(err instanceof ApiError) || err.status >= 502;
    setState({ auth: unreachable ? 'offline' : 'out', me: null });
  }
}

// Retry automatically when the device comes back online.
window.addEventListener('online', () => {
  if (getState().auth === 'offline') void checkSession();
});

export async function login(password: string) {
  await api.login(password);
  await enter();
}

export async function logout() {
  try {
    await api.logout();
  } finally {
    stopSync();
    // Flip auth first so the persisted UI state (open tabs, folders) is not overwritten.
    setState({ auth: 'out', me: null });
    resetWorkspace();
  }
}

// Session expired: show the login screen but keep open tabs so no edits are lost.
onUnauthorized(() => {
  if (getState().auth !== 'in') return;
  stopSync();
  setState({ auth: 'out' });
});
