import { indentWithTab, redo, undo } from '@codemirror/commands';
import { openSearchPanel } from '@codemirror/search';
import {
  Compartment,
  EditorState,
  Prec,
  type Extension,
  type Text,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { indentUnit } from '@codemirror/language';
import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { ApiError } from '../api/client';
import { api } from '../api/endpoints';
import {
  errorMessage,
  findTab,
  getState,
  isWithin,
  notify,
  patchTab,
  hideFlowTab,
  setState,
  useStore,
  type Tab,
} from '../store';
import { isDark, onThemeChange, useSettings } from '../settings';
import { lspFileType } from '@mindxyz/shared';
import type * as LspModule from './lsp';
import { detectLanguage, loadLanguage } from './languages';

/**
 * One CodeMirror EditorView is shared by all tabs; each open file keeps its own
 * EditorState (document, undo history, selection), swapped in when the tab is shown.
 */
interface Doc {
  /** Mutable so a rename can update the path that closures (keymap, listener) see. */
  ref: { path: string };
  state: EditorState;
  /** Document as last loaded from / saved to disk, for the dirty check. */
  saved: Text;
}

const docs = new Map<string, Doc>();
let view: EditorView | null = null;
let viewPath: string | null = null;

const languageSlot = new Compartment();
const themeSlot = new Compartment();
const wrapSlot = new Compartment();
const tabSlot = new Compartment();
/** The language server plugin for this doc (editor/lsp.ts), when one serves it. */
const lspSlot = new Compartment();

const themeExt = (): Extension => (isDark() ? oneDark : []);
const wrapExt = (): Extension => (getState().wrap ? EditorView.lineWrapping : []);
const tabExt = (): Extension => {
  const n = useSettings.getState().tabSize;
  return [EditorState.tabSize.of(n), indentUnit.of(' '.repeat(n))];
};
/** Settings-driven slots; re-applied whenever a background doc is shown. */
const settingsEffects = () => [
  themeSlot.reconfigure(themeExt()),
  wrapSlot.reconfigure(wrapExt()),
  tabSlot.reconfigure(tabExt()),
];

const baseTheme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--editor-font-size)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.55' },
  '.cm-content': { paddingBottom: '40vh' }, // let the last lines scroll above the soft keyboard
  '.cm-gutters': { borderRight: '1px solid var(--border)' },
});

function extensions(ref: Doc['ref']): Extension[] {
  return [
    basicSetup,
    keymap.of([indentWithTab]),
    Prec.highest(
      keymap.of([
        {
          key: 'Mod-s',
          preventDefault: true,
          run: () => {
            void saveDoc(ref.path);
            return true;
          },
        },
      ]),
    ),
    languageSlot.of([]),
    themeSlot.of(themeExt()),
    wrapSlot.of(wrapExt()),
    tabSlot.of(tabExt()),
    lspSlot.of([]),
    baseTheme,
    EditorView.updateListener.of((u) => {
      const doc = docs.get(ref.path);
      if (!doc) return;
      doc.state = u.state;
      if (u.docChanged) updateDirty(ref.path, doc);
    }),
  ];
}

function updateDirty(path: string, doc: Doc) {
  const dirty = !doc.state.doc.eq(doc.saved);
  if (findTab(path)?.dirty !== dirty) patchTab(path, { dirty });
}

/** Apply a transaction to a doc, through the view if the doc is currently shown. */
function apply(path: string, tr: Transaction) {
  const doc = docs.get(path);
  if (!doc) return;
  if (view && viewPath === path) {
    view.dispatch(tr); // the update listener stores the new state
  } else {
    doc.state = tr.state;
    if (tr.docChanged) updateDirty(path, doc);
  }
}

function applySpec(path: string, spec: TransactionSpec) {
  const doc = docs.get(path);
  if (doc) apply(path, doc.state.update(spec));
}

function createDoc(path: string, content: string, etag: string) {
  const ref = { path };
  // Keep Windows line endings intact: with an explicit separator, sliceDoc() writes CRLF back.
  const lineSep = content.includes('\r\n') ? [EditorState.lineSeparator.of('\r\n')] : [];
  const state = EditorState.create({ doc: content, extensions: [...lineSep, ...extensions(ref)] });
  docs.set(path, { ref, state, saved: state.doc });
  patchTab(path, { status: 'ready', etag, dirty: false, conflict: null });

  loadLanguage(detectLanguage(path))
    .then((lang) => applySpec(ref.path, { effects: languageSlot.reconfigure(lang) }))
    .catch(() => {
      /* fall back to plain text */
    });
  if (lspFileType(path)) withLsp((lsp) => lsp.attachDoc(ref.path));
}

