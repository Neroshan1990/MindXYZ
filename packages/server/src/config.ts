import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));

const LogLevel = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);
const NodeEnv = z.enum(['development', 'production', 'test']).default('development');

/** Settings for the part that touches the workspace: files, search, git, terminals. */
const WorkspaceEnv = {
  WORKSPACE_ROOT: z.string().optional(),
  SHELL: z.string().optional(),
  TERMINAL_IDLE_HOURS: z.coerce.number().positive().default(24),
  MAX_TERMINALS: z.coerce.number().int().min(1).max(200).default(20),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(100),
  RG_PATH: z.string().default('rg'),
  /** Where the code index keeps its SQLite file (default: ~/.local/state/mindxyz). */
  CODE_INDEX_DIR: z.string().optional(),
  /** Set by pnpm to the directory the command was run from. */
  INIT_CWD: z.string().optional(),
};

const EnvSchema = z.object({
  ...WorkspaceEnv,
  NODE_ENV: NodeEnv,
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  AUTH_PASSWORD_HASH: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  WEB_DIST: z.string().optional(),
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  TRUST_PROXY: z.string().optional(),
  /** Unix socket of a separate workspace host (dist/host.js). Unset = run everything in-process. */
  HOST_SOCKET: z.string().optional(),
  /** Where the server keeps its own state (session generation, secrets, audit log). */
  DATA_DIR: z.string().optional(),
  /** Login attempts allowed per IP per minute. */
  LOGIN_RATE_LIMIT: z.coerce.number().int().min(1).max(10_000).default(5),
  LOG_LEVEL: LogLevel.optional(),
  /** Browser tests only: a JSON script for a fake model instead of the Anthropic API. */
  MINDXYZ_AGENT_FAKE: z.string().optional(),
  MINDXYZ_E2E: z.enum(['1']).optional(),
});

const HostEnvSchema = z.object({
  ...WorkspaceEnv,
  NODE_ENV: NodeEnv,
  HOST_SOCKET: z.string().min(1),
  LOG_LEVEL: LogLevel.optional(),
  AUTH_PASSWORD_HASH: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
});

/** What the workspace routes and terminals need. Holds no secrets. */
export interface WorkspaceConfig {
  env: 'development' | 'production' | 'test';
  workspaceRoot: string;
  shell: string;
  /** Terminals nobody is attached to are killed after this many hours. */
  terminalIdleHours: number;
  maxTerminals: number;
  maxUploadMb: number;
  /** ripgrep binary used for search. */
  rgPath: string;
  /**
   * Folder for the code index's SQLite file, owned by the user the workspace runs as (never the
   * workspace itself). null: in memory (tests).
   */
  codeIndexDir: string | null;
  logLevel: string;
}

export interface Config extends WorkspaceConfig {
  host: string;
  port: number;
  authPasswordHash: string | undefined;
  sessionSecret: string;
  webDist: string;
  /** Mark the session cookie Secure (HTTPS only). Defaults to true in production. */
  cookieSecure: boolean;
  /**
   * Which proxies may set X-Forwarded-For (used for the per-IP login limit): false, or a list of
   * addresses/ranges in Fastify's trustProxy format.
   */
  trustProxy: false | string[];
  /**
   * Unix socket of the workspace host. When set, this process holds the secrets and only proxies
   * to the host, which runs terminals and file operations as a user that cannot read them.
   */
  hostSocket: string | null;
  /** Server state directory; null keeps state in memory (tests). */
  dataDir: string | null;
  /** Login attempts allowed per IP per minute. */
  loginRateLimit: number;
  /** Browser tests: the agent uses a scripted fake model from this file (never in real use). */
  agentFakeScript: string | null;
}

export interface HostConfig extends WorkspaceConfig {
  socketPath: string;
}

/**
 * Production default trusts proxies on loopback and private networks (local Caddy/nginx, Docker
 * networks) but not internet clients, which could otherwise fake X-Forwarded-For.
 */
const DEFAULT_TRUSTED_PROXIES = ['loopback', 'uniquelocal'];

function parseTrustProxy(value: string | undefined, isProd: boolean): false | string[] {
  if (value === undefined || value.trim() === '') return isProd ? DEFAULT_TRUSTED_PROXIES : false;
  const v = value.trim().toLowerCase();
  if (v === 'false' || v === 'none' || v === '0') return false;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export class ConfigError extends Error {}

function parseEnv<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ConfigError(`Invalid config ${issue?.path.join('.')}: ${issue?.message}`);
  }
  return parsed.data;
}

