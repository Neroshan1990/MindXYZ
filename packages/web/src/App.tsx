import {
  Suspense,
  lazy,
  useEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { LoginPage } from './auth/LoginPage';
import { EditorPane } from './editor/EditorPane';
import { hasUnsavedChanges, saveDoc } from './editor/session';
import { Explorer } from './explorer/Explorer';
import { useGit } from './git';
import { Palette, openPalette } from './palette/Palette';
import { SearchPanel, focusSearch } from './search/SearchPanel';
import { checkSession, logout } from './session';
import { SettingsDialog, openSettings } from './settings/SettingsDialog';
import { getState, setState, useStore, type MobileView } from './store';
import { useConnection } from './sync';
import { PanelResizer, TerminalPanel } from './terminal/TerminalPanel';
import { focusTerminal, newTerminal, useTerminals } from './terminal/terminals';
import { TerminalTextSheet } from './terminal/TextSheet';
import { ContextMenu, Toasts } from './ui/ContextMenu';
import { DialogHost, confirmDialog } from './ui/dialogs';
import { FlowIcon, GearIcon, PlayIcon, SearchIcon } from './ui/icons';

// The agent panel (with its Markdown renderer) is its own chunk, loaded when first opened.
const AgentPanel = lazy(() =>
  import('./agent/AgentPanel').then((m) => ({ default: m.AgentPanel })),
);

const MOBILE_QUERY = '(max-width: 767.98px)';
const isMobileNow = () => matchMedia(MOBILE_QUERY).matches;

function useIsMobile() {
  return useSyncExternalStore((cb) => {
    const mq = matchMedia(MOBILE_QUERY);
    mq.addEventListener('change', cb);
    return () => mq.removeEventListener('change', cb);
  }, isMobileNow);
}

/**
 * Size the app to the *visual* viewport. iOS Safari does not shrink the layout viewport
 * when the soft keyboard opens, so without this the terminal and editor end up under it.
 */
function useVisualViewport() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const update = () => {
      root.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
      // Keyboard open: the visual viewport is much shorter than the window.
      root.classList.toggle('keyboard-open', vv.height < window.innerHeight * 0.8 && isMobileNow());
      if (vv.offsetTop > 0) window.scrollTo(0, 0); // undo iOS scrolling the page up
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
}

const NAV: { id: MobileView; label: string; icon: string }[] = [
  { id: 'files', label: 'Files', icon: '📁' },
  { id: 'editor', label: 'Editor', icon: '📝' },
  { id: 'terminal', label: 'Terminal', icon: '⌨️' },
  { id: 'search', label: 'Search', icon: '🔍' },
  { id: 'agent', label: 'Agent', icon: '✦' },
];

/** Ctrl+`: focus the active terminal, or open one. */
function toggleTerminal() {
  if (isMobileNow()) setState({ mobileView: 'terminal' });
  const { active } = useTerminals.getState();
  if (active) focusTerminal(active);
  else newTerminal();
}

/** Ctrl+Shift+F: show the search view and focus its input. */
function showSearch() {
  if (isMobileNow()) setState({ mobileView: 'search' });
  else setState({ sidebarView: 'search' });
  setTimeout(focusSearch);
}

export function App() {
  const auth = useStore((s) => s.auth);
  useVisualViewport();

  useEffect(() => {
    void checkSession();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const inTerminal = e.target instanceof Element && !!e.target.closest('.xterm');
      // Ctrl/Cmd+S saves the active tab instead of opening the browser's save dialog
      // (but inside a terminal it belongs to the shell).
      if (mod && e.key.toLowerCase() === 's' && !inTerminal) {
        e.preventDefault();
        const path = getState().activePath;
        if (path) void saveDoc(path);
      }
      if (getState().auth !== 'in') return;
      const key = e.key.toLowerCase();
      if (e.ctrlKey && e.key === '`') {
        e.preventDefault();
        toggleTerminal();
      } else if (mod && !e.shiftKey && key === 'p' && !inTerminal) {
        // In a terminal Ctrl+P is the shell's "previous command".
        e.preventDefault();
        openPalette('files');
      } else if (mod && e.shiftKey && key === 'f') {
        e.preventDefault();
        showSearch();
      } else if (mod && e.shiftKey && key === 'b') {
        e.preventDefault();
        openPalette('tasks');
      } else if (mod && e.key === ',') {
        e.preventDefault();
        openSettings();
      }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasUnsavedChanges()) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);

  return (
    <>
      {auth === 'checking' && <div className="splash">Loading…</div>}
      {auth === 'out' && <LoginPage />}
      {auth === 'offline' && <OfflineScreen />}
      {auth === 'in' && <Workbench />}
      {auth === 'in' && <Palette />}
      {auth === 'in' && <TerminalTextSheet />}
      <SettingsDialog />
      <DialogHost />
      <ContextMenu />
      <Toasts />
    </>
  );
}

function OfflineScreen() {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    await checkSession();
    setBusy(false);
  };

  // Keep trying while the screen is shown (the server is usually just restarting).
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void checkSession();
    }, 5000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="offline-screen">
      <div role="alert">
        <img src="/favicon.svg" alt="" width={40} height={40} />
        <h1>Can’t reach the server</h1>
        <p className="muted-text">
          {navigator.onLine
            ? 'The MindXYZ server is not responding. It may be restarting.'
            : 'This device is offline.'}{' '}
          MindXYZ keeps retrying and continues as soon as the server answers.
        </p>
        <button className="btn primary" disabled={busy} onClick={() => void retry()}>
          {busy ? 'Trying…' : 'Try again'}
        </button>
      </div>
    </div>
  );
}

