import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_LSP_FILE_BYTES,
  lspFileType,
  lspPath,
  lspUri,
  type CodeIntelLanguage,
  type LspServerId,
  type LspAttachment,
  type LspMode,
  type LspNoneReason,
  type LspServerInfo,
  type LspState,
  type ServerMessage,
} from '@mindxyz/shared';
import type { CodeIntelRuntime } from '../code/runtime';
import type { PathGuard } from '../fs/pathGuard';
import {
  RpcError,
  isNotification,
  isRequest,
  isResponse,
  type JsonRpcId,
  type JsonRpcMessage,
} from './jsonrpc';
import { LspProcess, RpcFailure } from './process';
import { SERVER_SPECS, type ServerContext, type ServerSpec } from './servers';
import { applyChanges, type ContentChange } from './text';

/** A browser connection (one /ws socket). */
export interface LspConn {
  readonly id: number;
  send(msg: ServerMessage): void;
}

interface ConnDoc {
  text: string;
  version: number;
  languageId: string;
}

/** What one connection has open on one server, and its requests in flight. */
interface ConnState {
  docs: Map<string, ConnDoc>;
  /** The connection's request id -> the id the host used with the server. */
  requests: Map<JsonRpcId, string>;
}

interface ServerDoc {
  rel: string;
  languageId: string;
  /** The connection whose copy the server should hold (the last one to edit or ask). */
  source: LspConn;
  /** What the server holds, or null before didOpen. */
  server: { text: string; version: number } | null;
}

interface Server {
  key: string;
  language: CodeIntelLanguage;
  project: string;
  root: string;
  spec: ServerSpec;
  mode: LspMode;
  state: LspState;
  proc: LspProcess | null;
  starting: Promise<void> | null;
  capabilities: unknown;
  docs: Map<string, ServerDoc>;
  conns: Map<LspConn, ConnState>;
  /** Host request id -> who asked. */
  forwarded: Map<string, { conn: LspConn; clientId: JsonRpcId; method: string }>;
  lastUsed: number;
  /** Times of recent crashes, for giving up after 3 in 5 minutes. */
  crashes: number[];
  memoryMb: number | null;
  detail: string | null;
  error: string | null;
  restartTimer: NodeJS.Timeout | null;
}

/** Methods a browser may call; everything else is refused. */
const CLIENT_REQUESTS = new Set([
  'textDocument/completion',
  'completionItem/resolve',
  'textDocument/hover',
  'textDocument/signatureHelp',
  'textDocument/definition',
  'textDocument/declaration',
  'textDocument/typeDefinition',
  'textDocument/implementation',
  'textDocument/references',
  'textDocument/documentHighlight',
  'textDocument/documentSymbol',
  'textDocument/formatting',
  'textDocument/rangeFormatting',
  'textDocument/prepareRename',
  'textDocument/rename',
  'textDocument/codeAction',
  'codeAction/resolve',
  'textDocument/foldingRange',
]);

/** The editor's capabilities, as @codemirror/lsp-client 6.3 reports them, plus diagnostics. */
const CLIENT_CAPABILITIES = {
  general: { markdown: { parser: 'marked' } },
  textDocument: {
    synchronization: { didSave: true },
    completion: {
      completionItem: {
        snippetSupport: true,
        documentationFormat: ['markdown', 'plaintext'],
        insertReplaceSupport: false,
      },
      completionList: { itemDefaults: ['commitCharacters', 'editRange', 'insertTextFormat'] },
      completionItemKind: { valueSet: [] },
      contextSupport: true,
    },
    hover: { contentFormat: ['markdown', 'plaintext'] },
    formatting: {},
    rename: {},
    signatureHelp: {
      contextSupport: true,
      signatureInformation: {
        documentationFormat: ['markdown', 'plaintext'],
        parameterInformation: { labelOffsetSupport: true },
        activeParameterSupport: true,
      },
    },
    definition: {},
    declaration: {},
    implementation: {},
    typeDefinition: {},
    references: {},
    codeAction: {
      codeActionLiteralSupport: {
        codeActionKind: {
          valueSet: [
            '',
            'quickfix',
            'refactor',
            'refactor.extract',
            'refactor.inline',
            'refactor.rewrite',
            'source',
            'source.organizeImports',
            'source.fixAll',
          ],
        },
      },
      isPreferredSupport: true,
      resolveSupport: { properties: ['edit'] },
      dataSupport: true,
    },
    publishDiagnostics: { versionSupport: true, relatedInformation: true },
  },
  workspace: { configuration: true, workspaceFolders: true },
  window: { showMessage: {}, workDoneProgress: false },
};

