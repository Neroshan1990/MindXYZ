import {
  LSPClient,
  LSPPlugin,
  Workspace,
  formatDocument,
  hoverTooltips,
  serverCompletion,
  serverDiagnostics,
  signatureHelp,
  type Transport,
  type WorkspaceFile,
  type WorkspaceMapping,
} from '@codemirror/lsp-client';
import { setDiagnostics, type Diagnostic } from '@codemirror/lint';
import { ChangeSet, Prec, type Text } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import {
  lspPath,
  lspUri,
  type LspAttachment,
  type ServerMessage,
  type TextMatch,
} from '@mindxyz/shared';
import { showReferences } from '../search/SearchPanel';
import { errorMessage, notify } from '../store';
import { openMenu } from '../ui/ContextMenu';
import { promptDialog } from '../ui/dialogs';
import { isConnected, onConnected, onServerMessage, sendMessage } from '../sync';
import { forgetAttached, setAttached } from './lspStatus';
import { docState, editorView, openAt, openFile, setLspExtension, updateDoc } from './session';

/**
 * Language servers in the editor (Phase 13a), through the workspace host over /ws. One LSPClient
 * per server (language and project). MindXYZ shows every tab in one shared EditorView, swapping
 * states; the client's own workspace would close a file whenever its tab is hidden, so this one
 * keeps files open until their tab closes and catches up on changes made while hidden.
 */

type Position = { line: number; character: number };
type Range = { start: Position; end: Position };

/** A JSON-RPC message for one server, over the shared /ws connection. */
class WsTransport implements Transport {
  private readonly handlers = new Set<(value: string) => void>();
  constructor(private readonly key: string) {}

  send(message: string) {
    if (!isConnected()) {
      // Requests fail at once (the client reports it); notifications are replayed on reconnect.
      if (message.startsWith('{"jsonrpc":"2.0","id":') && message.includes('"method"')) {
        throw new Error('Not connected to the server');
      }
      return;
    }
    sendMessage({ type: 'lsp:msg', key: this.key, message });
  }
  subscribe(handler: (value: string) => void) {
    this.handlers.add(handler);
  }
  unsubscribe(handler: (value: string) => void) {
    this.handlers.delete(handler);
  }
  deliver(message: string) {
    for (const h of this.handlers) h(message);
  }
}

class TabFile implements WorkspaceFile {
  constructor(
    readonly uri: string,
    readonly languageId: string,
    public version: number,
    public doc: Text,
    public view: EditorView | null,
  ) {}
  getView() {
    return this.view;
  }
}

/** A change set that replaces all of `from` with `to`. */
const replaceAll = (from: Text, to: Text) =>
  ChangeSet.of([{ from: 0, to: from.length, insert: to }], from.length);

class TabsWorkspace extends Workspace {
  files: TabFile[] = [];
  private readonly versions = new Map<string, number>();

  private nextVersion(uri: string) {
    const v = (this.versions.get(uri) ?? 0) + 1;
    this.versions.set(uri, v);
    return v;
  }

  syncFiles() {
    const out: { file: TabFile; prevDoc: Text; changes: ChangeSet }[] = [];
    for (const file of this.files) {
      const plugin = file.view ? LSPPlugin.get(file.view) : null;
      let current: Text;
      let changes: ChangeSet;
      if (plugin && plugin.uri === file.uri) {
        current = plugin.view.state.doc;
        // A plugin made when the tab was shown again starts from that moment; anything changed
        // while hidden is sent as the whole text.
        changes =
          plugin.syncedDoc === file.doc
            ? plugin.unsyncedChanges
            : current.eq(file.doc)
              ? ChangeSet.empty(file.doc.length)
              : replaceAll(file.doc, current);
        plugin.clear();
      } else {
        const path = lspPath(file.uri);
        const state = path === null ? null : docState(path);
        if (!state) continue;
        current = state.doc;
        changes =
          current === file.doc || current.eq(file.doc)
            ? ChangeSet.empty(file.doc.length)
            : replaceAll(file.doc, current);
      }
      if (changes.empty) {
        file.doc = current;
        continue;
      }
      out.push({ file, prevDoc: file.doc, changes });
      file.doc = current;
      file.version = this.nextVersion(file.uri);
    }
    return out;
  }

