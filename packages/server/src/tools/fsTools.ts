import { z } from 'zod';
import type { FileContent, FsEntry, WriteResult } from '@mindxyz/shared';
import { ToolError, defineTool, query, workspaceCall, type ToolContext } from './registry';

const relPath = z
  .string()
  .max(4096)
  .describe('Path relative to the workspace root, with / separators ("" is the root)');

const DEFAULT_LINES = 2000;
/** Longer lines are cut in read_file output, so one minified file cannot flood the context. */
const MAX_LINE_CHARS = 2000;

const read = (ctx: ToolContext, path: string) =>
  workspaceCall<FileContent>(ctx, 'GET', `/api/fs/read?${query({ path })}`, undefined, {
    404: `${path} does not exist.`,
    400: `${path} is a folder; use list_files.`,
  });

const write = (ctx: ToolContext, path: string, content: string, etag: string | null) =>
  workspaceCall<WriteResult>(
    ctx,
    'PUT',
    '/api/fs/write',
    { path, content, etag },
    {
      409:
        etag === null
          ? `${path} already exists. Read it with read_file and pass its etag to replace it.`
          : `${path} changed since you read it (someone saved it, or a command changed it). Read it again with read_file and redo the change.`,
    },
  );

export const listFiles = defineTool({
  name: 'list_files',
  title: 'List a folder',
  description:
    'List the files and folders in a workspace folder (not recursive). Folders end with "/". ' +
    'Use find_files to find files by name anywhere.',
  tag: 'read',
  input: z.object({ path: relPath.default('') }),
  annotations: { readOnlyHint: true },
  audit: ({ path }) => ({ path }),
  run: async (ctx, { path }) => {
    const entries = await workspaceCall<FsEntry[]>(
      ctx,
      'GET',
      `/api/fs/list?${query({ path })}`,
      undefined,
      { 404: `${path || 'The workspace root'} does not exist.` },
    );
    const lines = entries.map((e) =>
      e.type === 'dir' ? `${e.name}/` : `${e.name}  (${e.size} bytes)`,
    );
    return {
      text: lines.length ? lines.join('\n') : '(empty folder)',
      structured: {
        path,
        entries: entries.map((e) => ({ name: e.name, type: e.type, size: e.size })),
      },
    };
  },
});

