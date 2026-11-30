import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { CodeLanguage } from '@mindxyz/shared';
import type { FileEdges } from './edges';
import type { Outline } from './outline';

/**
 * Where the code index keeps outlines and edges: one SQLite file per workspace, in the terminal
 * user's state folder (never in the workspace), or in memory when there is no folder (tests,
 * or a folder that can't be opened). Losing it only costs a re-index.
 */

/** Bumped when the tables or what goes into them change: an older file is emptied and refilled. */
const SCHEMA = 1;

export interface StoredFile {
  mtime: number;
  size: number;
  hash: string;
  language: CodeLanguage | null;
  /** null: not indexed (too large, minified, unreadable). */
  outline: Outline | null;
}

export interface CallRow {
  path: string;
  caller: string | null;
  callee: string;
  qualifier: string | null;
  line: number;
  text: string;
}

export interface ImportRow {
  path: string;
  spec: string;
  resolved: string | null;
  names: string[];
  line: number;
  text: string;
}

export type Resolver = (from: string, spec: string, language: CodeLanguage) => string | null;

export class CodeStore {
  private readonly db: DatabaseSync;
  readonly file: string | null;
  private readonly q: Record<string, StatementSync>;

  /** `file` null: in memory. A file that can't be opened falls back to memory too (see `warn`). */
  constructor(file: string | null, warn: (msg: string) => void = () => {}) {
    let db: DatabaseSync | null = null;
    if (file) {
      try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        db = new DatabaseSync(file);
        chmodSync(file, 0o600);
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      } catch (err) {
        warn(`Code index kept in memory: could not open ${file}: ${(err as Error).message}`);
        db = null;
      }
    }
    this.file = db ? file : null;
    this.db = db ?? new DatabaseSync(':memory:');
    this.migrate();
    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      getFile: p('SELECT mtime, size, hash, language, outline FROM files WHERE path = ?'),
      putFile: p(
        'INSERT OR REPLACE INTO files (path, mtime, size, hash, language, outline) VALUES (?, ?, ?, ?, ?, ?)',
      ),
      touch: p('UPDATE files SET mtime = ?, size = ? WHERE path = ?'),
      delFile: p('DELETE FROM files WHERE path = ?'),
      delImports: p('DELETE FROM imports WHERE path = ?'),
      delCalls: p('DELETE FROM calls WHERE path = ?'),
      addImport: p(
        'INSERT INTO imports (path, language, spec, resolved, names, line, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ),
      addCall: p(
        'INSERT INTO calls (path, caller, callee, lcallee, qualifier, line, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ),
      paths: p('SELECT path FROM files'),
      allImports: p('SELECT rowid, path, language, spec FROM imports'),
      setResolved: p('UPDATE imports SET resolved = ? WHERE rowid = ?'),
      callsTo: p(
        'SELECT path, caller, callee, qualifier, line, text FROM calls WHERE lcallee = ? ORDER BY path, line, rowid',
      ),
      callsFrom: p(
        'SELECT path, caller, callee, qualifier, line, text FROM calls WHERE path = ? AND caller IS ? ORDER BY line, rowid',
      ),
      importersOf: p(
        'SELECT path, spec, resolved, names, line, text FROM imports WHERE resolved = ? ORDER BY path, line',
      ),
      importsNaming: p(
        "SELECT path, spec, resolved, names, line, text FROM imports WHERE names LIKE ? ESCAPE '\\' ORDER BY path, line",
      ),
    };
  }

