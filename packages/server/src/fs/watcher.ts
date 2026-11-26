import { watch, type FSWatcher } from 'chokidar';
import type { PathGuard } from './pathGuard';
import { TEMP_FILE_RE } from './routes';

export type FsEventKind = 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';
const KINDS: FsEventKind[] = ['add', 'change', 'unlink', 'addDir', 'unlinkDir'];

/**
 * Errors that mean watching has stopped working, rather than one watched folder going away:
 * ENOSPC is "System limit for number of file watchers reached" (fs.inotify.max_user_watches,
 * shared by every process of this user), EMFILE is out of file descriptors.
 */
export const WATCH_LIMIT_ERRORS = new Set(['ENOSPC', 'EMFILE']);

export interface WatchFailure {
  code: string;
  message: string;
}

/**
 * Watches only the directories clients have open (non-recursive, depth 0), reference
 * counted across clients. Watching the whole workspace recursively would exhaust inotify
 * watches on large trees such as node_modules.
 */
export class DirWatcher {
  private readonly refs = new Map<string, number>();
  private readonly watcher: FSWatcher;
  /** Set once watching hit a system limit; clients then poll instead. */
  failure: WatchFailure | null = null;

  constructor(
    private readonly guard: PathGuard,
    onEvent: (relPath: string, kind: FsEventKind) => void,
    private readonly onFailure: (failure: WatchFailure) => void = () => {},
  ) {
    this.watcher = watch([], {
      ignoreInitial: true,
      depth: 0,
      ignored: (p: string) => TEMP_FILE_RE.test(p),
    });
    for (const kind of KINDS) {
      this.watcher.on(kind, (p: string) => {
        if (this.guard.isInside(p)) onEvent(this.guard.toRel(p), kind);
      });
    }
    this.watcher.on('error', (err: unknown) => this.handleError(err));
  }

  /** Public for tests: chokidar reports watch failures through its 'error' event. */
  handleError(err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // Other errors are e.g. a watched dir being deleted; unlinkDir already reported it.
    if (!code || !WATCH_LIMIT_ERRORS.has(code)) return;
    if (this.failure) return; // report once; it stays failed until the process restarts
    this.failure = {
      code,
      message:
        code === 'ENOSPC'
          ? 'The system limit for file watchers was reached (fs.inotify.max_user_watches).'
          : 'The server ran out of file descriptors for watching files.',
    };
    this.onFailure(this.failure);
  }

  add(absDir: string) {
    const n = this.refs.get(absDir) ?? 0;
    if (n === 0) this.watcher.add(absDir);
    this.refs.set(absDir, n + 1);
  }

  remove(absDir: string) {
    const n = this.refs.get(absDir);
    if (n === undefined) return;
    if (n <= 1) {
      this.refs.delete(absDir);
      this.watcher.unwatch(absDir);
    } else {
      this.refs.set(absDir, n - 1);
    }
  }

  get watchedCount() {
    return this.refs.size;
  }

  close() {
    return this.watcher.close();
  }
}
