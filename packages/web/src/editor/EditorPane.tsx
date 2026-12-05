import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { api } from '../api/endpoints';
import { download } from '../explorer/actions';
import { openPalette } from '../palette/Palette';
import {
  baseName,
  errorMessage,
  hideFlowTab,
  notify,
  setState,
  useStore,
  type Tab,
} from '../store';
import { confirmDialog } from '../ui/dialogs';
import { CloseIcon, FlowIcon } from '../ui/icons';
import { LANGUAGE_LABELS, detectLanguage, type LanguageId } from './languages';

// The Function flow view (graph, timeline) is its own chunk, loaded when first shown.
const FlowPane = lazy(() => import('../flow/FlowPane').then((m) => ({ default: m.FlowPane })));

/** Files the code graph outlines, for "Show call flow". */
const FLOW_LANGUAGES = new Set<LanguageId>([
  'javascript',
  'typescript',
  'jsx',
  'tsx',
  'python',
  'go',
  'rust',
  'java',
  'cpp',
]);
import { DiffPane } from './DiffPane';
import { serverLabel, useLsp } from './lspStatus';
import {
  attachView,
  closeDiff,
  closeDoc,
  detachView,
  openDiskDiff,
  openHeadDiff,
  reloadDoc,
  remeasure,
  runCommand,
  saveDoc,
  showDoc,
} from './session';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const isImage = (path: string) => IMAGE_EXT.test(path);

async function requestClose(tab: Tab) {
  if (tab.dirty) {
    const ok = await confirmDialog({
      title: 'Discard unsaved changes?',
      message: `${tab.path} has changes that have not been saved.`,
      okLabel: 'Discard',
      danger: true,
    });
    if (!ok) return;
  }
  closeDoc(tab.path);
}

