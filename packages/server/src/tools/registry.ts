import type { z } from 'zod';
import type { AuditActor, TokenScope } from '@mindxyz/shared';
import { clipDetail, type AuditLog } from '../audit';
import type { WorkspaceClient } from './workspaceClient';

/**
 * The tool registry: one list of tools for every AI client. MCP (/mcp) exposes it to outside
 * clients; the built-in agent (src/agent) calls ToolRegistry.call directly. Either way each call is
 * checked against the caller's scopes, validated, and written to the audit log.
 */

export interface ToolContext {
  workspace: WorkspaceClient;
  /** What this caller may do; a tool runs only if its tag is included. */
  scopes: readonly TokenScope[];
  actor: AuditActor;
  ip: string;
  audit: AuditLog;
  /**
   * Set by the agent for one tool call: a command started with it can be stopped early
   * (POST /api/exec/cancel), which the agent's Stop does.
   */
  runId?: string;
}

export interface ToolResult {
  /** What the model reads. */
  text: string;
  /** The same as data, for clients that use structured content. */
  structured?: Record<string, unknown>;
  isError?: boolean;
}

/** A failure to report to the model as a tool error (with an HTTP-like status for the log). */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  /** read, edit, execute or ui: the scope a caller needs. */
  tag: TokenScope;
  input: S;
  annotations?: ToolAnnotations;
  /** What goes into the audit log: paths, commands, sizes. Never file contents. */
  audit: (input: z.infer<S>) => Record<string, unknown>;
  run: (ctx: ToolContext, input: z.infer<S>) => Promise<ToolResult>;
}

/** Keeps each tool's input type tied to its schema. */
export const defineTool = <S extends z.ZodObject>(def: ToolDef<S>): ToolDef => def as ToolDef;

export class ToolRegistry {
  private readonly byName = new Map<string, ToolDef>();

  constructor(tools: ToolDef[]) {
    for (const t of tools) {
      if (this.byName.has(t.name)) throw new Error(`Duplicate tool ${t.name}`);
      this.byName.set(t.name, t);
    }
  }

  /** The tools a caller with these scopes may use. */
  allowed(scopes: readonly TokenScope[]): ToolDef[] {
    return [...this.byName.values()].filter((t) => scopes.includes(t.tag));
  }

  get(name: string): ToolDef | undefined {
    return this.byName.get(name);
  }

  async call(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const started = Date.now();
    const tool = this.byName.get(name);
    let status = 200;
    let detail: Record<string, unknown> = {};
    let result: ToolResult;
    try {
      if (!tool) throw new ToolError(`Unknown tool ${name}`, 404);
      if (!ctx.scopes.includes(tool.tag)) {
        throw new ToolError(
          `${name} needs the "${tool.tag}" scope, which this caller does not have.`,
          403,
        );
      }
      const parsed = tool.input.safeParse(args ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
        throw new ToolError(`Invalid arguments: ${where}${issue?.message ?? 'bad input'}`);
      }
      detail = tool.audit(parsed.data);
      result = await tool.run(ctx, parsed.data);
      if (result.isError) status = 400;
    } catch (err) {
      if (err instanceof ToolError) {
        status = err.status;
        result = { text: err.message, isError: true };
      } else {
        status = 500;
        result = { text: `The tool failed: ${(err as Error).message}`, isError: true };
      }
    }
    await ctx.audit.record({
      ts: new Date().toISOString(),
      ip: ctx.ip,
      method: 'TOOL',
      path: `tool/${name}`,
      status,
      ms: Date.now() - started,
      actor: ctx.actor,
      ...(Object.keys(detail).length ? { detail: clipDetail(detail) } : {}),
    });
    return result;
  }
}

// ---------------------------------------------------------------- helpers for tools

/** Call a workspace route; a 4xx/5xx answer becomes a ToolError with the route's message. */
export async function workspaceCall<T>(
  ctx: ToolContext,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
  messages: Partial<Record<number, string>> = {},
): Promise<T> {
  const res = await ctx.workspace.request(method, path, body);
  if (res.status >= 400) {
    const routeMsg =
      res.body && typeof res.body === 'object' && 'error' in res.body
        ? String((res.body as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new ToolError(messages[res.status] ?? routeMsg, res.status);
  }
  return res.body as T;
}

export const query = (params: Record<string, string | number | boolean | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  return q.toString();
};
