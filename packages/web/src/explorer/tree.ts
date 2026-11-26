import { ApiError } from '../api/client';
import { api } from '../api/endpoints';
import { errorMessage, getState, isWithin, setState } from '../store';

const omitWithin = <T>(rec: Record<string, T>, dir: string): Record<string, T> =>
  Object.fromEntries(Object.entries(rec).filter(([k]) => !isWithin(k, dir)));

export async function loadDir(dir: string) {
  try {
    const entries = await api.list(dir);
    setState((s) => {
      const { [dir]: _, ...dirErrors } = s.dirErrors;
      return { dirs: { ...s.dirs, [dir]: entries }, dirErrors };
    });
  } catch (err) {
    if (dir !== '' && err instanceof ApiError && err.status === 404) return pruneDir(dir);
    setState((s) => ({ dirErrors: { ...s.dirErrors, [dir]: errorMessage(err) } }));
  }
}

/** Forget a directory (and everything below it) that no longer exists. */
export function pruneDir(dir: string) {
  setState((s) => ({
    dirs: omitWithin(s.dirs, dir),
    expanded: omitWithin(s.expanded, dir),
    dirErrors: omitWithin(s.dirErrors, dir),
  }));
}

export function expandDir(dir: string) {
  const s = getState();
  if (dir !== '' && !s.expanded[dir]) setState({ expanded: { ...s.expanded, [dir]: true } });
  if (!s.dirs[dir]) void loadDir(dir);
}

export function toggleDir(dir: string) {
  const s = getState();
  if (s.expanded[dir]) {
    const { [dir]: _, ...expanded } = s.expanded;
    setState({ expanded });
  } else {
    expandDir(dir);
  }
}

export function collapseAll() {
  setState({ expanded: {} });
}

/** Directories currently visible in the tree: the root plus expanded dirs whose ancestors are expanded. */
export function visibleDirs(): string[] {
  const { expanded } = getState();
  const visible = (d: string) => {
    let i = d.indexOf('/');
    while (i >= 0) {
      if (!expanded[d.slice(0, i)]) return false;
      i = d.indexOf('/', i + 1);
    }
    return true;
  };
  return ['', ...Object.keys(expanded).filter(visible)];
}

export function refreshVisible() {
  for (const dir of visibleDirs()) void loadDir(dir);
}
