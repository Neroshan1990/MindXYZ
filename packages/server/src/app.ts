import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import { PROVIDER_KEY_NAMES, type HealthResponse, type HostInfo } from '@mindxyz/shared';
import { AnthropicProvider } from './agent/anthropic';
import { scriptedProvider } from './agent/fake';
import { GeminiProvider } from './agent/gemini';
import { OpenAIProvider } from './agent/openai';
import { registerAgentRoutes } from './agent/routes';
import { AgentService, type AgentDeps } from './agent/service';
import { AuditLog, registerAudit } from './audit';
import { registerAuth } from './auth';
import { TokenStore, registerTokenRoutes } from './auth/tokens';
import type { Config } from './config';
import { HttpError, errorHandler } from './http';
import { registerMcpEndpoint } from './mcp/endpoint';
import { CodeIntelStore, CodeTrustStore, registerCodeIntelRoutes } from './code/settings';
import { hostGet, hostRequest, registerHostProxy } from './proxy';
import { SecretStore, registerSecretRoutes } from './secrets';
import { createToolRegistry } from './tools';
import { hostWorkspaceClient, inProcessWorkspaceClient } from './tools/workspaceClient';
import { registerWebsocket, registerWorkspace, type WorkspaceOptions } from './workspace';
import pkg from '../package.json' with { type: 'json' };

export { isSameOrigin } from './http';

/**
 * Build files under assets/ have content hashes in their names and never change. Everything
 * else (index.html, sw.js, the manifest, icons) must be revalidated so a deploy shows up at once.
 */
export function staticCacheControl(webDist: string, filePath: string): string {
  const rel = path.relative(webDist, filePath).split(path.sep);
  return rel[0] === 'assets' ? 'public, max-age=31536000, immutable' : 'no-cache';
}

export interface AppOptions {
  /** Login attempts allowed per IP per minute; overrides config.loginRateLimit (tests). */
  loginRateLimit?: number;
  /** The agent's model client; tests pass a fake. Default: the model's own provider. */
  agentProvider?: AgentDeps['provider'];
  /** Single-process mode: options for the workspace it serves (tests). */
  workspace?: WorkspaceOptions;
}

/** The client for a model: Claude, Gemini, or an OpenAI-compatible server. */
const makeProvider: AgentDeps['provider'] = (model, key, settings) => {
  switch (model.provider) {
    case 'anthropic':
      return new AnthropicProvider(key ?? '');
    case 'gemini':
      return new GeminiProvider(key ?? '');
    case 'openai':
      return new OpenAIProvider({
        baseUrl: settings.providers.openai.baseUrl,
        ...(key ? { apiKey: key } : {}),
        effort: model.effort,
      });
  }
};

const localInfo = (root: string): HostInfo => ({
  workspaceRoot: root,
  workspaceName: path.basename(root) || root,
});

/**
 * The server: login, the web app and, depending on config.hostSocket,
 * - split mode: proxies workspace requests to a separate workspace host (dist/host.js) that runs
 *   as a user without access to this process's secrets. Used by the Docker and systemd setups.
 * - single-process mode: serves the workspace itself. Terminals then run as this process's user
 *   and can read its secrets, so it is meant for development.
 */
