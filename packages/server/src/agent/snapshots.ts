import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  AgentRestorePreview,
  AgentRestoreResponse,
  AgentRestoreStep,
  AgentSnapshotInfo,
  FileContent,
  FsEntry,
} from '@mindxyz/shared';
import { readJsonFile, writeJsonFile } from '../stateFile';
import type { WorkspaceClient } from '../tools/workspaceClient';
import { lineDiff } from './diff';
import { normalizePath } from './policy';

/**
 * Undo for the agent's file changes. Before an edit tool runs, the files it can touch are saved
 * (text content, by hash, in DATA_DIR/agent/blobs); restoring writes them back through the same
 * file routes the editor uses, so open editors update. A file the user changed after the agent's
 * edit is reported as a conflict and left alone unless forced.
 *
 * The server never touches the workspace directly: in split mode it cannot even see it.
 */

const MAX_FOLDER_FILES = 2000;
const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;
const MAX_SNAPSHOTS = 1000;
const MAX_BLOB_BYTES = 500 * 1024 * 1024;

const Entry = z.discriminatedUnion('kind', [
  /** A file: existed before (blob holds its text) or not (the agent created it). */
  z.object({
    kind: z.literal('file'),
    path: z.string(),
    blob: z.string().nullable(),
    /** The file's etag after the agent's change, to notice later edits. */
    etagAfter: z.string().nullable(),
  }),
  /** A folder that existed (delete) or was created (create_folder). */
  z.object({ kind: z.literal('dir'), path: z.string(), existed: z.boolean() }),
  z.object({ kind: z.literal('move'), from: z.string(), to: z.string() }),
]);
type Entry = z.infer<typeof Entry>;

const Snapshot = z.object({
  id: z.string(),
  sessionId: z.string(),
  toolUseId: z.string(),
  tool: z.string(),
  createdAt: z.string(),
  restoredAt: z.string().nullable(),
  entries: z.array(Entry),
  bytes: z.number(),
});
type Snapshot = z.infer<typeof Snapshot>;
const Index = z.object({ snapshots: z.array(Snapshot) });

/** What was captured before a call: the snapshot, or why the call cannot be undone. */
export type Capture =
  { ok: true; entries: Entry[]; blobs: Map<string, string> } | { ok: false; why: string };

