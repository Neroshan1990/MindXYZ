import { z } from 'zod';

/**
 * The built-in agent (Phase 10). The server runs the model and the tools; the browser sends
 * messages, approves or denies actions, and follows a session's events over SSE.
 */

// ---------------------------------------------------------------- modes, models, settings

/**
 * plan: looks only (read tools). manual: asks before every change, command or IDE action.
 * auto-edit: changes files on its own, asks before commands. auto: runs everything without
 * asking (deny and ask rules still apply); available only when allowAuto is on.
 */
export const AGENT_MODES = ['plan', 'manual', 'auto-edit', 'auto'] as const;
export const AgentMode = z.enum(AGENT_MODES);
export type AgentMode = z.infer<typeof AgentMode>;

export const AGENT_MODE_LABELS: Record<AgentMode, string> = {
  plan: 'Plan',
  manual: 'Manual',
  'auto-edit': 'Auto-edit',
  auto: 'Auto',
};

/**
 * Who runs a model: Anthropic (Claude), Google (Gemini), or any server that speaks OpenAI's
 * Chat Completions (OpenAI itself, Ollama, LM Studio, …).
 */
export const AGENT_PROVIDERS = ['anthropic', 'gemini', 'openai'] as const;
export type AgentProvider = (typeof AGENT_PROVIDERS)[number];

export const AGENT_PROVIDER_LABELS: Record<AgentProvider, string> = {
  anthropic: 'Anthropic',
  gemini: 'Google Gemini',
  openai: 'OpenAI-compatible',
};

/** Where each provider's key is kept (Settings → API keys). OpenAI's is optional for local servers. */
export const PROVIDER_KEY_NAMES: Record<AgentProvider, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
};

/** The Claude models, by their API ids. Their keys are the bare id. */
export const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5'] as const;
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

/** A provider's model name: what its API calls the model (Ollama names include `:` and `/`). */
const MODEL_ID = /^[A-Za-z0-9._:/@-]+$/;

/**
 * A model, as a string key: a Claude id (`claude-opus-5-5`), or `gemini:<id>` / `openai:<id>`.
 * Which keys exist depends on Settings → Agent; the server checks a key against that list.
 */
export const AgentModel = z
  .string()
  .max(200)
  .refine(
    (k) =>
      (CLAUDE_MODELS as readonly string[]).includes(k) ||
      (/^(gemini|openai):/.test(k) && MODEL_ID.test(k.slice(k.indexOf(':') + 1))),
    'Unknown model',
  );
export type AgentModel = string;

export function parseModelKey(key: string): { provider: AgentProvider; id: string } {
  const m = /^(gemini|openai):(.+)$/.exec(key);
  return m ? { provider: m[1] as AgentProvider, id: m[2]! } : { provider: 'anthropic', id: key };
}

export const modelKey = (provider: AgentProvider, id: string) =>
  provider === 'anthropic' ? id : `${provider}:${id}`;

/**
 * List prices in US dollars per million tokens: the cost estimates for the caps, and the hint in
 * the model picker. The provider's console has the real bill.
 */
export interface AgentModelRates {
  input: number;
  output: number;
  /** Claude: 5-minute cache writes, the kind this agent makes. Others: no premium (= input). */
  cacheWrite: number;
  cacheRead: number;
}

