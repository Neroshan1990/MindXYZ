import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  CodeIntelValues,
  CodeTrustRequest,
  DEFAULT_CODE_INTEL,
  ProjectPath,
  profileOf,
  type CodeIntelPush,
  type CodeIntelSettingsResponse,
  type CodeTrustResponse,
} from '@mindxyz/shared';
import { z } from 'zod';
import { noteAuditDetail } from '../audit';
import { HttpError, parseInput } from '../http';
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

const MAX_TRUSTED = 500;
const TrustFile = z.object({ trusted: z.array(ProjectPath).max(MAX_TRUSTED) });

/**
 * Projects the owner trusts: their language servers may run project code (when code execution is
 * on). Kept by the server in DATA_DIR/code-trust.json (mode 600), like the settings.
 */
export class CodeTrustStore {
  private readonly file: string | null;
  private value: string[] = [];

  constructor(
    dataDir: string | null,
    private readonly warn: (msg: string) => void,
  ) {
    this.file = dataDir ? path.join(dataDir, 'code-trust.json') : null;
    if (!this.file) return;
    try {
      const raw = readJsonFile(this.file);
      if (raw !== undefined) this.value = TrustFile.parse(raw).trusted;
    } catch (err) {
      this.warn(`Could not read ${this.file}, trusting no project: ${(err as Error).message}`);
    }
  }

  get(): string[] {
    return this.value;
  }

  set(project: string, trusted: boolean) {
    const next = this.value.filter((p) => p !== project);
    if (trusted) next.push(project);
    next.sort();
    if (next.length > MAX_TRUSTED) throw new HttpError(400, 'Too many trusted projects');
    if (this.file) writeJsonFile(this.file, { trusted: next });
    this.value = next;
  }
}

/** Hands the settings and trusted projects to the workspace; false when it could not be reached. */
export type ApplyCodeIntel = (push: CodeIntelPush) => Promise<boolean>;

const MAX_RETRY_MS = 30_000;

/**
 * GET and PUT /api/code/settings and /api/code/trust (server only, cookie session), and keeping
 * the workspace host in step: both are sent when the server is ready and after every change, and
 * sent again, backing off, until the host has them.
 */
export function registerCodeIntelRoutes(
  app: FastifyInstance,
  store: CodeIntelStore,
  apply: ApplyCodeIntel,
  trust: CodeTrustStore = new CodeTrustStore(null, () => {}),
) {
  let applied = false;
  let retry: NodeJS.Timeout | undefined;
  let delay = 1000;
  let closed = false;
  // Bumped on every change, so a send that was overtaken does not mark the host as up to date.
  let generation = 0;
  // One send at a time, so the host always ends with the latest values.
  let chain: Promise<boolean> = Promise.resolve(true);

  const send = async (): Promise<boolean> => {
    clearTimeout(retry);
    const sent = generation;
    const ok = await apply({ values: store.get(), trusted: trust.get() }).catch(() => false);
    if (sent !== generation) return ok; // changed meanwhile; that send follows this one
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
  const changed = () => {
    generation++;
    applied = false;
    return sync();
  };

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
    await changed();
    return answer();
  });

  app.get('/api/code/trust', async (): Promise<CodeTrustResponse> => ({ trusted: trust.get() }));

  app.put('/api/code/trust', async (req): Promise<CodeTrustResponse> => {
    const { project, trusted } = parseInput(CodeTrustRequest, req.body);
    trust.set(project, trusted);
    noteAuditDetail(req, { project: project || '(workspace root)', trusted });
    await changed();
    return { trusted: trust.get() };
  });
}
