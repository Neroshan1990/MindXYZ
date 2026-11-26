import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import multipart from '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PathQuery } from '@mindxyz/shared';
import { setAuditDetail } from '../audit';
import { ChangeFeed } from '../changes';
import { HttpError, parseInput } from '../http';
import type { PathGuard } from './pathGuard';

const UploadQuery = z.object({
  dir: z.string().max(4096).default(''),
  overwrite: z.enum(['0', '1']).default('0'),
});

/** Image types the editor previews. SVG is served sandboxed (see /api/fs/raw). */
export const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};

const MAX_RAW_BYTES = 20 * 1024 * 1024;

/** Content-Disposition that survives non-ASCII names (RFC 6266 / 5987). */
export function contentDisposition(type: 'attachment' | 'inline', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function safeUploadName(raw: string): string {
  const name = path.posix.basename(raw.replace(/\\/g, '/')).trim();
  if (!name || name === '.' || name === '..' || name.includes('\0')) {
    throw new HttpError(400, `Invalid file name: ${JSON.stringify(raw)}`);
  }
  return name;
}

export async function registerTransferRoutes(
  app: FastifyInstance,
  guard: PathGuard,
  opts: { maxUploadBytes: number; changes?: ChangeFeed },
) {
  const changes = opts.changes ?? new ChangeFeed();
  await app.register(multipart, {
    limits: { fileSize: opts.maxUploadBytes, files: 100, fields: 0, parts: 100 },
  });

  app.post('/api/fs/upload', async (req, reply) => {
    const { dir, overwrite } = parseInput(UploadQuery, req.query);
    const saved: string[] = [];
    const skipped: string[] = [];
    // Set again at the end; this one covers uploads that fail partway.
    setAuditDetail(reply, { dir });
    const dirAbs = await guard.resolve(dir);
    if (!(await fs.stat(dirAbs)).isDirectory())
      throw new HttpError(400, 'Upload target is not a folder');
    if (!req.isMultipart()) throw new HttpError(400, 'Expected multipart/form-data');

    for await (const part of req.files()) {
      const name = safeUploadName(part.filename);
      const target = path.join(dirAbs, name);
      await guard.resolve(guard.toRel(target)); // also rejects symlinks pointing outside

      const exists = await fs.lstat(target).then(
        () => true,
        () => false,
      );
      if (exists && overwrite !== '1') {
        part.file.resume(); // drain so the next part can be read
        skipped.push(guard.toRel(target));
        continue;
      }

      const tmp = path.join(dirAbs, `.${name}.mindxyz-${randomBytes(6).toString('hex')}.tmp`);
      try {
        await pipeline(part.file, createWriteStream(tmp, { flags: 'wx', mode: 0o644 }));
        await fs.rename(tmp, target);
      } catch (err) {
        await fs.rm(tmp, { force: true });
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
          throw new HttpError(
            413,
            `${name} is larger than ${Math.round(opts.maxUploadBytes / 1048576)} MB`,
          );
        }
        throw err;
      }
      saved.push(guard.toRel(target));
      changes.emit(guard.toRel(target), exists ? 'change' : 'add');
      setAuditDetail(reply, { dir, saved });
    }
    return { saved, skipped };
  });

  app.get('/api/fs/download', async (req, reply) => {
    const { path: rel } = parseInput(PathQuery, req.query);
    const abs = await guard.resolve(rel);
    const st = await fs.stat(abs);
    const name = path.basename(abs) || 'workspace';

    if (st.isFile()) {
      reply
        .header('Content-Disposition', contentDisposition('attachment', name))
        .header('Content-Length', st.size)
        .type('application/octet-stream');
      return reply.send(createReadStream(abs));
    }

    // Folders stream as .tar.gz (no temp file; symlinks are stored, not followed).
    const tar = spawn('tar', ['-czf', '-', '-C', path.dirname(abs), path.basename(abs)], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    req.raw.on('close', () => tar.kill());
    reply
      .header('Content-Disposition', contentDisposition('attachment', `${name}.tar.gz`))
      .type('application/gzip');
    return reply.send(tar.stdout);
  });

  app.get('/api/fs/raw', async (req, reply) => {
    const { path: rel } = parseInput(PathQuery, req.query);
    const abs = await guard.resolve(rel);
    const ext = path.extname(abs).slice(1).toLowerCase();
    const type = IMAGE_TYPES[ext];
    if (!type) throw new HttpError(415, 'Preview is only available for images');
    const st = await fs.stat(abs);
    if (!st.isFile()) throw new HttpError(400, 'Not a file');
    if (st.size > MAX_RAW_BYTES) throw new HttpError(413, 'Image too large to preview');

    reply
      .type(type)
      .header('Cache-Control', 'no-store')
      .header('Content-Disposition', contentDisposition('inline', path.basename(abs)))
      // An SVG opened directly could run script on our origin; the sandbox prevents that.
      .header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
      );
    return reply.send(createReadStream(abs));
  });
}