const CLAUDE_INFO: Record<ClaudeModel, { label: string; rates: AgentModelRates; context: number }> =
  {
    'claude-opus-5-5': {
      label: 'Claude Opus 5.5',
      rates: { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
      context: 1_000_000,
    },
    'claude-sonnet-5-5': {
      label: 'Claude Sonnet 5.5',
      rates: { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
      context: 1_000_000,
    },
  };

/** A Gemini or OpenAI-compatible model you set up in Settings → Agent, with its prices. */
export const ProviderModel = z.object({
  id: z.string().trim().min(1).max(160).regex(MODEL_ID, 'Letters, digits and . _ : / @ - only'),
  label: z.string().trim().max(60).optional(),
  /** US dollars per million tokens; 0 for a model on your own machine. */
  input: z.number().min(0).max(1000),
  cachedInput: z.number().min(0).max(1000),
  output: z.number().min(0).max(1000),
  /** Context window in tokens. */
  context: z.number().int().min(1000).max(10_000_000),
  /** OpenAI-compatible: send the effort as `reasoning_effort` (only models that take it). */
  effort: z.boolean().optional(),
});
export type ProviderModel = z.infer<typeof ProviderModel>;

export const AgentProviders = z.object({
  gemini: z.object({ models: z.array(ProviderModel).max(30) }),
  openai: z.object({
    /** The server's base URL, ending in /v1: OpenAI, or a local Ollama or LM Studio. */
    baseUrl: z
      .string()
      .trim()
      .max(500)
      .regex(/^https?:\/\/[^\s/]+(\/[^\s]*)?$/, 'An http:// or https:// URL'),
    models: z.array(ProviderModel).max(50),
  }),
});
export type AgentProviders = z.infer<typeof AgentProviders>;

/**
 * Gemini list prices as of 2026-11-30 (Google's pricing page). Gemini 3.8 Flash doubles on
 * 2027-01-01 to $1.50 / $7.50 / $0.15: edit them in Settings → Agent when that happens.
 */
export const DEFAULT_PROVIDERS: AgentProviders = {
  gemini: {
    models: [
      {
        id: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        input: 1.5,
        cachedInput: 0.075,
        output: 7.5,
        context: 1_048_576,
      },
      {
        id: 'gemini-3.8-flash',
        label: 'Gemini 3.8 Flash',
        input: 0.75,
        cachedInput: 0.075,
        output: 3.75,
        context: 1_048_576,
      },
    ],
  },
  openai: { baseUrl: 'https://api.openai.com/v1', models: [] },
};

/** OpenAI itself needs a key; a server on your own machine or network usually does not. */
export const openaiNeedsKey = (baseUrl: string) =>
  /^https:\/\/api\.openai\.com(\/|$)/.test(baseUrl);

/** One model the picker offers. */
export interface AgentModelInfo {
  key: AgentModel;
  provider: AgentProvider;
  /** The provider's name for it. */
  id: string;
  label: string;
  rates: AgentModelRates;
  context: number;
  /** Whether the effort setting does anything for it. */
  effort: boolean;
  /** Its provider's key is set (or not needed). */
  ready: boolean;
}

/** Every model the agent can use with these settings, and which have what they need. */
export function agentModels(
  providers: AgentProviders,
  hasKey: (provider: AgentProvider) => boolean,
): AgentModelInfo[] {
  const claude = CLAUDE_MODELS.map((id) => ({
    key: id,
    provider: 'anthropic' as const,
    id,
    ...CLAUDE_INFO[id],
    effort: true,
    ready: hasKey('anthropic'),
  }));
  const other = (provider: 'gemini' | 'openai', m: ProviderModel, ready: boolean) => ({
    key: modelKey(provider, m.id),
    provider,
    id: m.id,
    label: m.label || m.id,
    rates: { input: m.input, output: m.output, cacheWrite: m.input, cacheRead: m.cachedInput },
    context: m.context,
    effort: provider === 'gemini' || m.effort === true,
    ready,
  });
  const openaiReady = hasKey('openai') || !openaiNeedsKey(providers.openai.baseUrl);
  return [
    ...claude,
    ...providers.gemini.models.map((m) => other('gemini', m, hasKey('gemini'))),
    ...providers.openai.models.map((m) => other('openai', m, openaiReady)),
  ];
}

export const AGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const AgentEffort = z.enum(AGENT_EFFORTS);
export type AgentEffort = z.infer<typeof AgentEffort>;

export const AGENT_EFFORT_LABELS: Record<AgentEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/**
 * A rule: `tool(pattern)` or `tool` (any input); `*` as the tool means every tool. The pattern
 * is matched against the path (file tools) or the command (run_command). Rules are guardrails,
 * not a security boundary: a command can do the same thing in many ways.
 */
export const AgentRule = z.object({
  action: z.enum(['allow', 'ask', 'deny']),
  pattern: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .regex(
      /^(\*|[a-z_]+)(\(.*\))?$/s,
      'Write tool or tool(pattern), like run_command(git status*)',
    ),
});
export type AgentRule = z.infer<typeof AgentRule>;

/** Hard limits. A run is one message from you until the agent stops. */
export const AgentCaps = z.object({
  maxRequestsPerRun: z.number().int().min(1).max(500),
  maxTokensPerRun: z.number().int().min(1000).max(100_000_000),
  maxUsdPerRun: z.number().min(0.01).max(1000),
  maxUsdPerDay: z.number().min(0.01).max(10_000),
});
export type AgentCaps = z.infer<typeof AgentCaps>;

export const AgentCompaction = z.object({
  enabled: z.boolean(),
  triggerTokens: z.number().int().min(50_000).max(900_000),
});
export type AgentCompaction = z.infer<typeof AgentCompaction>;

export const AgentSettings = z.object({
  model: AgentModel,
  effort: AgentEffort,
  defaultMode: AgentMode,
  /** Auto mode runs commands without asking; off unless turned on here. */
  allowAuto: z.boolean(),
  caps: AgentCaps,
  rules: z.array(AgentRule).max(200),
  /**
   * Server-side compaction: once a request's input reaches `triggerTokens`, the API summarizes
   * the earlier conversation so it can go on. 50,000 is the API's minimum.
   */
  compaction: AgentCompaction.default({ enabled: true, triggerTokens: 150_000 }),
  /** Gemini and OpenAI-compatible models (Claude's are built in). */
  providers: AgentProviders.default(DEFAULT_PROVIDERS),
});
export type AgentSettings = z.infer<typeof AgentSettings>;

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  model: 'claude-opus-5-5',
  effort: 'medium',
  defaultMode: 'manual',
  allowAuto: false,
  caps: { maxRequestsPerRun: 40, maxTokensPerRun: 4_000_000, maxUsdPerRun: 2, maxUsdPerDay: 10 },
  rules: [],
  compaction: { enabled: true, triggerTokens: 150_000 },
  providers: DEFAULT_PROVIDERS,
};

/** The secret the agent reads its Claude key from (Settings → API keys). */
export const AGENT_KEY_NAME = PROVIDER_KEY_NAMES.anthropic;

export interface AgentStatus {
  /** At least one model can be used (its provider's key is set, or none is needed). */
  hasKey: boolean;
  /** The models the picker offers, built from the settings. */
  models: AgentModelInfo[];
  settings: AgentSettings;
  /** Estimated spend today (UTC), all sessions. */
  todayUsd: number;
  /** False when sessions are kept in memory only (no data directory). */
  persistent: boolean;
}

// ---------------------------------------------------------------- requests

export const CreateAgentSessionRequest = z.object({
  title: z.string().trim().max(100).optional(),
  mode: AgentMode.optional(),
});
export type CreateAgentSessionRequest = z.infer<typeof CreateAgentSessionRequest>;

export const RenameAgentSessionRequest = z.object({ title: z.string().trim().min(1).max(100) });

export const AgentMessageRequest = z.object({
  text: z.string().trim().min(1, 'Write a message').max(100_000),
});
export type AgentMessageRequest = z.infer<typeof AgentMessageRequest>;

export const AgentModeRequest = z.object({ mode: AgentMode });

/** The model and effort of one conversation, from its next message on. */
export const AgentModelRequest = z.object({ model: AgentModel, effort: AgentEffort });
export type AgentModelRequest = z.infer<typeof AgentModelRequest>;

export const AgentApprovalRequest = z.object({
  decision: z.enum(['allow', 'deny']),
  /** With allow: also add an allow rule for exactly this path or command. */
  always: z.boolean().optional(),
  /** With deny: told to the model. */
  reason: z.string().trim().max(500).optional(),
});
export type AgentApprovalRequest = z.infer<typeof AgentApprovalRequest>;

export const AgentRestoreRequest = z.object({
  /** Put the old content back even where the file changed after the agent's edit. */
  force: z.boolean().optional(),
});

// ---------------------------------------------------------------- sessions and events

export type AgentSessionState = 'idle' | 'running' | 'waiting';

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usd: number;
  requests: number;
}