const CRASH_WINDOW_MS = 5 * 60_000;
/** References answered at most (with their line's text). */
const MAX_REFERENCES = 1000;
/** Files read for a reference's line text are at most this big. */
const MAX_LINE_TEXT_FILE = 2_000_000;
const MAX_CRASHES = 3;

export interface LspManagerOptions {
  guard: PathGuard;
  runtime: CodeIntelRuntime;
  /** Server programs (tests use a fake server). */
  specs?: Partial<Record<LspServerId, ServerSpec>>;
  log?: (msg: string) => void;
  /** How often memory and idle time are checked. */
  tickMs?: number;
  /** The clock for idle stops (tests). */
  now?: () => number;
}

/** Marks a URI outside the workspace while mapping a server answer. */
const OUTSIDE = Symbol('outside');
/** An object (a Location) that pointed outside the workspace: dropped. */
const DROPPED = Symbol('dropped');

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Runs the language servers (Phase 13a) on the workspace host, as the terminal user. The host is
 * each server's only client: browser tabs connect to the host, which shares one server per
 * language and project between them, keeps every tab's copy of the files it has open, and sends
 * the server the copy of whichever tab last edited or asked. Servers start on first use, stop
 * when idle, over the server limit or over the memory cap, and restart on the next request with
 * every open file sent again, so tabs never notice.
 */
