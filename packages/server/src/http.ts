import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';

/** An error carrying the HTTP status to send to the client. */
export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly body?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Validate request input with a zod schema, turning failures into 400s. */
export function parseInput<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new HttpError(400, `Invalid request: ${where}${issue?.message ?? 'bad input'}`);
  }
  return result.data;
}

/** True when the browser's Origin header matches the Host it connected to. */
export function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const ERRNO_STATUS: Record<string, [number, string]> = {
  ENOENT: [404, 'Not found'],
  EEXIST: [409, 'Already exists'],
  ENOTEMPTY: [409, 'Directory is not empty'],
  EACCES: [403, 'Permission denied'],
  EPERM: [403, 'Operation not permitted'],
  EISDIR: [400, 'Is a directory'],
  ENOTDIR: [400, 'Not a directory'],
  EXDEV: [400, 'Cannot move across filesystems'],
  ENAMETOOLONG: [400, 'Name too long'],
};

/** Global error handler: HttpError, filesystem errno codes and Fastify errors -> JSON. */
export function errorHandler(
  err: FastifyError & { code?: string },
  req: FastifyRequest,
  reply: FastifyReply,
) {
  if (err instanceof HttpError) {
    return reply.code(err.statusCode).send({ error: err.message, ...err.body });
  }
  const mapped = err.code ? ERRNO_STATUS[err.code] : undefined;
  if (mapped) {
    return reply.code(mapped[0]).send({ error: mapped[1] });
  }
  if (err.statusCode && err.statusCode < 500) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  req.log.error(err);
  return reply.code(500).send({ error: 'Internal server error' });
}
