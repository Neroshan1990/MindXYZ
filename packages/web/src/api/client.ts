export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

let unauthorizedHandler: (() => void) | null = null;

/** Called whenever the server answers 401 (session expired or logged out elsewhere). */
export function onUnauthorized(handler: () => void) {
  unauthorizedHandler = handler;
}

async function request<T>(
  method: string,
  url: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const isForm = body instanceof FormData;
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    signal,
    headers: {
      // The server requires this on mutating requests (CSRF defence).
      'X-Requested-With': 'mindxyz',
      ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
  });
  if (!res.ok) {
    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      /* non-JSON error body */
    }
    if (res.status === 401 && !url.endsWith('/auth/login')) unauthorizedHandler?.();
    const message = typeof data.error === 'string' ? data.error : res.statusText;
    throw new ApiError(res.status, message, data);
  }
  return (await res.json()) as T;
}

export const apiGet = <T>(url: string, signal?: AbortSignal) =>
  request<T>('GET', url, undefined, signal);
export const apiSend = <T>(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
) => request<T>(method, url, body);

export const isAbort = (err: unknown) => err instanceof DOMException && err.name === 'AbortError';
