import { appendFile, mkdir, open, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuditEntry, AuditResponse } from '@mindxyz/shared';
import { parseInput } from './http';
import { isInternalRequest } from './internal';

/**
 * Response header a route uses to say what it changed (file paths, the command run). The server
 * moves it into the audit log and never passes it to the browser. In split mode the workspace host
 * sets it and the proxy reads it, so the log stays on the server's side, away from terminals.
 */
export const AUDIT_HEADER = 'x-mindxyz-audit';

const MAX_DETAIL_STRING = 1000;

function clip(value: unknown): unknown {
  if (typeof value === 'string' && value.length > MAX_DETAIL_STRING) {
    return value.slice(0, MAX_DETAIL_STRING) + '…';
  }
  if (Array.isArray(value)) return value.slice(0, 50).map(clip);
  return value;
}

/** Long strings and lists shortened, so one entry stays small. */
export const clipDetail = (detail: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(detail).map(([k, v]) => [k, clip(v)]));

/** Called by routes: record what this request changed. */
export function setAuditDetail(reply: FastifyReply, detail: Record<string, unknown>) {
  reply.header(AUDIT_HEADER, Buffer.from(JSON.stringify(clipDetail(detail))).toString('base64url'));
}

export function decodeAuditDetail(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const details = new WeakMap<FastifyRequest, Record<string, unknown>>();

/** Attach detail to a request handled in this process, or read from the host's response. */
export function noteAuditDetail(req: FastifyRequest, detail: Record<string, unknown> | undefined) {
  if (detail) details.set(req, { ...details.get(req), ...detail });
}

/** Keep the last entries in memory too, so the log can be shown without a data directory. */
const MEMORY_ENTRIES = 500;
/** Size at which audit.jsonl is moved to audit.1.jsonl (one older file is kept). */
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
/** How much of the end of the file is read to show recent entries. */
const TAIL_BYTES = 512 * 1024;

/**
 * Append-only JSONL log of changes made through the IDE, in the server's data directory
 * (mode 600). Agent and MCP tool calls will be recorded here too.
 */
export class AuditLog {
  private readonly file: string | null;
  private readonly memory: AuditEntry[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string | null,
    private readonly warn: (msg: string) => void = () => {},
    private readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {
    this.file = dataDir ? path.join(dataDir, 'audit.jsonl') : null;
  }

  get persistent() {
    return this.file !== null;
  }

  /** Writes are queued so lines never interleave and rotation never races an append. */
  record(entry: AuditEntry): Promise<void> {
    this.memory.push(entry);
    if (this.memory.length > MEMORY_ENTRIES) this.memory.shift();
    const file = this.file;
    if (!file) return Promise.resolve();
    this.queue = this.queue
      .then(async () => {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        const size = await stat(file).then(
          (s) => s.size,
          () => 0,
        );
        if (size > this.maxBytes) await rename(file, file.replace(/\.jsonl$/, '.1.jsonl'));
        await appendFile(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
      })
      .catch((err: unknown) => this.warn(`Could not write the audit log: ${String(err)}`));
    return this.queue;
  }

  /** The most recent entries, newest first; reaches into the older file right after a rotation. */
  async recent(limit: number): Promise<AuditEntry[]> {
    await this.queue;
    if (!this.file) return this.memory.slice(-limit).reverse();
    const entries = await readTail(this.file, limit);
    if (entries.length < limit) {
      const older = this.file.replace(/\.jsonl$/, '.1.jsonl');
      entries.push(...(await readTail(older, limit - entries.length)));
    }
    return entries;
  }
}

/** Up to `limit` entries from the end of a JSONL file, newest first. */
async function readTail(file: string, limit: number): Promise<AuditEntry[]> {
  let text: string;
  try {
    const fh = await open(file, 'r');
    try {
      const { size } = await fh.stat();
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      text = buf.toString('utf8');
      if (start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    } finally {
      await fh.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const entries: AuditEntry[] = [];
  for (const line of text.split('\n').reverse()) {
    if (entries.length >= limit) break;
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as AuditEntry);
    } catch {
      /* a damaged line: skip it */
    }
  }
  return entries;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });

/**
 * Logs every request that changes something (any /api method but GET/HEAD), including failed
 * logins, with what the route reported through AUDIT_HEADER. Bodies are never logged.
 */
export function registerAudit(app: FastifyInstance, log: AuditLog) {
  // Routes served in this process set the header; take it off before it reaches the browser.
  app.addHook('onSend', async (req, reply) => {
    const raw = reply.getHeader(AUDIT_HEADER);
    if (raw === undefined) return;
    reply.removeHeader(AUDIT_HEADER);
    noteAuditDetail(req, decodeAuditDetail(raw));
  });

  // Runs for proxied (hijacked) requests too: Fastify fires it when the response finishes.
  app.addHook('onResponse', async (req, reply) => {
    const url = req.url.split('?')[0] ?? '';
    if (READ_METHODS.has(req.method) || !url.startsWith('/api/')) return;
    // A tool's own request in single-process mode: the tool call is logged instead.
    if (isInternalRequest(req.headers)) return;
    const detail = details.get(req);
    await log.record({
      ts: new Date().toISOString(),
      ip: req.ip,
      method: req.method,
      path: url,
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
      actor: { kind: 'browser' },
      ...(detail ? { detail } : {}),
    });
  });

  app.get('/api/audit', async (req): Promise<AuditResponse> => {
    const { limit } = parseInput(AuditQuery, req.query);
    return { entries: await log.recent(limit), persistent: log.persistent };
  });
}
