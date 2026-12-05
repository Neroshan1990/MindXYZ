import { z } from 'zod';
import { FLOW_RUN_STATES, FlowRunId } from './flow';
import { LSP_NONE_REASONS, LspAttachment, LspServerInfo } from './lsp';

/**
 * WebSocket protocol shared by server and web client.
 * One connection per browser tab carries every channel (terminals, file events, ...).
 */

const terminalId = z.string().min(1).max(64);
const dimension = z.number().int().min(1).max(1000);
const lspKey = z.string().min(1).max(4200);
/** A JSON-RPC message from the browser; /ws frames are limited to 1 MB. */
const LSP_MESSAGE_MAX = 1_000_000;

export const TerminalInfo = z.object({
  id: terminalId,
  title: z.string(),
  /** Working directory the terminal started in, relative to the workspace root. */
  cwd: z.string(),
  createdAt: z.number(),
  exited: z.boolean(),
  exitCode: z.number().int().nullable(),
});
export type TerminalInfo = z.infer<typeof TerminalInfo>;

export const ClientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ping'), id: z.number().int() }),
  /** Replace the set of directories this client wants fs:changed events for ('' = root). */
  z.object({ type: z.literal('fs:watch'), dirs: z.array(z.string().max(4096)).max(500) }),

  /** Ask for the current terminal list (answered with term:sessions). */
  z.object({ type: z.literal('term:list') }),
  z.object({
    type: z.literal('term:create'),
    cols: dimension,
    rows: dimension,
    /** Directory relative to the workspace root; defaults to the root. */
    cwd: z.string().max(4096).optional(),
    /** Typed into the shell once it starts (used for running tasks). */
    command: z.string().max(4096).optional(),
    /** Echoed back in term:created so the requesting client can focus its new terminal. */
    requestId: z.string().max(64).optional(),
  }),
  /** Subscribe to a terminal's output; the server replays its scrollback first. */
  z.object({ type: z.literal('term:attach'), id: terminalId }),
  z.object({ type: z.literal('term:detach'), id: terminalId }),
  z.object({ type: z.literal('term:input'), id: terminalId, data: z.string().max(64 * 1024) }),
  z.object({ type: z.literal('term:resize'), id: terminalId, cols: dimension, rows: dimension }),
  /** Kill a running terminal, or remove an exited one from the list. */
  z.object({ type: z.literal('term:kill'), id: terminalId }),

  /** Which language server serves a file (answered with lsp:attached). */
  z.object({ type: z.literal('lsp:attach'), path: z.string().max(4096) }),
  /** A JSON-RPC message for the language server `key` (see LspAttachment). */
  z.object({
    type: z.literal('lsp:msg'),
    key: lspKey,
    message: z.string().max(LSP_MESSAGE_MAX),
  }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const ServerMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pong'), id: z.number().int(), serverTime: z.number() }),
  z.object({ type: z.literal('error'), message: z.string() }),
  z.object({
    type: z.literal('fs:changed'),
    path: z.string(),
    kind: z.enum(['add', 'change', 'unlink', 'addDir', 'unlinkDir']),
  }),
  /**
   * File watching stopped working (e.g. the inotify watch limit was reached): fs:changed events
   * will not arrive, so the client should poll what is on screen instead.
   */
  z.object({ type: z.literal('fs:watch-error'), code: z.string(), message: z.string() }),
  /** A tool (an AI client with the ui scope) asks the open IDE to show a file, at a line. */
  z.object({
    type: z.literal('ui:open'),
    path: z.string(),
    line: z.number().int().min(1).optional(),
  }),

  /** Full terminal list; sent on request and to every client whenever it changes. */
  z.object({ type: z.literal('term:sessions'), sessions: z.array(TerminalInfo) }),
  z.object({ type: z.literal('term:created'), id: terminalId, requestId: z.string().optional() }),
  /** Output. With `replay: true` it is the scrollback sent on attach: reset the screen first. */
  z.object({
    type: z.literal('term:data'),
    id: terminalId,
    data: z.string(),
    replay: z.boolean().optional(),
  }),
  z.object({ type: z.literal('term:exit'), id: terminalId, code: z.number().int().nullable() }),

  /** The answer to lsp:attach: the server for the file, or why there is none. */
  z.object({
    type: z.literal('lsp:attached'),
    path: z.string(),
    attachment: LspAttachment.nullable(),
    reason: z.enum(LSP_NONE_REASONS).nullable(),
  }),
  z.object({ type: z.literal('lsp:msg'), key: lspKey, message: z.string() }),
  /** Every language server's state; sent to every client whenever one changes. */
  z.object({ type: z.literal('lsp:status'), servers: z.array(LspServerInfo) }),
  /** The server `key` was turned off (settings): drop its features until attached again. */
  z.object({ type: z.literal('lsp:closed'), key: lspKey, reason: z.string() }),
  /** A function-flow recording started, ended or was removed: fetch it again. */
  z.object({
    type: z.literal('flow:status'),
    id: FlowRunId,
    state: z.enum([...FLOW_RUN_STATES, 'deleted']),
  }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: string };

function parseWith<T>(schema: z.ZodType<T>, raw: string): ParseResult<T> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid JSON' };
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    return { ok: false, error: result.error.issues[0]?.message ?? 'Invalid message' };
  }
  return { ok: true, message: result.data };
}

export const parseClientMessage = (raw: string) => parseWith(ClientMessage, raw);
export const parseServerMessage = (raw: string) => parseWith(ServerMessage, raw);
