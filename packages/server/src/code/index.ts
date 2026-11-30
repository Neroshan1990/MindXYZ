import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CodeCallNode,
  CodeCallsResponse,
  CodeImpactResponse,
  CodeLanguage,
  CodeReference,
  CodeSymbol,
} from '@mindxyz/shared';
import type { PathGuard } from '../fs/pathGuard';
import type { FileLister } from '../search/fileList';
import { matchSymbols } from './match';
import { analyzeFile, codeLanguageOf, outlineOf, type Outline } from './outline';
import {
  buildContext,
  isManifest,
  readManifest,
  resolveImport,
  type ResolveContext,
} from './resolve';
import { CodeStore } from './store';

/**
 * The workspace's code index and graph. A query lists the files (rg --files, so .gitignore
 * applies), checks each against the store (size and time, then a content hash), parses only what
 * changed, and answers from the rest. Outlines and edges (imports, calls) live in a SQLite file in
 * the terminal user's state folder, so a restart does not parse everything again. Files are parsed,
 * never run.
 */

/** Files above this are skipped by workspace-wide queries (an outline of one still works). */
export const MAX_INDEX_FILE_BYTES = 1024 * 1024;
/** Outline requests for single files stop here. */
export const MAX_OUTLINE_FILE_BYTES = 5 * 1024 * 1024;
/** Graph answers stop growing here. */
const MAX_GRAPH_NODES = 150;

export interface CodeIndexOptions {
  /** Code files looked at per query at most. */
  maxFiles?: number;
  /** A query stops parsing after this long and answers with what it has. */
  timeBudgetMs?: number;
  /** The SQLite file; null or missing: in memory. */
  storeFile?: string | null;
  warn?: (msg: string) => void;
}

export interface IndexedFile {
  path: string;
  language: CodeLanguage;
  symbols: CodeSymbol[];
}

