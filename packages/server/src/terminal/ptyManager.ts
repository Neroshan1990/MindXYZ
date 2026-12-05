import { randomBytes } from 'node:crypto';
import path from 'node:path';
import * as pty from 'node-pty';
import type { ServerMessage, TerminalInfo } from '@mindxyz/shared';

/** Something that receives terminal output: one per connected browser tab. */
export interface Subscriber {
  send(msg: ServerMessage): void;
  /** Bytes queued but not yet sent (WebSocket.bufferedAmount); used for backpressure. */
  readonly backlog: number;
}

export interface PtyManagerOptions {
  shell: string;
  /** Characters of output kept per terminal for replay on (re)attach. */
  scrollbackChars?: number;
  maxSessions?: number;
  /** Terminals with no attached client for this long are killed. */
  idleTtlMs?: number;
  /** Output is batched for this long before being sent, to cut down on WebSocket frames. */
  flushMs?: number;
  /** Called when the list changes on its own (exit, idle cleanup, kill). */
  onChange?: () => void;
  env?: NodeJS.ProcessEnv;
}

interface Session {
  id: string;
  title: string;
  cwd: string;
  createdAt: number;
  proc: pty.IPty | null;
  exitCode: number | null;
  exited: boolean;
  chunks: string[];
  size: number;
  pending: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  subscribers: Set<Subscriber>;
  /** When the last subscriber left (null while someone is attached). */
  idleSince: number | null;
  paused: boolean;
}

const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;

/** Variables the IDE server itself uses that must not leak into user shells. */
const SECRET_VARS = ['AUTH_PASSWORD_HASH', 'SESSION_SECRET'];

export function shellEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (SECRET_VARS.includes(k)) continue;
    // pnpm/npm script variables and our NODE_ENV would change how user builds behave.
    if (/^(npm_|PNPM_|pnpm_)/.test(k) || k === 'INIT_CWD' || k === 'NODE_ENV') continue;
    env[k] = v;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'mindxyz';
  return env;
}

/** Shells that understand -l (start as a login shell so ~/.profile sets up PATH). */
const LOGIN_SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'dash', 'ksh']);

export class PtyManager {
  private readonly sessions = new Map<string, Session>();
  private readonly opts: Required<Omit<PtyManagerOptions, 'onChange' | 'env'>> &
    Pick<PtyManagerOptions, 'onChange' | 'env'>;

  constructor(opts: PtyManagerOptions) {
    this.opts = {
      scrollbackChars: 256_000,
      maxSessions: 20,
      idleTtlMs: 24 * 60 * 60 * 1000,
      flushMs: 8,
      ...opts,
    };
  }

  get size() {
    return this.sessions.size;
  }

