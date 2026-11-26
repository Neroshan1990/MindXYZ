import { createHash, randomBytes } from 'node:crypto';
import type { BigIntStats, Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  CreateRequest,
  DeleteRequest,
  MAX_TEXT_FILE_BYTES,
  PathQuery,
  RenameRequest,
  WriteRequest,
  type FileContent,
  type FsEntry,
  type WriteResult,
} from '@mindxyz/shared';
import { setAuditDetail } from '../audit';
import { ChangeFeed } from '../changes';
import { HttpError, parseInput } from '../http';
import type { PathGuard } from './pathGuard';

/**
 * Version tag of a file the editor can open: a hash of its bytes. Size + mtime is not enough:
 * a same-length rewrite within one clock tick, or a tool that restores old mtimes (cp -p,
 * rsync -t, tar x), would look unchanged and a save would silently overwrite it.
 */
export const etagOfContent = (content: Buffer | string) =>
  'h' + createHash('sha256').update(content).digest('base64url').slice(0, 32);

/**
 * Files over the editor's size limit are never saved through it, so a cheaper tag will do; ctime
 * and inode catch restored mtimes and replaced files, which mtime alone does not.
 */
const etagOfStats = (s: BigIntStats) =>
  `s${s.size.toString(36)}-${s.mtimeNs.toString(36)}-${s.ctimeNs.toString(36)}-${s.ino.toString(36)}`;

/** The current tag of a file on disk (see etagOfContent). */
export async function etagOfFile(abs: string, st: Stats): Promise<string> {
  if (st.size > MAX_TEXT_FILE_BYTES) return etagOfStats(await fs.stat(abs, { bigint: true }));
  return etagOfContent(await fs.readFile(abs));
}

/** Runs saves to the same file one at a time, so two saves cannot both pass the etag check. */
const pathLocks = new Map<string, Promise<unknown>>();
async function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = pathLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  pathLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (pathLocks.get(key) === tail) pathLocks.delete(key);
  }
}

/** Temp files written during atomic saves; the watcher ignores them. */
export const TEMP_FILE_RE = /\.mindxyz-[0-9a-f]{12}\.tmp$/;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Heuristic used by git and most editors: a NUL byte in the first 8 KB means binary. */
const looksBinary = (buf: Buffer) => buf.subarray(0, 8000).includes(0);

