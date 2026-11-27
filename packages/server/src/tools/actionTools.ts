import { z } from 'zod';
import type { ExecResult } from '@mindxyz/shared';
import { defineTool, workspaceCall } from './registry';

/** Longest a tool may let a command run; the HTTP API itself allows an hour. */
const MAX_TOOL_TIMEOUT_SEC = 600;

export const runCommand = defineTool({
  name: 'run_command',
  title: 'Run a command',
  description:
    'Run a shell command (bash -c) in a workspace folder and wait for it to finish. Returns ' +
    'the exit code and the output (stdout and stderr together, start and end kept when long). ' +
    "It runs as the IDE's terminal user, in a terminal tab the user sees and can stop. " +
    'Not for commands that wait for input or run forever (servers, watchers): they are ' +
    'stopped at the timeout.',
  tag: 'execute',
  input: z.object({
    command: z
      .string()
      .min(1)
      .max(16 * 1024),
    cwd: z.string().max(4096).optional().describe('Folder relative to the workspace root'),
    timeoutSec: z.number().int().min(1).max(MAX_TOOL_TIMEOUT_SEC).optional(),
  }),
  annotations: { destructiveHint: true, openWorldHint: true },
  audit: ({ command, cwd }) => ({ command, cwd: cwd ?? '' }),
  run: async (ctx, { command, cwd, timeoutSec = 120 }) => {
    const r = await workspaceCall<ExecResult>(ctx, 'POST', '/api/exec', {
      command,
      cwd,
      timeoutSec,
      ...(ctx.runId ? { runId: ctx.runId } : {}),
    });
    const status = r.timedOut
      ? `[stopped after ${timeoutSec} s: timed out]`
      : r.killed
        ? '[stopped by the user]'
        : `[exit code ${r.exitCode}]`;
    return {
      text: `${r.output}${r.output.endsWith('\n') || !r.output ? '' : '\n'}${status}`,
      structured: {
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        killed: r.killed,
        truncated: r.truncated,
        durationMs: r.durationMs,
      },
    };
  },
});

export const openInEditor = defineTool({
  name: 'open_in_editor',
  title: 'Show a file in the IDE',
  description:
    "Open a file in the user's MindXYZ browser tabs, at a line if given, to point them at " +
    'something.',
  tag: 'ui',
  input: z.object({
    path: z.string().min(1).max(4096),
    line: z.number().int().min(1).optional(),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ path, line }) => ({ path, ...(line ? { line } : {}) }),
  run: async (ctx, { path, line }) => {
    const r = await workspaceCall<{ clients: number }>(ctx, 'POST', '/api/ui/open', {
      path,
      line,
    });
    return {
      text:
        r.clients > 0
          ? `Opened ${path}${line ? ` at line ${line}` : ''} in ${r.clients} IDE tab${r.clients === 1 ? '' : 's'}.`
          : 'No MindXYZ tab is open right now, so nothing was shown.',
    };
  },
});

export const actionTools = [runCommand, openInEditor];