  list(): TerminalInfo[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      createdAt: s.createdAt,
      exited: s.exited,
      exitCode: s.exitCode,
    }));
  }

  /**
   * Start a shell. `cwdAbs` must already be validated; `cwdRel` is what clients see.
   * Does not call onChange: the caller announces the new terminal after replying.
   */
  create(o: {
    cols: number;
    rows: number;
    cwdAbs: string;
    cwdRel: string;
    command?: string;
    /**
     * Run `command` as the whole program (shell -c) instead of typing it into an interactive
     * shell: the terminal ends when the command does, with its exit code.
     */
    exec?: boolean;
    /** Every piece of output, as it arrives. */
    onData?: (data: string) => void;
    /** When the process ends; `code` is null when it was ended by a signal. */
    onExit?: (code: number | null) => void;
    /** Variables added to this terminal's environment (a function-flow recording's tracer). */
    env?: Record<string, string>;
    /** Shown in the terminal's tab instead of the command. */
    title?: string;
  }): string {
    if (this.sessions.size >= this.opts.maxSessions) {
      throw new Error(`Too many terminals (max ${this.opts.maxSessions}). Close some first.`);
    }
    if (o.exec && !o.command) throw new Error('exec needs a command');
    const shellName = path.basename(this.opts.shell);
    const login = LOGIN_SHELLS.has(shellName) ? ['-l'] : [];
    const args = o.exec ? [...login, '-c', o.command!] : login;
    const proc = pty.spawn(this.opts.shell, args, {
      name: 'xterm-256color',
      cols: o.cols,
      rows: o.rows,
      cwd: o.cwdAbs,
      env: { ...shellEnv(this.opts.env ?? process.env), ...o.env },
    });

    const id = randomBytes(6).toString('hex');
    const session: Session = {
      id,
      title: (o.title ?? (o.command ? `${o.exec ? '▶ ' : ''}${o.command}` : shellName)).slice(
        0,
        40,
      ),
      cwd: o.cwdRel,
      createdAt: Date.now(),
      proc,
      exitCode: null,
      exited: false,
      chunks: [],
      size: 0,
      pending: '',
      flushTimer: null,
      subscribers: new Set(),
      idleSince: Date.now(),
      paused: false,
    };
    this.sessions.set(id, session);

    proc.onData((data) => {
      o.onData?.(data);
      this.onOutput(session, data);
    });
    proc.onExit(({ exitCode, signal }) => {
      this.flush(session);
      session.proc = null;
      session.exited = true;
      session.exitCode = exitCode;
      o.onExit?.(signal ? null : exitCode);
      if (!this.sessions.has(id)) return; // killed by the user: already removed
      for (const sub of session.subscribers) sub.send({ type: 'term:exit', id, code: exitCode });
      this.opts.onChange?.();
    });

    if (o.command && !o.exec) proc.write(o.command + '\r');
    return id;
  }

  /**
   * Stop a terminal's process but keep it listed with its output (a command that ran out of
   * time). Hang up first, like closing a terminal window; force it if it is still running.
   */
  terminate(id: string, graceMs = 3000) {
    const proc = this.sessions.get(id)?.proc;
    if (!proc) return;
    try {
      proc.kill('SIGHUP');
    } catch {
      return; // already gone
    }
    setTimeout(() => {
      try {
        if (this.sessions.get(id)?.proc === proc) proc.kill('SIGKILL');
      } catch {
        /* exited meanwhile */
      }
    }, graceMs).unref();
  }

  /** Subscribe and replay the scrollback (the client resets its screen first). */
  attach(id: string, sub: Subscriber) {
    const s = this.require(id);
    this.flush(s);
    sub.send({ type: 'term:data', id, data: s.chunks.join(''), replay: true });
    if (s.exited) sub.send({ type: 'term:exit', id, code: s.exitCode });
    s.subscribers.add(sub);
    s.idleSince = null;
  }

  detach(id: string, sub: Subscriber) {
    const s = this.sessions.get(id);
    if (!s) return;
    s.subscribers.delete(sub);
    if (s.subscribers.size === 0) s.idleSince = Date.now();
    this.updateFlow(s);
  }

  detachAll(sub: Subscriber) {
    for (const s of this.sessions.values()) if (s.subscribers.has(sub)) this.detach(s.id, sub);
  }

  input(id: string, data: string) {
    this.require(id).proc?.write(data);
  }

  resize(id: string, cols: number, rows: number) {
    const proc = this.require(id).proc;
    try {
      proc?.resize(cols, rows);
    } catch {
      /* process exited between checks */
    }
  }

  /** Kill a running terminal or forget an exited one. */
  kill(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (s.flushTimer) clearTimeout(s.flushTimer);
    try {
      s.proc?.kill();
    } catch {
      /* already gone */
    }
    this.opts.onChange?.();
  }

  /** Kill terminals nobody has looked at for idleTtlMs. Called periodically. */
  sweep(now = Date.now()) {
    let changed = false;
    for (const s of [...this.sessions.values()]) {
      if (s.idleSince !== null && now - s.idleSince > this.opts.idleTtlMs) {
        this.sessions.delete(s.id);
        try {
          s.proc?.kill();
        } catch {
          /* already gone */
        }
        changed = true;
      }
    }
    if (changed) this.opts.onChange?.();
  }

  dispose() {
    for (const s of this.sessions.values()) {
      if (s.flushTimer) clearTimeout(s.flushTimer);
      try {
        s.proc?.kill();
      } catch {
        /* already gone */
      }
    }
    this.sessions.clear();
  }

  private require(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new Error('Terminal not found');
    return s;
  }

  private onOutput(s: Session, data: string) {
    s.pending += data;
    if (s.pending.length > 64 * 1024) this.flush(s);
    else s.flushTimer ??= setTimeout(() => this.flush(s), this.opts.flushMs);
  }

  private flush(s: Session) {
    if (s.flushTimer) clearTimeout(s.flushTimer);
    s.flushTimer = null;
    if (!s.pending) return;
    const data = s.pending;
    s.pending = '';

    s.chunks.push(data);
    s.size += data.length;
    this.trimScrollback(s);

    for (const sub of s.subscribers) sub.send({ type: 'term:data', id: s.id, data });
    this.updateFlow(s);
  }

  /**
   * Drop the oldest output beyond the cap. The oldest chunk is cut partway rather than
   * dropped whole (one big chunk could otherwise take most of the scrollback with it),
   * preferably at a line break so the replay does not start inside an escape sequence.
   */
  private trimScrollback(s: Session) {
    let excess = s.size - this.opts.scrollbackChars;
    while (excess > 0 && s.chunks.length > 0) {
      const head = s.chunks[0]!;
      if (head.length <= excess) {
        s.chunks.shift();
        s.size -= head.length;
        excess -= head.length;
        continue;
      }
      const nl = head.indexOf('\n', excess);
      const cut = nl >= 0 && nl - excess < 1024 ? nl + 1 : excess;
      s.chunks[0] = head.slice(cut);
      s.size -= cut;
      excess = 0;
    }
  }

  /** Pause the process while any client is far behind (e.g. `yes` on a slow phone link). */
  private updateFlow(s: Session) {
    if (!s.proc) return;
    const backlog = Math.max(0, ...[...s.subscribers].map((c) => c.backlog));
    if (!s.paused && backlog > HIGH_WATER) {
      s.paused = true;
      s.proc.pause();
      const check = setInterval(() => {
        const b = Math.max(0, ...[...s.subscribers].map((c) => c.backlog));
        if (b < LOW_WATER || !s.proc || !this.sessions.has(s.id)) {
          clearInterval(check);
          s.paused = false;
          s.proc?.resume();
        }
      }, 50);
    }
  }
}