async function statOrNull(abs: string): Promise<Stats | null> {
  try {
    return await fs.stat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function lexists(abs: string): Promise<boolean> {
  return fs.lstat(abs).then(
    () => true,
    () => false,
  );
}

export async function registerFsRoutes(
  app: FastifyInstance,
  guard: PathGuard,
  changes: ChangeFeed = new ChangeFeed(),
) {
  const notRoot = (abs: string, what: string) => {
    if (abs === guard.root) throw new HttpError(400, `Cannot ${what} the workspace root`);
  };

  app.get('/api/fs/list', async (req): Promise<FsEntry[]> => {
    const { path: rel } = parseInput(PathQuery, req.query);
    const dir = await guard.resolve(rel);
    const dirents = await fs.readdir(dir, { withFileTypes: true });

    const entries = await Promise.all(
      dirents.map(async (d): Promise<FsEntry | null> => {
        const abs = path.join(dir, d.name);
        try {
          const lst = await fs.lstat(abs);
          const symlink = lst.isSymbolicLink();
          const target = symlink ? await statOrNull(abs) : lst;
          return {
            name: d.name,
            path: guard.toRel(abs),
            type: target?.isDirectory() ? 'dir' : 'file',
            symlink,
            size: target?.size ?? 0,
            mtimeMs: (target ?? lst).mtimeMs,
          };
        } catch {
          return null; // vanished between readdir and lstat
        }
      }),
    );

    return entries
      .filter((e): e is FsEntry => e !== null)
      .sort((a, b) =>
        a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : collator.compare(a.name, b.name),
      );
  });

  app.get('/api/fs/read', async (req): Promise<FileContent> => {
    const { path: rel } = parseInput(PathQuery, req.query);
    const abs = await guard.resolve(rel);
    const st = await fs.stat(abs);
    if (st.isDirectory()) throw new HttpError(400, 'Is a directory');

    const base = { path: guard.toRel(abs), size: st.size, mtimeMs: st.mtimeMs };
    if (st.size > MAX_TEXT_FILE_BYTES) {
      const etag = await etagOfFile(abs, st);
      return { ...base, etag, content: null, binary: false, tooLarge: true };
    }
    const buf = await fs.readFile(abs);
    const etag = etagOfContent(buf);
    if (looksBinary(buf)) return { ...base, etag, content: null, binary: true, tooLarge: false };
    return { ...base, etag, content: buf.toString('utf8'), binary: false, tooLarge: false };
  });

  app.put(
    '/api/fs/write',
    { bodyLimit: MAX_TEXT_FILE_BYTES * 2 },
    async (req, reply): Promise<WriteResult> => {
      const body = parseInput(WriteRequest, req.body);
      setAuditDetail(reply, {
        path: body.path,
        bytes: Buffer.byteLength(body.content),
        ...(body.force ? { force: true } : {}),
      });
      const abs = await guard.resolve(body.path);
      notRoot(abs, 'write to');
      return withPathLock(abs, async () => {
        const current = await statOrNull(abs);

        if (current?.isDirectory()) throw new HttpError(400, 'Is a directory');
        if (!body.force) {
          const currentEtag = current ? await etagOfFile(abs, current) : null;
          if (current && currentEtag !== body.etag) {
            throw new HttpError(409, 'File changed on disk', { etag: currentEtag });
          }
          if (!current && body.etag !== null) {
            throw new HttpError(409, 'File was deleted on disk', { etag: null });
          }
        }

        // Atomic save: write a temp file next to the real target, then rename over it.
        // Writing to the realpath keeps symlinks intact instead of replacing them with a file.
        const target = current ? await fs.realpath(abs) : abs;
        const tmp = path.join(
          path.dirname(target),
          `.${path.basename(target)}.mindxyz-${randomBytes(6).toString('hex')}.tmp`,
        );
        const bytes = Buffer.from(body.content, 'utf8');
        try {
          await fs.writeFile(tmp, bytes, {
            mode: current ? current.mode & 0o7777 : 0o644,
            flag: 'wx', // never follow or reuse something already at the temp name
          });
          await fs.rename(tmp, target);
        } catch (err) {
          await fs.rm(tmp, { force: true });
          throw err;
        }

        const st = await fs.stat(target);
        changes.emit(guard.toRel(abs), current ? 'change' : 'add');
        return {
          path: guard.toRel(abs),
          etag: etagOfContent(bytes),
          size: st.size,
          mtimeMs: st.mtimeMs,
        };
      });
    },
  );

  app.post('/api/fs/create', async (req, reply) => {
    const body = parseInput(CreateRequest, req.body);
    setAuditDetail(reply, { path: body.path, type: body.type });
    const abs = await guard.resolve(body.path);
    if (body.type === 'dir') await fs.mkdir(abs);
    else await fs.writeFile(abs, '', { flag: 'wx' });
    changes.emit(guard.toRel(abs), body.type === 'dir' ? 'addDir' : 'add');
    return { ok: true, path: guard.toRel(abs) };
  });

  app.post('/api/fs/rename', async (req, reply) => {
    const body = parseInput(RenameRequest, req.body);
    setAuditDetail(reply, { from: body.from, to: body.to });
    const from = await guard.resolve(body.from);
    const to = await guard.resolve(body.to);
    notRoot(from, 'rename');
    const st = await fs.lstat(from).catch(() => null);
    if (!st) throw new HttpError(404, 'Not found');
    if (await lexists(to))
      throw new HttpError(409, 'A file or folder with that name already exists');
    if (to.startsWith(from + path.sep))
      throw new HttpError(400, 'Cannot move a folder into itself');
    await fs.rename(from, to);
    const isDir = st.isDirectory();
    changes.emit(guard.toRel(from), isDir ? 'unlinkDir' : 'unlink');
    changes.emit(guard.toRel(to), isDir ? 'addDir' : 'add');
    return { ok: true, path: guard.toRel(to) };
  });

  app.post('/api/fs/delete', async (req, reply) => {
    const body = parseInput(DeleteRequest, req.body);
    setAuditDetail(reply, { path: body.path });
    const abs = guard.toAbs(body.path);
    notRoot(abs, 'delete');
    // Check the parent, not the entry: deleting a symlink removes only the link itself.
    await guard.resolve(guard.toRel(path.dirname(abs)));
    const st = await fs.lstat(abs).catch(() => null);
    if (!st) throw new HttpError(404, 'Not found');
    await fs.rm(abs, { recursive: true });
    changes.emit(guard.toRel(abs), st.isDirectory() ? 'unlinkDir' : 'unlink');
    return { ok: true };
  });
}