export const readFile = defineTool({
  name: 'read_file',
  title: 'Read a file',
  description:
    'Read a text file, with line numbers. Long files come in pages: pass offset (first line, ' +
    "from 1) and limit. The answer ends with the file's etag, which write_file needs to " +
    'replace the file.',
  tag: 'read',
  input: z.object({
    path: relPath.min(1),
    offset: z.number().int().min(1).optional().describe('First line to return, from 1'),
    limit: z.number().int().min(1).max(10_000).optional().describe('How many lines (default 2000)'),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ path }) => ({ path }),
  run: async (ctx, { path, offset = 1, limit = DEFAULT_LINES }) => {
    const file = await read(ctx, path);
    if (file.content === null) {
      throw new ToolError(
        file.binary
          ? `${path} is a binary file (${file.size} bytes) and cannot be read as text.`
          : `${path} is larger than 5 MB (${file.size} bytes) and cannot be read here.`,
      );
    }
    const all = file.content.split(/\r?\n/);
    if (all.length > 1 && all.at(-1) === '') all.pop(); // a final newline is not a line
    const from = Math.min(offset, Math.max(all.length, 1));
    const slice = all.slice(from - 1, from - 1 + limit);
    const width = String(from + slice.length - 1).length;
    const body = slice
      .map((l, i) => {
        const text = l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}… [line cut]` : l;
        return `${String(from + i).padStart(width)}\t${text}`;
      })
      .join('\n');
    const to = from + slice.length - 1;
    const more =
      to < all.length ? ` Lines ${from}–${to} of ${all.length}; use offset to read on.` : '';
    return {
      text: `${body || '(empty file)'}\n\n[etag ${file.etag}]${more}`,
      structured: { path: file.path, etag: file.etag, totalLines: all.length, from, to },
    };
  },
});

export const writeFile = defineTool({
  name: 'write_file',
  title: 'Write a file',
  description:
    'Create a file, or replace a whole file. Replacing needs the etag from read_file, so you ' +
    'never overwrite changes you have not seen; without an etag the file must not exist yet. ' +
    'Prefer edit_file for changes to part of a file. Missing folders are not created.',
  tag: 'edit',
  input: z.object({
    path: relPath.min(1),
    content: z.string().max(5 * 1024 * 1024),
    etag: z.string().max(100).optional().describe('From read_file; required to replace a file'),
  }),
  annotations: { destructiveHint: true },
  audit: ({ path, content, etag }) => ({
    path,
    bytes: Buffer.byteLength(content),
    ...(etag ? {} : { create: true }),
  }),
  run: async (ctx, { path, content, etag }) => {
    const res = await write(ctx, path, content, etag ?? null);
    return {
      text: `${etag ? 'Replaced' : 'Created'} ${res.path} (${res.size} bytes). New etag ${res.etag}.`,
      structured: { path: res.path, etag: res.etag, size: res.size },
    };
  },
});

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

export const editFile = defineTool({
  name: 'edit_file',
  title: 'Edit part of a file',
  description:
    'Replace old_string with new_string in a file. old_string must match the file exactly, ' +
    'including indentation, and appear exactly once (include surrounding lines to make it ' +
    'unique), unless replace_all is true. Fails, changing nothing, if the file changed while ' +
    'editing.',
  tag: 'edit',
  input: z.object({
    path: relPath.min(1),
    old_string: z.string().min(1),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  annotations: { destructiveHint: true },
  audit: ({ path, replace_all }) => ({ path, ...(replace_all ? { replace_all } : {}) }),
  run: async (ctx, { path, old_string, new_string, replace_all }) => {
    if (old_string === new_string) throw new ToolError('old_string and new_string are the same.');
    const file = await read(ctx, path);
    if (file.content === null) throw new ToolError(`${path} is not a text file.`);
    let oldS = old_string;
    let newS = new_string;
    let n = count(file.content, oldS);
    // Files with Windows line endings: match text written with \n.
    if (n === 0 && file.content.includes('\r\n') && oldS.includes('\n')) {
      oldS = oldS.replace(/\r?\n/g, '\r\n');
      newS = newS.replace(/\r?\n/g, '\r\n');
      n = count(file.content, oldS);
    }
    if (n === 0) {
      throw new ToolError(
        `old_string was not found in ${path}. Read the file again and copy the text exactly.`,
      );
    }
    if (n > 1 && !replace_all) {
      throw new ToolError(
        `old_string appears ${n} times in ${path}. Include more surrounding text to make it ` +
          'unique, or set replace_all.',
      );
    }
    const content = replace_all
      ? file.content.split(oldS).join(newS)
      : file.content.replace(oldS, () => newS);
    const res = await write(ctx, path, content, file.etag);
    return {
      text: `Edited ${res.path}: ${n} replacement${n === 1 ? '' : 's'}. New etag ${res.etag}.`,
      structured: { path: res.path, etag: res.etag, replacements: n },
    };
  },
});

export const createFolder = defineTool({
  name: 'create_folder',
  title: 'Create a folder',
  description: 'Create a folder. Its parent folder must exist.',
  tag: 'edit',
  input: z.object({ path: relPath.min(1) }),
  annotations: { idempotentHint: false },
  audit: ({ path }) => ({ path }),
  run: async (ctx, { path }) => {
    await workspaceCall(
      ctx,
      'POST',
      '/api/fs/create',
      { path, type: 'dir' },
      {
        409: `${path} already exists.`,
      },
    );
    return { text: `Created folder ${path}.` };
  },
});

export const move = defineTool({
  name: 'move',
  title: 'Move or rename',
  description: 'Move or rename a file or folder. The destination must not exist.',
  tag: 'edit',
  input: z.object({ from: relPath.min(1), to: relPath.min(1) }),
  annotations: { destructiveHint: true },
  audit: ({ from, to }) => ({ from, to }),
  run: async (ctx, { from, to }) => {
    await workspaceCall(ctx, 'POST', '/api/fs/rename', { from, to });
    return { text: `Moved ${from} to ${to}.` };
  },
});

export const deletePath = defineTool({
  name: 'delete',
  title: 'Delete a file or folder',
  description: 'Delete a file, or a folder with everything in it. There is no undo.',
  tag: 'edit',
  input: z.object({ path: relPath.min(1) }),
  annotations: { destructiveHint: true },
  audit: ({ path }) => ({ path }),
  run: async (ctx, { path }) => {
    await workspaceCall(ctx, 'POST', '/api/fs/delete', { path });
    return { text: `Deleted ${path}.` };
  },
});

export const fsTools = [listFiles, readFile, writeFile, editFile, createFolder, move, deletePath];