export function EditorPane() {
  const tabs = useStore((s) => s.tabs);
  const activePath = useStore((s) => s.activePath);
  const mobileView = useStore((s) => s.mobileView);
  const flowTab = useStore((s) => s.flowTab);
  const fileTab = tabs.find((t) => t.path === activePath);
  // The Flow tab is shown when picked, or when it is the only tab left.
  const flowShown = flowTab === 'shown' || (flowTab === 'open' && !fileTab);
  const active = flowShown ? undefined : fileTab;
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    attachView(hostRef.current!);
    return detachView;
  }, []);

  useEffect(() => {
    if (active?.status === 'ready') showDoc(active.path);
  }, [active?.path, active?.status]);

  // The pane is display:none on mobile while another view is shown; re-measure on return.
  // The same after the diff view, which hides the editor while it is open.
  const diff = active?.status === 'ready' ? active.diff : null;
  useEffect(() => {
    if (!diff) remeasure();
  }, [mobileView, diff, flowShown]);

  return (
    <div className="editor-pane">
      {(tabs.length > 0 || flowTab !== 'closed') && (
        <TabBar
          tabs={tabs}
          activePath={flowShown ? null : activePath}
          flowTab={flowTab}
          flowShown={flowShown}
        />
      )}
      {active && <Toolbar tab={active} />}
      {active?.conflict && !diff && <ConflictBanner tab={active} />}
      {active?.status === 'ready' && !diff && <TrustBanner path={active.path} />}
      <div className="editor-body">
        <div ref={hostRef} className="cm-host" hidden={active?.status !== 'ready' || !!diff} />
        {active && diff && <DiffPane key={active.path} tab={active} diff={diff} />}
        {flowShown && (
          <Suspense fallback={<div className="editor-msg">Loading…</div>}>
            <FlowPane />
          </Suspense>
        )}
        {!active && !flowShown && (
          <div className="editor-msg">
            <p>No file open.</p>
            <p className="muted-text">
              Pick a file in the explorer, or press Ctrl+P to go to a file. Ctrl+S saves.
            </p>
            <button className="btn" onClick={() => openPalette('files')}>
              Go to file…
            </button>
          </div>
        )}
        {active?.status === 'loading' && <div className="editor-msg">Loading…</div>}
        {(active?.status === 'binary' || active?.status === 'tooLarge') &&
          (isImage(active.path) && active.status === 'binary' ? (
            <div className="image-preview">
              <img
                src={`${api.rawUrl(active.path)}&v=${active.etag ?? ''}`}
                alt={baseName(active.path)}
              />
            </div>
          ) : (
            <div className="editor-msg">
              <p>
                {active.status === 'binary'
                  ? 'This is a binary file and cannot be edited as text.'
                  : 'This file is larger than 5 MB and is not opened in the editor.'}
              </p>
              <button className="btn" onClick={() => download(active.path)}>
                Download
              </button>
            </div>
          ))}
        {active?.status === 'error' && (
          <div className="editor-msg error">
            <p>Could not open this file: {active.error}</p>
            <button className="btn" onClick={() => closeDoc(active.path)}>
              Close tab
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function TabBar({
  tabs,
  activePath,
  flowTab,
  flowShown,
}: {
  tabs: Tab[];
  activePath: string | null;
  flowTab: 'closed' | 'shown' | 'open';
  flowShown: boolean;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current
      ?.querySelector('.tab.active')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activePath, flowShown]);

  const pick = (path: string) => {
    hideFlowTab();
    setState({ activePath: path });
  };

  return (
    <div className="tabbar" role="tablist" ref={listRef}>
      {flowTab !== 'closed' && (
        <div
          role="tab"
          aria-selected={flowShown}
          tabIndex={0}
          className={`tab flow-tab${flowShown ? ' active' : ''}`}
          title="Function flow"
          onClick={() => setState({ flowTab: 'shown' })}
          onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setState({ flowTab: 'shown' })}
        >
          <FlowIcon className="tab-icon" />
          <span className="tab-name">Flow</span>
          <button
            className="tab-close"
            aria-label="Close Function flow"
            onClick={(e) => {
              e.stopPropagation();
              setState({ flowTab: 'closed' });
            }}
          >
            <CloseIcon className="x" />
          </button>
        </div>
      )}
      {tabs.map((t) => (
        <div
          key={t.path}
          role="tab"
          aria-selected={t.path === activePath}
          tabIndex={0}
          className={`tab${t.path === activePath ? ' active' : ''}${t.dirty ? ' dirty' : ''}`}
          title={t.path}
          onClick={() => pick(t.path)}
          onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && pick(t.path)}
          onAuxClick={(e) => e.button === 1 && void requestClose(t)}
        >
          <span className="tab-name">{baseName(t.path)}</span>
          {t.conflict && (
            <span className="tab-warn" title="Changed on disk">
              !
            </span>
          )}
          <button
            className="tab-close"
            aria-label={`Close ${baseName(t.path)}`}
            onClick={(e) => {
              e.stopPropagation();
              void requestClose(t);
            }}
          >
            <span className="dirty-dot" aria-hidden />
            <CloseIcon className="x" />
          </button>
        </div>
      ))}
    </div>
  );
}

function Toolbar({ tab }: { tab: Tab }) {
  const wrap = useStore((s) => s.wrap);
  const ready = tab.status === 'ready';
  const hasServer = useLsp((s) => !!s.attached[tab.path]);
  return (
    <div className="toolbar">
      <span className="crumbs" title={tab.path}>
        {tab.path}
      </span>
      <span className="toolbar-status">
        {[
          tab.saving ? 'Saving…' : tab.dirty ? 'Unsaved' : '',
          LANGUAGE_LABELS[detectLanguage(tab.path)],
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
      <LspChip path={tab.path} />
      <div className="icon-buttons">
        <button disabled={!ready} title="Undo" aria-label="Undo" onClick={() => runCommand('undo')}>
          ↶
        </button>
        <button disabled={!ready} title="Redo" aria-label="Redo" onClick={() => runCommand('redo')}>
          ↷
        </button>
        <button
          disabled={!ready}
          title="Find (Ctrl+F)"
          aria-label="Find"
          onClick={() => runCommand('search')}
        >
          ⌕
        </button>
        <button
          className={wrap ? 'on' : ''}
          title="Toggle word wrap"
          aria-label="Word wrap"
          aria-pressed={wrap}
          onClick={() => setState({ wrap: !wrap })}
        >
          ↩
        </button>
        <button
          className={tab.diff ? 'on' : ''}
          disabled={!ready || tab.diff?.kind === 'disk'}
          title="Compare with the last commit"
          aria-label="Compare with the last commit"
          aria-pressed={!!tab.diff}
          onClick={() => (tab.diff ? closeDiff(tab.path) : void openHeadDiff(tab.path))}
        >
          ±
        </button>
        {ready && FLOW_LANGUAGES.has(detectLanguage(tab.path)) && (
          <button
            title="Show call flow: what the function at the cursor may call"
            aria-label="Show call flow"
            onClick={() => void import('../flow/store').then((m) => m.showFlowFromCursor(tab.path))}
          >
            ⇶
          </button>
        )}
        {hasServer && ready && (
          <button
            title="Code actions: definition, references, rename, quick fix, format"
            aria-label="Code actions"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              void import('./lsp').then((m) => m.openCodeMenu(r.left, r.bottom + 4));
            }}
          >
            ƒ
          </button>
        )}
        <button
          className="save"
          disabled={!ready || tab.saving || (!tab.dirty && !tab.conflict)}
          title="Save (Ctrl+S)"
          onClick={() => void saveDoc(tab.path)}
        >
          Save
        </button>
      </div>
    </div>
  );
}