export interface ScanResult {
  files: IndexedFile[];
  /** Code files under the path, including those not looked at. */
  total: number;
  complete: boolean;
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Minified or generated: long lines on average. Its outline is noise. */
const looksMinified = (text: string) => {
  if (text.length < 20_000) return false;
  let lines = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  return text.length / lines > 300;
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export const underPath = (file: string, prefix: string) =>
  prefix === '' || file === prefix || file.startsWith(`${prefix}/`);

/** Test files by the usual names. */
export const isTestFile = (p: string) =>
  /(^|\/)(tests?|__tests__|spec)\//.test(p) ||
  /[._-](test|spec)\.[a-z]+$/i.test(p) ||
  /_test\.go$/.test(p) ||
  /(^|\/)test_[^/]+\.py$/.test(p) ||
  /Tests?\.java$/.test(p);

export class CodeIndex {
  readonly store: CodeStore;
  /** Parsed outlines by path, as stored (null: not indexed). */
  private readonly outlines = new Map<
    string,
    { mtime: number; size: number; outline: Outline | null }
  >();
  private readonly maxFiles: number;
  private readonly timeBudgetMs: number;
  /** Scans run one at a time, so two queries never parse the same files twice. */
  private queue: Promise<unknown> = Promise.resolve();
  private ctx: ResolveContext | null = null;
  private ctxFor: readonly string[] | null = null;

  constructor(
    private readonly guard: PathGuard,
    private readonly listFiles: FileLister,
    opts: CodeIndexOptions = {},
  ) {
    this.maxFiles = opts.maxFiles ?? 20_000;
    this.timeBudgetMs = opts.timeBudgetMs ?? 20_000;
    this.store = new CodeStore(opts.storeFile ?? null, opts.warn);
  }

  private resolver = (from: string, spec: string, language: CodeLanguage) =>
    this.ctx ? resolveImport(from, spec, language, this.ctx) : null;

  /** One file's outline (any size up to MAX_OUTLINE_FILE_BYTES). */
  async outline(rel: string): Promise<Outline | null> {
    const abs = await this.guard.resolve(rel);
    const st = await fs.stat(abs);
    const key = this.guard.toRel(abs);
    const fresh = await this.refresh(key, abs, st);
    if (fresh) return fresh;
    // Too large or minified for the index: parse it for this request only.
    return outlineOf(key, await fs.readFile(abs, 'utf8'));
  }

  /** The outlines of every code file under a folder (or one file), files sorted by path. */
  scan(prefix: string): Promise<ScanResult> {
    const run = this.queue.then(() => this.doScan(prefix));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async doScan(prefix: string): Promise<ScanResult> {
    const started = performance.now();
    const all = await this.listFiles();
    if (all !== this.ctxFor) await this.rebuildContext(all);
    const code = all.filter((p) => underPath(p, prefix) && codeLanguageOf(p)).sort();
    if (prefix === '') {
      // Forget files that are gone or now ignored.
      const keep = new Set(code);
      for (const p of this.store.paths()) {
        if (!keep.has(p)) {
          this.store.remove(p);
          this.outlines.delete(p);
        }
      }
    }
    const files: IndexedFile[] = [];
    let complete = code.length <= this.maxFiles;
    let slice = performance.now();
    for (const rel of code.slice(0, this.maxFiles)) {
      if (performance.now() - started > this.timeBudgetMs) {
        complete = false;
        break;
      }
      // Parsing is synchronous; give terminals and other requests a turn now and then.
      if (performance.now() - slice > 15) {
        await yieldToLoop();
        slice = performance.now();
      }
      const outline = await this.entry(rel);
      if (outline) files.push({ path: rel, language: outline.language, symbols: outline.symbols });
    }
    return { files, total: code.length, complete };
  }

  /** Drop what is held in memory (code intelligence turned off); the store keeps the rest. */
  release() {
    this.queue = this.queue.then(() => {
      this.outlines.clear();
      this.ctx = null;
      this.ctxFor = null;
    });
  }

  /** The file list changed: read the manifests again and re-point imports. */
  private async rebuildContext(all: readonly string[]) {
    const manifests = { packages: new Map<string, string>(), goModules: new Map<string, string>() };
    for (const f of all.filter(isManifest).slice(0, 2000)) {
      try {
        const abs = await this.guard.resolve(f);
        const st = await fs.stat(abs);
        if (st.size < 256 * 1024) readManifest(f, await fs.readFile(abs, 'utf8'), manifests);
      } catch {
        // unreadable: skip
      }
    }
    this.ctx = buildContext(all, manifests);
    this.ctxFor = all;
    this.store.reresolve(this.resolver);
  }

  private async entry(rel: string): Promise<Outline | null> {
    let abs: string;
    let st: { mtimeMs: number; size: number; isFile(): boolean };
    try {
      abs = await this.guard.resolve(rel);
      st = await fs.stat(abs);
    } catch {
      this.store.remove(rel);
      this.outlines.delete(rel);
      return null;
    }
    if (!st.isFile()) return null;
    return this.refresh(rel, abs, st);
  }

  /** The stored outline, brought up to date with the file on disk. */
  private async refresh(
    rel: string,
    abs: string,
    st: { mtimeMs: number; size: number },
  ): Promise<Outline | null> {
    const mem = this.outlines.get(rel);
    if (mem && mem.mtime === st.mtimeMs && mem.size === st.size) return mem.outline;
    const stored = this.store.getFile(rel);
    if (stored && stored.mtime === st.mtimeMs && stored.size === st.size) {
      this.outlines.set(rel, { mtime: st.mtimeMs, size: st.size, outline: stored.outline });
      return stored.outline;
    }
    let text: string | null = null;
    if (st.size <= MAX_INDEX_FILE_BYTES) {
      try {
        text = await fs.readFile(abs, 'utf8');
      } catch {
        text = null;
      }
    }
    const hash = text === null ? '' : sha256(text);
    if (stored && text !== null && stored.hash === hash) {
      // Touched but not changed (a checkout, a save without edits): keep what we have.
      this.store.touch(rel, st.mtimeMs, st.size);
      this.outlines.set(rel, { mtime: st.mtimeMs, size: st.size, outline: stored.outline });
      return stored.outline;
    }
    const analysis = text !== null && !looksMinified(text) ? analyzeFile(rel, text) : null;
    const outline = analysis?.outline ?? null;
    this.store.putFile(
      rel,
      { mtime: st.mtimeMs, size: st.size, hash, language: outline?.language ?? null, outline },
      analysis?.edges ?? { imports: [], calls: [] },
      this.resolver,
    );
    this.outlines.set(rel, { mtime: st.mtimeMs, size: st.size, outline });
    return outline;
  }

  // ---------------------------------------------------------------- the graph

  /** Calls of a name and imports that bring it in, under `prefix`. */
  async references(
    q: string,
    prefix: string,
    limit: number,
  ): Promise<{ results: CodeReference[]; total: number; complete: boolean }> {
    const scan = await this.scan('');
    const parts = q.trim().split(/\.|::/).filter(Boolean);
    const name = parts.at(-1) ?? q;
    const exact = (s: string) => s === name;
    const calls = this.store
      .callsTo(name)
      .filter((c) => underPath(c.path, prefix))
      .sort((a, b) => Number(exact(b.callee)) - Number(exact(a.callee)));
    const imports = this.store.importsNaming(name).filter((i) => underPath(i.path, prefix));
    const all: CodeReference[] = [
      ...imports.map((i) => ({
        path: i.path,
        line: i.line,
        text: i.text,
        kind: 'import' as const,
        caller: null,
        qualifier: null,
      })),
      ...calls.map((c) => ({
        path: c.path,
        line: c.line,
        text: c.text,
        kind: 'call' as const,
        caller: c.caller,
        qualifier: c.qualifier,
      })),
    ];
    return { results: all.slice(0, limit), total: all.length, complete: scan.complete };
  }

  /** Who calls a definition (callers), or what it calls (callees), up to `depth` levels. */
  async calls(
    file: string,
    name: string,
    direction: 'callers' | 'callees',
    depth: number,
  ): Promise<CodeCallsResponse> {
    const scan = await this.scan('');
    const target = this.locate(scan.files, file, name);
    if (!target) return { target: null, nodes: [], truncated: false, complete: scan.complete };
    const nodes: CodeCallNode[] = [];
    let truncated = false;
    const seen = new Set<string>([`${target.path}#${target.symbol}`]);

    const walk = (fromPath: string, symbol: string, level: number, parent: number | null) => {
      if (level > depth) return;
      if (direction === 'callers') {
        const simple = symbol.split('.').at(-1)!;
        // Each caller once per level, at its first call.
        const listed = new Set<string>();
        for (const c of this.store.callsTo(simple)) {
          if (c.callee !== simple) continue; // other case: another name
          if (listed.has(`${c.path}#${c.caller}`)) continue;
          listed.add(`${c.path}#${c.caller}`);
          if (nodes.length >= MAX_GRAPH_NODES) return void (truncated = true);
          nodes.push({
            depth: level,
            parent,
            path: c.path,
            symbol: c.caller,
            line: c.line,
            text: c.text,
          });
          const key = `${c.path}#${c.caller}`;
          if (c.caller && !seen.has(key)) {
            seen.add(key);
            walk(c.path, c.caller, level + 1, nodes.length - 1);
          }
        }
      } else {
        const done = new Set<string>();
        for (const c of this.store.callsFrom(fromPath, symbol)) {
          if (done.has(c.callee)) continue;
          done.add(c.callee);
          const defs = matchSymbols(scan.files, c.callee, { limit: 5 }).results.filter(
            (m) => m.name === c.callee && m.kind !== 'heading',
          );
          if (!defs.length) {
            if (nodes.length >= MAX_GRAPH_NODES) return void (truncated = true);
            nodes.push({ depth: level, parent, path: '', symbol: c.callee, line: 0, text: c.text });
            continue;
          }
          for (const d of defs) {
            if (nodes.length >= MAX_GRAPH_NODES) return void (truncated = true);
            const qualified = d.container ? `${d.container}.${d.name}` : d.name;
            nodes.push({
              depth: level,
              parent,
              path: d.path,
              symbol: qualified,
              line: d.line,
              text: d.detail,
              ...(defs.length > 1 ? { ambiguous: true } : {}),
            });
            const key = `${d.path}#${qualified}`;
            if (!seen.has(key)) {
              seen.add(key);
              walk(d.path, qualified, level + 1, nodes.length - 1);
            }
          }
        }
      }
    };
    walk(target.path, target.symbol, 1, null);
    return { target, nodes, truncated, complete: scan.complete };
  }

  /** Importers of a file (3 levels), callers of a definition in it (3 levels), and their tests. */
  async impact(file: string, name: string | undefined): Promise<CodeImpactResponse> {
    const scan = await this.scan('');
    let truncated = false;
    const importers: CodeImpactResponse['importers'] = [];
    const seenFiles = new Set<string>([file]);
    let frontier = [file];
    for (let depth = 1; depth <= 3 && frontier.length; depth++) {
      const next: string[] = [];
      for (const f of frontier) {
        // Go imports name the package folder.
        const targets = f.endsWith('.go') ? [f, path.posix.dirname(f)] : [f];
        for (const t of targets) {
          for (const r of this.store.importersOf(t)) {
            if (seenFiles.has(r.path)) continue;
            if (importers.length >= MAX_GRAPH_NODES) {
              truncated = true;
              break;
            }
            seenFiles.add(r.path);
            importers.push({ path: r.path, depth, line: r.line });
            next.push(r.path);
          }
        }
      }
      frontier = next;
    }

    const callers: CodeImpactResponse['callers'] = [];
    if (name) {
      const target = this.locate(scan.files, file, name);
      if (target) {
        const res = await this.calls(target.path, target.symbol, 'callers', 3);
        for (const n of res.nodes) {
          callers.push({ path: n.path, symbol: n.symbol, line: n.line, depth: n.depth });
        }
        truncated ||= res.truncated;
      }
    }
    const tests = [
      ...new Set(
        [...importers.map((i) => i.path), ...callers.map((c) => c.path)].filter(isTestFile),
      ),
    ].sort();
    return { importers, callers, tests, truncated, complete: scan.complete };
  }

  /** A definition in a file by name or Container.name: the one find_symbol would rank first. */
  private locate(files: IndexedFile[], file: string, name: string) {
    const f = files.find((x) => x.path === file);
    if (!f) return null;
    const want = name.split(/\.|::/).at(-1)!;
    const hit = matchSymbols([f], name, { limit: 20 }).results.find((m) => m.name === want);
    if (!hit) return null;
    // Qualified the way call edges record their callers (flatten's container, owners included).
    const symbol = hit.container ? `${hit.container}.${hit.name}` : hit.name;
    return { path: file, symbol, line: hit.line, endLine: hit.endLine };
  }
}