export class LspManager {
  private readonly servers = new Map<string, Server>();
  private readonly statusListeners = new Set<(servers: LspServerInfo[]) => void>();
  private readonly specs: Partial<Record<LspServerId, ServerSpec>>;
  private readonly tick: NodeJS.Timeout;
  private nextConn = 1;
  private nextHostId = 1;
  private lastStatus = '';
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly opts: LspManagerOptions) {
    this.specs = opts.specs ?? SERVER_SPECS;
    this.now = opts.now ?? Date.now;
    opts.runtime.onChange(() => this.applySettings());
    this.tick = setInterval(() => void this.checkNow(), opts.tickMs ?? 10_000);
    this.tick.unref();
  }

  // --- Public ---------------------------------------------------------------------------------

  connect(send: (msg: ServerMessage) => void): LspConn {
    return { id: this.nextConn++, send };
  }

  disconnect(conn: LspConn) {
    for (const server of this.servers.values()) this.dropConn(server, conn);
  }

  onStatus(fn: (servers: LspServerInfo[]) => void) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  status(): LspServerInfo[] {
    return [...this.servers.values()].map((s) => ({
      key: s.key,
      server: s.spec.id,
      label: s.spec.label,
      language: s.language,
      project: s.project,
      mode: s.mode,
      state: s.state,
      memoryMb: s.proc ? s.memoryMb : null,
      detail: s.detail,
      error: s.error,
    }));
  }

  /** Which server serves a file (creating its entry; the process starts on first use). */
  async attach(
    rawPath: string,
  ): Promise<{ attachment: LspAttachment | null; reason: LspNoneReason | null }> {
    const none = (reason: LspNoneReason) => ({ attachment: null, reason });
    const v = this.opts.runtime.get();
    const type = lspFileType(rawPath);
    if (!type) return none('unsupported');
    if (v.engine !== 'servers') return none('off');
    if (!v.languages.includes(type.language)) return none('language');
    const spec = this.specs[type.server];
    if (!spec) return none('unsupported');

    const { guard } = this.opts;
    const abs = await guard.resolve(rawPath);
    const st = await stat(abs);
    if (!st.isFile()) return none('unsupported');
    if (st.size > MAX_LSP_FILE_BYTES) return none('too-large');
    const rel = guard.toRel(abs);
    const project = this.projectOf(rel);
    const mode = this.modeFor(project);
    const root = path.join(guard.root, project);
    if (!spec.command({ root, mode, memoryCapMb: v.memoryCapMb })) return none('missing');

    const key = `${type.server}:${project}`;
    if (!this.servers.has(key)) {
      this.servers.set(key, {
        key,
        language: type.language,
        project,
        root,
        spec,
        mode,
        state: 'idle',
        proc: null,
        starting: null,
        capabilities: null,
        docs: new Map(),
        conns: new Map(),
        forwarded: new Map(),
        lastUsed: this.now(),
        crashes: [],
        memoryMb: null,
        detail: null,
        error: null,
        restartTimer: null,
      });
      this.emitStatus();
    }
    const server = this.servers.get(key)!;
    return {
      attachment: {
        key,
        server: type.server,
        language: type.language,
        languageId: type.languageId,
        project,
        mode: server.mode,
        canTrust: v.codeExecution && spec.runsProjectCode,
      },
      reason: null,
    };
  }

  /** A JSON-RPC message from a browser for server `key`. */
  fromClient(conn: LspConn, key: string, raw: string) {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(raw) as JsonRpcMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const server = this.servers.get(key);
    if (!server) {
      if (isRequest(msg)) {
        this.replyError(conn, key, msg.id!, RpcError.ServerNotInitialized, 'No such server');
      }
      return;
    }
    let cs = server.conns.get(conn);
    if (!cs) server.conns.set(conn, (cs = { docs: new Map(), requests: new Map() }));
    server.lastUsed = this.now();

    if (isRequest(msg)) return this.clientRequest(server, conn, cs, msg);
    if (isNotification(msg)) return this.clientNotification(server, conn, cs, msg);
    // Responses: the host answers server requests itself, so there is nothing to route.
  }

  async dispose() {
    this.disposed = true;
    clearInterval(this.tick);
    await Promise.all([...this.servers.values()].map((s) => this.stop(s, 'stopped')));
  }

  // --- Projects and trust ---------------------------------------------------------------------

  /** The nearest folder with .git up to the workspace root; else the top-level folder; else ''. */
  private projectOf(rel: string): string {
    const parts = rel.split('/').slice(0, -1);
    for (let n = parts.length; n >= 0; n--) {
      const dir = parts.slice(0, n).join('/');
      if (existsSync(path.join(this.opts.guard.root, dir, '.git'))) return dir;
    }
    return parts[0] ?? '';
  }

  private modeFor(project: string): LspMode {
    const { runtime } = this.opts;
    return runtime.get().codeExecution && runtime.trusted().includes(project) ? 'trusted' : 'safe';
  }

  private context(server: Server): ServerContext {
    return {
      root: server.root,
      mode: server.mode,
      memoryCapMb: this.opts.runtime.get().memoryCapMb,
    };
  }

  // --- URIs -----------------------------------------------------------------------------------

  private realUri(rel: string) {
    return pathToFileURL(path.join(this.opts.guard.root, rel)).href;
  }

  /** Workspace-relative path of a server URI; null outside the workspace. */
  private relOf(uri: string): string | null {
    let abs: string;
    try {
      abs = fileURLToPath(uri);
    } catch {
      return null;
    }
    const rel = path.relative(this.opts.guard.root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join('/');
  }

  /** Browser URIs (file:///<relative>) to the server's. */
  private toServer(value: unknown): unknown {
    if (typeof value === 'string') {
      if (!value.startsWith('file:///')) return value;
      const rel = lspPath(value);
      return rel === null ? value : this.realUri(rel);
    }
    if (Array.isArray(value)) return value.map((v) => this.toServer(v));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k.startsWith('file:///') ? (this.toServer(k) as string) : k] = this.toServer(v);
      }
      return out;
    }
    return value;
  }

  /** Server URIs to the browser's; locations outside the workspace are dropped. */
  private toClient(value: unknown): unknown {
    const out = this.mapOut(value);
    return out === DROPPED || out === OUTSIDE ? null : out;
  }

  private mapOut(value: unknown): unknown {
    if (typeof value === 'string') {
      if (!value.startsWith('file://')) return value;
      const rel = this.relOf(value);
      return rel === null ? OUTSIDE : lspUri(rel);
    }
    if (Array.isArray(value)) {
      return value.map((v) => this.mapOut(v)).filter((v) => v !== OUTSIDE && v !== DROPPED);
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const key = k.startsWith('file://') ? this.mapOut(k) : k;
        if (key === OUTSIDE) continue;
        const mapped = this.mapOut(v);
        if ((k === 'uri' || k === 'targetUri' || k === 'location') && mapped === OUTSIDE) {
          return DROPPED;
        }
        if (k === 'location' && mapped === DROPPED) return DROPPED;
        if (mapped !== OUTSIDE && mapped !== DROPPED) out[key as string] = mapped;
      }
      return out;
    }
    return value;
  }

  // --- Browser messages -----------------------------------------------------------------------

  private send(conn: LspConn, key: string, message: JsonRpcMessage) {
    conn.send({ type: 'lsp:msg', key, message: JSON.stringify({ jsonrpc: '2.0', ...message }) });
  }

  private replyError(conn: LspConn, key: string, id: JsonRpcId, code: number, message: string) {
    this.send(conn, key, { id, error: { code, message } });
  }

  private clientRequest(server: Server, conn: LspConn, cs: ConnState, msg: JsonRpcMessage) {
    const id = msg.id!;
    const method = msg.method!;
    if (method === 'initialize') {
      this.ensureRunning(server).then(
        () =>
          this.send(conn, server.key, {
            id,
            result: {
              capabilities: server.capabilities,
              serverInfo: { name: `${server.spec.label} (MindXYZ)` },
            },
          }),
        (err) =>
          this.replyError(conn, server.key, id, RpcError.ServerNotInitialized, errorText(err)),
      );
      return;
    }
    if (method === 'shutdown') return this.send(conn, server.key, { id, result: null });
    if (!CLIENT_REQUESTS.has(method)) {
      return this.replyError(
        conn,
        server.key,
        id,
        RpcError.MethodNotFound,
        `${method} is not available in MindXYZ`,
      );
    }
    const params = msg.params as { textDocument?: { uri?: string } } | undefined;
    const rel = params?.textDocument?.uri ? lspPath(params.textDocument.uri) : null;
    if (rel !== null) this.makeSource(server, conn, rel);

    const hostId = `h${this.nextHostId++}`;
    server.forwarded.set(hostId, { conn, clientId: id, method });
    cs.requests.set(id, hostId);
    this.ensureRunning(server).then(
      () => {
        if (!server.forwarded.has(hostId)) return; // cancelled or the server stopped
        server.proc!.send({ id: hostId, method, params: this.toServer(msg.params) });
      },
      (err) => {
        if (!server.forwarded.delete(hostId)) return;
        cs.requests.delete(id);
        this.replyError(conn, server.key, id, RpcError.ServerNotInitialized, errorText(err));
      },
    );
  }

  private clientNotification(server: Server, conn: LspConn, cs: ConnState, msg: JsonRpcMessage) {
    const p = (msg.params ?? {}) as {
      textDocument?: { uri?: string; version?: number; text?: string; languageId?: string };
      contentChanges?: ContentChange[];
      id?: JsonRpcId;
    };
    const rel = p.textDocument?.uri ? lspPath(p.textDocument.uri) : null;
    switch (msg.method) {
      case 'textDocument/didOpen': {
        const text = p.textDocument?.text;
        if (rel === null || typeof text !== 'string' || text.length > MAX_LSP_FILE_BYTES) return;
        const languageId = p.textDocument?.languageId ?? '';
        cs.docs.set(rel, { text, version: p.textDocument?.version ?? 0, languageId });
        const doc = server.docs.get(rel);
        if (doc) doc.source = conn;
        else server.docs.set(rel, { rel, languageId, source: conn, server: null });
        this.push(server, server.docs.get(rel)!);
        this.ensureRunning(server).catch(() => {});
        return;
      }
      case 'textDocument/didChange': {
        const own = rel === null ? undefined : cs.docs.get(rel);
        const doc = rel === null ? undefined : server.docs.get(rel);
        if (!own || !doc || !Array.isArray(p.contentChanges)) return;
        const before = own.text;
        own.text = applyChanges(before, p.contentChanges);
        own.version = p.textDocument?.version ?? own.version + 1;
        if (doc.source === conn && doc.server?.text === before && server.state === 'ready') {
          // The server holds this tab's copy: pass the edits on as they came.
          doc.server = { text: own.text, version: doc.server.version + 1 };
          server.proc!.notify('textDocument/didChange', {
            textDocument: { uri: this.realUri(doc.rel), version: doc.server.version },
            contentChanges: p.contentChanges,
          });
        } else {
          doc.source = conn;
          this.push(server, doc);
        }
        if (server.state !== 'ready') this.ensureRunning(server).catch(() => {});
        return;
      }
      case 'textDocument/didClose':
        if (rel === null || !cs.docs.delete(rel)) return;
        this.releaseDoc(server, conn, rel);
        return;
      case 'textDocument/didSave': {
        const doc = rel === null ? undefined : server.docs.get(rel);
        if (doc?.source === conn && server.state === 'ready' && doc.server) {
          server.proc!.notify('textDocument/didSave', {
            textDocument: { uri: this.realUri(doc.rel) },
          });
        }
        return;
      }
      case '$/cancelRequest': {
        const hostId = p.id === undefined ? undefined : cs.requests.get(p.id);
        if (hostId && server.state === 'ready') {
          server.proc!.notify('$/cancelRequest', { id: hostId });
        }
        return;
      }
      case 'exit':
        this.dropConn(server, conn);
        return;
      default:
      // initialized, and anything else: the host speaks for the editor.
    }
  }

  /** Have the server hold `conn`'s copy of the file before answering it about the file. */
  private makeSource(server: Server, conn: LspConn, rel: string) {
    const doc = server.docs.get(rel);
    if (!doc || doc.source === conn || !server.conns.get(conn)?.docs.has(rel)) return;
    doc.source = conn;
    this.push(server, doc);
  }

  /** Brings the server's copy of a file in line with its source's (when the server runs). */
  private push(server: Server, doc: ServerDoc) {
    if (server.state !== 'ready' || !server.proc) return;
    const want = server.conns.get(doc.source)?.docs.get(doc.rel);
    if (!want) return;
    if (!doc.server) {
      doc.server = { text: want.text, version: 1 };
      server.proc.notify('textDocument/didOpen', {
        textDocument: {
          uri: this.realUri(doc.rel),
          languageId: doc.languageId,
          version: 1,
          text: want.text,
        },
      });
    } else if (doc.server.text !== want.text) {
      doc.server = { text: want.text, version: doc.server.version + 1 };
      server.proc.notify('textDocument/didChange', {
        textDocument: { uri: this.realUri(doc.rel), version: doc.server.version },
        contentChanges: [{ text: want.text }],
      });
    }
  }

  /** A connection closed a file: close it on the server when nobody else has it open. */
  private releaseDoc(server: Server, conn: LspConn, rel: string) {
    const doc = server.docs.get(rel);
    if (!doc) return;
    const owner = [...server.conns].find(([, cs]) => cs.docs.has(rel))?.[0];
    if (!owner) {
      server.docs.delete(rel);
      if (doc.server && server.state === 'ready') {
        server.proc!.notify('textDocument/didClose', { textDocument: { uri: this.realUri(rel) } });
      }
    } else if (doc.source === conn) {
      doc.source = owner;
      this.push(server, doc);
    }
  }

  private dropConn(server: Server, conn: LspConn) {
    const cs = server.conns.get(conn);
    if (!cs) return;
    server.conns.delete(conn);
    for (const [hostId, f] of server.forwarded) {
      if (f.conn !== conn) continue;
      server.forwarded.delete(hostId);
      if (server.state === 'ready') server.proc!.notify('$/cancelRequest', { id: hostId });
    }
    for (const rel of cs.docs.keys()) this.releaseDoc(server, conn, rel);
  }

  // --- Server messages ------------------------------------------------------------------------

  private fromServer(server: Server, msg: JsonRpcMessage) {
    if (isResponse(msg)) {
      const f = server.forwarded.get(String(msg.id));
      if (!f) return;
      server.forwarded.delete(String(msg.id));
      server.conns.get(f.conn)?.requests.delete(f.clientId);
      if (msg.error) return this.send(f.conn, server.key, { id: f.clientId, error: msg.error });
      const result = this.toClient(msg.result);
      if (f.method === 'textDocument/references' && Array.isArray(result)) {
        // The editor lists references with their line; files it has not opened are read here.
        void this.withLineText(server, result).then((withText) =>
          this.send(f.conn, server.key, { id: f.clientId, result: withText }),
        );
        return;
      }
      this.send(f.conn, server.key, { id: f.clientId, result });
      return;
    }
    if (isRequest(msg)) {
      const answer = this.answerServer(server, msg.method!, msg.params);
      server.proc?.send(
        'error' in answer
          ? { id: msg.id, error: answer.error }
          : { id: msg.id, result: answer.result },
      );
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics')
      return this.diagnostics(server, msg.params);
    const detail = server.spec.detail?.(msg.method!, msg.params, this.context(server));
    if (detail !== undefined) {
      server.detail = detail;
      this.emitStatus();
    }
  }

  /** Adds lineText (the line each location starts on) to reference locations. */
  private async withLineText(server: Server, locations: unknown[]): Promise<unknown[]> {
    const texts = new Map<string, Promise<string[] | null>>();
    const linesOf = (rel: string) => {
      let p = texts.get(rel);
      if (!p) {
        const held = server.docs.get(rel)?.server?.text;
        p =
          held !== undefined
            ? Promise.resolve(held.split('\n'))
            : stat(path.join(this.opts.guard.root, rel))
                .then((st) =>
                  st.size > MAX_LINE_TEXT_FILE
                    ? null
                    : readFile(path.join(this.opts.guard.root, rel), 'utf8').then((s) =>
                        s.split('\n'),
                      ),
                )
                .catch(() => null);
        texts.set(rel, p);
      }
      return p;
    };
    const capped = locations.slice(0, MAX_REFERENCES);
    return Promise.all(
      capped.map(async (loc) => {
        const l = loc as { uri?: string; range?: { start?: { line?: number } } };
        const rel = typeof l.uri === 'string' ? lspPath(l.uri) : null;
        const line = l.range?.start?.line;
        if (rel === null || typeof line !== 'number') return loc;
        const lines = await linesOf(rel);
        const text = lines?.[line]?.replace(/\r$/, '');
        return text === undefined ? loc : { ...l, lineText: text.slice(0, 400) };
      }),
    );
  }

  /** Requests the server makes of its client, answered by the host. */
  private answerServer(
    server: Server,
    method: string,
    params: unknown,
  ): { result: unknown } | { error: { code: number; message: string } } {
    switch (method) {
      case 'workspace/configuration': {
        const items = ((params as { items?: { section?: string }[] })?.items ?? []).slice(0, 100);
        const ctx = this.context(server);
        return { result: items.map((i) => server.spec.configuration(i.section, ctx)) };
      }
      case 'workspace/workspaceFolders':
        return {
          result: [
            { uri: this.realUri(server.project), name: path.basename(server.root) || 'workspace' },
          ],
        };
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
      case 'window/showMessageRequest':
      case 'workspace/codeLens/refresh':
      case 'workspace/inlayHint/refresh':
      case 'workspace/semanticTokens/refresh':
      case 'workspace/diagnostic/refresh':
        return { result: null };
      case 'workspace/applyEdit':
        // Edits reach files only through the editor, where the owner sees and saves them.
        return { result: { applied: false, failureReason: 'Not supported by MindXYZ' } };
      case 'window/showDocument':
        return { result: { success: false } };
      default:
        return { error: { code: RpcError.MethodNotFound, message: `${method} not supported` } };
    }
  }

  /** Sends a file's errors to every tab whose copy is the one the server checked. */
  private diagnostics(server: Server, params: unknown) {
    const p = params as { uri?: string; version?: number | null; diagnostics?: unknown[] };
    if (typeof p?.uri !== 'string' || !Array.isArray(p.diagnostics)) return;
    const rel = this.relOf(p.uri);
    const doc = rel === null ? undefined : server.docs.get(rel);
    if (!doc?.server) return;
    if (p.version != null && p.version !== doc.server.version) return; // for an older copy
    const diagnostics = this.toClient(p.diagnostics);
    for (const [conn, cs] of server.conns) {
      const own = cs.docs.get(doc.rel);
      if (!own || own.text !== doc.server.text) continue;
      this.send(conn, server.key, {
        method: 'textDocument/publishDiagnostics',
        params: { uri: lspUri(doc.rel), version: own.version, diagnostics },
      });
    }
  }

  // --- Lifecycle ------------------------------------------------------------------------------

  private ensureRunning(server: Server): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('Shutting down'));
    if (server.state === 'ready' && server.proc) return Promise.resolve();
    if (server.state === 'failed') return Promise.reject(new Error(server.error ?? 'Failed'));
    server.starting ??= this.start(server).finally(() => {
      server.starting = null;
    });
    return server.starting;
  }

  private async start(server: Server) {
    const v = this.opts.runtime.get();
    const ctx = this.context(server);
    const cmd = server.spec.command(ctx);
    if (!cmd) {
      this.fail(server, `${server.spec.label} language server is not installed`);
      throw new Error(server.error!);
    }
    if (server.restartTimer) clearTimeout(server.restartTimer);
    server.restartTimer = null;
    await this.makeRoom(server, v.maxServers);
    server.state = 'starting';
    server.error = null;
    server.detail = null;
    this.emitStatus();

    const proc: LspProcess = new LspProcess({
      command: cmd.command,
      args: cmd.args,
      cwd: server.root,
      lowPriority: v.cpuPriority === 'low',
      onMessage: (m) => {
        if (server.proc === proc) this.fromServer(server, m);
      },
      onExit: (code, signal) => this.exited(server, proc, code, signal),
      onStderr: (text) => this.opts.log?.(`[${server.key}] ${text.trim().slice(0, 500)}`),
    });
    server.proc = proc;
    try {
      const init = (await proc.request(
        'initialize',
        {
          processId: process.pid,
          clientInfo: { name: 'MindXYZ' },
          rootUri: this.realUri(server.project),
          rootPath: server.root,
          workspaceFolders: [
            { uri: this.realUri(server.project), name: path.basename(server.root) || 'workspace' },
          ],
          capabilities: CLIENT_CAPABILITIES,
          initializationOptions: server.spec.initializationOptions(ctx),
        },
        60_000,
      )) as { capabilities?: unknown };
      if (server.proc !== proc) throw new Error('Stopped while starting');
      server.capabilities = init?.capabilities ?? {};
      proc.notify('initialized', {});
      for (const n of server.spec.afterInitialize ?? []) proc.notify(n.method, n.params);
      if (server.spec.startedDetail) server.detail = server.spec.startedDetail(ctx);
      server.state = 'ready';
      server.lastUsed = this.now();
      for (const doc of server.docs.values()) {
        doc.server = null;
        this.push(server, doc);
      }
      this.emitStatus();
    } catch (err) {
      if (server.proc === proc) {
        server.proc = null;
        proc.kill();
        this.crashed(server, `Could not start: ${errorText(err)}`);
      }
      throw err instanceof RpcFailure ? new Error(err.message) : err;
    }
  }

  /** Stops the least recently used servers until there is room for one more. */
  private async makeRoom(starting: Server, maxServers: number) {
    const running = [...this.servers.values()]
      .filter((s) => s !== starting && s.proc)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    while (running.length >= maxServers) await this.stop(running.shift()!, 'idle');
  }

  private exited(server: Server, proc: LspProcess, code: number | null, signal: string | null) {
    if (server.proc !== proc) return; // stopped on purpose
    server.proc = null;
    this.crashed(server, `Stopped unexpectedly (${code !== null ? `exit ${code}` : signal})`);
  }

  /** Records a crash; restarts with backoff while files are open, gives up after 3 in 5 min. */
  private crashed(server: Server, why: string) {
    this.failForwarded(server, why);
    const now = Date.now();
    server.crashes = [...server.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    if (server.crashes.length >= MAX_CRASHES) {
      this.fail(server, `${why}. Gave up after ${MAX_CRASHES} crashes in 5 minutes.`);
      return;
    }
    server.state = 'stopped';
    server.error = why;
    this.emitStatus();
    if (server.docs.size > 0 && !this.disposed) {
      const delay = 1000 * 2 ** (server.crashes.length - 1);
      server.restartTimer = setTimeout(() => {
        server.restartTimer = null;
        this.ensureRunning(server).catch(() => {});
      }, delay);
      server.restartTimer.unref();
    }
  }

  private fail(server: Server, why: string) {
    server.state = 'failed';
    server.error = why;
    this.failForwarded(server, why);
    this.emitStatus();
  }

  /** Answers every request in flight with an error. */
  private failForwarded(server: Server, why: string) {
    for (const [hostId, f] of server.forwarded) {
      server.forwarded.delete(hostId);
      server.conns.get(f.conn)?.requests.delete(f.clientId);
      this.replyError(f.conn, server.key, f.clientId, RpcError.InternalError, why);
    }
  }

  private async stop(server: Server, state: 'idle' | 'stopped') {
    if (server.restartTimer) clearTimeout(server.restartTimer);
    server.restartTimer = null;
    const proc = server.proc;
    server.proc = null;
    server.state = state;
    server.memoryMb = null;
    server.detail = null;
    for (const doc of server.docs.values()) doc.server = null;
    this.failForwarded(server, 'Language server stopped');
    this.emitStatus();
    await proc?.stop();
  }

  /** Settings changed: stop servers turned off, restart those whose trust changed. */
  private applySettings() {
    const v = this.opts.runtime.get();
    for (const server of [...this.servers.values()]) {
      const enabled = v.engine === 'servers' && v.languages.includes(server.language);
      if (!enabled) {
        this.servers.delete(server.key);
        for (const conn of server.conns.keys()) {
          conn.send({ type: 'lsp:closed', key: server.key, reason: 'Turned off in Settings' });
        }
        void this.stop(server, 'stopped');
        continue;
      }
      const mode = this.modeFor(server.project);
      const retry = server.state === 'failed';
      if (mode !== server.mode || retry) {
        server.mode = mode;
        server.crashes = [];
        const wasRunning = !!server.proc || retry;
        void this.stop(server, 'idle').then(() => {
          if (wasRunning && server.docs.size > 0) this.ensureRunning(server).catch(() => {});
        });
      }
    }
    this.emitStatus();
  }

  /** Every tick (and in tests): idle stop and the memory cap. */
  async checkNow() {
    const v = this.opts.runtime.get();
    const now = this.now();
    for (const server of [...this.servers.values()]) {
      const proc = server.proc;
      if (!proc || server.state !== 'ready') continue;
      if (v.idleStopMinutes !== null && now - server.lastUsed > v.idleStopMinutes * 60_000) {
        await this.stop(server, 'idle');
        continue;
      }
      const mb = await proc.memoryMb();
      if (server.proc !== proc) continue;
      server.memoryMb = mb === null ? null : Math.max(5, Math.round(mb / 5) * 5);
      if (mb !== null && mb > v.memoryCapMb) {
        server.proc = null;
        void proc.stop(500);
        this.crashed(
          server,
          `Used ${mb} MB, over the ${v.memoryCapMb} MB cap (Settings → Code intelligence)`,
        );
      }
    }
    this.emitStatus();
  }

  private emitStatus() {
    const servers = this.status();
    const json = JSON.stringify(servers);
    if (json === this.lastStatus) return;
    this.lastStatus = json;
    for (const fn of this.statusListeners) fn(servers);
  }
}
