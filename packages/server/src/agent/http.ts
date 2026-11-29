import { ProviderError } from './provider';

/**
 * Plain-fetch plumbing for the providers that have no SDK here (Gemini, OpenAI-compatible):
 * retries with backoff, readable errors, and a server-sent-events reader.
 */

const RETRY_STATUS = new Set([429, 500, 502, 503, 504, 529]);
const TRIES = 4;
/** "Your input context is too long" and friends: retrying does not help. */
const CONTEXT_RE =
  /context(_length_exceeded| length| window)|input context is too long|too many tokens|maximum context|prompt is too long/i;

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** The message inside an error body: {error: {message}} (Google, OpenAI) or the raw text. */
export function errorDetail(text: string): { message: string; code?: string; status?: string } {
  try {
    const body = JSON.parse(text) as unknown;
    const e = (Array.isArray(body) ? body[0] : body) as {
      error?: { message?: unknown; code?: unknown; status?: unknown; type?: unknown };
    };
    if (e?.error && typeof e.error.message === 'string') {
      return {
        message: e.error.message,
        ...(typeof e.error.code === 'string' ? { code: e.error.code } : {}),
        ...(typeof e.error.status === 'string' ? { status: e.error.status } : {}),
      };
    }
  } catch {
    /* not JSON */
  }
  return { message: text.trim().slice(0, 500) || 'no details' };
}

/** A failed HTTP response, as something the user can act on. */
export function httpError(name: string, status: number, text: string, keyName: string) {
  const { message, code } = errorDetail(text);
  if (CONTEXT_RE.test(message) || code === 'context_length_exceeded') {
    return new ProviderError(
      `The conversation no longer fits the model's context window (${name}: ${message}). Start a new conversation.`,
      'fatal',
    );
  }
  if (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|api key not valid|incorrect api key/i.test(message + (code ?? ''))
  ) {
    return new ProviderError(
      `${name} refused the key (${status}): ${message} Check ${keyName} in Settings → API keys.`,
      'fatal',
    );
  }
  if (status === 402 || /insufficient_quota|credit|billing/i.test(`${code ?? ''} ${message}`)) {
    return new ProviderError(`${name}: no credit or quota left (${status}): ${message}`, 'fatal');
  }
  if (status === 429) {
    return new ProviderError(
      `${name} is rate limiting this key (429), even after retries: ${message} Wait a minute and try again.`,
      'fatal',
    );
  }
  if (status === 404) {
    return new ProviderError(
      `${name} does not know this model or address (404): ${message}`,
      'fatal',
    );
  }
  return new ProviderError(`${name} error ${status}: ${message}`, 'fatal');
}

/**
 * POST with retries: network errors and 429/5xx are tried again after 1, 2, 4 s (or the
 * server's Retry-After, up to 30 s). Returns an OK response, or throws a ProviderError.
 */
export async function postJson(
  name: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  keyName: string,
): Promise<Response> {
  const payload = JSON.stringify(body);
  for (let attempt = 1; ; attempt++) {
    if (signal.aborted) throw new ProviderError('Stopped', 'aborted');
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: payload,
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw new ProviderError('Stopped', 'aborted');
      if (attempt < TRIES) {
        await sleep(1000 * 2 ** (attempt - 1), signal);
        continue;
      }
      throw new ProviderError(`Could not reach ${name}: ${(err as Error).message}`, 'fatal');
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => '');
    const retryable = RETRY_STATUS.has(res.status) && !CONTEXT_RE.test(text);
    const quota = /insufficient_quota|credit/i.test(text);
    if (retryable && !quota && attempt < TRIES) {
      const after = Number(res.headers.get('retry-after'));
      const wait =
        Number.isFinite(after) && after > 0
          ? Math.min(after, 30) * 1000
          : 1000 * 2 ** (attempt - 1);
      await sleep(wait, signal);
      continue;
    }
    throw httpError(name, res.status, text, keyName);
  }
}

/** The `data:` payloads of a server-sent-events stream, one string per event. */
export async function* sseData(res: Response, signal: AbortSignal): AsyncGenerator<string> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const flush = function* (block: string) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data) yield data;
  };
  try {
    for (;;) {
      if (signal.aborted) throw new ProviderError('Stopped', 'aborted');
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (signal.aborted) throw new ProviderError('Stopped', 'aborted');
        throw new ProviderError(`The stream was cut off: ${(err as Error).message}`, 'retry');
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let at: number;
      while ((at = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, '');
        yield* flush(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield* flush(buffer);
  } finally {
    reader.releaseLock();
  }
}

/** GET JSON with a timeout (listing a server's models). */
export async function getJson(url: string, headers: Record<string, string>, ms = 10_000) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${errorDetail(text).message}`);
  return JSON.parse(text) as unknown;
}
