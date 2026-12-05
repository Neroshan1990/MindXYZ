import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { mkdtempSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PathQuery,
  UiOpenRequest,
  type GitDiffResponse,
  type GitFileResponse,
  type GitStatusResponse,
  type LspServerId,
  type TasksResponse,
} from '@mindxyz/shared';
import { LspManager } from './lsp/manager';
import type { ServerSpec } from './lsp/servers';
import { setAuditDetail } from './audit';
import { ChangeFeed } from './changes';
import type { WorkspaceConfig } from './config';
import { registerExecRoute } from './exec';
import { FlowRecorder } from './flow/recorder';
import { registerFlowRoutes } from './flow/routes';
import { PathGuard } from './fs/pathGuard';
import { registerFsRoutes } from './fs/routes';
import { registerTransferRoutes } from './fs/transfer';
import { gitDiff, gitFile, gitStatus } from './git/status';
import { HttpError, parseInput } from './http';
import { codeStoreFile, registerCodeRoutes } from './code/routes';
import { CodeIntelRuntime } from './code/runtime';
import { createFileLister } from './search/fileList';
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
  /** Language server programs (tests use a fake server). */
  lspSpecs?: Partial<Record<LspServerId, ServerSpec>>;
}

/**
 * Everything that touches the workspace: file, search, code index, task, git and exec routes, and the /ws hub
 * with terminals and file watching. Mounted by the workspace host (split mode, the default for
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
  const changes = new ChangeFeed();
  await registerFsRoutes(app, guard, changes);
  await registerTransferRoutes(app, guard, {
    maxUploadBytes: config.maxUploadMb * 1024 * 1024,
    changes,
  });
  const files = createFileLister(config.rgPath, guard.root);
  await registerSearchRoutes(app, guard, { rgPath: config.rgPath, files });
  const warn = (msg: string) => app.log.warn(msg);
  const codeIntel = new CodeIntelRuntime(
    config.codeIndexDir ? path.join(config.codeIndexDir, 'code-intel.json') : null,
    warn,
  );
  const codeIndex = registerCodeRoutes(app, guard, files, codeIntel, {
    storeFile: codeStoreFile(config.codeIndexDir, guard.root),
    warn,
  });
  const lsp = new LspManager({
    guard,
    runtime: codeIntel,
    specs: opts.lspSpecs,
    log: (msg) => app.log.debug(msg),
  });
  app.addHook('onClose', () => lsp.dispose());
  app.get('/api/tasks', async (): Promise<TasksResponse> => ({
    tasks: await detectTasks(guard.root),
  }));
  app.get('/api/git/status', async (): Promise<GitStatusResponse> => gitStatus(guard));
  app.get('/api/git/file', async (req): Promise<GitFileResponse> => {
    const { path } = parseInput(PathQuery, req.query);
    return gitFile(guard, path);
  });
  const hub = registerWs(app, guard, {
    terminal: {
      shell: config.shell,
      idleTtlMs: config.terminalIdleHours * 60 * 60 * 1000,
      maxSessions: config.maxTerminals,
    },
    sweepIntervalMs: opts.sweepIntervalMs,
    changes,
    lsp,
  });
  registerExecRoute(app, { guard, terminals: hub.terminals, announce: hub.announceTerminals });
  // Function-flow recordings live in the terminal user's state folder (a temporary one in tests).
  const flowDir = config.codeIndexDir
    ? path.join(config.codeIndexDir, 'flows')
    : mkdtempSync(path.join(os.tmpdir(), 'mindxyz-flows-'));
  const flows = new FlowRecorder({
    guard,
    terminals: hub.terminals,
    announce: hub.announceTerminals,
    broadcast: (msg) => hub.broadcast(msg),
    runtime: codeIntel,
    outline: (rel) => codeIndex.outline(rel),
    graph: { scan: () => codeIndex.scan(''), callsTo: (name) => codeIndex.store.callsTo(name) },
    dir: flowDir,
    log: warn,
  });
  registerFlowRoutes(app, { recorder: flows, runtime: codeIntel, guard, index: codeIndex });
  app.addHook('onClose', async () => {
    flows.dispose();
    if (!config.codeIndexDir) await fs.rm(flowDir, { recursive: true, force: true });
  });
  app.get('/api/git/diff', async (req): Promise<GitDiffResponse> => {
    const { path } = parseInput(PathQuery, req.query);
    return gitDiff(guard, path);
  });
  // Show a file in the open IDE (tools with the ui scope).
  app.post('/api/ui/open', async (req, reply) => {
    const body = parseInput(UiOpenRequest, req.body);
    setAuditDetail(reply, { path: body.path });
    const abs = await guard.resolve(body.path);
    if (!(await fs.stat(abs)).isFile()) throw new HttpError(400, 'Not a file');
    const clients = hub.broadcast({ type: 'ui:open', path: guard.toRel(abs), line: body.line });
    return { ok: true, clients };
  });
  app.decorate('workspaceHub', hub);
  app.decorate('codeIntel', codeIntel);
  app.decorate('lsp', lsp);
  return hub;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Terminals and the file watcher of the workspace this instance serves. */
    workspaceHub: ReturnType<typeof registerWs>;
    /** The code intelligence settings this workspace applies (sent by the server). */
    codeIntel: CodeIntelRuntime;
    /** The language servers of this workspace. */
    lsp: LspManager;
  }
}
