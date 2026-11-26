import { create } from 'zustand';
import type { GitStatusCode } from '@mindxyz/shared';
import { api } from './api/endpoints';
import { useStore } from './store';
import { onServerMessage } from './sync';

interface GitState {
  repo: boolean;
  branch: string | null;
  files: Record<string, GitStatusCode>;
  /** Folders containing changes (for the dot next to collapsed folders). */
  dirs: Record<string, true>;
}

export const useGit = create<GitState>()(() => ({
  repo: false,
  branch: null,
  files: {},
  dirs: {},
}));

let inFlight = false;
let timer: ReturnType<typeof setTimeout> | null = null;

export async function refreshGit() {
  if (inFlight || useStore.getState().auth !== 'in') return;
  inFlight = true;
  try {
    const res = await api.gitStatus();
    const dirs: Record<string, true> = {};
    for (const p of Object.keys(res.files)) {
      for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) dirs[p.slice(0, i)] = true;
    }
    useGit.setState({ repo: res.repo, branch: res.branch, files: res.files, dirs });
  } catch {
    /* git missing or transient error: keep the last state */
  } finally {
    inFlight = false;
  }
}

/** Coalesce bursts (saves, checkouts) into one status call. */
export function refreshGitSoon(delayMs = 800) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void refreshGit();
  }, delayMs);
}

onServerMessage((msg) => {
  if (msg.type === 'fs:changed') refreshGitSoon();
});

// Commits and checkouts in the terminal touch only .git, which is not watched: poll gently.
setInterval(() => {
  if (document.visibilityState === 'visible') void refreshGit();
}, 15_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshGitSoon(100);
});

export const GIT_LABELS: Record<GitStatusCode, string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  U: 'Untracked',
  C: 'Conflict',
};