  private migrate() {
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as
      { value: string } | undefined;
    if (row && Number(row.value) === SCHEMA) return;
    this.db.exec(`
      DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS imports; DROP TABLE IF EXISTS calls;
      CREATE TABLE files (path TEXT PRIMARY KEY, mtime REAL, size INTEGER, hash TEXT, language TEXT, outline TEXT);
      CREATE TABLE imports (path TEXT, language TEXT, spec TEXT, resolved TEXT, names TEXT, line INTEGER, text TEXT);
      CREATE INDEX imports_path ON imports (path);
      CREATE INDEX imports_resolved ON imports (resolved);
      CREATE TABLE calls (path TEXT, caller TEXT, callee TEXT, lcallee TEXT, qualifier TEXT, line INTEGER, text TEXT);
      CREATE INDEX calls_path ON calls (path, caller);
      CREATE INDEX calls_lcallee ON calls (lcallee);
    `);
    this.db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)")
      .run(String(SCHEMA));
  }

  getFile(p: string): StoredFile | undefined {
    const r = this.q.getFile!.get(p) as
      | {
          mtime: number;
          size: number;
          hash: string;
          language: string | null;
          outline: string | null;
        }
      | undefined;
    if (!r) return undefined;
    return {
      mtime: r.mtime,
      size: r.size,
      hash: r.hash,
      language: r.language as CodeLanguage | null,
      outline: r.outline ? (JSON.parse(r.outline) as Outline) : null,
    };
  }

  /** Replace a file's outline and edges in one transaction. */
  putFile(
    p: string,
    f: Omit<StoredFile, 'outline'> & { outline: Outline | null },
    edges: FileEdges,
    resolve: Resolver | null,
  ) {
    this.tx(() => {
      this.q.putFile!.run(
        p,
        f.mtime,
        f.size,
        f.hash,
        f.language,
        f.outline ? JSON.stringify(f.outline) : null,
      );
      this.q.delImports!.run(p);
      this.q.delCalls!.run(p);
      if (!f.language) return;
      for (const i of edges.imports) {
        const resolved = resolve ? resolve(p, i.spec, f.language) : null;
        this.q.addImport!.run(
          p,
          f.language,
          i.spec,
          resolved,
          JSON.stringify(i.names),
          i.line,
          i.text,
        );
      }
      for (const c of edges.calls) {
        this.q.addCall!.run(
          p,
          c.caller,
          c.callee,
          c.callee.toLowerCase(),
          c.qualifier,
          c.line,
          c.text,
        );
      }
    });
  }

  touch(p: string, mtime: number, size: number) {
    this.q.touch!.run(mtime, size, p);
  }

  remove(p: string) {
    this.tx(() => {
      this.q.delFile!.run(p);
      this.q.delImports!.run(p);
      this.q.delCalls!.run(p);
    });
  }

  paths(): string[] {
    return (this.q.paths!.all() as { path: string }[]).map((r) => r.path);
  }

  /** Resolve every import again (the set of files changed, so targets may have appeared). */
  reresolve(resolve: Resolver) {
    const rows = this.q.allImports!.all() as {
      rowid: number;
      path: string;
      language: CodeLanguage;
      spec: string;
    }[];
    this.tx(() => {
      for (const r of rows) this.q.setResolved!.run(resolve(r.path, r.spec, r.language), r.rowid);
    });
  }

  callsTo(name: string): CallRow[] {
    return this.q.callsTo!.all(name.toLowerCase()) as unknown as CallRow[];
  }

  callsFrom(p: string, caller: string | null): CallRow[] {
    return this.q.callsFrom!.all(p, caller) as unknown as CallRow[];
  }

  importersOf(target: string): ImportRow[] {
    return this.imports(this.q.importersOf!.all(target));
  }

  /** Imports that list this name (import { Box } from …). */
  importsNaming(name: string): ImportRow[] {
    const like = `%${JSON.stringify(name).replace(/[\\%_]/g, '\\$&')}%`;
    return this.imports(this.q.importsNaming!.all(like)).filter((r) => r.names.includes(name));
  }

  private imports(rows: unknown[]): ImportRow[] {
    return (rows as (Omit<ImportRow, 'names'> & { names: string })[]).map((r) => ({
      ...r,
      names: JSON.parse(r.names) as string[],
    }));
  }

  private tx(fn: () => void) {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  close() {
    this.db.close();
  }
}
