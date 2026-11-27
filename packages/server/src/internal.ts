import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Header that lets the server's own tool calls through the auth hook in single-process mode. Its
 * value is random per process and never leaves it (app.inject only). Such requests are not
 * written to the audit log: the tool call is, once.
 */
export const INTERNAL_HEADER = 'x-mindxyz-internal';
export const internalSecret = randomBytes(32).toString('base64url');

export function isInternalRequest(headers: Record<string, unknown>): boolean {
  const v = headers[INTERNAL_HEADER];
  if (typeof v !== 'string' || v.length !== internalSecret.length) return false;
  return timingSafeEqual(Buffer.from(v), Buffer.from(internalSecret));
}