  openFile(uri: string, languageId: string, view: EditorView) {
    const known = this.getFile(uri) as TabFile | null;
    if (known) {
      known.view = view; // shown again: still open on the server
      return;
    }
    const file = new TabFile(uri, languageId, this.nextVersion(uri), view.state.doc, view);
    this.files.push(file);
    this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView) {
    const file = this.getFile(uri) as TabFile | null;
    if (file?.view === view) file.view = null; // hidden, not closed
  }

  /** The tab closed: now the file is closed for the server. */
  closeTab(uri: string) {
    if (!this.getFile(uri)) return;
    this.files = this.files.filter((f) => f.uri !== uri);
    this.client.didClose(uri);
  }

  /** (Re)connected: open every file again with what the editor holds now. */
  override connected() {
    for (const file of this.files) {
      const path = lspPath(file.uri);
      const state = path === null ? null : docState(path);
      if (state) file.doc = state.doc;
      file.version = this.nextVersion(file.uri);
      if (file.view) LSPPlugin.get(file.view)?.clear();
      this.client.didOpen(file);
    }
  }

  override displayFile(uri: string) {
    // Jumps to other files go through openAt (see goToDefinition); only the shown file is here.
    const file = this.getFile(uri) as TabFile | null;
    return Promise.resolve(file?.view ?? null);
  }
}

const offset = (doc: Text, pos: Position) => {
  const line = doc.line(Math.min(Math.max(1, pos.line + 1), doc.lines));
  return Math.min(line.from + Math.max(0, pos.character), line.to);
};

const SEVERITY = ['error', 'error', 'warning', 'info', 'hint'] as const;

/** Errors for a file whose tab is hidden: kept in its state for when it is shown. */
function hiddenDiagnostics(client: LSPClient, params: unknown): boolean {
  const p = params as {
    uri: string;
    version?: number | null;
    diagnostics: { range: Range; severity?: number; message: string }[];
  };
  const file = client.workspace.getFile(p.uri) as TabFile | null;
  if (!file || file.view) return false; // shown: the client's own handler applies them
  if (p.version != null && p.version !== file.version) return true;
  const path = lspPath(file.uri);
  const state = path === null ? null : docState(path);
  if (!state || !(state.doc === file.doc || state.doc.eq(file.doc))) return true;
  const diagnostics: Diagnostic[] = p.diagnostics.map((d) => {
    const from = offset(file.doc, d.range.start);
    return {
      from,
      to: Math.max(from, offset(file.doc, d.range.end)),
      severity: SEVERITY[d.severity ?? 1] ?? 'error',
      message: d.message,
    };
  });
  updateDoc(path!, setDiagnostics(state, diagnostics));
  return true;
}

/** F12 and Ctrl/Cmd+click: open the definition, in its own tab when it is another file. */
function goToDefinition(view: EditorView): boolean {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return false;
  plugin.client.sync();
  plugin.client
    .request<unknown, unknown>('textDocument/definition', {
      textDocument: { uri: plugin.uri },
      position: plugin.toPosition(view.state.selection.main.head),
    })
    .then(
      (res) => {
        const loc = (Array.isArray(res) ? res[0] : res) as
          | { uri?: string; range?: Range; targetUri?: string; targetSelectionRange?: Range }
          | undefined;
        const uri = loc?.uri ?? loc?.targetUri;
        const range = loc?.range ?? loc?.targetSelectionRange;
        const path = uri ? lspPath(uri) : null;
        if (!range || path === null) {
          notify('No definition found in the workspace.');
          return;
        }
        const at = range.start.character;
        void openAt(path, { line: range.start.line + 1, from: at, to: at });
      },
      (err: { message?: string }) =>
        notify(`Go to definition failed: ${err?.message ?? String(err)}`, 'error'),
    );
  return true;
}

// --- References, rename, quick fix, format --------------------------------------------------

