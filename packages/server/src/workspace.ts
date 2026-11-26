import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { GitStatusResponse, TasksResponse } from '@mindxyz/shared';
import type { WorkspaceConfig } from './config';
import { PathGuard } from './fs/pathGuard';
import { registerFsRoutes } from './fs/routes';
import { registerTransferRoutes } from './fs/transfer';
import { gitStatus } from './git/status';
import { registerSearchRoutes } from './search/routes';
import { detectTasks } from './tasks/detect';
import { registerWs } from './ws';

/**
 * The WebSocket plugin. Its own onRequest hook cleans up upgrade sockets, so it must be registered
 * before any hook that can answer an upgrade request early (the auth hook's 401/403), or rejected
 * upgrade sockets stay open and keep the server from closing.
 */
export const registerWebsocket = (app: FastifyInstance) =>
  app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

export interface WorkspaceOptions {
  /** How often idle terminals are cleaned up. */
  sweepIntervalMs?: number;
}

/**
 * Everything that touches the workspace: file, search, task and git routes, and the /ws hub with
 * terminals and file watching. Mounted by the workspace host (split mode, the default for
 * deployments) or directly by the server (single-process mode, used in development and tests).
 * Authentication is not done here: the caller puts it in front.
 */
export async function registerWorkspace(
  app: FastifyInstance,
  config: WorkspaceConfig,
  opts: WorkspaceOptions = {},
) {
  // Single-process mode registers it earlier, before the auth hook (see app.ts).
  if (!app.hasDecorator('websocketServer')) await registerWebsocket(app);

  const guard = new PathGuard(config.workspaceRoot);
  await registerFsRoutes(app, guard);
  await registerTransferRoutes(app, guard, { maxUploadBytes: config.maxUploadMb * 1024 * 1024 });
  await registerSearchRoutes(app, guard, { rgPath: config.rgPath });
  app.get('/api/tasks', async (): Promise<TasksResponse> => ({
    tasks: await detectTasks(guard.root),
  }));
  app.get('/api/git/status', async (): Promise<GitStatusResponse> => gitStatus(guard));
  const hub = registerWs(app, guard, {
    terminal: {
      shell: config.shell,
      idleTtlMs: config.terminalIdleHours * 60 * 60 * 1000,
      maxSessions: config.maxTerminals,
    },
    sweepIntervalMs: opts.sweepIntervalMs,
  });
  app.decorate('workspaceHub', hub);
  return hub;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Terminals and the file watcher of the workspace this instance serves. */
    workspaceHub: ReturnType<typeof registerWs>;
  }
}
