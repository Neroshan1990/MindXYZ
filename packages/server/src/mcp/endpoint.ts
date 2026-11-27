import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import type { TokenInfo } from '@mindxyz/shared';
import type { AuditLog } from '../audit';
import type { TokenStore } from '../auth/tokens';
import { isSameOrigin } from '../http';
import type { ToolRegistry } from '../tools';
import type { WorkspaceClient } from '../tools/workspaceClient';

const INSTRUCTIONS = [
  'MindXYZ is a web IDE on a server; these tools work on its workspace folder.',
  'Paths are relative to the workspace root, with / separators.',
  'Read a file before changing it: edit_file and write_file refuse to overwrite changes you have not seen.',
  'The user may have the same files open in the browser; your edits show up there at once.',
  'Commands run as the IDE terminal user, in a terminal tab the user can see and stop.',
].join(' ');

/** Failed token checks allowed per IP per minute before answering 429. */
const MAX_AUTH_FAILURES = 20;

export interface McpOptions {
  registry: ToolRegistry;
  tokens: TokenStore;
  workspace: WorkspaceClient;
  audit: AuditLog;
  version: string;
}

const bearer = (header: string | undefined) => {
  const m = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return m?.[1];
};

/**
 * POST /mcp: the Model Context Protocol over Streamable HTTP, stateless (a fresh server and
 * transport per request). Callers authenticate with an access token (Authorization: Bearer),
 * checked on every request, so revoking one takes effect at once. Session cookies do not work
 * here, and tokens do not work anywhere else.
 */
export async function registerMcpEndpoint(app: FastifyInstance, opts: McpOptions) {
  const failures = new Map<string, { count: number; since: number }>();
  const tooManyFailures = (ip: string, now = Date.now()) => {
    const f = failures.get(ip);
    if (!f || now - f.since > 60_000) return false;
    return f.count >= MAX_AUTH_FAILURES;
  };
  const noteFailure = (ip: string, now = Date.now()) => {
    const f = failures.get(ip);
    if (!f || now - f.since > 60_000) failures.set(ip, { count: 1, since: now });
    else f.count++;
    if (failures.size > 10_000) failures.clear(); // bound memory under a spray of addresses
  };

  const buildServer = (token: TokenInfo, ip: string) => {
    const server = new McpServer(
      { name: 'mindxyz', version: opts.version },
      { instructions: INSTRUCTIONS },
    );
    const ctx = {
      workspace: opts.workspace,
      scopes: token.scopes,
      actor: { kind: 'token' as const, id: token.id, name: token.name },
      ip,
      audit: opts.audit,
    };
    for (const tool of opts.registry.allowed(token.scopes)) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.input,
          annotations: { title: tool.title, ...tool.annotations },
        },
        async (args: unknown) => {
          const r = await opts.registry.call(tool.name, args, ctx);
          return {
            content: [{ type: 'text' as const, text: r.text }],
            ...(r.isError ? { isError: true } : {}),
          };
        },
      );
    }
    return server;
  };

  const notAllowed = (_req: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header('allow', 'POST')
      .send({ error: 'This MCP endpoint is stateless: use POST.' });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  app.post('/mcp', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    // DNS rebinding: a web page must not drive the endpoint through a user's browser.
    // Command-line clients send no Origin.
    const origin = req.headers.origin;
    if (origin && !isSameOrigin(origin, req.headers.host)) {
      return reply.code(403).send({ error: 'Cross-origin request rejected' });
    }
    if (tooManyFailures(req.ip)) {
      return reply.code(429).send({ error: 'Too many failed attempts; wait a minute' });
    }
    const token = opts.tokens.verify(bearer(req.headers.authorization));
    if (!token) {
      noteFailure(req.ip);
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="mindxyz"')
        .send({ error: 'A valid MindXYZ access token is required (Settings → AI clients).' });
    }

    const server = buildServer(token, req.ip);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error({ err }, 'MCP request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ error: 'Internal server error' }));
      }
    }
  });
}