/** Runs fn with the language server client, loading it on first use. */
function withLsp(fn: (lsp: typeof LspModule) => unknown) {
  import('./lsp').then(fn).catch(() => {
    /* no language features; the editor works without them */
  });
}

// ---------------------------------------------------------------- for the language server client

/** A doc's current state (unsaved edits included); null when it is not open as text. */
export const docState = (path: string): EditorState | null => docs.get(path)?.state ?? null;

/** Change a doc, shown or not. */
export const updateDoc = (path: string, spec: TransactionSpec) => applySpec(path, spec);

/** Put the language server plugin into a doc (or take it out with []). */
export const setLspExtension = (path: string, ext: Extension) =>
  applySpec(path, { effects: lspSlot.reconfigure(ext) });

/** Replace a doc's content with what is on disk, keeping undo history and cursor. */
function replaceContent(path: string, content: string, etag: string) {
  const doc = docs.get(path);
  if (!doc) return createDoc(path, content, etag);
  const tr = doc.state.update({ changes: { from: 0, to: doc.state.doc.length, insert: content } });
  doc.saved = tr.newDoc;
  apply(path, tr);
  patchTab(path, { etag, dirty: false, conflict: null });
}

// ---------------------------------------------------------------- view lifecycle

export function attachView(parent: HTMLElement) {
  view = new EditorView({ parent });
  viewPath = null;
}

export function detachView() {
  view?.destroy();
  view = null;
  viewPath = null;
}

/** Show a doc in the view (called when the active tab changes or finishes loading). */
export function showDoc(path: string) {
  const doc = docs.get(path);
  if (!view || !doc) return;
  if (viewPath !== path || view.state !== doc.state) {
    view.setState(doc.state);
    viewPath = path;
  }
  // Theme, wrap and tab size may have changed while this doc was in the background.
  view.dispatch({ effects: settingsEffects() });
  const reveal = pendingReveal.get(path);
  if (reveal) {
    pendingReveal.delete(path);
    applyReveal(reveal);
  }
  view.requestMeasure();
}

// ---------------------------------------------------------------- jump to location

interface Location {
  /** 1-based line. */
  line: number;
  /** 0-based character columns within the line. */
  from: number;
  to: number;
}

/** Selections waiting for their doc to be shown (scrolling needs the view). */
const pendingReveal = new Map<string, Location>();

function applyReveal(loc: Location) {
  if (!view) return;
  const doc = view.state.doc;
  const line = doc.line(Math.min(Math.max(1, loc.line), doc.lines));
  const anchor = Math.min(line.from + loc.from, line.to);
  const head = Math.min(line.from + loc.to, line.to);
  view.dispatch({
    selection: { anchor, head },
    effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
  });
  if (!isMobile()) view.focus(); // on phones focusing would pop up the keyboard
}

/** The shared editor view (null before the editor pane mounts). */
export const editorView = () => view;

/** Open a file and select a range in it (search results, go to line). */
export async function openAt(path: string, loc: Location) {
  pendingReveal.set(path, loc);
  await openFile(path);
  if (viewPath === path && view && docs.get(path)?.state === view.state) {
    pendingReveal.delete(path);
    applyReveal(loc);
  }
}

export function focusEditor() {
  view?.focus();
}

export function remeasure() {
  view?.requestMeasure();
}

export function runCommand(cmd: 'undo' | 'redo' | 'search') {
  if (!view) return;
  if (cmd === 'undo') undo(view);
  else if (cmd === 'redo') redo(view);
  else openSearchPanel(view);
  view.focus();
}

onThemeChange(() => view?.dispatch({ effects: themeSlot.reconfigure(themeExt()) }));
useSettings.subscribe((s, prev) => {
  if (s.tabSize !== prev.tabSize) view?.dispatch({ effects: tabSlot.reconfigure(tabExt()) });
});
useStore.subscribe((s, prev) => {
  if (s.wrap !== prev.wrap) view?.dispatch({ effects: wrapSlot.reconfigure(wrapExt()) });
});