const EDIT_TOOLS = new Set(['write_file', 'edit_file', 'create_folder', 'move', 'delete']);
export const isEditTool = (name: string) => EDIT_TOOLS.has(name);

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export class SnapshotStore {
  private readonly dir: string | null;
  private snapshots: Snapshot[] = [];
  private readonly memoryBlobs = new Map<string, string>();

  constructor(
    agentDir: string | null,
    private readonly workspace: WorkspaceClient,
    private readonly warn: (msg: string) => void,
  ) {
    this.dir = agentDir;
    if (!this.dir) return;
    try {
      const raw = readJsonFile(this.indexFile());
      if (raw !== undefined) this.snapshots = Index.parse(raw).snapshots;
    } catch (err) {
      this.warn(`Could not read agent snapshots: ${(err as Error).message}`);
    }
  }

  private indexFile() {
    return path.join(this.dir!, 'snapshots.json');
  }

  private blobFile(hash: string) {
    return path.join(this.dir!, 'blobs', `${hash}.txt`);
  }

  list(sessionId?: string): AgentSnapshotInfo[] {
    return this.snapshots
      .filter((s) => !sessionId || s.sessionId === sessionId)
      .map((s) => ({
        id: s.id,
        sessionId: s.sessionId,
        toolUseId: s.toolUseId,
        tool: s.tool,
        paths: s.entries.map((e) => (e.kind === 'move' ? `${e.from} → ${e.to}` : e.path)),
        createdAt: s.createdAt,
        restoredAt: s.restoredAt,
      }));
  }

  // ---------------------------------------------------------------- capture

  private async get<T>(url: string): Promise<{ status: number; body: T }> {
    const res = await this.workspace.request('GET', url);
    return { status: res.status, body: res.body as T };
  }

  private readFile(p: string) {
    return this.get<FileContent>(`/api/fs/read?${new URLSearchParams({ path: p })}`);
  }

  /** What an edit tool's call could change, saved before it runs. */
  async capture(tool: string, input: unknown): Promise<Capture> {
    const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const p = typeof o.path === 'string' ? normalizePath(o.path) : '';
    const blobs = new Map<string, string>();
    switch (tool) {
      case 'write_file':
      case 'edit_file': {
        const r = await this.readFile(p);
        if (r.status === 404)
          return {
            ok: true,
            entries: [{ kind: 'file', path: p, blob: null, etagAfter: null }],
            blobs,
          };
        if (r.status >= 400) return { ok: false, why: `${p} could not be read` };
        if (r.body.content === null)
          return { ok: false, why: `${p} is binary or larger than 5 MB` };
        const hash = sha(r.body.content);
        blobs.set(hash, r.body.content);
        return {
          ok: true,
          entries: [{ kind: 'file', path: p, blob: hash, etagAfter: null }],
          blobs,
        };
      }
      case 'create_folder':
        return { ok: true, entries: [{ kind: 'dir', path: p, existed: false }], blobs };
      case 'move': {
        const from = typeof o.from === 'string' ? normalizePath(o.from) : '';
        const to = typeof o.to === 'string' ? normalizePath(o.to) : '';
        return { ok: true, entries: [{ kind: 'move', from, to }], blobs };
      }
      case 'delete':
        return this.captureTree(p);
      default:
        return { ok: false, why: `${tool} changes nothing that can be saved` };
    }
  }

  /** A file, or a folder and everything in it, before it is deleted. */
  private async captureTree(root: string): Promise<Capture> {
    const blobs = new Map<string, string>();
    const entries: Entry[] = [];
    let bytes = 0;
    const file = await this.readFile(root);
    if (file.status === 404) return { ok: true, entries: [], blobs }; // nothing to delete
    if (file.status < 400) {
      if (file.body.content === null)
        return { ok: false, why: `${root} is binary or larger than 5 MB` };
      const hash = sha(file.body.content);
      blobs.set(hash, file.body.content);
      return {
        ok: true,
        entries: [{ kind: 'file', path: root, blob: hash, etagAfter: null }],
        blobs,
      };
    }
    // A folder: walk it.
    const queue = [root];
    let files = 0;
    while (queue.length) {
      const dir = queue.shift()!;
      entries.push({ kind: 'dir', path: dir, existed: true });
      const list = await this.get<FsEntry[]>(`/api/fs/list?${new URLSearchParams({ path: dir })}`);
      if (list.status >= 400) return { ok: false, why: `${dir} could not be listed` };
      for (const e of list.body) {
        if (e.symlink) return { ok: false, why: `${e.path} is a symlink` };
        if (e.type === 'dir') {
          queue.push(e.path);
          continue;
        }
        if (++files > MAX_FOLDER_FILES)
          return { ok: false, why: `more than ${MAX_FOLDER_FILES} files` };
        const f = await this.readFile(e.path);
        if (f.status >= 400 || f.body.content === null) {
          return { ok: false, why: `${e.path} is binary, too large or unreadable` };
        }
        bytes += f.body.size;
        if (bytes > MAX_SNAPSHOT_BYTES) return { ok: false, why: 'more than 50 MB of files' };
        const hash = sha(f.body.content);
        blobs.set(hash, f.body.content);
        entries.push({ kind: 'file', path: e.path, blob: hash, etagAfter: null });
      }
    }
    return { ok: true, entries, blobs };
  }

  /** After the call succeeded: note the new etags and keep the snapshot. Returns its id. */
  async commit(
    capture: Extract<Capture, { ok: true }>,
    meta: { sessionId: string; toolUseId: string; tool: string },
  ): Promise<string> {
    const entries: Entry[] = [];
    for (const e of capture.entries) {
      if (e.kind === 'file' && meta.tool !== 'delete') {
        const r = await this.readFile(e.path);
        entries.push({ ...e, etagAfter: r.status < 400 ? r.body.etag : null });
      } else entries.push(e);
    }
    let bytes = 0;
    for (const [hash, text] of capture.blobs) {
      bytes += Buffer.byteLength(text);
      this.putBlob(hash, text);
    }
    const snap: Snapshot = {
      id: `snap_${randomBytes(8).toString('hex')}`,
      ...meta,
      createdAt: new Date().toISOString(),
      restoredAt: null,
      entries,
      bytes,
    };
    this.snapshots.push(snap);
    this.prune();
    this.save();
    return snap.id;
  }

  private putBlob(hash: string, text: string) {
    if (!this.dir) {
      this.memoryBlobs.set(hash, text);
      return;
    }
    mkdirSync(path.join(this.dir, 'blobs'), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(this.blobFile(hash), text, { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; // same content: kept already
    }
  }

  private getBlob(hash: string): string | null {
    if (!this.dir) return this.memoryBlobs.get(hash) ?? null;
    try {
      return readFileSync(this.blobFile(hash), 'utf8');
    } catch {
      return null;
    }
  }

  private prune() {
    let total = this.snapshots.reduce((n, s) => n + s.bytes, 0);
    while (
      this.snapshots.length > MAX_SNAPSHOTS ||
      (total > MAX_BLOB_BYTES && this.snapshots.length > 1)
    ) {
      const old = this.snapshots.shift()!;
      total -= old.bytes;
      for (const e of old.entries) if (e.kind === 'file' && e.blob) this.removedBlobs.add(e.blob);
    }
    const used = new Set(
      this.snapshots.flatMap((s) =>
        s.entries.flatMap((e) => (e.kind === 'file' && e.blob ? [e.blob] : [])),
      ),
    );
    if (!this.dir) {
      for (const h of this.memoryBlobs.keys()) if (!used.has(h)) this.memoryBlobs.delete(h);
      return;
    }
    // Blob files no snapshot refers to any more.
    for (const s of this.removedBlobs) if (!used.has(s)) rmSync(this.blobFile(s), { force: true });
    this.removedBlobs.clear();
  }

  private readonly removedBlobs = new Set<string>();

  forgetSession(sessionId: string) {
    const gone = this.snapshots.filter((s) => s.sessionId === sessionId);
    for (const s of gone)
      for (const e of s.entries) if (e.kind === 'file' && e.blob) this.removedBlobs.add(e.blob);
    this.snapshots = this.snapshots.filter((s) => s.sessionId !== sessionId);
    this.prune();
    this.save();
  }

  private save() {
    if (!this.dir) return;
    try {
      writeJsonFile(this.indexFile(), { snapshots: this.snapshots });
    } catch (err) {
      this.warn(`Could not save agent snapshots: ${(err as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- restore

  /**
   * The conversation's changes from `fromId` on that are not undone yet, newest first: what a
   * rewind to before `fromId` undoes. Null if `fromId` is not one of that conversation's.
   */
  rewindList(sessionId: string, fromId: string): string[] | null {
    const mine = this.snapshots.filter((s) => s.sessionId === sessionId);
    const at = mine.findIndex((s) => s.id === fromId);
    if (at < 0) return null;
    return mine
      .slice(at)
      .filter((s) => !s.restoredAt)
      .map((s) => s.id)
      .reverse();
  }

  /** The file as it is now, and whether it changed after the agent's change. */
  private async current(e: Extract<Entry, { kind: 'file' }>, tool: string) {
    const now = await this.readFile(e.path);
    const exists = now.status < 400;
    const changedSince = exists && e.etagAfter !== null && now.body.etag !== e.etagAfter;
    // Deleted by the agent: it is gone now; anything there was put there later.
    const changedAfterDelete = tool === 'delete' && exists;
    return { now, exists, conflict: changedSince || changedAfterDelete };
  }

  /** What undoing a change would do, path by path, without doing it. */
  async preview(id: string): Promise<AgentRestorePreview | null> {
    const snap = this.snapshots.find((s) => s.id === id);
    if (!snap) return null;
    const steps: AgentRestoreStep[] = [];
    for (const e of [...snap.entries].reverse()) {
      if (e.kind === 'move') {
        const back = await this.readFile(e.from);
        steps.push({
          path: `${e.to} → ${e.from}`,
          action: 'move back',
          conflict: back.status < 400,
        });
      } else if (e.kind === 'dir') {
        if (e.existed) {
          steps.push({ path: e.path, action: 'recreate folder', conflict: false });
          continue;
        }
        const list = await this.get<FsEntry[]>(
          `/api/fs/list?${new URLSearchParams({ path: e.path })}`,
        );
        if (list.status === 404) continue;
        steps.push({
          path: e.path,
          action: 'remove folder',
          conflict: list.status < 400 && list.body.length > 0,
        });
      } else {
        const { now, exists, conflict } = await this.current(e, snap.tool);
        const before = exists && now.body.content !== null ? now.body.content : null;
        if (e.blob === null) {
          if (!exists) continue;
          steps.push({
            path: e.path,
            action: 'delete',
            conflict,
            ...(before === null ? {} : { diff: lineDiff(before, '') }),
          });
          continue;
        }
        const saved = this.getBlob(e.blob);
        steps.push({
          path: e.path,
          action: exists ? 'restore' : 'recreate',
          conflict: conflict || saved === null,
          ...(saved === null ? {} : { diff: lineDiff(before, saved) }),
        });
      }
    }
    return { steps };
  }

  async restore(id: string, force = false): Promise<AgentRestoreResponse | null> {
    const snap = this.snapshots.find((s) => s.id === id);
    if (!snap) return null;
    const restored: string[] = [];
    const conflicts: string[] = [];
    const send = (method: 'POST' | 'PUT', url: string, body: unknown) =>
      this.workspace.request(method, url, body);

    // Folders first, outermost first, so the files have somewhere to go (a deleted folder).
    const dirs = snap.entries.filter((e) => e.kind === 'dir' && e.existed) as Extract<
      Entry,
      { kind: 'dir' }
    >[];
    for (const d of [...dirs].sort((a, b) => a.path.length - b.path.length)) {
      const r = await send('POST', '/api/fs/create', { path: d.path, type: 'dir' });
      if (r.status < 400) restored.push(d.path);
    }

    for (const e of [...snap.entries].reverse()) {
      if (e.kind === 'move') {
        const r = await send('POST', '/api/fs/rename', { from: e.to, to: e.from });
        if (r.status < 400) restored.push(e.from);
        else conflicts.push(e.from);
      } else if (e.kind === 'dir' && !e.existed) {
        // A folder the agent created: remove it only if still empty (or forced).
        const list = await this.get<FsEntry[]>(
          `/api/fs/list?${new URLSearchParams({ path: e.path })}`,
        );
        if (list.status === 404) continue;
        if (list.status < 400 && list.body.length > 0 && !force) {
          conflicts.push(e.path);
          continue;
        }
        const r = await send('POST', '/api/fs/delete', { path: e.path });
        if (r.status < 400) restored.push(e.path);
      } else if (e.kind === 'file') {
        const { now, exists, conflict } = await this.current(e, snap.tool);
        if (conflict && !force) {
          conflicts.push(e.path);
          continue;
        }
        if (e.blob === null) {
          // The agent created it: delete it again.
          if (!exists) continue;
          const r = await send('POST', '/api/fs/delete', { path: e.path });
          if (r.status < 400) restored.push(e.path);
          continue;
        }
        const text = this.getBlob(e.blob);
        if (text === null) {
          conflicts.push(e.path);
          continue;
        }
        const r = await send('PUT', '/api/fs/write', {
          path: e.path,
          content: text,
          etag: exists ? now.body.etag : null,
        });
        if (r.status < 400) restored.push(e.path);
        else conflicts.push(e.path);
      }
    }
    if (conflicts.length === 0) {
      snap.restoredAt = new Date().toISOString();
      this.save();
    }
    return { restored, conflicts };
  }
}
