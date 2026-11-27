import { z } from 'zod';

// ---------------------------------------------------------------- secrets

/** Names look like environment variables: ANTHROPIC_API_KEY, GITHUB_TOKEN. */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

export const SecretName = z
  .string()
  .regex(SECRET_NAME_RE, 'Use capital letters, digits and _ (like ANTHROPIC_API_KEY)');

/** Surrounding whitespace (a pasted newline) is removed. */
export const SecretWrite = z.object({
  value: z
    .string()
    .max(16 * 1024)
    .trim()
    .min(1, 'Enter a value'),
});
export type SecretWrite = z.infer<typeof SecretWrite>;

/** What the browser may know about a stored secret. The value itself is never sent back. */
export interface SecretInfo {
  name: string;
  updatedAt: string;
  /** Last characters of the value, to tell keys apart ("…x7Qa"); empty for short values. */
  hint: string;
}

export interface SecretsResponse {
  secrets: SecretInfo[];
  /**
   * True when terminals run as a separate user (split mode) and cannot read the store. False in
   * single-process mode, where anything typed into a terminal could read it.
   */
  isolated: boolean;
  /** False when nothing is saved to disk (no data directory): secrets are lost on restart. */
  persistent: boolean;
}

// ---------------------------------------------------------------- access tokens (MCP)

/**
 * What a token's tools may do. read: look at files, search, git. edit: change files. execute: run
 * commands as the terminal user (as good as a shell). ui: act in the open IDE (open a file).
 */
export const TOKEN_SCOPES = ['read', 'edit', 'execute', 'ui'] as const;
export const TokenScope = z.enum(TOKEN_SCOPES);
export type TokenScope = z.infer<typeof TokenScope>;

export const CreateTokenRequest = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(60),
  scopes: z.array(TokenScope).min(1, 'Pick at least one scope'),
  /** null: never expires. */
  expiresInDays: z.number().int().min(1).max(3650).nullable(),
});
export type CreateTokenRequest = z.infer<typeof CreateTokenRequest>;

/** A token as the browser sees it: never the token itself. */
export interface TokenInfo {
  id: string;
  name: string;
  scopes: TokenScope[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

export interface TokensResponse {
  tokens: TokenInfo[];
  persistent: boolean;
}

/** The only time the token is ever shown. */
export interface CreateTokenResponse {
  token: string;
  info: TokenInfo;
}

// ---------------------------------------------------------------- audit

/**
 * Who made a change: someone in the browser, an AI client with an access token, or the built-in
 * agent (id is its session).
 */
export type AuditActor =
  | { kind: 'browser' }
  | { kind: 'token'; id: string; name: string }
  | { kind: 'agent'; id: string; name: string };

/** One line of the audit log: a change made through the IDE (not reads), or a tool call. */
export interface AuditEntry {
  ts: string;
  ip: string;
  /** HTTP method, or TOOL for a tool call (path is then tool/<tool name>). */
  method: string;
  /** URL path, without the query string. */
  path: string;
  status: number;
  ms: number;
  actor?: AuditActor;
  /** What was changed (file paths, the command run, a secret's name): never file contents or secret values. */
  detail?: Record<string, unknown>;
}

export interface AuditResponse {
  entries: AuditEntry[];
  persistent: boolean;
}
