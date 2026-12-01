import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { parseClientMessage, type ClientMessage, type ServerMessage } from '@mindxyz/shared';
import type { ChangeFeed } from './changes';
import type { PathGuard } from './fs/pathGuard';
import { DirWatcher } from './fs/watcher';
import type { LspManager } from './lsp/manager';
import { PtyManager, type PtyManagerOptions, type Subscriber } from './terminal/ptyManager';

function send(socket: WebSocket, message: ServerMessage) {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

/** Parent directory in client path form ('' for entries at the root). */
const parentOf = (rel: string) => {
  const d = path.posix.dirname(rel);
  return d === '.' ? '' : d;
};

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

interface Client {
  /** Watched dirs: client path -> absolute path. */
  dirs: Map<string, string>;
  subscriber: Subscriber;
}

export interface WsOptions {
  terminal: Omit<PtyManagerOptions, 'onChange'>;
  /** How often idle terminals are cleaned up. */
  sweepIntervalMs?: number;
  /** Changes made through the IDE's routes; sent to every client (see ChangeFeed). */
  changes?: ChangeFeed;
  /** Language servers, reached through lsp:* messages. */
  lsp?: LspManager;
}

/**
 * The /ws endpoint. Session and Origin checks happen before the upgrade reaches it: in the auth
 * onRequest hook (single process) or in the server's upgrade proxy (separate workspace host).
 */
export function registerWs(app: FastifyInstance, guard: PathGuard, opts: WsOptions) {
  const clients = new Map<WebSocket, Client>();

  const watcher = new DirWatcher(
    guard,
    (rel, kind) => {
      const parent = parentOf(rel);
      for (const [socket, c] of clients) {
        if (c.dirs.has(parent) || c.dirs.has(rel))
          send(socket, { type: 'fs:changed', path: rel, kind });
      }
    },
    (failure) => {
      app.log.warn(failure, 'File watching stopped; clients fall back to polling');
      for (const socket of clients.keys()) send(socket, { type: 'fs:watch-error', ...failure });
    },
  );
  // Not filtered by watched folders: an open editor must hear about these even when its folder
  // is not watched or watching has failed. The watcher may report the same change again; clients
  // compare etags, so a repeat costs one read.
  const offChanges = opts.changes?.on((rel, kind) => {
    for (const socket of clients.keys()) send(socket, { type: 'fs:changed', path: rel, kind });
  });

  // Terminals belong to the (single) user, not to a browser tab: every client sees all of
  // them, and they keep running when the browser disconnects.
  const broadcastSessions = () => {
    const msg: ServerMessage = { type: 'term:sessions', sessions: terminals.list() };
    for (const socket of clients.keys()) send(socket, msg);
  };
  const terminals = new PtyManager({ ...opts.terminal, onChange: broadcastSessions });
  const sweep = setInterval(() => terminals.sweep(), opts.sweepIntervalMs ?? 60_000);
  sweep.unref();

  const { lsp } = opts;
  const offLspStatus = lsp?.onStatus((servers) => {
    for (const socket of clients.keys()) send(socket, { type: 'lsp:status', servers });
  });

  app.addHook('onClose', async () => {
    offChanges?.();
    offLspStatus?.();
    clearInterval(sweep);
    terminals.dispose();
    await watcher.close();
  });

  async function setWatched(socket: WebSocket, requested: string[]) {
    const client = clients.get(socket);
    if (!client) return;
    const next = new Map<string, string>();
    for (const rel of new Set(requested)) {
      try {
        const abs = await guard.resolve(rel);
        next.set(guard.toRel(abs), abs);
      } catch {
        /* outside the workspace or invalid: ignore */
      }
    }
    if (!clients.has(socket)) return; // closed while resolving
    for (const [rel, abs] of client.dirs) if (!next.has(rel)) watcher.remove(abs);
    for (const [rel, abs] of next) if (!client.dirs.has(rel)) watcher.add(abs);
    client.dirs = next;
  }

  async function createTerminal(
    socket: WebSocket,
    client: Client,
    msg: Extract<ClientMessage, { type: 'term:create' }>,
  ) {
    const cwdAbs = await guard.resolve(msg.cwd ?? '');
    if (!(await fs.stat(cwdAbs)).isDirectory())
      throw new Error('Terminal folder is not a directory');
    const id = terminals.create({
      cols: msg.cols,
      rows: msg.rows,
      cwdAbs,
      cwdRel: guard.toRel(cwdAbs),
      command: msg.command,
    });
    terminals.attach(id, client.subscriber);
    send(socket, { type: 'term:created', id, requestId: msg.requestId });
    broadcastSessions();
  }

  app.get('/ws', { websocket: true }, (socket, req) => {
    const client: Client = {
      dirs: new Map(),
      subscriber: {
        send: (m) => send(socket, m),
        get backlog() {
          return socket.bufferedAmount;
        },
      },
    };
    clients.set(socket, client);
    // A client connecting after watching broke must still learn to poll.
    if (watcher.failure) send(socket, { type: 'fs:watch-error', ...watcher.failure });
    // fs:watch updates are applied one at a time so ref counts cannot race.
    let watchQueue = Promise.resolve();
    const lspConn = lsp?.connect((m) => send(socket, m));
    // A tab that reconnects learns where the servers are; with none, there is nothing to say.
    const lspServers = lsp?.status() ?? [];
    if (lspServers.length > 0) send(socket, { type: 'lsp:status', servers: lspServers });

    socket.on('close', () => {
      clients.delete(socket);
      client.dirs.forEach((abs) => watcher.remove(abs));
      terminals.detachAll(client.subscriber);
      if (lspConn) lsp?.disconnect(lspConn);
    });

    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        send(socket, { type: 'error', message: 'Binary frames not supported' });
        return;
      }
      const parsed = parseClientMessage(raw.toString());
      if (!parsed.ok) {
        send(socket, { type: 'error', message: parsed.error });
        return;
      }
      const msg = parsed.message;
      try {
        switch (msg.type) {
          case 'ping':
            send(socket, { type: 'pong', id: msg.id, serverTime: Date.now() });
            break;
          case 'fs:watch':
            watchQueue = watchQueue
              .then(() => setWatched(socket, msg.dirs))
              .catch((err: unknown) => req.log.warn({ err }, 'fs:watch failed'));
            break;
          case 'term:list':
            send(socket, { type: 'term:sessions', sessions: terminals.list() });
            break;
          case 'term:create':
            createTerminal(socket, client, msg).catch((err: unknown) =>
              send(socket, {
                type: 'error',
                message: `Could not start terminal: ${errorMessage(err)}`,
              }),
            );
            break;
          case 'term:attach':
            terminals.attach(msg.id, client.subscriber);
            break;
          case 'term:detach':
            terminals.detach(msg.id, client.subscriber);
            break;
          case 'term:input':
            terminals.input(msg.id, msg.data);
            break;
          case 'term:resize':
            terminals.resize(msg.id, msg.cols, msg.rows);
            break;
          case 'term:kill':
            terminals.kill(msg.id);
            break;
          case 'lsp:attach': {
            const path = msg.path;
            if (!lsp) {
              send(socket, { type: 'lsp:attached', path, attachment: null, reason: 'off' });
              break;
            }
            lsp.attach(path).then(
              (r) => send(socket, { type: 'lsp:attached', path, ...r }),
              () =>
                send(socket, {
                  type: 'lsp:attached',
                  path,
                  attachment: null,
                  reason: 'unsupported',
                }),
            );
            break;
          }
          case 'lsp:msg':
            if (lsp && lspConn) lsp.fromClient(lspConn, msg.key, msg.message);
            break;
        }
      } catch (err) {
        send(socket, { type: 'error', message: errorMessage(err) });
      }
    });
  });

  /** Send to every connected client; returns how many there were. */
  const broadcast = (msg: ServerMessage) => {
    for (const socket of clients.keys()) send(socket, msg);
    return clients.size;
  };

  return { watcher, terminals, announceTerminals: broadcastSessions, broadcast };
}
