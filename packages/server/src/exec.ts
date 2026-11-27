import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { ExecCancelRequest, ExecRequest, type ExecResult } from '@mindxyz/shared';
import { setAuditDetail } from './audit';
import type { PathGuard } from './fs/pathGuard';
import { HttpError, parseInput } from './http';
import type { PtyManager } from './terminal/ptyManager';

/**
 * Keeps the start and the end of a command's output within a character budget: the first lines
 * say what ran, the last ones how it ended. The middle is dropped.
 */
export class OutputCapture {
  private head = '';
  private tail = '';
  private dropped = false;
  private readonly headMax: number;
  private readonly tailMax: number;

  constructor(maxChars: number) {
    this.headMax = Math.floor(maxChars / 4);
    this.tailMax = maxChars - this.headMax;
  }

  push(data: string) {
    if (this.head.length < this.headMax) {
      const room = this.headMax - this.head.length;
      this.head += data.slice(0, room);
      data = data.slice(room);
    }
    if (!data) return;
    this.tail += data;
    if (this.tail.length > this.tailMax * 2) this.trimTail();
  }

  private trimTail() {
    if (this.tail.length <= this.tailMax) return;
    this.tail = this.tail.slice(-this.tailMax);
    this.dropped = true;
  }

  result(): { output: string; truncated: boolean } {
    this.trimTail();
    const tail = this.dropped ? `\n[… output cut …]\n${this.tail}` : this.tail;
    return { output: cleanTerminalOutput(this.head + tail), truncated: this.dropped };
  }
}

// CSI (colors, cursor moves), OSC (titles, links) and two-character escapes.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * Terminal output as plain text: no color codes, \n line ends, and of a line redrawn with \r
 * (progress bars) only what was left on screen.
 */
export function cleanTerminalOutput(raw: string): string {
  return raw
    .replace(ANSI_RE, '')
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      return parts.findLast((p) => p !== '') ?? '';
    })
    .join('\n');
}

export interface ExecDeps {
  guard: PathGuard;
  terminals: PtyManager;
  /** Tell clients the terminal list changed (the command's terminal appears in every tab). */
  announce: () => void;
}

/**
 * POST /api/exec: run a command to completion and return its exit code and output. It runs in a
 * terminal like any other, so whoever has the IDE open sees it and can stop it.
 */
export function registerExecRoute(app: FastifyInstance, deps: ExecDeps) {
  /** Commands started with a runId, so the caller (the agent's Stop) can end them early. */
  const byRunId = new Map<string, { id: string; cancelled: boolean }>();

  app.post('/api/exec/cancel', async (req) => {
    const { runId } = parseInput(ExecCancelRequest, req.body);
    const run = byRunId.get(runId);
    if (run) {
      run.cancelled = true;
      deps.terminals.terminate(run.id);
    }
    return { stopped: run !== undefined };
  });

  app.post('/api/exec', async (req, reply): Promise<ExecResult> => {
    const body = parseInput(ExecRequest, req.body);
    if (body.runId && byRunId.has(body.runId)) throw new HttpError(409, 'runId is in use');
    const cwdAbs = await deps.guard.resolve(body.cwd ?? '');
    if (!(await fs.stat(cwdAbs)).isDirectory()) throw new HttpError(400, 'cwd is not a folder');
    const cwdRel = deps.guard.toRel(cwdAbs);

    const capture = new OutputCapture(body.maxOutputKb * 1024);
    const started = Date.now();
    let timedOut = false;
    let onExit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => (onExit = resolve));
    let id: string;
    try {
      id = deps.terminals.create({
        cols: 160,
        rows: 40,
        cwdAbs,
        cwdRel,
        command: body.command,
        exec: true,
        onData: (d) => capture.push(d),
        onExit: (code) => onExit(code),
      });
    } catch (err) {
      throw new HttpError(429, (err as Error).message); // too many terminals
    }
    const run = { id, cancelled: false };
    if (body.runId) byRunId.set(body.runId, run);
    deps.announce();
    const timer = setTimeout(() => {
      timedOut = true;
      deps.terminals.terminate(id);
    }, body.timeoutSec * 1000);

    let exitCode: number | null;
    try {
      exitCode = await exited;
    } finally {
      clearTimeout(timer);
      if (body.runId) byRunId.delete(body.runId);
    }
    const cancelled = run.cancelled && !timedOut;
    // Closed from a terminal tab: the terminal is gone from the list, not merely stopped.
    const killed = !timedOut && (cancelled || !deps.terminals.list().some((t) => t.id === id));
    const result: ExecResult = {
      terminalId: id,
      exitCode: timedOut || killed ? null : exitCode,
      timedOut,
      killed,
      ...capture.result(),
      durationMs: Date.now() - started,
    };
    setAuditDetail(reply, {
      command: body.command,
      cwd: cwdRel,
      exitCode: result.exitCode,
      ...(timedOut ? { timedOut } : {}),
      ...(killed ? { killed } : {}),
    });
    return result;
  });
}
