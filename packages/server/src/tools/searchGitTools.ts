import { z } from 'zod';
import type {
  FileSearchResponse,
  GitDiffResponse,
  GitStatusResponse,
  TextSearchResponse,
} from '@mindxyz/shared';
import { GIT_LABELS_PLAIN } from './labels';
import { defineTool, query, workspaceCall } from './registry';

/** search_text stops listing after this many matching lines. */
const MAX_TEXT_MATCHES = 300;

export const findFiles = defineTool({
  name: 'find_files',
  title: 'Find files by name',
  description:
    'Fuzzy-find files by name or path anywhere in the workspace (like Ctrl+P). Honours ' +
    '.gitignore. An empty query lists files.',
  tag: 'read',
  input: z.object({
    query: z.string().max(256),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ query: q }) => ({ query: q }),
  run: async (ctx, { query: q, limit = 50 }) => {
    const res = await workspaceCall<FileSearchResponse>(
      ctx,
      'GET',
      `/api/search/files?${query({ q, limit })}`,
    );
    const paths = res.results.map((r) => r.path);
    return {
      text: paths.length
        ? `${paths.join('\n')}\n\n(${paths.length} shown, ${res.total} files searched)`
        : `No file matches "${q}" (${res.total} files searched).`,
      structured: { paths, total: res.total },
    };
  },
});

export const searchText = defineTool({
  name: 'search_text',
  title: 'Search file contents',
  description:
    'Search the contents of workspace files with ripgrep. Plain text by default; set regex for ' +
    'a regular expression. Lowercase queries ignore case unless caseSensitive is set. glob ' +
    'limits the files, comma-separated, ! to exclude: "src/**,!*.test.ts". Honours .gitignore.',
  tag: 'read',
  input: z.object({
    query: z.string().min(1).max(1000),
    regex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    wholeWord: z.boolean().optional(),
    glob: z.string().max(1000).optional(),
  }),
  annotations: { readOnlyHint: true },
  audit: ({ query: q, glob }) => ({ query: q, ...(glob ? { glob } : {}) }),
  run: async (ctx, i) => {
    const res = await workspaceCall<TextSearchResponse>(
      ctx,
      'GET',
      `/api/search/text?${query({
        q: i.query,
        regex: i.regex ? 1 : 0,
        case: i.caseSensitive ? 1 : 0,
        word: i.wholeWord ? 1 : 0,
        glob: i.glob ?? '',
      })}`,
    );
    const lines: string[] = [];
    for (const f of res.files) {
      for (const m of f.matches) {
        if (lines.length >= MAX_TEXT_MATCHES) break;
        lines.push(`${f.path}:${m.line}: ${m.text.trim().slice(0, 300)}`);
      }
    }
    const cut = res.truncated || lines.length < res.matchCount;
    return {
      text: lines.length
        ? `${lines.join('\n')}\n\n(${res.matchCount} matches in ${res.files.length} files${cut ? '; list cut short, narrow the search' : ''})`
        : 'No matches.',
      structured: { matchCount: res.matchCount, files: res.files.length, truncated: cut },
    };
  },
});

export const gitStatusTool = defineTool({
  name: 'git_status',
  title: 'Git status',
  description:
    "Uncommitted changes in the workspace's git repositories (or each top-level repository in " +
    'a folder of projects): branch, and each changed file.',
  tag: 'read',
  input: z.object({}),
  annotations: { readOnlyHint: true },
  audit: () => ({}),
  run: async (ctx) => {
    const res = await workspaceCall<GitStatusResponse>(ctx, 'GET', '/api/git/status');
    if (!res.repo) return { text: 'The workspace is not a git repository.' };
    const repos = res.repos
      .map((r) => `${r.path || '(workspace)'}: branch ${r.branch ?? '(detached)'}`)
      .join('\n');
    const files = Object.entries(res.files).map(
      ([p, code]) => `${code} ${p}  (${GIT_LABELS_PLAIN[code]})`,
    );
    return {
      text: `${repos}\n\n${files.length ? files.join('\n') : 'No uncommitted changes.'}`,
      structured: { repos: res.repos, files: res.files },
    };
  },
});

export const gitDiffTool = defineTool({
  name: 'git_diff',
  title: 'Git diff',
  description:
    'Uncommitted changes as a unified diff against the last commit, for a file or folder ' +
    '(default: the whole workspace). New untracked files are not included; git_status lists ' +
    'them.',
  tag: 'read',
  input: z.object({ path: z.string().max(4096).default('') }),
  annotations: { readOnlyHint: true },
  audit: ({ path }) => ({ path }),
  run: async (ctx, { path }) => {
    const res = await workspaceCall<GitDiffResponse>(
      ctx,
      'GET',
      `/api/git/diff?${query({ path })}`,
    );
    if (!res.repo) return { text: `${path || 'The workspace'} is not in a git repository.` };
    if (!res.diff) return { text: 'No uncommitted changes to tracked files.' };
    return {
      text: res.truncated ? `${res.diff}\n[diff cut at 256 KB; ask for a single file]` : res.diff,
      structured: { truncated: res.truncated },
    };
  },
});

export const searchGitTools = [findFiles, searchText, gitStatusTool, gitDiffTool];
