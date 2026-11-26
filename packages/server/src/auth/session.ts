import { createHash } from 'node:crypto';

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** `__Host-` cookies are pinned to the exact origin but require Secure, so only use it over HTTPS. */
export const sessionCookieName = (secure: boolean) => (secure ? '__Host-mx_session' : 'mx_session');

/**
 * Short fingerprint of the configured password hash. It is embedded in every session,
 * so changing the password logs out all existing sessions.
 */
export function passwordFingerprint(passwordHash: string | undefined): string {
  return createHash('sha256')
    .update(passwordHash ?? '')
    .digest('base64url')
    .slice(0, 12);
}

/**
 * Session cookie payload: `v2.<expiresAtMs>.<fingerprint>.<generation>`. The cookie is
 * HMAC-signed by @fastify/cookie. The only server-side state is the generation number
 * (see SessionStore): raising it signs out every device at once.
 */
export function createSessionValue(
  fingerprint: string,
  generation: number,
  now = Date.now(),
): string {
  return `v2.${now + SESSION_TTL_MS}.${fingerprint}.${generation}`;
}

export function isSessionValueValid(
  value: string,
  fingerprint: string,
  generation: number,
  now = Date.now(),
): boolean {
  const [version, expiresRaw, fp, genRaw, ...rest] = value.split('.');
  const expires = Number(expiresRaw);
  return (
    version === 'v2' &&
    rest.length === 0 &&
    Number.isFinite(expires) &&
    expires > now &&
    // A validly signed cookie can never claim to live longer than a fresh login would.
    expires <= now + SESSION_TTL_MS &&
    fp === fingerprint &&
    genRaw === String(generation)
  );
}
