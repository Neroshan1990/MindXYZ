import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  FLOW_MAX_RUNS,
  type FlowData,
  type FlowProjectResponse,
  type FlowRun,
  type FlowStartRequest,
  type ServerMessage,
} from '@mindxyz/shared';
import type { Outline } from '../code/outline';
import type { CallRow } from '../code/store';
import { projectOfDir } from '../code/project';
import type { CodeIntelRuntime } from '../code/runtime';
import type { PathGuard } from '../fs/pathGuard';
import { HttpError } from '../http';
import type { PtyManager } from '../terminal/ptyManager';
import { convert, parseRaw, type RawTrace } from './convert';
import { inferEdges } from './infer';
import { addSymbols } from './symbols';

/** Recordings kept on disk, all together (the oldest go first). */
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
/** A tracer file larger than this is skipped (a very long, very busy run). */
const MAX_RAW_BYTES = 256 * 1024 * 1024;

/**
 * The tracers: dist/trace in a build (copied there by tsup), trace/ next to src while developing
 * and testing.
 */
export function findTraceDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const dir of [path.join(here, 'trace'), path.resolve(here, '../../trace')]) {
    if (existsSync(path.join(dir, 'node-preload.mjs'))) return dir;
  }
  throw new Error('The function-flow tracers are missing (trace/node-preload.mjs)');
}

export interface FlowRecorderDeps {
  guard: PathGuard;
  terminals: PtyManager;
  /** Tell clients the terminal list changed. */
  announce: () => void;
  broadcast: (msg: ServerMessage) => unknown;
  runtime: CodeIntelRuntime;
  /** The code index's outline of a file, to name recorded functions as the index does. */
  outline: (rel: string) => Promise<Outline | null>;
  /** The code graph's calls, to give quick Node functions their callers. */
  graph?: { scan: () => Promise<unknown>; callsTo: (name: string) => CallRow[] };
  /** Where recordings are kept: the terminal user's state folder, never the workspace. */
  dir: string;
  traceDir?: string;
  log?: (msg: string) => void;
}

interface Active {
  id: string;
  terminalId: string;
  timer: ReturnType<typeof setTimeout>;
  /** Why it is ending, when MindXYZ ended it. */
  endedBy: 'stopped' | 'timeout' | null;
}

const runFile = (dir: string, id: string) => path.join(dir, id, 'run.json');
const dataFile = (dir: string, id: string) => path.join(dir, id, 'flow.json');
const rawDir = (dir: string, id: string) => path.join(dir, id, 'raw');

async function writeJson(file: string, data: unknown) {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await fs.rename(tmp, file);
}

/**
 * Function-flow recordings: runs a command in a terminal with the tracers loaded, and when it ends
 * turns what they wrote into flow data. One recording at a time. Recording runs the project's
 * code, so it needs code execution on and the project trusted, as the language servers' trusted
 * mode does.
 */
export class FlowRecorder {
  private active: Active | null = null;
  private readonly ready: Promise<void>;
  private readonly traceDir: string;

  constructor(private readonly deps: FlowRecorderDeps) {
    this.traceDir = deps.traceDir ?? findTraceDir();
    this.ready = this.recover();
  }

  /** Recordings cut off by a restart of the host: say so, and drop their tracer files. */
  private async recover() {
    await fs.mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    for (const run of await this.readRuns()) {
      if (run.state !== 'recording') continue;
      await fs.rm(rawDir(this.deps.dir, run.id), { recursive: true, force: true });
      await writeJson(runFile(this.deps.dir, run.id), {
        ...run,
        state: 'failed',
        terminalId: null,
        error: 'MindXYZ restarted during the recording.',
      } satisfies FlowRun);
    }
  }

