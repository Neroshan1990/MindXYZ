import { parseServerMessage, type ClientMessage, type ServerMessage } from '@mindxyz/shared';

export type ConnectionStatus = 'connecting' | 'open' | 'closed';

type Handler<T extends ServerMessage['type']> = (msg: Extract<ServerMessage, { type: T }>) => void;

interface SocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SocketOptions {
  url: string;
  createSocket?: (url: string) => SocketLike;
  /** Delay before reconnect attempt n (0-based). */
  backoff?: (attempt: number) => number;
  pingIntervalMs?: number;
}

const OPEN = 1;

export const defaultBackoff = (attempt: number) => Math.min(30_000, 500 * 2 ** attempt);

/**
 * A single multiplexed WebSocket that reconnects with exponential backoff.
 * Messages sent while disconnected are queued and flushed on reconnect.
 */
export class ReconnectingSocket {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private queue: string[] = [];
  private handlers = new Map<string, Set<(msg: ServerMessage) => void>>();
  private statusListeners = new Set<(s: ConnectionStatus) => void>();
  private anyHandlers = new Set<(msg: ServerMessage) => void>();
  private stopped = false;
  private pingId = 0;
  private lastPingSent = 0;
  status: ConnectionStatus = 'closed';
  latencyMs: number | null = null;

  constructor(private readonly opts: SocketOptions) {}

  connect() {
    this.stopped = false;
    this.open();
  }

  close() {
    this.stopped = true;
    this.clearTimers();
    this.socket?.close(1000, 'client closing');
    this.socket = null;
    this.setStatus('closed');
  }

  send(msg: ClientMessage) {
    const data = JSON.stringify(msg);
    if (this.socket && this.socket.readyState === OPEN) this.socket.send(data);
    else this.queue.push(data);
  }

  on<T extends ServerMessage['type']>(type: T, handler: Handler<T>): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    const h = handler as (msg: ServerMessage) => void;
    set.add(h);
    return () => set.delete(h);
  }

  /** Receive every server message regardless of type. */
  onAny(handler: (msg: ServerMessage) => void): () => void {
    this.anyHandlers.add(handler);
    return () => this.anyHandlers.delete(handler);
  }

  onStatus(listener: (s: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  ping() {
    this.lastPingSent = Date.now();
    this.send({ type: 'ping', id: ++this.pingId });
  }

  private open() {
    this.setStatus('connecting');
    const create = this.opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    const socket = create(this.opts.url);
    this.socket = socket;

    socket.onopen = () => {
      this.attempt = 0;
      this.setStatus('open');
      for (const data of this.queue.splice(0)) socket.send(data);
      this.ping();
      const interval = this.opts.pingIntervalMs ?? 25_000;
      if (interval > 0) this.pingTimer = setInterval(() => this.ping(), interval);
    };
    socket.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      const parsed = parseServerMessage(ev.data);
      if (!parsed.ok) return;
      const msg = parsed.message;
      if (msg.type === 'pong') this.latencyMs = Date.now() - this.lastPingSent;
      this.handlers.get(msg.type)?.forEach((h) => h(msg));
      this.anyHandlers.forEach((h) => h(msg));
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearTimers();
      this.setStatus('closed');
      if (!this.stopped) this.scheduleReconnect();
    };
    socket.onerror = () => {
      /* onclose follows and handles reconnection */
    };
  }

  private scheduleReconnect() {
    const delay = (this.opts.backoff ?? defaultBackoff)(this.attempt++);
    this.reconnectTimer = setTimeout(() => this.open(), delay);
  }

  private clearTimers() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
  }

  private setStatus(s: ConnectionStatus) {
    this.status = s;
    this.statusListeners.forEach((l) => l(s));
  }
}

/** Same-origin WebSocket URL for the current page (ws:// or wss://). */
export function wsUrl(path = '/ws'): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${path}`;
}