function workspaceRootFrom(e: { WORKSPACE_ROOT?: string; INIT_CWD?: string }, check: boolean) {
  const workspaceRoot = path.resolve(e.WORKSPACE_ROOT ?? e.INIT_CWD ?? process.cwd());
  if (check && (!existsSync(workspaceRoot) || !statSync(workspaceRoot).isDirectory())) {
    throw new ConfigError(`WORKSPACE_ROOT is not a directory: ${workspaceRoot}`);
  }
  return workspaceRoot;
}

function workspaceConfig(
  e: z.infer<typeof HostEnvSchema> | z.infer<typeof EnvSchema>,
  checkRoot: boolean,
): WorkspaceConfig {
  return {
    env: e.NODE_ENV,
    workspaceRoot: workspaceRootFrom(e, checkRoot),
    terminalIdleHours: e.TERMINAL_IDLE_HOURS,
    maxTerminals: e.MAX_TERMINALS,
    maxUploadMb: e.MAX_UPLOAD_MB,
    rgPath: e.RG_PATH,
    codeIndexDir: e.CODE_INDEX_DIR
      ? path.resolve(e.CODE_INDEX_DIR)
      : defaultDataDir(process.env, e.NODE_ENV),
    shell: e.SHELL ?? '/bin/bash',
    logLevel: e.LOG_LEVEL ?? (e.NODE_ENV === 'test' ? 'silent' : 'info'),
  };
}

function defaultDataDir(env: NodeJS.ProcessEnv, nodeEnv: string): string | null {
  if (nodeEnv === 'test') return null;
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'mindxyz');
}

/** Parse and validate the server configuration. Throws ConfigError when production secrets are missing. */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  warn: (msg: string) => void = console.warn,
): Config {
  const e = parseEnv(EnvSchema, env);
  const isProd = e.NODE_ENV === 'production';

  let sessionSecret = e.SESSION_SECRET;
  if (!sessionSecret || sessionSecret.length < 32) {
    if (isProd) throw new ConfigError('SESSION_SECRET must be set (at least 32 characters).');
    warn('SESSION_SECRET not set; using an ephemeral secret (sessions reset on restart).');
    sessionSecret = randomBytes(48).toString('base64');
  }
  if (!e.AUTH_PASSWORD_HASH) {
    if (isProd) throw new ConfigError('AUTH_PASSWORD_HASH must be set.');
    if (e.NODE_ENV === 'development') warn('AUTH_PASSWORD_HASH not set; login is not configured.');
  }

  const hostSocket = e.HOST_SOCKET?.trim() || null;
  const agentFake = e.MINDXYZ_AGENT_FAKE?.trim() || null;
  if (agentFake && isProd && e.MINDXYZ_E2E !== '1') {
    throw new ConfigError(
      'MINDXYZ_AGENT_FAKE is for the browser tests only (set with MINDXYZ_E2E=1).',
    );
  }
  if (agentFake)
    warn('The agent uses a scripted fake model (MINDXYZ_AGENT_FAKE): browser tests only.');
  return {
    // With a separate host the workspace lives on the host side; this process never opens it.
    ...workspaceConfig(e, hostSocket === null),
    host: e.HOST,
    port: e.PORT,
    cookieSecure: e.COOKIE_SECURE ? e.COOKIE_SECURE === 'true' : isProd,
    trustProxy: parseTrustProxy(e.TRUST_PROXY, isProd),
    authPasswordHash: e.AUTH_PASSWORD_HASH,
    sessionSecret,
    // Works from both src/ (tsx) and dist/ (bundled): packages/server/<x>/ -> packages/web/dist
    webDist: path.resolve(e.WEB_DIST ?? path.join(here, '../../web/dist')),
    hostSocket: hostSocket ? path.resolve(hostSocket) : null,
    dataDir: e.DATA_DIR ? path.resolve(e.DATA_DIR) : defaultDataDir(env, e.NODE_ENV),
    loginRateLimit: e.LOGIN_RATE_LIMIT,
    agentFakeScript: agentFake ? path.resolve(agentFake) : null,
  };
}

/**
 * Configuration of the workspace host (dist/host.js). It refuses to start when it is handed the
 * server's secrets: terminals run as the host's user and could read them from its environment.
 */
export function loadHostConfig(env: NodeJS.ProcessEnv = process.env): HostConfig {
  const e = parseEnv(HostEnvSchema, env);
  const leaked = (['SESSION_SECRET', 'AUTH_PASSWORD_HASH'] as const).filter((k) => e[k]);
  if (leaked.length > 0) {
    throw new ConfigError(
      `${leaked.join(' and ')} must not be set for the workspace host: terminals could read ` +
        'them. Give secrets only to the server (dist/index.js).',
    );
  }
  return { ...workspaceConfig(e, true), socketPath: path.resolve(e.HOST_SOCKET) };
}