type TextEdit = { range: Range; newText: string };
type WorkspaceEdit = {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: ({ textDocument: { uri: string }; edits: TextEdit[] } | { kind: string })[];
};
type LspDiagnostic = { range: Range; severity?: number; message: string };
type CodeAction = {
  title: string;
  kind?: string;
  edit?: WorkspaceEdit;
  command?: unknown;
  data?: unknown;
  disabled?: unknown;
  isPreferred?: boolean;
};

/** Each file's diagnostics as the server sent them (codes and data included): quick fixes need them. */
const lastDiagnostics = new Map<string, LspDiagnostic[]>();

const before = (a: Position, b: Position) =>
  a.line < b.line || (a.line === b.line && a.character <= b.character);
const overlaps = (a: Range, b: Range) => before(a.start, b.end) && before(b.start, a.end);

const failed =
  (what: string) =>
  (err: unknown): undefined => {
    notify(
      `${what} failed: ${(err as { message?: string })?.message ?? errorMessage(err)}`,
      'error',
    );
    return undefined;
  };

/** The word at the cursor, or null. */
function wordAtCursor(view: EditorView) {
  const range = view.state.wordAt(view.state.selection.main.head);
  return range ? { ...range, text: view.state.sliceDoc(range.from, range.to) } : null;
}

/** Shift+F12: every reference, listed in the Search panel with its line. */
async function findReferences(view: EditorView) {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return;
  const name = wordAtCursor(view)?.text ?? 'this symbol';
  plugin.client.sync();
  const res = await plugin.client
    .request<unknown, { uri: string; range: Range; lineText?: string }[] | null>(
      'textDocument/references',
      {
        textDocument: { uri: plugin.uri },
        position: plugin.toPosition(view.state.selection.main.head),
        context: { includeDeclaration: true },
      },
    )
    .catch(failed('Find references'));
  if (res === undefined) return;
  const files = new Map<string, Map<number, TextMatch>>();
  for (const loc of res ?? []) {
    const path = lspPath(loc.uri);
    if (path === null) continue;
    const text = loc.lineText ?? '';
    const from = loc.range.start.character;
    const to = loc.range.end.line === loc.range.start.line ? loc.range.end.character : text.length;
    const lines = files.get(path) ?? new Map<number, TextMatch>();
    files.set(path, lines);
    const line = loc.range.start.line + 1;
    const known = lines.get(line);
    if (known) known.ranges.push([from, to]);
    else lines.set(line, { line, text, ranges: [[from, to]] });
  }
  const list = [...files]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, lines]) => ({
      path,
      matches: [...lines.values()]
        .sort((a, b) => a.line - b.line)
        .map((m) => ({ ...m, ranges: m.ranges.sort((a, b) => a[0] - b[0]) })),
    }));
  showReferences({
    title: name,
    data: {
      files: list,
      matchCount: list.reduce((n, f) => n + f.matches.length, 0),
      truncated: (res?.length ?? 0) >= 1000,
      elapsedMs: 0,
    },
  });
}

/**
 * Applies a server's edit to the editor: files open in tabs are changed there; files that are not
 * open are opened in new tabs first. Nothing is saved: the owner reviews the tabs and saves them.
 */
async function applyEdit(
  client: LSPClient,
  edit: WorkspaceEdit,
  mapping: WorkspaceMapping,
  userEvent: string,
): Promise<{ files: string[]; skipped: string[] }> {
  const byUri = new Map<string, TextEdit[]>();
  for (const [uri, edits] of Object.entries(edit.changes ?? {})) byUri.set(uri, [...edits]);
  const skipped: string[] = [];
  for (const change of edit.documentChanges ?? []) {
    if ('textDocument' in change) {
      byUri.set(change.textDocument.uri, [
        ...(byUri.get(change.textDocument.uri) ?? []),
        ...change.edits,
      ]);
    } else {
      skipped.push(`a file ${change.kind}`);
    }
  }
  const files: string[] = [];
  for (const [uri, edits] of byUri) {
    const path = lspPath(uri);
    if (path === null || edits.length === 0) continue;
    // Positions in files the client knows refer to what it last sent; map them to now.
    const known = client.workspace.getFile(uri) !== null;
    if (!docState(path)) await openFile(path, { activate: false });
    const state = docState(path);
    if (!state) {
      skipped.push(path);
      continue;
    }
    const at = (pos: Position, assoc: number) =>
      known ? mapping.mapPosition(uri, pos, assoc) : offset(state.doc, pos);
    const changes = edits.map((e) => {
      const from = at(e.range.start, 1);
      return { from, to: Math.max(from, at(e.range.end, -1)), insert: e.newText };
    });
    updateDoc(path, { changes, userEvent });
    files.push(path);
  }
  return { files, skipped };
}