// ---------------------------------------------------------------- file operations

const isMobile = () => matchMedia('(max-width: 767.98px)').matches;

/** Open a file in a tab (or switch to it). */
export async function openFile(
  path: string,
  opts: { activate?: boolean; restoring?: boolean } = {},
) {
  const activate = opts.activate ?? true;
  if (activate) hideFlowTab();
  if (findTab(path)) {
    if (activate) setState({ activePath: path, ...(isMobile() ? { mobileView: 'editor' } : {}) });
    return;
  }
  const tab: Tab = {
    path,
    status: 'loading',
    etag: null,
    dirty: false,
    saving: false,
    conflict: null,
    diff: null,
  };
  setState((s) => ({
    tabs: [...s.tabs, tab],
    ...(activate
      ? { activePath: path, ...(isMobile() ? { mobileView: 'editor' as const } : {}) }
      : {}),
  }));

  try {
    const file = await api.read(path);
    if (!findTab(path)) return; // closed while loading
    if (file.content === null) {
      patchTab(path, { status: file.binary ? 'binary' : 'tooLarge', etag: file.etag });
    } else {
      createDoc(path, file.content, file.etag);
    }
  } catch (err) {
    if (opts.restoring && err instanceof ApiError && err.status === 404) return closeDoc(path);
    patchTab(path, { status: 'error', error: errorMessage(err) });
  }
}

export async function saveDoc(path: string, opts: { force?: boolean } = {}) {
  const doc = docs.get(path);
  const tab = findTab(path);
  if (!doc || !tab || tab.saving) return;
  if (!tab.dirty && !tab.conflict && !opts.force) return;

  const snapshot = doc.state;
  patchTab(path, { saving: true });
  try {
    const res = await api.write({
      path,
      content: snapshot.sliceDoc(),
      etag: tab.etag,
      force: opts.force,
    });
    const current = doc.ref.path; // may have been renamed meanwhile
    doc.saved = snapshot.doc;
    patchTab(current, {
      etag: res.etag,
      saving: false,
      conflict: null,
      dirty: !doc.state.doc.eq(snapshot.doc),
    });
  } catch (err) {
    const current = doc.ref.path;
    patchTab(current, { saving: false });
    if (err instanceof ApiError && err.status === 409) {
      patchTab(current, { conflict: err.body.etag === null ? 'deleted' : 'changed' });
    } else {
      notify(`Could not save ${current}: ${errorMessage(err)}`, 'error');
    }
  }
}

/** Discard local edits and load the version on disk. */
export async function reloadDoc(path: string) {
  try {
    const file = await api.read(path);
    if (file.content === null) {
      docs.delete(path);
      patchTab(path, {
        status: file.binary ? 'binary' : 'tooLarge',
        etag: file.etag,
        conflict: null,
      });
    } else {
      replaceContent(path, file.content, file.etag);
    }
    patchTab(path, { diff: null });
  } catch (err) {
    notify(`Could not reload ${path}: ${errorMessage(err)}`, 'error');
  }
}

/**
 * Called when the watcher reports a change to an open file. Silently refreshes clean
 * tabs; flags a conflict on tabs with unsaved edits.
 */
export async function checkDisk(path: string) {
  const tab = findTab(path);
  if (!tab || tab.saving) return;
  let file;
  try {
    file = await api.read(path);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) patchTab(path, { conflict: 'deleted' });
    return;
  }
  const now = findTab(path);
  if (!now || now.saving) return;
  if (file.etag === now.etag) {
    if (now.conflict === 'deleted') patchTab(path, { conflict: null });
    return;
  }
  if (now.status !== 'ready') {
    if (file.content !== null && now.status !== 'loading') createDoc(path, file.content, file.etag);
    else patchTab(path, { etag: file.etag });
    return;
  }
  if (now.dirty || now.conflict) patchTab(path, { conflict: 'changed' });
  else if (file.content !== null) replaceContent(path, file.content, file.etag);
}

