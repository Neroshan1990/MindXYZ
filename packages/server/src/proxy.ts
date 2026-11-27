import http, { type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { AUDIT_HEADER, decodeAuditDetail, noteAuditDetail } from './audit';
import type { Auth } from './auth';
import { isSameOrigin } from './http';

/** Connection-level headers that describe one hop and must not be forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'proxy-authenticate',
]);

/**
 * Never passed to the workspace host: it runs as the terminal user, and a session cookie read
 * from its memory would let code in a terminal act as the logged-in user from anywhere.
 */
const PRIVATE_HEADERS = new Set(['cookie', 'authorization']);

/** Request headers for the host: no hop-by-hop headers, no credentials. */
export function forwardHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || PRIVATE_HEADERS.has(name)) continue;
    out[name] = value;
  }
  return out;
}

function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    // The host never sets cookies; drop any so it cannot plant one on the real origin.
    if (value === undefined || HOP_BY_HOP.has(name) || name === 'set-cookie') continue;
    if (name === AUDIT_HEADER) continue; // for the audit log, not the browser
    out[name] = value;
  }
  return out;
}

/** GET a small JSON document from the host's own endpoints (/host/*). */
export function hostGet<T>(socketPath: string, path: string, timeoutMs = 2000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`host answered ${res.statusCode}`));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
        } catch (err) {
          reject(err as Error);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('host did not answer in time')));
    req.on('error', reject);
  });
}

/**
 * One request to the host's workspace routes, for the server's own use (the tool registry). The
 * host trusts its socket, so no cookie is involved. The body is JSON; the answer is parsed as JSON
 * when it is, else returned as text.
 */
export function hostRequest(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 15 * 60 * 1000,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        socketPath,
        method,
        path,
        timeout: timeoutMs,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': payload.length }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          if (String(res.headers['content-type']).includes('json')) {
            try {
              parsed = JSON.parse(text);
            } catch {
              /* keep the text */
            }
          }
          resolve({ status: res.statusCode ?? 502, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('The workspace host did not answer in time')));
    req.on('error', reject);
    req.end(payload);
  });
}

const STATUS_TEXT: Record<number, string> = {
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  502: 'Bad Gateway',
};

function refuseUpgrade(socket: Duplex, status: number) {
  const body = JSON.stringify({ error: STATUS_TEXT[status] ?? 'Error' });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\n` +
      'Connection: close\r\nContent-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export interface HostProxyOptions {
  socketPath: string;
  auth: Auth;
}

/**
 * Server side of split mode: every workspace request (/api/* routes this process does not serve
 * itself, and the /ws WebSocket) goes to the workspace host over its unix socket, after the auth
 * hook (HTTP) or the checks below (WebSocket) let it through.
 */
export async function registerHostProxy(app: FastifyInstance, opts: HostProxyOptions) {
  const { socketPath, auth } = opts;

  await app.register(async (scope) => {
    // Stream bodies (uploads up to MAX_UPLOAD_MB) through untouched; the host parses and limits them.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    scope.all('/api/*', (req, reply) => {
      reply.hijack();
      const res = reply.raw;
      const upstream = http.request({
        socketPath,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req.headers),
      });
      upstream.on('response', (up) => {
        noteAuditDetail(req, decodeAuditDetail(up.headers[AUDIT_HEADER]));
        res.writeHead(up.statusCode ?? 502, {
          ...(reply.getHeaders() as OutgoingHttpHeaders),
          ...responseHeaders(up.headers),
        });
        up.pipe(res);
      });
      upstream.on('error', (err) => {
        if (res.headersSent) return res.destroy(err);
        req.log.error({ err }, 'Workspace host request failed');
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'The workspace host is not reachable' }));
      });
      res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      const body = req.body as NodeJS.ReadableStream | undefined;
      if (body && typeof body.pipe === 'function') body.pipe(upstream);
      else upstream.end();
    });
  });

  // WebSockets: check the request like the auth hook would, then tunnel the raw connection to the
  // host, which does the WebSocket handshake itself.
  const tunnels = new Set<Duplex>();
  const closeAll = () => {
    for (const s of tunnels) s.destroy();
    tunnels.clear();
  };
  auth.onRevoke(closeAll);
  // preClose, not onClose: closing the HTTP server waits for open sockets, and tunnels are
  // sockets it would wait on forever.
  app.addHook('preClose', async () => closeAll());

  app.server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = (req.url ?? '').split('?')[0];
    if (url !== '/ws') return refuseUpgrade(socket, 404);
    if (!isSameOrigin(req.headers.origin, req.headers.host)) {
      app.log.warn({ origin: req.headers.origin }, 'Rejected WebSocket with bad origin');
      return refuseUpgrade(socket, 403);
    }
    if (!auth.isValidCookieHeader(req.headers.cookie)) return refuseUpgrade(socket, 401);

    const upstream = net.connect(socketPath);
    let connected = false;
    tunnels.add(socket);
    const done = () => {
      tunnels.delete(socket);
      socket.destroy();
      upstream.destroy();
    };
    upstream.on('connect', () => {
      connected = true;
      const lines = [`${req.method ?? 'GET'} ${req.url ?? '/ws'} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]!;
        if (!PRIVATE_HEADERS.has(name.toLowerCase()))
          lines.push(`${name}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', (err) => {
      app.log.error({ err }, 'Workspace host connection failed');
      if (!connected) {
        tunnels.delete(socket);
        return refuseUpgrade(socket, 502);
      }
      done();
    });
    upstream.on('close', done);
    socket.on('error', done);
    socket.on('close', done);
  });
}
