import path from 'node:path';
import {
  AgentSettings,
  PROVIDER_KEY_NAMES,
  TOKEN_SCOPES,
  agentModels,
  type AgentEffort,
  type AgentModelInfo,
  type AgentProvider,
  type AgentApprovalRequest,
  type AgentMode,
  type AgentModelRequest,
  type AgentRestorePreview,
  type AgentRestoreResponse,
  type AgentRewindResponse,
  type AgentToolSummary,
  type AgentUsage,
  type RunEndReason,
} from '@mindxyz/shared';
import type { AuditLog } from '../audit';
import { HttpError } from '../http';
import type { ToolRegistry, ToolResult } from '../tools';
import { planEdit } from '../tools/fsTools';
import type { WorkspaceClient } from '../tools/workspaceClient';
import { lineDiff } from './diff';
import { alwaysRuleFor, decide, isCompoundCommand } from './policy';
import { listOpenAIModels } from './openai';
import { addUsage, contextTokens, emptyUsage, ratesFor, totalTokens } from './pricing';
import { modeMessage } from './prompt';
import {
  ProviderError,
  isToolUse,
  type ContentBlock,
  type Provider,
  type ToolUseBlock,
} from './provider';
import { MAX_SESSIONS, MAX_SESSION_BYTES, SessionStore, type AgentSession } from './sessions';
import { AgentSettingsStore, SpendLedger } from './settings';
import { CURRENT_TOOLSET, resolveToolsets, type ResolvedToolset } from './toolsets';
import { SnapshotStore, isEditTool, type Capture } from './snapshots';

/** Room for thinking plus a long reply (Opus 5.5 thinks within max_tokens). */
const MAX_TOKENS = 64_000;
const MAX_RUNNING = 2;
/** What the model gets back from one tool call; the UI gets less. */
const MAX_RESULT_CHARS = 100_000;
const MAX_UI_RESULT_CHARS = 4000;
/** Re-sends of one request after a dropped connection or unreadable tool input. */
const MAX_RETRIES = 2;
/** Turns in a row whose tool input was cut off at max_tokens before the run gives up. */
const MAX_CUT_TURNS = 2;

export interface AgentDeps {
  dataDir: string | null;
  registry: ToolRegistry;
  workspace: WorkspaceClient;
  audit: AuditLog;
  /** The API key from the key store, read for each run (so a new key works at once). */
  /** A provider's key from the key store, if set. */
  apiKey: (provider: AgentProvider) => string | undefined;
  /** Makes the client for a model; tests and the browser tests pass a fake. */
  provider: (
    model: AgentModelInfo,
    apiKey: string | undefined,
    settings: AgentSettings,
  ) => Provider;
  warn: (msg: string) => void;
}

interface Pending {
  resolve: (d: {
    decision: 'allow' | 'deny' | 'stopped';
    always?: boolean;
    reason?: string;
  }) => void;
}

interface Run {
  abort: AbortController;
  stopped: boolean;
  pending: Map<string, Pending>;
  /** run_command calls in flight, by their exec runId, to end them on Stop. */
  commands: Set<string>;
  done: Promise<void>;
}