export function closeDoc(path: string) {
  if (docs.has(path) && lspFileType(path)) withLsp((lsp) => lsp.closeFile(path));
  docs.delete(path);
  if (viewPath === path) viewPath = null;
  setState((s) => {
    const i = s.tabs.findIndex((t) => t.path === path);
    const tabs = s.tabs.filter((t) => t.path !== path);
    let activePath = s.activePath;
    if (activePath === path) activePath = (tabs[i] ?? tabs[i - 1])?.path ?? null;
    return { tabs, activePath };
  });
}

/** Keep tabs in sync after a file or folder was renamed from the explorer. */
export function renamePath(from: string, to: string) {
  const move = (p: string) => (isWithin(p, from) ? to + p.slice(from.length) : p);
  const reattach: [string, string][] = [];
  for (const [path, doc] of [...docs]) {
    if (!isWithin(path, from)) continue;
    docs.delete(path);
    doc.ref.path = move(path);
    docs.set(doc.ref.path, doc);
    reattach.push([path, doc.ref.path]);
  }
  // The language server knows files by path: close the old one, open the new one.
  if (reattach.length > 0) {
    withLsp((lsp) => {
      for (const [old, now] of reattach) {
        if (lspFileType(old)) lsp.closeFile(old);
        if (lspFileType(now)) void lsp.attachDoc(now);
        else setLspExtension(now, []);
      }
    });
  }
  if (viewPath) viewPath = move(viewPath);
  setState((s) => ({
    tabs: s.tabs.map((t) => (isWithin(t.path, from) ? { ...t, path: move(t.path) } : t)),
    activePath: s.activePath ? move(s.activePath) : null,
  }));
}

/** After deleting from the explorer: close clean tabs, keep dirty ones flagged as deleted. */
export function removePath(path: string) {
  for (const tab of getState().tabs) {
    if (!isWithin(tab.path, path)) continue;
    if (tab.dirty) patchTab(tab.path, { conflict: 'deleted' });
    else closeDoc(tab.path);
  }
}

export const hasUnsavedChanges = () => getState().tabs.some((t) => t.dirty);

// ---------------------------------------------------------------- diff view

/** Theme, wrap and tab size of the main editor, for the diff view to match it. */
export const editorLook = (): Extension[] => [themeExt(), wrapExt(), tabExt(), baseTheme];

/** The editor's current text for a file (unsaved edits included). */
export const docText = (path: string): string | null => docs.get(path)?.state.sliceDoc() ?? null;

/** Compare the editor's text with the file in the last commit. */
export async function openHeadDiff(path: string) {
  const tab = findTab(path);
  if (tab?.status !== 'ready') {
    notify('Only text files open in the editor can be compared.', 'error');
    return;
  }
  try {
    const res = await api.gitFile(path);
    if (!res.repo) notify('This file is not in a git repository.');
    else if (!res.tracked) notify('This file is new: it is not in the last commit yet.');
    else if (res.content === null)
      notify('The committed version is binary or too large to compare.');
    else patchTab(path, { diff: { kind: 'head', original: res.content, etag: null } });
  } catch (err) {
    notify(`Could not compare ${path}: ${errorMessage(err)}`, 'error');
  }
}

/** After a save conflict: compare the editor's text with what is on disk now. */
export async function openDiskDiff(path: string) {
  try {
    const file = await api.read(path);
    if (file.content === null) {
      notify('The file on disk is now binary or too large to compare.', 'error');
      return;
    }
    patchTab(path, { diff: { kind: 'disk', original: file.content, etag: file.etag } });
  } catch (err) {
    notify(`Could not read ${path}: ${errorMessage(err)}`, 'error');
  }
}

export function closeDiff(path: string) {
  patchTab(path, { diff: null });
}

/**
 * Finish a conflict: the merged text replaces the editor's (undo still works), based on the disk
 * version the merge was made against, then it is saved. If that version changed again meanwhile
 * the save reports a new conflict.
 */
export async function saveMerged(path: string, merged: string) {
  const doc = docs.get(path);
  const diff = findTab(path)?.diff;
  if (!doc || diff?.kind !== 'disk') return;
  const tr = doc.state.update({ changes: { from: 0, to: doc.state.doc.length, insert: merged } });
  doc.saved = doc.state.toText(diff.original);
  apply(path, tr);
  patchTab(path, {
    etag: diff.etag,
    conflict: null,
    diff: null,
    dirty: !tr.newDoc.eq(doc.saved),
  });
  await saveDoc(path);
}