function reportEdit(what: string, done: { files: string[]; skipped: string[] }) {
  if (done.files.length === 0) {
    notify(`${what}: nothing to change.`);
    return;
  }
  const where = done.files.length === 1 ? done.files[0] : `${done.files.length} files`;
  const skipped = done.skipped.length ? ` Not done: ${done.skipped.join(', ')}.` : '';
  notify(`${what} in ${where}. Not saved yet: review the tabs and save them.${skipped}`);
}

/** F2: rename the name at the cursor everywhere the server finds it. */
async function renameSymbol(view: EditorView) {
  const plugin = LSPPlugin.get(view);
  const word = wordAtCursor(view);
  if (!plugin) return;
  if (!word) {
    notify('Put the cursor on a name to rename it.');
    return;
  }
  const next = await promptDialog({
    title: `Rename ${word.text}`,
    label: 'New name',
    initial: word.text,
    okLabel: 'Rename',
    validate: (v) => (v.trim() && v.trim() !== word.text ? null : 'Enter a different name'),
  });
  if (!next) return;
  plugin.client.sync();
  const mapping = plugin.client.workspaceMapping();
  try {
    const edit = await plugin.client.request<unknown, WorkspaceEdit | null>('textDocument/rename', {
      textDocument: { uri: plugin.uri },
      position: plugin.toPosition(word.from),
      newName: next.trim(),
    });
    if (!edit) {
      notify(`The server cannot rename ${word.text}.`);
      return;
    }
    reportEdit(
      `Renamed ${word.text} to ${next.trim()}`,
      await applyEdit(plugin.client, edit, mapping, 'rename'),
    );
  } catch (err) {
    failed('Rename')(err);
  } finally {
    mapping.destroy();
  }
}

/** Ctrl+.: fixes the server offers for the problems at the cursor (edits only, never commands). */
async function quickFix(view: EditorView, at?: { x: number; y: number }) {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return;
  plugin.client.sync();
  const sel = view.state.selection.main;
  const range = { start: plugin.toPosition(sel.from), end: plugin.toPosition(sel.to) };
  const diagnostics = (lastDiagnostics.get(plugin.uri) ?? []).filter((d) =>
    overlaps(d.range, range),
  );
  const mapping = plugin.client.workspaceMapping();
  const actions = await plugin.client
    .request<unknown, (CodeAction | { command: string })[] | null>('textDocument/codeAction', {
      textDocument: { uri: plugin.uri },
      range,
      context: { diagnostics, triggerKind: 1 },
    })
    .catch(failed('Quick fix'));
  // A plain command, or an action that needs one, would make the server run something: left out.
  const usable = (actions ?? []).filter(
    (a): a is CodeAction =>
      'title' in a && typeof a.command !== 'string' && !a.disabled && (!!a.edit || !a.command),
  );
  if (usable.length === 0) {
    mapping.destroy();
    if (actions !== undefined) notify('No quick fixes here.');
    return;
  }
  usable.sort((a, b) => Number(!!b.isPreferred) - Number(!!a.isPreferred));
  const coords = at ?? view.coordsAtPos(sel.head) ?? { left: 40, bottom: 120 };
  const x = 'x' in coords ? coords.x : coords.left;
  const y = 'y' in coords ? coords.y : coords.bottom;
  setTimeout(() => mapping.destroy(), 120_000);
  openMenu(
    x,
    y,
    usable.slice(0, 20).map((a) => ({
      label: a.title,
      action: () => void applyAction(plugin.client, a, mapping),
    })),
    'Quick fix',
  );
}