const clip = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.floor(max * 0.6))}\n[… ${text.length - max} characters cut …]\n${text.slice(-Math.floor(max * 0.4))}`;

export function summarize(name: string, input: unknown): AgentToolSummary {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
  const out: AgentToolSummary = {};
  if (s('path') !== undefined) out.path = s('path');
  if (s('from') !== undefined) out.path = s('from');
  if (s('to') !== undefined) out.to = s('to');
  if (s('command') !== undefined) out.command = clip(s('command')!, 2000);
  if (s('cwd') !== undefined) out.cwd = s('cwd');
  if (s('query') !== undefined) out.query = s('query');
  if (s('name') !== undefined) out.query = s('name'); // find_symbol, read_symbol
  if (name === 'write_file' && s('content') !== undefined)
    out.bytes = Buffer.byteLength(s('content')!);
  if (name === 'edit_file') {
    if (s('old_string') !== undefined) out.oldText = clip(s('old_string')!, 1200);
    if (s('new_string') !== undefined) out.newText = clip(s('new_string')!, 1200);
  }
  return out;
}

/**
 * The change a write_file or edit_file call would make, from the file as the undo snapshot saw
 * it. Undefined when that isn't known: another tool, an unreadable file, or an edit that would
 * fail anyway (the tool then says why).
 */
export function previewDiff(name: string, input: unknown, capture: Capture | null) {
  if ((name !== 'write_file' && name !== 'edit_file') || !capture?.ok) return undefined;
  const entry = capture.entries[0];
  if (entry?.kind !== 'file') return undefined;
  const before = entry.blob === null ? null : (capture.blobs.get(entry.blob) ?? null);
  if (entry.blob !== null && before === null) return undefined;
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (name === 'write_file') {
    return typeof o.content === 'string' ? lineDiff(before, o.content) : undefined;
  }
  if (before === null || typeof o.old_string !== 'string' || typeof o.new_string !== 'string') {
    return undefined;
  }
  const plan = planEdit(before, entry.path, o.old_string, o.new_string, o.replace_all === true);
  return plan.ok ? lineDiff(before, plan.content) : undefined;
}

export class AgentService {
  readonly sessions: SessionStore;
  readonly settings: AgentSettingsStore;
  readonly ledger: SpendLedger;
  readonly snapshots: SnapshotStore;
  /** The system prompt and tools of each tool set version (toolsets.ts). */
  private readonly toolsets: Map<number, ResolvedToolset>;
  private readonly runs = new Map<string, Run>();

  constructor(private readonly deps: AgentDeps) {
    const dir = deps.dataDir ? path.join(deps.dataDir, 'agent') : null;
    this.sessions = new SessionStore(dir, deps.warn);
    this.settings = new AgentSettingsStore(dir, deps.warn);
    this.ledger = new SpendLedger(dir, deps.warn);
    this.snapshots = new SnapshotStore(dir, deps.workspace, deps.warn);
    this.toolsets = resolveToolsets(deps.registry);
  }

  /** The models the settings offer, and whether each has its provider's key. */
  models(settings = this.settings.get()): AgentModelInfo[] {
    return agentModels(settings.providers, (p) => Boolean(this.deps.apiKey(p)));
  }

  /** What an OpenAI-compatible server offers (Settings → Agent → Load models). */
  async listOpenAIModels(baseUrl?: string): Promise<string[]> {
    const url = baseUrl ?? this.settings.get().providers.openai.baseUrl;
    try {
      return await listOpenAIModels(url, this.deps.apiKey('openai'));
    } catch (err) {
      throw new HttpError(502, `Could not list models at ${url}: ${(err as Error).message}`);
    }
  }

  /** At least one model can be used. */
  hasKey() {
    return this.models().some((m) => m.ready);
  }

  private modelInfo(key: string, settings = this.settings.get()): AgentModelInfo | undefined {
    return this.models(settings).find((m) => m.key === key);
  }

  // ---------------------------------------------------------------- sessions

  createSession(title?: string, mode?: AgentMode) {
    if (this.sessions.size >= MAX_SESSIONS) {
      throw new HttpError(409, `At most ${MAX_SESSIONS} sessions; delete some first`);
    }
    const settings = this.settings.get();
    return this.sessions.create(
      this.allowedMode(mode ?? settings.defaultMode),
      title,
      settings,
      CURRENT_TOOLSET,
    );
  }

  /** A session as listed, with Settings filling in what it doesn't choose itself. */
  info(s: AgentSession) {
    return s.info(this.settings.get());
  }

  session(id: string): AgentSession {
    const s = this.sessions.get(id);
    if (!s) throw new HttpError(404, 'No agent session with that id');
    return s;
  }

  deleteSession(id: string) {
    if (this.runs.has(id)) throw new HttpError(409, 'Stop the agent first');
    if (!this.sessions.delete(id)) throw new HttpError(404, 'No agent session with that id');
    this.snapshots.forgetSession(id);
  }

  rename(id: string, title: string) {
    this.session(id).emit({ type: 'title', title });
  }

  pendingIds(id: string): string[] {
    return [...(this.runs.get(id)?.pending.keys() ?? [])];
  }

  private allowedMode(mode: AgentMode): AgentMode {
    return mode === 'auto' && !this.settings.get().allowAuto ? 'auto-edit' : mode;
  }

  setMode(id: string, mode: AgentMode) {
    if (mode === 'auto' && !this.settings.get().allowAuto) {
      throw new HttpError(403, 'Auto mode is off. Turn on "Allow Auto mode" in Settings → Agent.');
    }
    const s = this.session(id);
    if (s.mode !== mode) s.emit({ type: 'mode', mode, at: new Date().toISOString() });
  }

  /**
   * The model and effort for this conversation's next messages. Not during a run: a run keeps the
   * model it started with. Switching is allowed by the API at any point; the cost is a new prompt
   * cache, and a move down (Opus to Sonnet) leaves the earlier model's thinking out of those turns.
   */
  setModel(id: string, choice: AgentModelRequest) {
    const s = this.session(id);
    if (this.runs.has(id))
      throw new HttpError(409, 'Wait for the agent to finish, or stop it first');
    if (!this.modelInfo(choice.model)) {
      throw new HttpError(400, `${choice.model} is not one of the models in Settings → Agent`);
    }
    const now = s.modelChoice(this.settings.get());
    if (now.model === choice.model && now.effort === choice.effort && s.choice) return;
    s.emit({ type: 'model', ...choice, at: new Date().toISOString() });
  }

  updateSettings(next: AgentSettings) {
    const parsed = AgentSettings.parse(next);
    if (!this.modelInfo(parsed.model, parsed)) {
      throw new HttpError(
        400,
        `The default model ${parsed.model} is not in the list; pick another default first`,
      );
    }
    const ids = (list: { id: string }[]) => new Set(list.map((m) => m.id)).size === list.length;
    if (!ids(parsed.providers.gemini.models) || !ids(parsed.providers.openai.models)) {
      throw new HttpError(400, 'Each model can be listed once per provider');
    }
    this.settings.set(parsed);
  }

  // ---------------------------------------------------------------- approvals and stop

  decide(id: string, toolUseId: string, req: AgentApprovalRequest) {
    const p = this.runs.get(id)?.pending.get(toolUseId);
    if (!p) throw new HttpError(404, 'Nothing is waiting for that decision');
    p.resolve({ decision: req.decision, always: req.always, reason: req.reason });
  }

  async stop(id: string) {
    const run = this.runs.get(id);
    if (!run) return false;
    run.stopped = true;
    run.abort.abort();
    for (const p of run.pending.values()) p.resolve({ decision: 'stopped' });
    await Promise.all(
      [...run.commands].map((runId) =>
        this.deps.workspace.request('POST', '/api/exec/cancel', { runId }).catch(() => undefined),
      ),
    );
    await run.done;
    return true;
  }

  async stopAll() {
    await Promise.all([...this.runs.keys()].map((id) => this.stop(id)));
  }

  isRunning(id: string) {
    return this.runs.has(id);
  }

  // ---------------------------------------------------------------- restore

  async restore(snapshotId: string, force: boolean): Promise<AgentRestoreResponse> {
    const res = await this.snapshots.restore(snapshotId, force);
    if (!res) throw new HttpError(404, 'No snapshot with that id');
    const owner = this.snapshots.list().find((s) => s.id === snapshotId)?.sessionId;
    const s = owner ? this.sessions.get(owner) : undefined;
    s?.emit({ type: 'restored', snapshotId, conflicts: res.conflicts });
    return res;
  }

  async previewRestore(snapshotId: string): Promise<AgentRestorePreview> {
    const res = await this.snapshots.preview(snapshotId);
    if (!res) throw new HttpError(404, 'No snapshot with that id');
    return res;
  }

  /**
   * Undo a change and every later one of the conversation, newest first. Stops at the first
   * change whose files were edited since (unless forced), so files are never left half-way.
   */
  async rewind(
    sessionId: string,
    snapshotId: string,
    force: boolean,
  ): Promise<AgentRewindResponse> {
    const s = this.session(sessionId);
    if (this.runs.has(sessionId)) {
      throw new HttpError(409, 'Wait until the agent has finished, or stop it, then rewind');
    }
    const ids = this.snapshots.rewindList(sessionId, snapshotId);
    if (!ids) throw new HttpError(404, 'No change with that id in this conversation');
    const undone: string[] = [];
    for (const id of ids) {
      const res = await this.snapshots.restore(id, force);
      if (!res) continue;
      s.emit({ type: 'restored', snapshotId: id, conflicts: res.conflicts });
      if (res.conflicts.length) return { undone, stoppedAt: id, conflicts: res.conflicts };
      undone.push(id);
    }
    return { undone, stoppedAt: null, conflicts: [] };
  }

  /** Changes the user undid since the model last heard from them, for the next system note. */
  private undoneSinceLastMessage(s: AgentSession): string | null {
    const lastUser = s.events.findLastIndex((r) => r.event.type === 'user');
    const ids = new Set(
      s.events
        .slice(lastUser + 1)
        .flatMap((r) =>
          r.event.type === 'restored' && r.event.conflicts.length === 0 ? [r.event.snapshotId] : [],
        ),
    );
    if (ids.size === 0) return null;
    const snaps = this.snapshots.list(s.id).filter((x) => ids.has(x.id));
    const lines = snaps.map((x) => `- ${x.paths.join(', ')} (your ${x.tool} call)`);
    return lines.length
      ? `The user undid some of your file changes. These are back as they were before your change:\n${lines.join('\n')}\nRead a file again before you rely on its contents.`
      : null;
  }

  // ---------------------------------------------------------------- runs

  /** Start a run for a new message; resolves when it has started (not finished). */
  send(id: string, text: string): { done: Promise<void> } {
    const s = this.session(id);
    if (this.runs.has(id)) throw new HttpError(409, 'The agent is already working in this session');
    if (this.runs.size >= MAX_RUNNING) {
      throw new HttpError(429, `At most ${MAX_RUNNING} sessions can work at once`);
    }
    const settings = this.settings.get();
    // One model for the whole run (the picker is locked while it runs).
    const { model, effort } = s.modelChoice(settings);
    const info = this.modelInfo(model, settings);
    if (!info) {
      throw new HttpError(
        409,
        `${model} is no longer in Settings → Agent; pick another model for this conversation`,
      );
    }
    if (!info.ready) {
      throw new HttpError(
        412,
        `Add ${PROVIDER_KEY_NAMES[info.provider]} in Settings → API keys first (needed for ${info.label})`,
      );
    }
    const key = this.deps.apiKey(info.provider);
    const toolset = this.toolsets.get(s.toolset);
    if (!toolset) {
      throw new HttpError(
        409,
        'This conversation was started by a newer MindXYZ version; start a new conversation',
      );
    }
    if (s.bytes > MAX_SESSION_BYTES) {
      throw new HttpError(409, 'This session is full (20 MB); start a new one');
    }
    const caps = settings.caps;
    if (this.ledger.today() >= caps.maxUsdPerDay) {
      throw new HttpError(429, `Today's agent spending cap ($${caps.maxUsdPerDay}) is reached`);
    }
    const run: Run = {
      abort: new AbortController(),
      stopped: false,
      pending: new Map(),
      commands: new Set(),
      done: Promise.resolve(),
    };
    this.runs.set(id, run);
    const provider = this.deps.provider(info, key, settings);
    run.done = this.loop(s, run, text, info, effort, provider, toolset)
      .catch((err: unknown) => {
        this.deps.warn(`Agent run failed: ${String(err)}`);
        this.end(s, 'error', `Internal error: ${(err as Error).message}`);
      })
      .finally(() => {
        this.runs.delete(id);
        s.emit({ type: 'state', state: 'idle' });
      });
    return { done: run.done };
  }

  private end(s: AgentSession, reason: RunEndReason, message?: string) {
    s.emit({
      type: 'run_end',
      reason,
      ...(message ? { message } : {}),
      at: new Date().toISOString(),
    });
  }

  /**
   * Tell the model the mode when it is new to it, and `note` (changes the user undid) if any,
   * in one system message. Always right after a user message or a tool result.
   */
  private tellMode(s: AgentSession, note: string | null = null) {
    const mode = this.allowedMode(s.mode);
    const parts = [
      ...(s.toldMode === mode ? [] : [modeMessage(mode, s.toldMode === null)]),
      ...(note ? [note] : []),
    ];
    if (parts.length === 0) return;
    s.addMessage(
      { role: 'system', content: parts.join('\n\n') },
      s.toldMode === mode ? undefined : mode,
    );
  }

  private async loop(
    s: AgentSession,
    run: Run,
    text: string,
    info: AgentModelInfo,
    effort: AgentEffort,
    provider: Provider,
    toolset: ResolvedToolset,
  ) {
    const at = () => new Date().toISOString();
    s.emit({ type: 'state', state: 'running' });
    s.answerDangling('Not run: the previous run ended before this call ran.');
    // Read before the user event below moves the marker.
    let undoneNote = this.undoneSinceLastMessage(s);
    s.emit({ type: 'run_start', at: at() });
    if (s.title === 'New session')
      s.emit({ type: 'title', title: text.replace(/\s+/g, ' ').slice(0, 60) });
    s.emit({ type: 'user', text, at: at() });
    s.addMessage({ role: 'user', content: [{ type: 'text', text }] });

    let usage: AgentUsage = emptyUsage();
    let cutTurns = 0;
    for (;;) {
      const settings = this.settings.get();
      const { caps } = settings;
      if (run.stopped) return this.end(s, 'stopped');
      if (usage.requests >= caps.maxRequestsPerRun) {
        return this.end(
          s,
          'cap',
          `Stopped at the limit of ${caps.maxRequestsPerRun} model requests per run.`,
        );
      }
      if (totalTokens(usage) >= caps.maxTokensPerRun) {
        return this.end(
          s,
          'cap',
          `Stopped at the limit of ${caps.maxTokensPerRun.toLocaleString('en')} tokens per run.`,
        );
      }
      if (usage.usd >= caps.maxUsdPerRun) {
        return this.end(
          s,
          'cap',
          `Stopped at the spending limit of $${caps.maxUsdPerRun} per run.`,
        );
      }
      if (this.ledger.today() >= caps.maxUsdPerDay) {
        return this.end(s, 'cap', `Stopped at today's spending limit of $${caps.maxUsdPerDay}.`);
      }

      this.tellMode(s, undoneNote);
      undoneNote = null;
      // Server-side compaction is Claude's; other providers send the whole conversation.
      const compactAt =
        info.provider === 'anthropic' && settings.compaction.enabled
          ? settings.compaction.triggerTokens
          : null;
      let result;
      for (let attempt = 0; ; attempt++) {
        try {
          result = await provider.turn(
            {
              model: info.id,
              effort,
              // A local model's window can be small: leave room for the conversation.
              maxTokens: Math.min(MAX_TOKENS, Math.floor(info.context / 4)),
              system: toolset.system,
              tools: toolset.tools,
              messages: s.messages,
              compactAt,
            },
            {
              onText: (t) => s.emit({ type: 'text_delta', text: t }),
              onNote: (t) => s.emit({ type: 'note_delta', text: t }),
              signal: run.abort.signal,
            },
          );
          break;
        } catch (err) {
          const e = err instanceof ProviderError ? err : new ProviderError(String(err), 'fatal');
          if (e.kind === 'aborted' || run.stopped) return this.end(s, 'stopped');
          if (e.kind === 'retry' && attempt < MAX_RETRIES) continue;
          return this.end(s, 'error', e.message);
        }
      }

      s.addMessage({ role: 'assistant', content: result.content });
      // Server-side compaction: the API summarized what came before; say so in the transcript.
      const compaction = result.content.find((b) => b.type === 'compaction');
      if (compaction) {
        s.emit({
          type: 'compacted',
          summary: typeof compaction.content === 'string' ? compaction.content : null,
          atLeast: compactAt,
          at: at(),
        });
      }
      const rates = ratesFor(result.model, info, this.models(settings));
      usage = addUsage(usage, rates, result.usage);
      const before = s.usage.usd;
      const sessionUsage = addUsage(s.usage, rates, result.usage);
      this.ledger.add(sessionUsage.usd - before);
      s.emit({
        type: 'assistant',
        text: result.content
          .filter((b) => b.type === 'text')
          .map((b) => String(b.text))
          .join('\n\n'),
        notes: result.content
          .filter(
            (b) => b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim(),
          )
          .map((b) => String(b.thinking)),
        model: result.model,
        at: at(),
      });
      s.emit({
        type: 'usage',
        run: usage,
        session: sessionUsage,
        todayUsd: this.ledger.today(),
        context: contextTokens(result.usage),
      });

      if (result.stopReason === 'refusal') {
        const why = result.refusal?.category ? ` (${result.refusal.category})` : '';
        return this.end(s, 'refusal', `Claude declined this request${why}.`);
      }
      const calls = result.content.filter(isToolUse);
      if (result.stopReason === 'model_context_window_exceeded' && calls.length === 0) {
        return this.end(
          s,
          'error',
          info.provider !== 'anthropic'
            ? `The conversation no longer fits ${info.label}'s context window. Start a new conversation.`
            : settings.compaction.enabled
              ? "The conversation no longer fits the model's context window. Start a new conversation, or lower “Summarize at” in Settings → Agent."
              : "The conversation no longer fits the model's context window. Turn on summarizing long conversations in Settings → Agent, or start a new conversation.",
        );
      }
      if (calls.length === 0) {
        return this.end(
          s,
          'done',
          result.stopReason === 'max_tokens'
            ? 'The reply was cut off at the output limit.'
            : undefined,
        );
      }
      if (result.stopReason === 'max_tokens') {
        // A tool input cut off mid-way can still look valid: never run it.
        if (++cutTurns > MAX_CUT_TURNS) {
          this.answerAll(s, calls, 'Not run.');
          return this.end(
            s,
            'error',
            'The model kept running out of output space in the middle of a tool call.',
          );
        }
        this.answerAll(
          s,
          calls,
          'Not run: your output was cut off at the token limit in the middle of this call. Make smaller changes, one at a time.',
        );
        continue;
      }
      cutTurns = 0;

      const results: ContentBlock[] = [];
      for (const call of calls) {
        if (run.stopped) {
          results.push(toolResult(call.id, 'Not run: the user stopped the agent.', true));
          continue;
        }
        results.push(await this.handleCall(s, run, call));
      }
      s.addMessage({ role: 'user', content: results });
      if (run.stopped) return this.end(s, 'stopped');
    }
  }

  private answerAll(s: AgentSession, calls: ToolUseBlock[], text: string) {
    s.addMessage({ role: 'user', content: calls.map((c) => toolResult(c.id, text, true)) });
  }

  private async handleCall(s: AgentSession, run: Run, call: ToolUseBlock): Promise<ContentBlock> {
    const tool = this.deps.registry.get(call.name);
    const summary = summarize(call.name, call.input);
    if (!tool) {
      s.emit({
        type: 'tool_call',
        id: call.id,
        name: call.name,
        summary,
        decision: 'deny',
        reason: 'Unknown tool',
        canUndo: false,
        canAlways: false,
      });
      s.emit({ type: 'tool_result', id: call.id, ok: false, text: `Unknown tool ${call.name}` });
      return toolResult(call.id, `Unknown tool ${call.name}.`, true);
    }
    const settings = this.settings.get();
    const mode = this.allowedMode(s.mode);
    let decision = decide(mode, settings.rules, tool, call.input);

    // Undo is possible for file changes the snapshot can hold; anything else asks first.
    let capture: Capture | null = null;
    if (decision.action !== 'deny' && isEditTool(call.name)) {
      capture = await this.snapshots
        .capture(call.name, call.input)
        .catch((err: unknown): Capture => ({ ok: false, why: String(err) }));
      if (!capture.ok && decision.action === 'allow') decision = { action: 'ask' };
    }
    const canUndo = capture?.ok === true;
    const diff = previewDiff(call.name, call.input, capture);
    if (diff) {
      // The diff shows the same text, in place: no need to keep it twice.
      summary.diff = diff;
      delete summary.oldText;
      delete summary.newText;
    }
    const always = alwaysRuleFor(call.name, call.input);
    const canAlways =
      always !== null &&
      always.length <= 500 &&
      !(call.name === 'run_command' && isCompoundCommand(summary.command ?? ''));

    if (decision.action === 'deny') {
      s.emit({
        type: 'tool_call',
        id: call.id,
        name: call.name,
        summary,
        decision: 'deny',
        reason: decision.reason,
        canUndo: false,
        canAlways: false,
      });
      s.emit({ type: 'tool_result', id: call.id, ok: false, text: decision.reason });
      return toolResult(call.id, `Not run. ${decision.reason}`, true);
    }

    if (decision.action === 'ask') {
      const reason =
        capture && !capture.ok
          ? `This change cannot be undone (${capture.why}).`
          : decision.rule
            ? `The rule "ask ${decision.rule}" applies.`
            : undefined;
      s.emit({
        type: 'tool_call',
        id: call.id,
        name: call.name,
        summary,
        decision: 'ask',
        ...(reason ? { reason } : {}),
        canUndo,
        canAlways,
      });
      s.emit({ type: 'state', state: 'waiting' });
      const answer = await new Promise<{
        decision: 'allow' | 'deny' | 'stopped';
        always?: boolean;
        reason?: string;
      }>((resolve) => run.pending.set(call.id, { resolve }));
      run.pending.delete(call.id);
      s.emit({ type: 'state', state: 'running' });
      if (answer.decision === 'stopped') {
        s.emit({ type: 'approval', id: call.id, decision: 'deny' });
        s.emit({ type: 'tool_result', id: call.id, ok: false, text: 'Stopped' });
        return toolResult(call.id, 'Not run: the user stopped the agent.', true);
      }
      s.emit({
        type: 'approval',
        id: call.id,
        decision: answer.decision,
        ...(answer.always ? { always: true } : {}),
      });
      if (answer.decision === 'deny') {
        const why = answer.reason ? ` They said: ${answer.reason}` : '';
        s.emit({
          type: 'tool_result',
          id: call.id,
          ok: false,
          text: `Declined${answer.reason ? `: ${answer.reason}` : ''}`,
        });
        return toolResult(call.id, `Not run: the user declined this action.${why}`, true);
      }
      if (answer.always) this.addAllowRule(call);
      // Time may have passed: save the files as they are now.
      if (capture?.ok) {
        capture = await this.snapshots
          .capture(call.name, call.input)
          .catch((err: unknown): Capture => ({ ok: false, why: String(err) }));
      }
    } else {
      s.emit({
        type: 'tool_call',
        id: call.id,
        name: call.name,
        summary,
        decision: 'auto',
        canUndo,
        canAlways,
      });
    }

    const runId = `agent-${call.id}`.slice(0, 100).replace(/[^A-Za-z0-9_-]/g, '_');
    if (call.name === 'run_command') run.commands.add(runId);
    let res: ToolResult;
    try {
      res = await this.deps.registry.call(call.name, call.input, {
        workspace: this.deps.workspace,
        scopes: TOKEN_SCOPES,
        actor: { kind: 'agent', id: s.id, name: s.title },
        ip: 'agent',
        audit: this.deps.audit,
        runId,
      });
    } finally {
      run.commands.delete(runId);
    }
    let snapshotId: string | undefined;
    if (!res.isError && capture?.ok) {
      snapshotId = await this.snapshots
        .commit(capture, { sessionId: s.id, toolUseId: call.id, tool: call.name })
        .catch((err: unknown) => {
          this.deps.warn(`Could not save an undo snapshot: ${String(err)}`);
          return undefined;
        });
    }
    s.emit({
      type: 'tool_result',
      id: call.id,
      ok: !res.isError,
      text: clip(res.text, MAX_UI_RESULT_CHARS),
      ...(snapshotId ? { snapshotId } : {}),
    });
    return toolResult(call.id, clip(res.text, MAX_RESULT_CHARS), res.isError === true);
  }

  private addAllowRule(call: ToolUseBlock) {
    const pattern = alwaysRuleFor(call.name, call.input);
    if (!pattern || pattern.length > 500) return;
    const current = this.settings.get();
    if (current.rules.some((r) => r.action === 'allow' && r.pattern === pattern)) return;
    try {
      this.settings.set({ ...current, rules: [...current.rules, { action: 'allow', pattern }] });
    } catch (err) {
      this.deps.warn(`Could not save the rule: ${(err as Error).message}`);
    }
  }
}

const toolResult = (id: string, text: string, isError: boolean): ContentBlock => ({
  type: 'tool_result',
  tool_use_id: id,
  content: text || '(no output)',
  ...(isError ? { is_error: true } : {}),
});
