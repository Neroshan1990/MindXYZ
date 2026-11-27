import type { FastifyInstance } from 'fastify';
import { INTERNAL_HEADER, internalSecret } from '../internal';
import { hostRequest } from '../proxy';

export interface WorkspaceResponse {
  status: number;
  body: unknown;
}

/**
 * How the server's tools reach the workspace routes (files, search, git, exec, ui), wherever they
 * run: over the host's unix socket in split mode, or inside this process otherwise.
 */
export interface WorkspaceClient {
  request(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<WorkspaceResponse>;
}

export function hostWorkspaceClient(socketPath: string): WorkspaceClient {
  return { request: (method, path, body) => hostRequest(socketPath, method, path, body) };
}

/** Single-process mode: the routes are in this app; see INTERNAL_HEADER. */
export function inProcessWorkspaceClient(app: FastifyInstance): WorkspaceClient {
  return {
    request: async (method, path, body) => {
      const res = await app.inject({
        method,
        url: path,
        headers: {
          [INTERNAL_HEADER]: internalSecret,
          'x-requested-with': 'mindxyz',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
      let parsed: unknown = res.body;
      if (String(res.headers['content-type']).includes('json')) {
        try {
          parsed = res.json();
        } catch {
          /* keep the text */
        }
      }
      return { status: res.statusCode, body: parsed };
    },
  };
}