async function applyAction(client: LSPClient, action: CodeAction, mapping: WorkspaceMapping) {
  try {
    let a = action;
    if (!a.edit) a = await client.request<CodeAction, CodeAction>('codeAction/resolve', a);
    if (!a.edit) {
      notify(`"${a.title}" needs the server to run a command, which MindXYZ does not allow.`);
      return;
    }
    reportEdit(a.title, await applyEdit(client, a.edit, mapping, 'quickfix'));
  } catch (err) {
    failed('Quick fix')(err);
  } finally {
    mapping.destroy();
  }
}

/** A command for a keymap: true when this editor has a language server. */
const command = (fn: (view: EditorView) => unknown) => (view: EditorView) => {
  if (!LSPPlugin.get(view)) return false;
  void fn(view);
  return true;
};

const isPhone = () => matchMedia('(max-width: 767.98px)').matches;

/** The Code actions menu (toolbar button; the way to these commands on a phone). */
export function openCodeMenu(x: number, y: number) {
  const view = editorView();
  const plugin = view ? LSPPlugin.get(view) : null;
  if (!view || !plugin) {
    notify('No language server for this file yet.');
    return;
  }
  const caps = plugin.client.serverCapabilities as Record<string, unknown> | null;
  // Not known yet (still starting): offer everything; the server says if it cannot.
  const has = (cap: string) => !caps || !!caps[cap];
  const keys = (k: string) => (isPhone() ? '' : `  ·  ${k}`);
  openMenu(
    x,
    y,
    [
      {
        label: `Go to definition${keys('F12')}`,
        action: () => goToDefinition(view),
        disabled: !has('definitionProvider'),
      },
      {
        label: `Find references${keys('Shift+F12')}`,
        action: () => void findReferences(view),
        disabled: !has('referencesProvider'),
      },
      {
        label: `Rename symbol${keys('F2')}`,
        action: () => void renameSymbol(view),
        disabled: !has('renameProvider'),
      },
      {
        label: `Quick fix${keys('Ctrl+.')}`,
        action: () => void quickFix(view, { x, y }),
        disabled: !has('codeActionProvider'),
      },
      {
        label: `Format document${keys('Shift+Alt+F')}`,
        action: () => formatDocument(view),
        disabled: !has('documentFormattingProvider'),
      },
    ],
    'Code',
  );
}

const definitionKeys = Prec.high([
  keymap.of([
    { key: 'F12', run: goToDefinition, preventDefault: true },
    { key: 'Shift-F12', run: command(findReferences), preventDefault: true },
    { key: 'F2', run: command(renameSymbol), preventDefault: true },
    { key: 'Mod-.', run: command(quickFix), preventDefault: true },
    { key: 'Shift-Alt-f', run: formatDocument, preventDefault: true },
  ]),
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!(event.ctrlKey || event.metaKey) || event.button !== 0) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      view.dispatch({ selection: { anchor: pos } });
      event.preventDefault();
      return goToDefinition(view);
    },
  }),
]);

const ALLOWED_TAGS = new Set([
  'P',
  'PRE',
  'CODE',
  'SPAN',
  'DIV',
  'A',
  'EM',
  'STRONG',
  'B',
  'I',
  'UL',
  'OL',
  'LI',
  'BR',
  'HR',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'TABLE',
  'THEAD',
  'TBODY',
  'TR',
  'TH',
  'TD',
  'DEL',
  'S',
  'KBD',
  'SUP',
  'SUB',
]);

/**
 * Hover and completion docs are Markdown rendered to HTML; a server (in trusted mode, with project
 * plugins) could put anything in them. Keep text and simple formatting only.
 */
export function sanitizeHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const clean = (node: Element) => {
    for (const child of [...node.children]) {
      if (!ALLOWED_TAGS.has(child.tagName)) {
        if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE'].includes(child.tagName)) {
          child.remove();
        } else {
          clean(child);
          child.replaceWith(...child.childNodes);
        }
        continue;
      }
      for (const attr of [...child.attributes]) {
        const keep =
          attr.name === 'class' ||
          (child.tagName === 'A' && attr.name === 'href' && /^https?:/i.test(attr.value));
        if (!keep) child.removeAttribute(attr.name);
      }
      if (child.tagName === 'A') {
        child.setAttribute('target', '_blank');
        child.setAttribute('rel', 'noopener noreferrer');
      }
      clean(child);
    }
  };
  clean(doc.body);
  return doc.body.innerHTML;
}

