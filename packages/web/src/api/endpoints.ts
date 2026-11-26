import type {
  CreateRequest,
  FileContent,
  FileSearchResponse,
  FsEntry,
  GitStatusResponse,
  MeResponse,
  RenameRequest,
  TasksResponse,
  TextSearchResponse,
  WriteRequest,
  WriteResult,
} from '@mindxyz/shared';
import { apiGet, apiSend } from './client';

const q = (path: string) => `?path=${encodeURIComponent(path)}`;

export interface TextSearchOptions {
  q: string;
  regex: boolean;
  caseSensitive: boolean;
  word: boolean;
  glob: string;
}

export const api = {
  me: () => apiGet<MeResponse>('/api/auth/me'),
  login: (password: string) => apiSend<{ ok: true }>('POST', '/api/auth/login', { password }),
  logout: () => apiSend<{ ok: true }>('POST', '/api/auth/logout'),
  /** Sign out every other device; this one gets a fresh cookie. */
  logoutOthers: () => apiSend<{ ok: true }>('POST', '/api/auth/logout-others'),

  list: (dir: string) => apiGet<FsEntry[]>(`/api/fs/list${q(dir)}`),
  read: (path: string) => apiGet<FileContent>(`/api/fs/read${q(path)}`),
  write: (body: WriteRequest) => apiSend<WriteResult>('PUT', '/api/fs/write', body),
  create: (body: CreateRequest) =>
    apiSend<{ ok: true; path: string }>('POST', '/api/fs/create', body),
  rename: (body: RenameRequest) =>
    apiSend<{ ok: true; path: string }>('POST', '/api/fs/rename', body),
  remove: (path: string) => apiSend<{ ok: true }>('POST', '/api/fs/delete', { path }),

  upload: (dir: string, files: File[], overwrite = false) => {
    const form = new FormData();
    for (const f of files) form.append('file', f, f.name);
    const params = new URLSearchParams({ dir, overwrite: overwrite ? '1' : '0' });
    return apiSend<{ saved: string[]; skipped: string[] }>(
      'POST',
      `/api/fs/upload?${params}`,
      form,
    );
  },
  downloadUrl: (path: string) => `/api/fs/download${q(path)}`,
  rawUrl: (path: string) => `/api/fs/raw${q(path)}`,

  searchFiles: (query: string, signal?: AbortSignal) =>
    apiGet<FileSearchResponse>(`/api/search/files?q=${encodeURIComponent(query)}&limit=60`, signal),
  searchText: (o: TextSearchOptions, signal?: AbortSignal) => {
    const params = new URLSearchParams({
      q: o.q,
      regex: o.regex ? '1' : '0',
      case: o.caseSensitive ? '1' : '0',
      word: o.word ? '1' : '0',
      glob: o.glob,
    });
    return apiGet<TextSearchResponse>(`/api/search/text?${params}`, signal);
  },

  tasks: () => apiGet<TasksResponse>('/api/tasks'),
  gitStatus: () => apiGet<GitStatusResponse>('/api/git/status'),
};
