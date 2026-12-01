import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { hash } from '@node-rs/argon2';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import WebSocket from 'ws';
import { buildApp, type AppOptions } from '../src/app';
import { loadConfig, loadHostConfig, type Config } from '../src/config';
import { buildHostApp, listenOnSocket } from '../src/host-app';

export const PASSWORD = 'correct horse battery staple';
let cachedHash: Promise<string> | undefined;
const passwordHash = () => (cachedHash ??= hash(PASSWORD));

export function tempDir(prefix = 'mindxyz-test-'): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export interface TestServer {
  app: FastifyInstance;
  /** The separate workspace host (split mode only). */
  host: FastifyInstance | null;
  config: Config;
  root: string;
  /** host:port of the listening server */
  address: string;
  cookie: string;
  /** app.inject with the session cookie and CSRF header already set */
  call: (opts: InjectOptions) => Promise<LightMyRequestResponse>;
  /** Restart only the server (split mode: the host and its terminals keep running). */
  restartServer: () => Promise<void>;
  close: () => Promise<void>;
}

export interface StartOptions extends AppOptions {
  root?: string;
  login?: boolean;
  webDist?: string;
  /** Run files and terminals in a separate workspace host behind a unix socket. */
  split?: boolean;
  dataDir?: string;
}

/** Log in through the real route and return the `name=value` cookie. */
export async function loginCookie(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'x-requested-with': 'mindxyz' },
    payload: { password: PASSWORD },
  });
  const setCookie = res.headers['set-cookie'];
  return String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;
}

export async function startServer(opts: StartOptions = {}): Promise<TestServer> {
  const root = opts.root ?? tempDir();
  const sockDir = opts.split ? tempDir('mx-sock-') : null;
  const socketPath = sockDir ? path.join(sockDir, 'host.sock') : undefined;

  let host: FastifyInstance | null = null;
  if (socketPath) {
    const hostConfig = loadHostConfig({
      NODE_ENV: 'test',
      WORKSPACE_ROOT: root,
      HOST_SOCKET: socketPath,
    });
    host = await buildHostApp(hostConfig, opts.workspace);
    await listenOnSocket(host, hostConfig);
  }

  const config = loadConfig(
    {
      NODE_ENV: 'test',
      // In split mode the server never opens the workspace; point it nowhere to prove it.
      WORKSPACE_ROOT: socketPath ? '/nonexistent-workspace' : root,
      WEB_DIST: opts.webDist ?? '/nonexistent',
      SESSION_SECRET: 'test-secret-'.padEnd(48, 'x'),
      AUTH_PASSWORD_HASH: await passwordHash(),
      ...(socketPath ? { HOST_SOCKET: socketPath } : {}),
      ...(opts.dataDir ? { DATA_DIR: opts.dataDir } : {}),
    },
    () => {},
  );

  const listen = async (port = 0) => {
    const app = await buildApp(config, { loginRateLimit: 1000, ...opts });
    await app.listen({ host: '127.0.0.1', port });
    return app;
  };
  let app = await listen();
  const { port } = app.server.address() as AddressInfo;
  const cookie = opts.login !== false ? await loginCookie(app) : '';

  const server: TestServer = {
    app,
    host,
    config,
    root,
    address: `127.0.0.1:${port}`,
    cookie,
    call: (o) =>
      server.app.inject({
        ...o,
        headers: { cookie: server.cookie, 'x-requested-with': 'mindxyz', ...o.headers },
      }),
    restartServer: async () => {
      await server.app.close();
      app = await listen(port);
      server.app = app;
    },
    close: async () => {
      await server.app.close();
      await host?.close();
      if (sockDir) rmSync(sockDir, { recursive: true, force: true });
      if (!opts.root) rmSync(root, { recursive: true, force: true });
    },
  };
  return server;
}

export interface WsClient {
  ws: WebSocket;
  send: (msg: unknown) => void;
  /** Resolves with the first message matching the predicate (rejects after timeout). */
  next: (
    pred?: (m: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}

/** Connects to /ws. Resolves once open, or rejects with the HTTP status / close code. */
export function connectWs(
  server: TestServer,
  { origin = `http://${server.address}`, cookie = server.cookie } = {},
): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${server.address}/ws`, {
      origin,
      headers: cookie ? { cookie } : {},
    });
    const inbox: Record<string, unknown>[] = [];
    const waiters: {
      pred: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
    }[] = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Record<string, unknown>;
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) waiters.splice(i, 1)[0]!.resolve(msg);
      else inbox.push(msg);
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on('close', (code) => reject(new Error(`closed ${code}`)));
    ws.on('error', reject);
    ws.on('open', () =>
      resolve({
        ws,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next: (pred = () => true, timeoutMs = 3000) => {
          const i = inbox.findIndex(pred);
          if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]!);
          return new Promise((res, rej) => {
            const timer = setTimeout(
              () => rej(new Error('Timed out waiting for message')),
              timeoutMs,
            );
            waiters.push({
              pred,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              },
            });
          });
        },
        close: () => ws.close(),
      }),
    );
  });
}