export interface AgentSessionInfo {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  mode: AgentMode;
  /** What the next message uses: the conversation's own choice, else Settings → Agent. */
  model: AgentModel;
  effort: AgentEffort;
  state: AgentSessionState;
  usage: AgentUsage;
}

export interface AgentSessionsResponse {
  sessions: AgentSessionInfo[];
}

/** One part of a diff: lines starting with ' ' (unchanged), '-' (removed) or '+' (added). */
export interface AgentDiffHunk {
  /** 1-based line numbers of the hunk's first line in the old and the new file. */
  oldStart: number;
  newStart: number;
  lines: string[];
}

/** What a file change does, worked out before it runs, with a few lines of context. */
export interface AgentDiff {
  /** The file does not exist yet. */
  newFile: boolean;
  added: number;
  removed: number;
  /** Only the first part is shown (a long change). */
  truncated: boolean;
  hunks: AgentDiffHunk[];
}

/**
 * What a tool call is about, for the UI and approvals. Stored with the session (mode 600, server
 * only): edit previews include lines of the file.
 */
export interface AgentToolSummary {
  path?: string;
  to?: string;
  command?: string;
  cwd?: string;
  query?: string;
  /** write_file: the new size; edit_file: the replaced and new text, shortened. */
  bytes?: number;
  oldText?: string;
  newText?: string;
  /** write_file and edit_file: the change as a diff, when the file could be read. */
  diff?: AgentDiff;
}

