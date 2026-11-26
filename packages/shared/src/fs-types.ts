import { z } from 'zod';

/** A directory entry returned by GET /api/fs/list. Paths are relative to WORKSPACE_ROOT, '/'-separated. */
export interface FsEntry {
  name: string;
  path: string;
  /** For symlinks this is the type of the target ('file' if the target is missing). */
  type: 'file' | 'dir';
  symlink: boolean;
  size: number;
  mtimeMs: number;
}

/** Result of GET /api/fs/read. `content` is null for binary or oversized files. */
export interface FileContent {
  path: string;
  content: string | null;
  etag: string;
  size: number;
  mtimeMs: number;
  binary: boolean;
  tooLarge: boolean;
}

export interface WriteResult {
  path: string;
  etag: string;
  size: number;
  mtimeMs: number;
}

/** Body of a 409 response from PUT /api/fs/write. `etag` is null if the file no longer exists. */
export interface ConflictResponse {
  error: string;
  etag: string | null;
}

export interface HealthResponse {
  ok: true;
  version: string;
  /**
   * The workspace host (files and terminals): 'in-process' when the server runs everything
   * itself, otherwise whether the separate host process answers.
   */
  workspace: 'in-process' | 'ok' | 'down';
}

/** What the workspace host reports about itself to the server (GET /host/info on its socket). */
export interface HostInfo {
  workspaceRoot: string;
  workspaceName: string;
}

export interface MeResponse {
  authenticated: true;
  version: string;
  workspaceRoot: string;
  workspaceName: string;
}

/** Largest file the editor will open as text. */
export const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024;

const relPath = z.string().max(4096);

export const LoginRequest = z.object({ password: z.string().min(1).max(1024) });
export type LoginRequest = z.infer<typeof LoginRequest>;

export const WriteRequest = z.object({
  path: relPath.min(1),
  content: z.string(),
  /** etag the client last read; null when creating a file that should not exist yet. */
  etag: z.string().nullable(),
  /** Overwrite regardless of etag (user chose "Overwrite" after a conflict). */
  force: z.boolean().optional(),
});
export type WriteRequest = z.infer<typeof WriteRequest>;

export const CreateRequest = z.object({ path: relPath.min(1), type: z.enum(['file', 'dir']) });
export type CreateRequest = z.infer<typeof CreateRequest>;

export const RenameRequest = z.object({ from: relPath.min(1), to: relPath.min(1) });
export type RenameRequest = z.infer<typeof RenameRequest>;

export const DeleteRequest = z.object({ path: relPath.min(1) });
export type DeleteRequest = z.infer<typeof DeleteRequest>;

export const PathQuery = z.object({ path: relPath.default('') });
