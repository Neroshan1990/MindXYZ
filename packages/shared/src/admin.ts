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

// ---------------------------------------------------------------- audit

/** One line of the audit log: a change made through the IDE (not reads). */
export interface AuditEntry {
  ts: string;
  ip: string;
  method: string;
  /** URL path, without the query string. */
  path: string;
  status: number;
  ms: number;
  /** What was changed (file paths, the command run, a secret's name): never file contents or secret values. */
  detail?: Record<string, unknown>;
}

export interface AuditResponse {
  entries: AuditEntry[];
  persistent: boolean;
}