export type RunEndReason = 'done' | 'stopped' | 'cap' | 'refusal' | 'error' | 'interrupted';

/** Events of a session, in order. Those with a seq are saved and replayed. */
export type AgentEvent =
  | { type: 'user'; text: string; at: string }
  | { type: 'mode'; mode: AgentMode; at: string }
  /** The conversation switched model or effort (from its next message). */
  | { type: 'model'; model: AgentModel; effort: AgentEffort; at: string }
  | { type: 'title'; title: string }
  | { type: 'run_start'; at: string }
  /** Streamed reply text and progress notes (not saved; the finished message is). */
  | { type: 'text_delta'; text: string }
  | { type: 'note_delta'; text: string }
  | { type: 'assistant'; text: string; notes: string[]; model: string; at: string }
  | {
      type: 'tool_call';
      id: string;
      name: string;
      summary: AgentToolSummary;
      /** auto: allowed by mode or rule; ask: waiting for you; deny: refused by mode or rule. */
      decision: 'auto' | 'ask' | 'deny';
      reason?: string;
      canUndo: boolean;
      /** Whether "Approve always" can make a rule for it (not for compound commands). */
      canAlways: boolean;
    }
  | { type: 'approval'; id: string; decision: 'allow' | 'deny'; always?: boolean }
  | {
      type: 'tool_result';
      id: string;
      ok: boolean;
      /** The result as the model got it, shortened for display. */
      text: string;
      snapshotId?: string;
    }
  | { type: 'restored'; snapshotId: string; conflicts: string[] }
  /** The API summarized the earlier conversation (server-side compaction). */
  | {
      type: 'compacted';
      /** The summary the model goes on from; null if the API could not make one. */
      summary: string | null;
      /**
       * The trigger it passed, in tokens. The API reports the summarizing step's own usage, not
       * the size of what it closed, and the request that crosses the trigger is the one that
       * gets summarized, so no earlier size is a fair "before".
       */
      atLeast: number | null;
      at: string;
    }
  | {
      type: 'usage';
      run: AgentUsage;
      session: AgentUsage;
      todayUsd: number;
      /** The latest request's prompt in tokens (input + cache reads + cache writes). */
      context?: number;
    }
  | { type: 'run_end'; reason: RunEndReason; message?: string; at: string }
  | { type: 'state'; state: AgentSessionState };

/** An event as sent over SSE and returned with a session. */
export interface AgentEventRecord {
  seq: number;
  event: AgentEvent;
}

export interface AgentSessionDetail {
  session: AgentSessionInfo;
  events: AgentEventRecord[];
  /** Tool calls waiting for a decision now. */
  pending: string[];
}

export interface AgentSnapshotInfo {
  id: string;
  sessionId: string;
  toolUseId: string;
  tool: string;
  paths: string[];
  createdAt: string;
  restoredAt: string | null;
}

/** Estimated agent spending per UTC day, oldest first. */
export interface AgentSpendingResponse {
  days: { day: string; usd: number }[];
  todayUsd: number;
  maxUsdPerDay: number;
}

/** What undoing one change would do to one path. */
export interface AgentRestoreStep {
  path: string;
  action: 'restore' | 'recreate' | 'delete' | 'move back' | 'remove folder' | 'recreate folder';
  /** From the file as it is now to the saved version (restore, recreate, delete). */
  diff?: AgentDiff;
  /** Changed after the agent's edit: Undo leaves it alone unless forced. */
  conflict: boolean;
}

export interface AgentRestorePreview {
  steps: AgentRestoreStep[];
}

export const AgentRewindRequest = z.object({
  /** Undo this change and every later one of the conversation. */
  snapshotId: z.string().regex(/^snap_[0-9a-f]{16}$/),
  force: z.boolean().optional(),
});
export type AgentRewindRequest = z.infer<typeof AgentRewindRequest>;

export interface AgentRewindResponse {
  /** Snapshots undone, newest first. */
  undone: string[];
  /** Where it stopped: a change with files edited since (pass force to overwrite). */
  stoppedAt: string | null;
  conflicts: string[];
}

export interface AgentRestoreResponse {
  restored: string[];
  /** Paths changed after the agent's edit, left as they are (pass force to overwrite). */
  conflicts: string[];
}
