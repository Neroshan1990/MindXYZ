import { chmod, mkdir, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { CodeIntelPush, type HostInfo } from '@mindxyz/shared';
import type { HostConfig, WorkspaceConfig } from './config';
import { errorHandler, parseInput } from './http';
import { registerWorkspace, type WorkspaceOptions } from './workspace';

/**
 * The workspace host: file, search, task and git routes plus terminals, with no authentication
 * and no secrets. It listens only on a unix socket that the server (dist/index.js) proxies to,
 * and runs as the terminal user, so a terminal, a build script or an agent gains nothing by
 * attacking it: it can do only what that user can already do.
 */
export async function buildHostApp(
  config: WorkspaceConfig,
  opts: WorkspaceOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: config.logLevel } });
  app.setErrorHandler(errorHandler);

  const info: HostInfo = {
    workspaceRoot: config.workspaceRoot,
    workspaceName: path.basename(config.workspaceRoot) || config.workspaceRoot,
  };
  app.get('/host/health', { logLevel: 'warn' }, async () => ({ ok: true }));
  app.get('/host/info', async () => info);

  await registerWorkspace(app, config, opts);
  // The server sends the code intelligence settings and trusted projects it keeps (at its start
  // and on every change).
  app.put('/host/code/settings', async (req) => {
    const { values, trusted } = parseInput(CodeIntelPush, req.body);
    app.codeIntel.apply(values, trusted);
    return { ok: true };
  });
  return app;
}

/** True when something is accepting connections on the socket. */
function socketInUse(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(socketPath);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

/**
 * Listen on the unix socket. A socket file left by a crashed host is removed; a live one means
 * another host is running, which is an error. The socket is group-accessible (0660) so a server
 * running as another user in the host's group can connect (systemd setup).
 */
export async function listenOnSocket(app: FastifyInstance, config: HostConfig) {
  const { socketPath } = config;
  await mkdir(path.dirname(socketPath), { recursive: true });
  if (await socketInUse(socketPath)) {
    throw new Error(`Another workspace host is already listening on ${socketPath}`);
  }
  await rm(socketPath, { force: true });
  await app.listen({ path: socketPath });
  await chmod(socketPath, 0o660);
}
