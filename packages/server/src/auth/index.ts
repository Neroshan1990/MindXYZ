import { setTimeout as sleep } from 'node:timers/promises';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { verify } from '@node-rs/argon2';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { LoginRequest, type HostInfo, type MeResponse } from '@mindxyz/shared';
import type { Config } from '../config';
import { HttpError, isSameOrigin, parseInput } from '../http';
import {
  SESSION_TTL_MS,
  createSessionValue,
  isSessionValueValid,
  passwordFingerprint,
  sessionCookieName,
} from './session';
import { isInternalRequest } from '../internal';
import { SessionStore } from './sessionStore';

/** Routes reachable without a session. */
const PUBLIC_ROUTES = new Set(['/api/health', '/api/auth/login']);

export interface AuthOptions {
  config: Config;
  version: string;
  /** Login attempts allowed per IP per minute. */
  loginRateLimit?: number;
  /** Where the workspace is, for /api/auth/me (asked from the host in split mode). */
  workspaceInfo: () => Promise<HostInfo>;
}

export interface Auth {
  /** True when a raw Cookie header carries a valid session (used for proxied WebSocket upgrades). */
  isValidCookieHeader: (header: string | undefined) => boolean;
  /** Called after "log out other devices", to close connections opened with old cookies. */
  onRevoke: (listener: () => void) => void;
}

/**
 * Registers cookies, login/logout/me routes and a global hook that
 * - requires a valid session for /api/* (except public routes) and /ws
 * - requires the X-Requested-With header and a same-origin Origin on mutating /api requests
 */
export async function registerAuth(app: FastifyInstance, opts: AuthOptions): Promise<Auth> {
  const { config } = opts;
  const cookieName = sessionCookieName(config.cookieSecure);
  const fingerprint = passwordFingerprint(config.authPasswordHash);
  const store = new SessionStore(config.dataDir, (msg) => app.log.warn(msg));
  const revokeListeners: (() => void)[] = [];

  await app.register(cookie, { secret: config.sessionSecret });
  await app.register(rateLimit, { global: false });

  const isValidSigned = (raw: string | undefined): boolean => {
    if (!raw) return false;
    const unsigned = app.unsignCookie(raw);
    return (
      unsigned.valid &&
      unsigned.value !== null &&
      isSessionValueValid(unsigned.value, fingerprint, store.current)
    );
  };
  const isAuthenticated = (req: FastifyRequest) => isValidSigned(req.cookies[cookieName]);

  const issueCookie = (reply: FastifyReply) =>
    reply.setCookie(cookieName, createSessionValue(fingerprint, store.current), {
      signed: true,
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'strict',
      path: '/',
      maxAge: SESSION_TTL_MS / 1000,
    });

  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0] ?? '';
    const isApi = url.startsWith('/api/');
    const isWs = url === '/ws';
    if (!isApi && !isWs) return;
    // The server's own tool calls in single-process mode (app.inject, never from the network).
    if (isApi && isInternalRequest(req.headers)) return;

    // Block cross-site WebSocket hijacking before the upgrade: browsers always send
    // Origin on WebSocket requests, and cookies alone would otherwise authenticate them.
    if (isWs && !isSameOrigin(req.headers.origin, req.headers.host)) {
      req.log.warn({ origin: req.headers.origin }, 'Rejected WebSocket with bad origin');
      return reply.code(403).send({ error: 'Bad origin' });
    }

    if (isApi && req.method !== 'GET' && req.method !== 'HEAD') {
      // Cross-site forms cannot set custom headers, and fetch() from another origin
      // would need a CORS preflight the server never approves.
      if (req.headers['x-requested-with'] !== 'mindxyz') {
        return reply.code(403).send({ error: 'Missing X-Requested-With header' });
      }
      const origin = req.headers.origin;
      if (origin && !isSameOrigin(origin, req.headers.host)) {
        return reply.code(403).send({ error: 'Cross-origin request rejected' });
      }
    }

    if (PUBLIC_ROUTES.has(url)) return;
    if (!isAuthenticated(req)) {
      return reply.code(401).send({ error: 'Not authenticated' });
    }
  });

  app.post(
    '/api/auth/login',
    {
      config: {
        rateLimit: { max: opts.loginRateLimit ?? 5, timeWindow: '1 minute' },
      },
    },
    async (req, reply) => {
      const { password } = parseInput(LoginRequest, req.body);
      if (!config.authPasswordHash) {
        throw new HttpError(503, 'Login is not configured: set AUTH_PASSWORD_HASH on the server.');
      }
      const ok = await verify(config.authPasswordHash, password).catch(() => false);
      if (!ok) {
        await sleep(400); // slow down guessing on top of the rate limit
        throw new HttpError(401, 'Wrong password');
      }
      issueCookie(reply);
      return { ok: true };
    },
  );

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.clearCookie(cookieName, { path: '/', secure: config.cookieSecure, sameSite: 'strict' });
    return { ok: true };
  });

  // Signs out every other device: their cookies carry the old generation. This device keeps
  // working with a fresh cookie; its WebSocket reconnects with it.
  app.post('/api/auth/logout-others', async (req, reply) => {
    store.bump();
    issueCookie(reply);
    req.log.info('Signed out all other sessions');
    for (const listener of revokeListeners) listener();
    return { ok: true };
  });

  app.get('/api/auth/me', async (): Promise<MeResponse> => ({
    authenticated: true,
    version: opts.version,
    ...(await opts.workspaceInfo()),
  }));

  return {
    isValidCookieHeader: (header) => {
      if (!header) return false;
      return isValidSigned(app.parseCookie(header)[cookieName]);
    },
    onRevoke: (listener) => revokeListeners.push(listener),
  };
}
