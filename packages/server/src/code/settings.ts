import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  CodeIntelValues,
  DEFAULT_CODE_INTEL,
  profileOf,
  type CodeIntelSettingsResponse,
} from '@mindxyz/shared';
import { noteAuditDetail } from '../audit';
import { parseInput } from '../http';
import { readJsonFile, writeJsonFile } from '../stateFile';

/**
 * The code intelligence settings, kept by the server in DATA_DIR/code-intel.json (mode 600), out
 * of reach of terminals: code execution for language servers is turned on here and nowhere else.
 */
export class CodeIntelStore {
  private readonly file: string | null;
  private value: CodeIntelValues = DEFAULT_CODE_INTEL;

  constructor(
    dataDir: string | null,
    private readonly warn: (msg: string) => void,
  ) {
    this.file = dataDir ? path.join(dataDir, 'code-intel.json') : null;
    if (!this.file) return;
    try {
      const raw = readJsonFile(this.file);
      // Fill in fields added in later versions from the defaults.
      if (raw !== undefined) {
        this.value = CodeIntelValues.parse({ ...DEFAULT_CODE_INTEL, ...(raw as object) });
      }
    } catch (err) {
      this.warn(`Could not read ${this.file}, using defaults: ${(err as Error).message}`);
    }
  }

  get(): CodeIntelValues {
    return this.value;
  }

  set(next: CodeIntelValues) {
    if (this.file) writeJsonFile(this.file, next);
    this.value = next;
  }
}

/** Hands the settings to the workspace; false when it could not be reached. */
export type ApplyCodeIntel = (values: CodeIntelValues) => Promise<boolean>;

const MAX_RETRY_MS = 30_000;

/**
 * GET and PUT /api/code/settings (server only, cookie session), and keeping the workspace host in
 * step: the settings are sent when the server is ready and after every change, and sent again,
 * backing off, until the host has them.
 */
export function registerCodeIntelRoutes(
  app: FastifyInstance,
  store: CodeIntelStore,
  apply: ApplyCodeIntel,
) {
  let applied = false;
  let retry: NodeJS.Timeout | undefined;
  let delay = 1000;
  let closed = false;
  // One send at a time, so the host always ends with the latest values.
  let chain: Promise<boolean> = Promise.resolve(true);

  const send = async (): Promise<boolean> => {
    clearTimeout(retry);
    const values = store.get();
    const ok = await apply(values).catch(() => false);
    if (values !== store.get()) return ok; // changed meanwhile; that send follows this one
    applied = ok;
    if (ok || closed) {
      delay = 1000;
    } else {
      retry = setTimeout(() => void sync(), delay);
      retry.unref();
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
    return ok;
  };
  const sync = () => (chain = chain.then(send));

  app.addHook('onReady', async () => {
    void sync();
  });
  app.addHook('onClose', async () => {
    closed = true;
    clearTimeout(retry);
  });

  const answer = (): CodeIntelSettingsResponse => ({
    values: store.get(),
    profile: profileOf(store.get()),
    applied,
  });

  app.get('/api/code/settings', async () => answer());

  app.put('/api/code/settings', async (req) => {
    const next = parseInput(CodeIntelValues, req.body);
    store.set(next);
    noteAuditDetail(req, {
      profile: profileOf(next),
      engine: next.engine,
      codeExecution: next.codeExecution,
    });
    applied = false;
    await sync();
    return answer();
  });
}