function ConflictBanner({ tab }: { tab: Tab }) {
  if (tab.conflict === 'deleted') {
    return (
      <div className="banner warn" role="alert">
        <span>This file was deleted on disk.</span>
        {tab.status === 'ready' && (
          <button className="btn" onClick={() => void saveDoc(tab.path, { force: true })}>
            Save to recreate
          </button>
        )}
        <button className="btn" onClick={() => closeDoc(tab.path)}>
          Close tab
        </button>
      </div>
    );
  }
  return (
    <div className="banner warn" role="alert">
      <span>
        {tab.dirty
          ? 'The file changed on disk and you have unsaved changes.'
          : 'The file changed on disk.'}
      </span>
      {tab.status === 'ready' && (
        <button className="btn" onClick={() => void openDiskDiff(tab.path)}>
          Compare…
        </button>
      )}
      <button className="btn" onClick={() => void reloadDoc(tab.path)}>
        {tab.dirty ? 'Discard mine, reload' : 'Reload'}
      </button>
      <button className="btn danger" onClick={() => void saveDoc(tab.path, { force: true })}>
        Overwrite with mine
      </button>
    </div>
  );
}

/** The language server of the file: its state, with details on hover. */
function LspChip({ path }: { path: string }) {
  const att = useLsp((s) => s.attached[path]);
  const server = useLsp((s) => (att ? s.servers[att.key] : undefined));
  const label = serverLabel(server);
  if (!att || !server || !label) return null;
  const title = [
    server.detail,
    server.mode === 'safe' ? "Safe mode: the project's own code is never run" : 'Trusted project',
    server.memoryMb !== null ? `${server.memoryMb} MB` : null,
    server.error,
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <span
      className="lsp-chip"
      data-state={server.state}
      title={title}
      aria-label={`Language server: ${label}`}
    >
      {label}
      {server.mode === 'trusted' ? ' · trusted' : ''}
    </span>
  );
}

/** Projects whose "trust" offer was dismissed in this session. */
const dismissedTrust = new Set<string>();

/**
 * With code execution allowed in Settings, an untrusted project's servers still run in safe mode;
 * offer to trust the project (its own TypeScript and plugins, build scripts).
 */
function TrustBanner({ path }: { path: string }) {
  const att = useLsp((s) => s.attached[path]);
  const server = useLsp((s) => (att ? s.servers[att.key] : undefined));
  const [, rerender] = useState(0);
  const [busy, setBusy] = useState(false);
  if (!att?.canTrust || !server || server.mode !== 'safe' || dismissedTrust.has(att.project)) {
    return null;
  }
  const name = att.project || 'the workspace';
  const trust = async () => {
    setBusy(true);
    try {
      await api.setCodeTrust(att.project, true);
      notify(`Trusted ${name}: its language server restarts with the project's own tools.`);
    } catch (err) {
      notify(`Could not trust ${name}: ${errorMessage(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="banner info" role="status" aria-label="Project trust">
      <span>
        Safe mode for <b>{name}</b>: its language server does not run the project&apos;s own code
        (its own TypeScript and plugins, or its Python environment). Trust it only if you trust its
        code.
      </span>
      <button className="btn" disabled={busy} onClick={() => void trust()}>
        Trust project
      </button>
      <button
        className="btn"
        onClick={() => {
          dismissedTrust.add(att.project);
          rerender((n) => n + 1);
        }}
      >
        Not now
      </button>
    </div>
  );
}