  private async readRuns(): Promise<FlowRun[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.deps.dir);
    } catch {
      return [];
    }
    const runs: FlowRun[] = [];
    for (const name of names) {
      if (!/^[0-9a-f]{12}$/.test(name)) continue;
      try {
        runs.push(JSON.parse(await fs.readFile(runFile(this.deps.dir, name), 'utf8')) as FlowRun);
      } catch {
        // half-written or removed meanwhile
      }
    }
    return runs.sort((a, b) => b.startedAt - a.startedAt);
  }

  async list(): Promise<FlowRun[]> {
    await this.ready;
    return this.readRuns();
  }

  async run(id: string): Promise<FlowRun | null> {
    await this.ready;
    try {
      return JSON.parse(await fs.readFile(runFile(this.deps.dir, id), 'utf8')) as FlowRun;
    } catch {
      return null;
    }
  }

  async data(id: string): Promise<FlowData | null> {
    const run = await this.run(id);
    if (!run) return null;
    if (run.state === 'recording' || run.state === 'failed') {
      const empty = { functions: [], edges: [], tree: [], tracks: [], spans: [] };
      return { run, ...empty, spansTruncated: false };
    }
    try {
      const data = JSON.parse(await fs.readFile(dataFile(this.deps.dir, id), 'utf8')) as FlowData;
      return { ...data, run };
    } catch {
      return null;
    }
  }

  /** Whether recording can start in this folder, and if not, why. */
  private checkTrust(cwdRel: string): string {
    const project = projectOfDir(this.deps.guard.root, cwdRel);
    const { runtime } = this.deps;
    if (!runtime.get().codeExecution) {
      throw new HttpError(
        409,
        'Recording runs the project\'s code. Turn on "Let MindXYZ run project code" in Settings → Code intelligence → Advanced, then trust the project.',
      );
    }
    if (!runtime.trusted().includes(project)) {
      const name = project || 'the workspace root';
      throw new HttpError(409, `Recording runs the project's code. Trust ${name} first.`);
    }
    return project;
  }

  /** The project a folder belongs to and whether recording may start there. */
  async projectFor(rawCwd: string): Promise<FlowProjectResponse> {
    const abs = await this.deps.guard.resolve(rawCwd);
    if (!(await fs.stat(abs).catch(() => null))?.isDirectory()) {
      throw new HttpError(404, 'No such folder');
    }
    const cwd = this.deps.guard.toRel(abs);
    const project = projectOfDir(this.deps.guard.root, cwd);
    return {
      cwd,
      project,
      trusted: this.deps.runtime.trusted().includes(project),
      codeExecution: this.deps.runtime.get().codeExecution,
    };
  }

  async start(req: FlowStartRequest): Promise<FlowRun> {
    await this.ready;
    if (this.active) throw new HttpError(409, 'A recording is running. Stop it first.');
    const cwdAbs = await this.deps.guard.resolve(req.cwd);
    if (!(await fs.stat(cwdAbs)).isDirectory()) throw new HttpError(400, 'cwd is not a folder');
    const cwd = this.deps.guard.toRel(cwdAbs);
    const project = this.checkTrust(cwd);

    const id = randomBytes(6).toString('hex');
    const raw = rawDir(this.deps.dir, id);
    await fs.mkdir(raw, { recursive: true, mode: 0o700 });
    const startedAt = Date.now();
    const preload = pathToFileURL(path.join(this.traceDir, 'node-preload.mjs')).href;
    const base = process.env;
    const env: Record<string, string> = {
      MINDXYZ_FLOW_DIR: raw,
      MINDXYZ_FLOW_ROOT: this.deps.guard.root,
      NODE_OPTIONS: [base.NODE_OPTIONS, `--import=${preload}`, '--enable-source-maps']
        .filter(Boolean)
        .join(' '),
      PYTHONPATH: [path.join(this.traceDir, 'python'), base.PYTHONPATH]
        .filter(Boolean)
        .join(path.delimiter),
    };

    let terminalId: string;
    try {
      terminalId = this.deps.terminals.create({
        cols: 160,
        rows: 40,
        cwdAbs,
        cwdRel: cwd,
        command: req.command,
        exec: true,
        env,
        title: `◉ ${req.command}`,
        onExit: (code) => void this.finish(id, code),
      });
    } catch (err) {
      await fs.rm(path.join(this.deps.dir, id), { recursive: true, force: true });
      throw new HttpError(429, (err as Error).message); // too many terminals
    }
    const timer = setTimeout(() => this.end('timeout'), req.timeoutMin * 60_000);
    timer.unref();
    this.active = { id, terminalId, timer, endedBy: null };
    const run: FlowRun = {
      id,
      command: req.command,
      cwd,
      project,
      startedAt,
      durationMs: null,
      exitCode: null,
      state: 'recording',
      terminalId,
      processes: [],
      functions: 0,
      calls: 0,
    };
    await writeJson(runFile(this.deps.dir, id), run);
    this.deps.announce();
    this.deps.broadcast({ type: 'flow:status', id, state: 'recording' });
    return run;
  }

  /** Stop the running recording: the command gets a hangup, as when a terminal closes. */
  async stop(id: string): Promise<FlowRun> {
    await this.ready;
    const run = await this.run(id);
    if (!run) throw new HttpError(404, 'No such recording');
    if (this.active?.id === id) this.end('stopped');
    return run;
  }

  private end(why: 'stopped' | 'timeout') {
    const a = this.active;
    if (!a || a.endedBy) return;
    a.endedBy = why;
    this.deps.terminals.terminate(a.terminalId);
  }

  async remove(id: string) {
    await this.ready;
    if (this.active?.id === id)
      throw new HttpError(409, 'The recording is running. Stop it first.');
    if (!(await this.run(id))) throw new HttpError(404, 'No such recording');
    await fs.rm(path.join(this.deps.dir, id), { recursive: true, force: true });
    this.deps.broadcast({ type: 'flow:status', id, state: 'deleted' });
  }

  /** The command ended: read what the tracers wrote and keep the result. */
  private async finish(id: string, exitCode: number | null) {
    const a = this.active;
    if (a?.id !== id) return;
    clearTimeout(a.timer);
    const run = await this.run(id);
    this.active = null;
    if (!run) return;
    const durationMs = Date.now() - run.startedAt;
    let next: FlowRun;
    try {
      const raws = await this.readRaw(id);
      const converted = convert(raws, {
        root: this.deps.guard.root,
        startedAt: run.startedAt,
        traceDir: this.traceDir,
      });
      if (this.deps.runtime.get().engine !== 'off') {
        await addSymbols(converted.functions, this.deps.outline);
        // Callers of functions too quick for Node's sampled timeline, from the code graph.
        const sampledOnly = converted.processes.some((p) => !p.exact);
        if (sampledOnly && this.deps.graph) {
          await this.deps.graph.scan();
          converted.edges.push(
            ...inferEdges(converted.functions, converted.edges, this.deps.graph.callsTo),
          );
        }
      }
      const state = a.endedBy ?? 'done';
      next = {
        ...run,
        durationMs,
        exitCode,
        state: converted.processes.length ? state : 'failed',
        terminalId: null,
        processes: converted.processes,
        functions: converted.functions.length,
        calls: converted.calls,
        ...(converted.processes.length
          ? {}
          : {
              error:
                'Nothing was recorded: the command ran no Node.js or Python code from the workspace, or ended before the tracer could write.',
            }),
      };
      const { processes: _p, calls: _c, ...rest } = converted;
      await writeJson(dataFile(this.deps.dir, id), { run: next, ...rest } satisfies FlowData);
    } catch (err) {
      this.deps.log?.(`flow ${id}: ${(err as Error).message}`);
      next = {
        ...run,
        durationMs,
        exitCode,
        state: 'failed',
        terminalId: null,
        error: 'The recording could not be read.',
      };
    }
    await fs.rm(rawDir(this.deps.dir, id), { recursive: true, force: true });
    await writeJson(runFile(this.deps.dir, id), next);
    this.deps.broadcast({ type: 'flow:status', id, state: next.state });
    await this.prune();
  }

  /** The tracer files, once they have stopped changing (children can end after their parent). */
  private async readRaw(id: string): Promise<RawTrace[]> {
    const dir = rawDir(this.deps.dir, id);
    let last = '';
    for (let i = 0; i < 15; i++) {
      const names = (await fs.readdir(dir).catch(() => [] as string[])).sort();
      const sizes = await Promise.all(
        names.map((n) =>
          fs.stat(path.join(dir, n)).then(
            (s) => s.size,
            () => -1,
          ),
        ),
      );
      const now = JSON.stringify([names, sizes]);
      if (now === last) break;
      last = now;
      await new Promise((r) => setTimeout(r, 200));
    }
    const raws: RawTrace[] = [];
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      if (!/^(node|python)-\d+\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      const st = await fs.lstat(file);
      if (!st.isFile() || st.size > MAX_RAW_BYTES) continue;
      try {
        const raw = parseRaw(JSON.parse(await fs.readFile(file, 'utf8')));
        if (raw) raws.push(raw);
      } catch {
        // cut short (killed while writing): skip it
      }
    }
    return raws;
  }

  /** Keep the newest FLOW_MAX_RUNS recordings, and no more than MAX_TOTAL_BYTES of them. */
  private async prune() {
    const runs = await this.readRuns();
    let total = 0;
    for (const [i, run] of runs.entries()) {
      if (run.id === this.active?.id) continue;
      const size = await fs.stat(dataFile(this.deps.dir, run.id)).then(
        (s) => s.size,
        () => 0,
      );
      total += size;
      if (i >= FLOW_MAX_RUNS || (i > 0 && total > MAX_TOTAL_BYTES)) {
        await fs.rm(path.join(this.deps.dir, run.id), { recursive: true, force: true });
        this.deps.broadcast({ type: 'flow:status', id: run.id, state: 'deleted' });
      }
    }
  }

  dispose() {
    if (this.active) clearTimeout(this.active.timer);
  }
}
