import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SecretName, SecretWrite, type SecretInfo, type SecretsResponse } from '@mindxyz/shared';
import { noteAuditDetail } from './audit';
import { HttpError, parseInput } from './http';
import { readJsonFile, writeJsonFile } from './stateFile';

interface Stored {
  value: string;
  updatedAt: string;
}

const StoredFile = z.object({
  secrets: z.record(z.string(), z.object({ value: z.string(), updatedAt: z.string() })),
});

/** Last few characters, only for values long enough that this gives nothing useful away. */
const hintOf = (value: string) => (value.length >= 16 ? '…' + value.slice(-4) : '');

/**
 * Keys and tokens the server uses on the user's behalf (model provider API keys, later MCP
 * tokens). Kept in the server's data directory (secrets.json, mode 600), which in split mode the
 * terminal user cannot read. The browser can set and remove them but never read them back.
 */
export class SecretStore {
  private readonly file: string | null;
  private secrets = new Map<string, Stored>();

  constructor(
    dataDir: string | null,
    private readonly warn: (msg: string) => void = () => {},
  ) {
    this.file = dataDir ? path.join(dataDir, 'secrets.json') : null;
    if (!this.file) return;
    try {
      const raw = readJsonFile(this.file);
      if (raw === undefined) return;
      const parsed = StoredFile.safeParse(raw);
      if (!parsed.success) throw new Error('unexpected format');
      this.secrets = new Map(Object.entries(parsed.data.secrets));
    } catch (err) {
      this.warn(`Could not read ${this.file}: ${(err as Error).message}`);
    }
  }

  get persistent() {
    return this.file !== null;
  }

  list(): SecretInfo[] {
    return [...this.secrets]
      .map(([name, s]) => ({ name, updatedAt: s.updatedAt, hint: hintOf(s.value) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** For server-side use only (calling a model provider); never sent to the browser. */
  get(name: string): string | undefined {
    return this.secrets.get(name)?.value;
  }

  set(name: string, value: string) {
    const next = new Map(this.secrets).set(name, { value, updatedAt: new Date().toISOString() });
    this.save(next);
  }

  delete(name: string): boolean {
    if (!this.secrets.has(name)) return false;
    const next = new Map(this.secrets);
    next.delete(name);
    this.save(next);
    return true;
  }

  /** Saved before the change is visible, so a failed write changes nothing. */
  private save(next: Map<string, Stored>) {
    if (this.file) writeJsonFile(this.file, { secrets: Object.fromEntries(next) });
    this.secrets = next;
  }
}

const NameParams = z.object({ name: SecretName });

export function registerSecretRoutes(
  app: FastifyInstance,
  store: SecretStore,
  opts: { isolated: boolean },
) {
  app.get('/api/secrets', async (): Promise<SecretsResponse> => ({
    secrets: store.list(),
    isolated: opts.isolated,
    persistent: store.persistent,
  }));

  app.put('/api/secrets/:name', async (req) => {
    const { name } = parseInput(NameParams, req.params);
    const { value } = parseInput(SecretWrite, req.body);
    noteAuditDetail(req, { name });
    store.set(name, value);
    return { ok: true };
  });

  app.delete('/api/secrets/:name', async (req) => {
    const { name } = parseInput(NameParams, req.params);
    noteAuditDetail(req, { name });
    if (!store.delete(name)) throw new HttpError(404, 'No secret with that name');
    return { ok: true };
  });
}
