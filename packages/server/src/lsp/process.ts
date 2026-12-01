import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { shellEnv } from '../terminal/ptyManager';
import {
  MessageReader,
  RpcError,
  frame,
  isResponse,
  type JsonRpcId,
  type JsonRpcMessage,
} from './jsonrpc';

export interface LspProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  /** Run under `nice -n 10` (Settings → CPU priority: low). */
  lowPriority: boolean;
  onMessage: (m: JsonRpcMessage) => void;
  onExit: (code: number | null, signal: string | null) => void;
  onStderr?: (text: string) => void;
}

export class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const NICE = existsSync('/usr/bin/nice')
  ? '/usr/bin/nice'
  : existsSync('/bin/nice')
    ? '/bin/nice'
    : null;

/**
 * One language server process: JSON-RPC over its stdio, in its own process group (so stopping it
 * also stops the helpers it starts, like tsserver), with the terminals' environment (no secrets).
 */
export class LspProcess {
  private readonly child: ChildProcess;
  private readonly pending = new Map<
    JsonRpcId,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private nextId = 1;
  exited = false;

  constructor(private readonly opts: LspProcessOptions) {
    const [command, args] =
      opts.lowPriority && NICE
        ? [NICE, ['-n', '10', opts.command, ...opts.args]]
        : [opts.command, opts.args];
    this.child = spawn(command, args, {
      cwd: opts.cwd,
      env: { ...shellEnv(process.env), TERM: 'dumb' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const reader = new MessageReader(
      (m) => this.receive(m),
      () => this.kill(),
    );
    this.child.stdout!.on('data', (chunk: Buffer) => reader.push(chunk));
    this.child.stderr!.on('data', (chunk: Buffer) => opts.onStderr?.(chunk.toString('utf8')));
    this.child.stdin!.on('error', () => {
      /* the process exited; 'exit' reports it */
    });
    this.child.on('error', () => this.finish(null, 'spawn-error'));
    this.child.on('exit', (code, signal) => this.finish(code, signal));
  }

  get pid() {
    return this.child.pid ?? null;
  }

  send(message: JsonRpcMessage) {
    if (this.exited || !this.child.stdin!.writable) return;
    this.child.stdin!.write(frame(message));
  }

  request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    const id = `mx${this.nextId++}`;
    return new Promise((resolve, reject) => {
      if (this.exited) return reject(new RpcFailure(RpcError.ServerNotInitialized, 'Stopped'));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcFailure(RpcError.InternalError, `${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  /** Stops the whole process group: politely (shutdown, exit), then by force. */
  async stop(graceMs = 2000) {
    if (this.exited) return;
    await this.request('shutdown', null, graceMs).catch(() => {});
    this.notify('exit', null);
    await new Promise<void>((resolve) => {
      if (this.exited) return resolve();
      const timer = setTimeout(() => {
        this.kill();
        resolve();
      }, graceMs);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.killGroup('SIGKILL'); // helpers that outlived the server
  }

  kill() {
    this.killGroup('SIGKILL');
  }

  private killGroup(signal: NodeJS.Signals) {
    const pid = this.child.pid;
    if (!pid) return;
    try {
      process.kill(-pid, signal);
    } catch {
      /* already gone */
    }
  }

  /** Memory (resident) of every process in the server's group, in MB; null when unknown. */
  async memoryMb(): Promise<number | null> {
    const pgid = this.child.pid;
    if (!pgid || this.exited) return null;
    let entries: string[];
    try {
      entries = await readdir('/proc');
    } catch {
      return null;
    }
    let pages = 0;
    await Promise.all(
      entries
        .filter((e) => /^\d+$/.test(e))
        .map(async (pid) => {
          const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null);
          if (!stat) return;
          // Fields after the command (which is in parentheses and may contain spaces).
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          // fields[2] = pgrp, fields[21] = rss in pages
          if (Number(fields[2]) === pgid) pages += Number(fields[21]) || 0;
        }),
    );
    return Math.round((pages * 4096) / (1024 * 1024));
  }

  private receive(m: JsonRpcMessage) {
    if (isResponse(m) && typeof m.id === 'string' && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new RpcFailure(m.error.code, m.error.message));
      else p.resolve(m.result);
      return;
    }
    this.opts.onMessage(m);
  }

  private finish(code: number | null, signal: string | null) {
    if (this.exited) return;
    this.exited = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RpcFailure(RpcError.ServerNotInitialized, 'Language server stopped'));
    }
    this.pending.clear();
    this.killGroup('SIGKILL');
    this.opts.onExit(code, signal);
  }
}
