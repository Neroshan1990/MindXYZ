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

export interface GitStatusResponse {
  repo: boolean;
  branch: string | null;
  /** Workspace-relative path -> status, for files inside the workspace. */
  files: Record<string, GitStatusCode>;
}
