import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateTokenRequest,
  TokenScope,
  type CreateTokenResponse,
  type TokenInfo,
  type TokensResponse,
} from '@mindxyz/shared';
import { noteAuditDetail } from '../audit';
import { HttpError, parseInput } from '../http';
import { readJsonFile, writeJsonFile } from '../stateFile';

const MAX_TOKENS = 50;
/** lastUsedAt is saved at most this often per token, so busy clients do not rewrite the file. */
const LAST_USED_GRANULARITY_MS = 60_000;

const Stored = z.object({
  id: z.string(),
  name: z.string(),
  scopes: z.array(TokenScope),
  /** SHA-256 of the whole token, base64url. The token itself is never stored. */
  hash: z.string(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
});
type Stored = z.infer<typeof Stored>;
const StoredFile = z.object({ tokens: z.array(Stored) });

/** mxt_<8 hex id>_<43 base64url characters>: the id finds the entry, the rest is the secret. */
const TOKEN_RE = /^mxt_([0-9a-f]{8})_[A-Za-z0-9_-]{43}$/;
const hashOf = (token: string) => createHash('sha256').update(token).digest('base64url');

const info = (t: Stored): TokenInfo => ({
  id: t.id,
  name: t.name,
  scopes: t.scopes,
  createdAt: t.createdAt,
  expiresAt: t.expiresAt,
  lastUsedAt: t.lastUsedAt,
});

/**
 * Access tokens for AI clients (MCP). Kept in the server's data directory (tokens.json, mode
 * 600) as hashes. A token works only at /mcp and only for its scopes; revoking deletes it, which
 * takes effect on the client's next request.
 */
export class TokenStore {
  private readonly file: string | null;
  private tokens: Stored[] = [];

  constructor(
    dataDir: string | null,
    private readonly warn: (msg: string) => void = () => {},
  ) {
    this.file = dataDir ? path.join(dataDir, 'tokens.json') : null;
    if (!this.file) return;
    try {
      const raw = readJsonFile(this.file);
      if (raw === undefined) return;
      const parsed = StoredFile.safeParse(raw);
      if (!parsed.success) throw new Error('unexpected format');
      this.tokens = parsed.data.tokens;
    } catch (err) {
      this.warn(`Could not read ${this.file}: ${(err as Error).message}`);
    }
  }

  get persistent() {
    return this.file !== null;
  }

  list(): TokenInfo[] {
    return this.tokens.map(info);
  }

  create(req: CreateTokenRequest, now = Date.now()): CreateTokenResponse {
    if (this.tokens.length >= MAX_TOKENS) {
      throw new HttpError(409, `At most ${MAX_TOKENS} tokens; revoke some first`);
    }
    let id: string;
    do id = randomBytes(4).toString('hex');
    while (this.tokens.some((t) => t.id === id));
    const token = `mxt_${id}_${randomBytes(32).toString('base64url')}`;
    const stored: Stored = {
      id,
      name: req.name,
      scopes: [...new Set(req.scopes)],
      hash: hashOf(token),
      createdAt: new Date(now).toISOString(),
      expiresAt:
        req.expiresInDays === null
          ? null
          : new Date(now + req.expiresInDays * 86_400_000).toISOString(),
      lastUsedAt: null,
    };
    this.save([...this.tokens, stored]);
    return { token, info: info(stored) };
  }

  revoke(id: string): boolean {
    if (!this.tokens.some((t) => t.id === id)) return false;
    this.save(this.tokens.filter((t) => t.id !== id));
    return true;
  }

  /** The token's entry if it is well-formed, known, unexpired and matches; null otherwise. */
  verify(token: string | undefined, now = Date.now()): TokenInfo | null {
    const m = token ? TOKEN_RE.exec(token) : null;
    if (!m) return null;
    const entry = this.tokens.find((t) => t.id === m[1]);
    if (!entry) return null;
    const a = Buffer.from(hashOf(token!));
    const b = Buffer.from(entry.hash);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now) return null;
    this.touch(entry, now);
    return info(entry);
  }

  private touch(entry: Stored, now: number) {
    const last = entry.lastUsedAt ? Date.parse(entry.lastUsedAt) : 0;
    if (now - last < LAST_USED_GRANULARITY_MS) return;
    const updated = this.tokens.map((t) =>
      t.id === entry.id ? { ...t, lastUsedAt: new Date(now).toISOString() } : t,
    );
    try {
      this.save(updated);
    } catch (err) {
      this.warn(`Could not record token use: ${(err as Error).message}`);
    }
  }

  /** Saved before the change is visible, so a failed write changes nothing. */
  private save(next: Stored[]) {
    if (this.file) writeJsonFile(this.file, { tokens: next });
    this.tokens = next;
  }
}

const IdParams = z.object({ id: z.string().regex(/^[0-9a-f]{8}$/) });

/** Managing tokens needs a browser session; a token can never create or list tokens. */
export function registerTokenRoutes(app: FastifyInstance, store: TokenStore) {
  app.get('/api/tokens', async (): Promise<TokensResponse> => ({
    tokens: store.list(),
    persistent: store.persistent,
  }));

  app.post('/api/tokens', async (req): Promise<CreateTokenResponse> => {
    const body = parseInput(CreateTokenRequest, req.body);
    noteAuditDetail(req, { name: body.name, scopes: body.scopes });
    const created = store.create(body);
    noteAuditDetail(req, { id: created.info.id });
    return created;
  });

  app.delete('/api/tokens/:id', async (req) => {
    const { id } = parseInput(IdParams, req.params);
    noteAuditDetail(req, { id });
    if (!store.revoke(id)) throw new HttpError(404, 'No token with that id');
    return { ok: true };
  });
}
