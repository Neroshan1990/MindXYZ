import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReconnectingSocket, defaultBackoff, type ConnectionStatus } from '../src/api/ws';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({});
  }
  // test helpers
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const latest = () => FakeSocket.instances[FakeSocket.instances.length - 1]!;

function makeSocket() {
  return new ReconnectingSocket({
    url: 'ws://test/ws',
    createSocket: (url) => new FakeSocket(url),
    backoff: (n) => 100 * 2 ** n,
    pingIntervalMs: 0,
  });
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ReconnectingSocket', () => {
  it('reports status changes and pings on open', () => {
    const s = makeSocket();
    const statuses: ConnectionStatus[] = [];
    s.onStatus((st) => statuses.push(st));
    s.connect();
    latest().open();
    expect(statuses).toEqual(['closed', 'connecting', 'open']);
    expect(JSON.parse(latest().sent[0]!)).toMatchObject({ type: 'ping' });
  });

  it('reconnects with exponential backoff and resets after success', () => {
    const s = makeSocket();
    s.connect();
    latest().drop(); // attempt 0 -> 100ms
    vi.advanceTimersByTime(99);
    expect(FakeSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(2);

    latest().drop(); // attempt 1 -> 200ms
    vi.advanceTimersByTime(199);
    expect(FakeSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances).toHaveLength(3);

    latest().open();
    latest().drop(); // reset -> 100ms again
    vi.advanceTimersByTime(100);
    expect(FakeSocket.instances).toHaveLength(4);
  });

  it('queues messages while disconnected and flushes on open', () => {
    const s = makeSocket();
    s.connect();
    s.send({ type: 'term:kill', id: 'a' });
    expect(latest().sent).toHaveLength(0);
    latest().open();
    expect(latest().sent.map((d) => JSON.parse(d).type)).toEqual(['term:kill', 'ping']);
  });

  it('dispatches typed messages to handlers and ignores invalid ones', () => {
    const s = makeSocket();
    const pongs: number[] = [];
    s.on('pong', (m) => pongs.push(m.id));
    s.connect();
    latest().open();
    latest().receive({ type: 'pong', id: 3, serverTime: 1 });
    latest().receive({ type: 'nonsense' });
    expect(pongs).toEqual([3]);
  });

  it('does not reconnect after close()', () => {
    const s = makeSocket();
    s.connect();
    latest().open();
    s.close();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe('defaultBackoff', () => {
  it('grows and caps at 30s', () => {
    expect(defaultBackoff(0)).toBe(500);
    expect(defaultBackoff(3)).toBe(4000);
    expect(defaultBackoff(20)).toBe(30_000);
  });
});