export async function buildApp(config: Config, opts: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: config.trustProxy,
  });
  app.setErrorHandler(errorHandler);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // CodeMirror and xterm.js inject style elements at runtime.
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  });

  const socketPath = config.hostSocket;
  if (!socketPath) await registerWebsocket(app); // before the auth hook; see registerWebsocket
  const auth = await registerAuth(app, {
    config,
    version: pkg.version,
    loginRateLimit: opts.loginRateLimit ?? config.loginRateLimit,
    workspaceInfo: socketPath
      ? () => hostGet<HostInfo>(socketPath, '/host/info')
      : async () => localInfo(config.workspaceRoot),
  });

  const warn = (msg: string) => app.log.warn(msg);
  // Before the workspace routes and the proxy, so changes made through them are logged.
  const auditLog = new AuditLog(config.dataDir, warn);
  registerAudit(app, auditLog);
  const secrets = new SecretStore(config.dataDir, warn);
  registerSecretRoutes(app, secrets, { isolated: socketPath !== null });
  const tokens = new TokenStore(config.dataDir, warn);
  registerTokenRoutes(app, tokens);
  // Code intelligence settings and trusted projects live here; the workspace applies them (see
  // code/settings.ts).
  registerCodeIntelRoutes(
    app,
    new CodeIntelStore(config.dataDir, warn),
    socketPath
      ? async (push) =>
          (await hostRequest(socketPath, 'PUT', '/host/code/settings', push, 5000)).status === 200
      : async (push) => {
          app.codeIntel.apply(push.values, push.trusted);
          return true;
        },
    new CodeTrustStore(config.dataDir, warn),
  );

  // One tool registry and one way to the workspace for every AI client: MCP and the agent.
  const registry = createToolRegistry();
  const workspace = socketPath ? hostWorkspaceClient(socketPath) : inProcessWorkspaceClient(app);

  // The built-in agent. Its routes are served here, never by the workspace host.
  const fake = config.agentFakeScript ? scriptedProvider(config.agentFakeScript) : null;
  const agent = new AgentService({
    dataDir: config.dataDir,
    registry,
    workspace,
    audit: auditLog,
    apiKey: (provider) => (fake ? 'fake' : secrets.get(PROVIDER_KEY_NAMES[provider])),
    provider: opts.agentProvider ?? (fake ? () => fake : makeProvider),
    warn,
  });
  registerAgentRoutes(app, agent, { onRevoke: auth.onRevoke });

  // Health checks (Docker, install.sh, monitors) poll this often; keep them out of the info log.
  app.get('/api/health', { logLevel: 'warn' }, async (): Promise<HealthResponse> => {
    let workspace: HealthResponse['workspace'] = 'in-process';
    if (socketPath) {
      workspace = await hostGet(socketPath, '/host/health', 1000).then(
        () => 'ok' as const,
        () => 'down' as const,
      );
    }
    return { ok: true, version: pkg.version, workspace };
  });

  if (socketPath) {
    await registerHostProxy(app, { socketPath, auth });
  } else {
    if (config.env === 'production') {
      app.log.warn(
        "Running files and terminals in this process: terminals can read this server's secrets. " +
          'Deployments should run dist/host.js as a separate user and set HOST_SOCKET.',
      );
    }
    await registerWorkspace(app, config, opts.workspace);
    // Connections opened with revoked cookies must not stay open: close them all, and the
    // device that signed the others out reconnects with its fresh cookie.
    auth.onRevoke(() => {
      for (const client of app.websocketServer.clients) client.close(4001, 'Signed out');
    });
  }

  // AI clients (MCP), with access tokens. Their tools reach the workspace the way the proxy does.
  await registerMcpEndpoint(app, {
    registry,
    tokens,
    workspace,
    audit: auditLog,
    version: pkg.version,
  });
  // The stdio bridge for clients that only start local programs (Claude Desktop). Public: it is
  // the same open-source file for everyone and holds no secret.
  const bridge = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.cjs');
  app.get('/mindxyz-mcp.cjs', async (_req, reply) => {
    if (!existsSync(bridge)) throw new HttpError(404, 'Not built: run "pnpm build"');
    return reply
      .type('text/javascript; charset=utf-8')
      .header('content-disposition', 'attachment; filename="mindxyz-mcp.cjs"')
      .header('cache-control', 'no-cache')
      .send(createReadStream(bridge));
  });

  const hasWebBuild = existsSync(path.join(config.webDist, 'index.html'));
  if (hasWebBuild) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      wildcard: false,
      setHeaders: (reply, filePath) => {
        reply.header('cache-control', staticCacheControl(config.webDist, filePath));
      },
    });
  } else if (config.env === 'production') {
    app.log.warn(`No web build at ${config.webDist}; run "pnpm build" first.`);
  }

  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0] ?? '';
    // SPA fallback: unknown page routes serve index.html. Missing files (an old build's
    // /assets/x.js, a typo'd icon) stay 404 so HTML is never served, or cached, as a script.
    const isFile = url.startsWith('/assets/') || /\.[^/]*$/.test(url);
    const isPage = !url.startsWith('/api') && url !== '/ws' && !isFile;
    if (hasWebBuild && req.method === 'GET' && isPage) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'Not found' });
  });

  return app;
}
