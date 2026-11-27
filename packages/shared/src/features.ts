import { z } from 'zod';

// ---------------------------------------------------------------- search

export const FileSearchQuery = z.object({
  q: z.string().max(256).default(''),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export interface FileMatch {
  path: string;
  /** Character indices in `path` that matched the query, for highlighting. */
  positions: number[];
  score: number;
}

export interface FileSearchResponse {
  results: FileMatch[];
  /** Number of files that were searched (after .gitignore). */
  total: number;
}

export const TextSearchQuery = z.object({
  q: z.string().min(1).max(1000),
  regex: z.enum(['0', '1']).default('0'),
  case: z.enum(['0', '1']).default('0'),
  word: z.enum(['0', '1']).default('0'),
  /** Comma-separated globs to include, e.g. "src/**,*.ts". Prefix with ! to exclude. */
  glob: z.string().max(1000).default(''),
});

export interface TextMatch {
  /** 1-based line number. */
  line: number;
  text: string;
  /** [start, end) character ranges within `text`. */
  ranges: [number, number][];
}

export interface TextSearchFile {
  path: string;
  matches: TextMatch[];
}

export interface TextSearchResponse {
  files: TextSearchFile[];
  matchCount: number;
  /** True when limits cut the results short. */
  truncated: boolean;
  elapsedMs: number;
}

// ---------------------------------------------------------------- tasks

export type TaskSource =
  'npm' | 'make' | 'gradle' | 'maven' | 'cargo' | 'go' | 'python' | 'compose' | 'cmake';

export interface Task {
  id: string;
  label: string;
  /** Shell command typed into a new terminal. */
  command: string;
  /** Folder to run in, relative to the workspace root. */
  cwd: string;
  source: TaskSource;
  /** Extra detail shown in the picker, e.g. the npm script body. */
  detail?: string;
}

export interface TasksResponse {
  tasks: Task[];
}

// ---------------------------------------------------------------- git

/** M modified, A added, D deleted, R renamed, U untracked, C conflict. */
export type GitStatusCode = 'M' | 'A' | 'D' | 'R' | 'U' | 'C';

export interface GitRepoInfo {
  /** Workspace-relative folder of the repository ('' when the workspace root is in it). */
  path: string;
  branch: string | null;
}

export interface GitStatusResponse {
  /** True when the workspace is inside a repository or has repositories as top-level folders. */
  repo: boolean;
  /** Branch of the workspace's own repository; null for a folder of several repositories. */
  branch: string | null;
  /** Every repository covered, including top-level folders that are repositories themselves. */
  repos: GitRepoInfo[];
  /** Workspace-relative path -> status, for files inside the workspace. */
  files: Record<string, GitStatusCode>;
}

/** GET /api/git/file: a file as it is in the last commit, for the diff view. */
export interface GitFileResponse {
  path: string;
  /** False when the file is not inside a git repository. */
  repo: boolean;
  /** False when the file is not in the last commit (new or untracked). */
  tracked: boolean;
  /** Text in the last commit; null when not tracked, binary or too large. */
  content: string | null;
  binary: boolean;
  tooLarge: boolean;
}

/** GET /api/git/diff: uncommitted changes as a unified diff, with workspace-relative paths. */
export interface GitDiffResponse {
  /** False when nothing under the path is in a git repository. */
  repo: boolean;
  diff: string;
  truncated: boolean;
}

/** POST /api/ui/open: show a file in every open IDE tab. */
export const UiOpenRequest = z.object({
  path: z.string().min(1).max(4096),
  line: z.number().int().min(1).optional(),
});
export type UiOpenRequest = z.infer<typeof UiOpenRequest>;

// ---------------------------------------------------------------- exec

/**
 * POST /api/exec: run one command to completion and get its exit code and output. Meant for
 * tools and agents. The command runs in a terminal everyone can see and stop, as the terminal user.
 */
export const ExecRequest = z.object({
  command: z
    .string()
    .min(1)
    .max(16 * 1024),
  /** Folder relative to the workspace root; defaults to the root. */
  cwd: z.string().max(4096).optional(),
  /** The command is stopped after this long. */
  timeoutSec: z.number().int().min(1).max(3600).default(120),
  /** Output kept for the result; beyond it the middle is cut out. */
  maxOutputKb: z.number().int().min(1).max(4096).default(256),
  /** A name the caller picks so it can stop the command early (POST /api/exec/cancel). */
  runId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,100}$/)
    .optional(),
});
export type ExecRequest = z.input<typeof ExecRequest>;

export const ExecCancelRequest = z.object({ runId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) });
export type ExecCancelRequest = z.infer<typeof ExecCancelRequest>;

export interface ExecResult {
  /** The terminal the command ran in (still listed, with its full output, until closed). */
  terminalId: string;
  /** null when the command was stopped (timeout or killed from a terminal tab). */
  exitCode: number | null;
  timedOut: boolean;
  /** Stopped by someone closing its terminal. */
  killed: boolean;
  /** stdout and stderr together, as a terminal shows them, without color codes. */
  output: string;
  truncated: boolean;
  durationMs: number;
}