interface Entry {
  key: string;
  client: LSPClient;
  transport: WsTransport;
  workspace: TabsWorkspace;
  /** Open files served by it: path -> language ID. */
  paths: Map<string, string>;
}

const entries = new Map<string, Entry>();

function entryFor(att: LspAttachment): Entry {
  const known = entries.get(att.key);
  if (known) return known;
  const transport = new WsTransport(att.key);
  let workspace!: TabsWorkspace;
  const client = new LSPClient({
    timeout: 10_000,
    sanitizeHTML: sanitizeHtml,
    workspace: (c) => (workspace = new TabsWorkspace(c)),
    notificationHandlers: {
      'textDocument/publishDiagnostics': (client, params) => {
        const p = params as { uri: string; diagnostics: LspDiagnostic[] };
        lastDiagnostics.set(p.uri, p.diagnostics);
        return hiddenDiagnostics(client, params);
      },
    },
    extensions: [
      serverCompletion(),
      hoverTooltips(),
      signatureHelp(),
      serverDiagnostics(),
      { editorExtension: definitionKeys },
    ],
  });
  client.connect(transport);
  const entry: Entry = { key: att.key, client, transport, workspace, paths: new Map() };
  entries.set(att.key, entry);
  return entry;
}

// --- Attaching files ---------------------------------------------------------------------------

type Attached = Extract<ServerMessage, { type: 'lsp:attached' }>;
const waiting = new Map<string, ((msg: Attached) => void)[]>();

function askAttach(path: string): Promise<Attached> {
  return new Promise((resolve, reject) => {
    const list = waiting.get(path) ?? [];
    if (list.length === 0) waiting.set(path, list);
    list.push(resolve);
    sendMessage({ type: 'lsp:attach', path });
    setTimeout(() => reject(new Error('No answer')), 15_000);
  });
}

/** Find the file's server and add the language features to its editor state. */
export async function attachDoc(path: string) {
  const { attachment } = await askAttach(path);
  if (!docState(path)) return; // closed meanwhile
  setAttached(path, attachment);
  if (!attachment) return;
  const entry = entryFor(attachment);
  entry.paths.set(path, attachment.languageId);
  setLspExtension(path, entry.client.plugin(lspUri(path), attachment.languageId));
}

export function closeFile(path: string) {
  forgetAttached(path);
  for (const entry of entries.values()) {
    if (!entry.paths.delete(path)) continue;
    entry.workspace.closeTab(lspUri(path));
    lastDiagnostics.delete(lspUri(path));
  }
}

onServerMessage((msg) => {
  switch (msg.type) {
    case 'lsp:attached': {
      const list = waiting.get(msg.path);
      waiting.delete(msg.path);
      list?.forEach((resolve) => resolve(msg));
      break;
    }
    case 'lsp:msg':
      entries.get(msg.key)?.transport.deliver(msg.message);
      break;
    case 'lsp:closed': {
      const entry = entries.get(msg.key);
      if (!entry) break;
      entries.delete(msg.key);
      entry.client.disconnect();
      for (const path of entry.paths.keys()) {
        setLspExtension(path, []);
        setAttached(path, null);
      }
      break;
    }
  }
});

// After a reconnect the host knows nothing of this tab: attach again, then initialize again.
onConnected(() => {
  for (const entry of [...entries.values()]) {
    const first = entry.paths.keys().next();
    if (first.done) {
      entries.delete(entry.key);
      entry.client.disconnect();
      continue;
    }
    askAttach(first.value).then(
      (res) => {
        if (res.attachment?.key !== entry.key) {
          // Settings changed while away: start over for each file.
          entries.delete(entry.key);
          entry.client.disconnect();
          for (const path of entry.paths.keys()) void attachDoc(path);
          return;
        }
        entry.client.disconnect();
        entry.client.connect(entry.transport);
      },
      () => {},
    );
  }
});