async function confirmLogout(dirtyCount: number) {
  if (dirtyCount > 0) {
    const ok = await confirmDialog({
      title: 'Log out?',
      message: `${dirtyCount} file(s) have unsaved changes that will be lost.`,
      okLabel: 'Log out',
      danger: true,
    });
    if (!ok) return;
  }
  void logout();
}

function Workbench() {
  const isMobile = useIsMobile();
  const mobileView = useStore((s) => s.mobileView);
  const sidebarView = useStore((s) => s.sidebarView);
  const dirtyCount = useStore((s) => s.tabs.filter((t) => t.dirty).length);
  const terminalCount = useTerminals((s) => s.sessions.filter((t) => !t.exited).length);
  const panelHeight = useTerminals((s) => s.panelHeight);
  const ws = useConnection((s) => s.status);
  const branch = useGit((s) => s.branch);

  const sidebar = isMobile
    ? mobileView === 'search' || mobileView === 'agent'
      ? mobileView
      : 'files'
    : sidebarView;

  return (
    <div
      className="app"
      data-active={mobileView}
      data-sidebar={sidebar}
      style={{ '--panel-h': `${panelHeight}px` } as CSSProperties}
    >
      <header className="topbar">
        <span className="brand">MindXYZ</span>
        {branch && (
          <span className="status branch" title={`Git branch ${branch}`}>
            ⎇ {branch}
          </span>
        )}
        <span className="status" title={`Live updates: ${ws}`}>
          <span className={`dot ${ws === 'open' ? 'ok' : ws === 'closed' ? 'bad' : ''}`} />
          <span className="status-text">
            {ws === 'open' ? 'Connected' : ws === 'connecting' ? 'Connecting…' : 'Offline'}
          </span>
        </span>
        <div className="icon-buttons topbar-actions">
          <button
            title="Go to file (Ctrl+P)"
            aria-label="Go to file"
            onClick={() => openPalette('files')}
          >
            <SearchIcon />
          </button>
          <button
            title="Run task (Ctrl+Shift+B)"
            aria-label="Run task"
            onClick={() => openPalette('tasks')}
          >
            <PlayIcon />
          </button>
          <button
            title="Function flow: record how your app runs"
            aria-label="Function flow"
            onClick={() => void import('./flow/store').then((m) => m.openFlow())}
          >
            <FlowIcon />
          </button>
          <button title="Settings (Ctrl+,)" aria-label="Settings" onClick={openSettings}>
            <GearIcon />
          </button>
        </div>
        <button className="btn small" onClick={() => void confirmLogout(dirtyCount)}>
          Log out
        </button>
      </header>

      <nav className="activitybar" aria-label="Views">
        <button
          className={sidebarView === 'files' ? 'active' : ''}
          title="Explorer"
          aria-label="Explorer"
          onClick={() => setState({ sidebarView: 'files' })}
        >
          📁
        </button>
        <button
          className={sidebarView === 'search' ? 'active' : ''}
          title="Search (Ctrl+Shift+F)"
          aria-label="Search"
          onClick={() => setState({ sidebarView: 'search' })}
        >
          🔍
        </button>
        <button
          className={sidebarView === 'agent' ? 'active' : ''}
          title="Agent"
          aria-label="Agent"
          onClick={() => setState({ sidebarView: 'agent' })}
        >
          ✦
        </button>
      </nav>

      <aside className="sidebar pane" data-pane={sidebar}>
        {sidebar === 'files' ? (
          <Explorer />
        ) : sidebar === 'search' ? (
          <SearchPanel />
        ) : (
          <Suspense fallback={<p className="muted-text small agent-loading">Loading the agent…</p>}>
            <AgentPanel />
          </Suspense>
        )}
      </aside>

      <main className="editor pane" data-pane="editor">
        <EditorPane />
      </main>

      <section className="panel pane" data-pane="terminal">
        <PanelResizer />
        <TerminalPanel visible={!isMobile || mobileView === 'terminal'} />
      </section>

      <nav className="bottomnav" aria-label="Views">
        {NAV.map((p) => (
          <button
            key={p.id}
            className={mobileView === p.id ? 'active' : ''}
            onClick={() => setState({ mobileView: p.id })}
          >
            <span aria-hidden="true">{p.icon}</span>
            <span>
              {p.label}
              {p.id === 'editor' && dirtyCount > 0 ? ' •' : ''}
              {p.id === 'terminal' && terminalCount > 0 ? ` ${terminalCount}` : ''}
            </span>
          </button>
        ))}
      </nav>
    </div>
  );
}
