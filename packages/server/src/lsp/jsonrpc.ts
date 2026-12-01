/**
 * The base protocol of the Language Server Protocol over stdio: each JSON-RPC message is preceded
 * by a `Content-Length: <bytes>` header and a blank line.
 */

/** Messages above this end the connection: no real server sends anything near it. */
export const MAX_LSP_MESSAGE_BYTES = 64 * 1024 * 1024;

export type JsonRpcId = number | string;

export interface JsonRpcMessage {
  jsonrpc?: '2.0';
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const isRequest = (m: JsonRpcMessage) => m.method !== undefined && m.id != null;
export const isNotification = (m: JsonRpcMessage) => m.method !== undefined && m.id == null;
export const isResponse = (m: JsonRpcMessage) => m.method === undefined && m.id != null;

/** JSON-RPC error codes used here. */
export const RpcError = {
  MethodNotFound: -32601,
  InvalidRequest: -32600,
  InternalError: -32603,
  /** LSP: the server is not initialized / not running. */
  ServerNotInitialized: -32002,
  RequestCancelled: -32800,
} as const;

export function frame(message: JsonRpcMessage): Buffer {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

const SEPARATOR = Buffer.from('\r\n\r\n', 'ascii');

/**
 * Splits a byte stream into messages. Calls `onError` (once) on a malformed header, a message
 * that is too big or invalid JSON; the caller should then end the connection.
 */
export class MessageReader {
  private buffer: Buffer = Buffer.alloc(0);
  private failed = false;

  constructor(
    private readonly onMessage: (m: JsonRpcMessage) => void,
    private readonly onError: (err: Error) => void,
  ) {}

  push(chunk: Buffer<ArrayBufferLike>) {
    if (this.failed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const end = this.buffer.indexOf(SEPARATOR);
      if (end < 0) {
        if (this.buffer.length > 8192) this.fail('Header too long');
        return;
      }
      const header = this.buffer.subarray(0, end).toString('ascii');
      const match = /(?:^|\r\n)content-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header);
      if (!match) return this.fail('Missing Content-Length');
      const length = Number(match[1]);
      if (length > MAX_LSP_MESSAGE_BYTES) return this.fail('Message too large');
      const start = end + SEPARATOR.length;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length).toString('utf8');
      this.buffer = this.buffer.subarray(start + length);
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(body) as JsonRpcMessage;
      } catch {
        return this.fail('Invalid JSON');
      }
      if (message && typeof message === 'object') this.onMessage(message);
    }
  }

  private fail(reason: string) {
    this.failed = true;
    this.buffer = Buffer.alloc(0);
    this.onError(new Error(reason));
  }
}
