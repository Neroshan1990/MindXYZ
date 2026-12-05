import type {
  AgentApprovalRequest,
  AgentMode,
  AgentModelRequest,
  AgentRestorePreview,
  AgentRestoreResponse,
  AgentRewindRequest,
  AgentRewindResponse,
  AgentSessionDetail,
  AgentSessionInfo,
  AgentSessionsResponse,
  AgentSettings,
  AgentSnapshotInfo,
  AgentSpendingResponse,
  AgentStatus,
  AuditResponse,
  CodeIntelSettingsResponse,
  CodeIntelValues,
  CodeMachineResponse,
  CodeOutlineResponse,
  CodeTrustResponse,
  FlowData,
  FlowProjectResponse,
  FlowRun,
  FlowRunsResponse,
  FlowStaticResponse,
  CreateRequest,
  CreateTokenRequest,
  CreateTokenResponse,
  TokensResponse,
  FileContent,
  FileSearchResponse,
  FsEntry,
  GitFileResponse,
  GitStatusResponse,
  MeResponse,
  RenameRequest,
  SecretsResponse,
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
  /** A file as it is in the last commit (for the diff view). */
  gitFile: (path: string) => apiGet<GitFileResponse>(`/api/git/file${q(path)}`),

  secrets: () => apiGet<SecretsResponse>('/api/secrets'),
  setSecret: (name: string, value: string) =>
    apiSend<{ ok: true }>('PUT', `/api/secrets/${encodeURIComponent(name)}`, { value }),
  deleteSecret: (name: string) =>
    apiSend<{ ok: true }>('DELETE', `/api/secrets/${encodeURIComponent(name)}`),
  audit: (limit = 50) => apiGet<AuditResponse>(`/api/audit?limit=${limit}`),

  tokens: () => apiGet<TokensResponse>('/api/tokens'),
  createToken: (body: CreateTokenRequest) =>
    apiSend<CreateTokenResponse>('POST', '/api/tokens', body),
  revokeToken: (id: string) =>
    apiSend<{ ok: true }>('DELETE', `/api/tokens/${encodeURIComponent(id)}`),

  codeSettings: () => apiGet<CodeIntelSettingsResponse>('/api/code/settings'),
  saveCodeSettings: (values: CodeIntelValues) =>
    apiSend<CodeIntelSettingsResponse>('PUT', '/api/code/settings', values),
  codeMachine: () => apiGet<CodeMachineResponse>('/api/code/machine'),
  setCodeTrust: (project: string, trusted: boolean) =>
    apiSend<CodeTrustResponse>('PUT', '/api/code/trust', { project, trusted }),
  codeOutline: (path: string) => apiGet<CodeOutlineResponse>(`/api/code/outline${q(path)}`),

  flowRuns: () => apiGet<FlowRunsResponse>('/api/flow/runs'),
  flowRun: (id: string) => apiGet<FlowData>(`/api/flow/runs/${id}`),
  flowStart: (command: string, cwd: string) =>
    apiSend<FlowRun>('POST', '/api/flow/runs', { command, cwd }),
  flowStop: (id: string) => apiSend<FlowRun>('POST', `/api/flow/runs/${id}/stop`, {}),
  flowDelete: (id: string) => apiSend<{ ok: true }>('DELETE', `/api/flow/runs/${id}`),
  flowProject: (cwd: string) =>
    apiGet<FlowProjectResponse>(`/api/flow/project?${new URLSearchParams({ cwd })}`),
  flowStatic: (path: string, name: string) =>
    apiGet<FlowStaticResponse>(`/api/flow/static?${new URLSearchParams({ path, name })}`),

  agentStatus: () => apiGet<AgentStatus>('/api/agent/status'),
  agentSpending: () => apiGet<AgentSpendingResponse>('/api/agent/spending'),
  agentOpenAIModels: (baseUrl: string) =>
    apiGet<{ models: string[] }>(
      `/api/agent/providers/openai/models?${new URLSearchParams({ baseUrl })}`,
    ),
  agentSettings: (settings: AgentSettings) =>
    apiSend<{ settings: AgentSettings }>('PUT', '/api/agent/settings', settings),
  agentSessions: () => apiGet<AgentSessionsResponse>('/api/agent/sessions'),
  agentCreate: (mode?: AgentMode) =>
    apiSend<{ session: AgentSessionInfo }>('POST', '/api/agent/sessions', mode ? { mode } : {}),
  agentSession: (id: string) => apiGet<AgentSessionDetail>(`/api/agent/sessions/${id}`),
  agentRename: (id: string, title: string) =>
    apiSend<{ session: AgentSessionInfo }>('PATCH', `/api/agent/sessions/${id}`, { title }),
  agentDelete: (id: string) => apiSend<{ ok: true }>('DELETE', `/api/agent/sessions/${id}`),
  agentSend: (id: string, text: string) =>
    apiSend<{ ok: true }>('POST', `/api/agent/sessions/${id}/messages`, { text }),
  agentMode: (id: string, mode: AgentMode) =>
    apiSend<{ session: AgentSessionInfo }>('POST', `/api/agent/sessions/${id}/mode`, { mode }),
  agentModel: (id: string, choice: AgentModelRequest) =>
    apiSend<{ session: AgentSessionInfo }>('POST', `/api/agent/sessions/${id}/model`, choice),
  agentStop: (id: string) =>
    apiSend<{ stopped: boolean }>('POST', `/api/agent/sessions/${id}/stop`, {}),
  agentDecide: (id: string, callId: string, body: AgentApprovalRequest) =>
    apiSend<{ ok: true }>(
      'POST',
      `/api/agent/sessions/${id}/approvals/${encodeURIComponent(callId)}`,
      body,
    ),
  agentRestore: (snapshotId: string, force = false) =>
    apiSend<AgentRestoreResponse>('POST', `/api/agent/snapshots/${snapshotId}/restore`, { force }),
  agentSnapshots: (sessionId: string) =>
    apiGet<{ snapshots: AgentSnapshotInfo[] }>(
      `/api/agent/snapshots?${new URLSearchParams({ session: sessionId })}`,
    ),
  agentRestorePreview: (snapshotId: string) =>
    apiGet<AgentRestorePreview>(`/api/agent/snapshots/${snapshotId}/preview`),
  agentRewind: (sessionId: string, body: AgentRewindRequest) =>
    apiSend<AgentRewindResponse>('POST', `/api/agent/sessions/${sessionId}/rewind`, body),
  agentEventsUrl: (id: string) => `/api/agent/sessions/${id}/events`,
};
