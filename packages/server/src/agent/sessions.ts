import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_AGENT_SETTINGS,
  type AgentEffort,
  type AgentEvent,
  type AgentEventRecord,
  type AgentMode,
  type AgentModel,
  type AgentSessionInfo,
  type AgentSessionState,
  type AgentUsage,
} from '@mindxyz/shared';
import { emptyUsage } from './pricing';
import type { ContentBlock, ProviderMessage } from './provider';
import { isToolUse } from './provider';

/**
 * Agent sessions, one append-only JSONL file each (DATA_DIR/agent/sessions/<id>.jsonl, mode 600).
 * Lines are never rewritten:
 * - meta: the session's id, creation time, mode, model and effort, and tool set (older files: none)
 * - msg: one message exactly as sent to the model (assistant content verbatim, thinking included),
 *   so history replays byte for byte
 * - ev: one event for the UI (with its seq)
 * Messages and events are kept apart: what the model saw is never reconstructed from the UI.
 */

export const MAX_SESSIONS = 200;
export const MAX_SESSION_BYTES = 20 * 1024 * 1024;

/** A conversation's own model and effort. */
export interface ModelChoice {
  model: AgentModel;
  effort: AgentEffort;
}

type Line =
  | {
      k: 'meta';
      id: string;
      createdAt: string;
      mode: AgentMode;
      model?: AgentModel;
      effort?: AgentEffort;
      /** The tool set and system prompt version (toolsets.ts); older files: 1. */
      toolset?: number;
    }
  | { k: 'msg'; msg: ProviderMessage; mode?: AgentMode }
  | { k: 'ev'; seq: number; event: AgentEvent };

/** Events sent live but not saved (they are summed up by later saved events). */
const LIVE_ONLY = new Set<AgentEvent['type']>(['text_delta', 'note_delta', 'state']);

export type SessionListener = (rec: AgentEventRecord | { seq: null; event: AgentEvent }) => void;

export class AgentSession {
  title = 'New session';
  updatedAt: string;
  mode: AgentMode;
  /** The conversation's own model and effort; null = follow Settings (sessions from before). */
  choice: ModelChoice | null = null;
  /**
   * Which tools and system prompt this conversation is sent (toolsets.ts). Fixed for its life: the
   * prompt cache and earlier thinking need them unchanged. Files from before toolsets: 1.
   */
  toolset = 1;
  usage: AgentUsage = emptyUsage();
  state: AgentSessionState = 'idle';
  readonly messages: ProviderMessage[] = [];
  readonly events: AgentEventRecord[] = [];
  /** The mode the model was last told about (null before the first request). */
  toldMode: AgentMode | null = null;
  bytes = 0;
  readonly listeners = new Set<SessionListener>();

  constructor(
    readonly id: string,
    readonly createdAt: string,
    mode: AgentMode,
    private readonly file: string | null,
  ) {
    this.updatedAt = createdAt;
    this.mode = mode;
  }

  /** Set when the file ends in a line cut off by a crash: start the next one on a new line. */
  private needsNewline = false;

  private write(line: Line) {
    const text = (this.needsNewline ? '\n' : '') + JSON.stringify(line) + '\n';
    this.needsNewline = false;
    this.bytes += Buffer.byteLength(text);
    if (this.file) appendFileSync(this.file, text, { mode: 0o600 });
  }

  /** Called once for a new session. */
  writeMeta() {
    this.write({
      k: 'meta',
      id: this.id,
      createdAt: this.createdAt,
      mode: this.mode,
      ...(this.choice ?? {}),
      toolset: this.toolset,
    });
  }

  /** The model and effort the next request uses. */
  modelChoice(defaults: ModelChoice): ModelChoice {
    return this.choice ?? { model: defaults.model, effort: defaults.effort };
  }

  addMessage(msg: ProviderMessage, mode?: AgentMode) {
    this.messages.push(msg);
    if (mode) this.toldMode = mode;
    this.write({ k: 'msg', msg, ...(mode ? { mode } : {}) });
  }

  emit(event: AgentEvent) {
    if (LIVE_ONLY.has(event.type)) {
      if (event.type === 'state') this.state = event.state;
      for (const l of this.listeners) l({ seq: null, event });
      return;
    }
    const rec: AgentEventRecord = { seq: this.events.length + 1, event };
    this.apply(event);
    this.events.push(rec);
    this.write({ k: 'ev', seq: rec.seq, event });
    for (const l of this.listeners) l(rec);
  }

  /** Fields that follow from events (also while loading). */
  private apply(event: AgentEvent) {
    if ('at' in event) this.updatedAt = event.at;
    if (event.type === 'title') this.title = event.title;
    if (event.type === 'mode') this.mode = event.mode;
    if (event.type === 'model') this.choice = { model: event.model, effort: event.effort };
    if (event.type === 'usage') this.usage = event.session;
  }

  /** `defaults`: Settings → Agent, for sessions without their own model. */
  info(defaults: ModelChoice = DEFAULT_AGENT_SETTINGS): AgentSessionInfo {
    return {
      id: this.id,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      mode: this.mode,
      ...this.modelChoice(defaults),
      state: this.state,
      usage: this.usage,
    };
  }

  /** Rebuild from a file's lines (no writes). */
  static load(file: string): AgentSession | null {
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    let s: AgentSession | null = null;
    for (const raw of lines) {
      if (!raw) continue;
      let line: Line;
      try {
        line = JSON.parse(raw) as Line;
      } catch {
        continue; // a line cut off by a crash: everything before it is intact
      }
      if (line.k === 'meta') {
        s = new AgentSession(line.id, line.createdAt, line.mode, file);
        if (line.model && line.effort) s.choice = { model: line.model, effort: line.effort };
        if (typeof line.toolset === 'number') s.toolset = line.toolset;
      } else if (!s) {
        return null;
      } else if (line.k === 'msg') {
        s.messages.push(line.msg);
        if (line.mode) s.toldMode = line.mode;
      } else if (line.k === 'ev') {
        s.apply(line.event);
        s.events.push({ seq: line.seq, event: line.event });
      }
      if (s) s.bytes += Buffer.byteLength(raw) + 1;
    }
    if (s && text && !text.endsWith('\n')) s.needsNewline = true;
    return s;
  }

  /**
   * Tool calls in the last assistant message that never got a result: the next request would be
   * rejected, so answer them (appended, like everything else).
   */
  answerDangling(text: string) {
    const last = this.messages.at(-1);
    const dangling =
      last?.role === 'assistant' && Array.isArray(last.content)
        ? (last.content as ContentBlock[]).filter(isToolUse)
        : [];
    if (!dangling.length) return;
    this.addMessage({
      role: 'user',
      content: dangling.map((t) => ({
        type: 'tool_result',
        tool_use_id: t.id,
        is_error: true,
        content: text,
      })),
    });
  }

  /** After a restart in the middle of a run: answer unanswered tool calls and close the run. */
  repairInterrupted() {
    const lastRun = [...this.events]
      .reverse()
      .find((r) => r.event.type === 'run_start' || r.event.type === 'run_end');
    this.answerDangling('Not run: MindXYZ restarted before this call ran.');
    if (lastRun?.event.type === 'run_start') {
      this.emit({
        type: 'run_end',
        reason: 'interrupted',
        message: 'MindXYZ restarted during this run.',
        at: new Date().toISOString(),
      });
    }
  }
}

/** All sessions; files are read when the server starts. */
export class SessionStore {
  private readonly dir: string | null;
  private readonly sessions = new Map<string, AgentSession>();

  constructor(
    agentDir: string | null,
    private readonly warn: (msg: string) => void,
  ) {
    this.dir = agentDir ? path.join(agentDir, 'sessions') : null;
    if (!this.dir) return;
    let names: string[] = [];
    try {
      names = readdirSync(this.dir).filter((n) => /^as_[0-9a-f]{16}\.jsonl$/.test(n));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        this.warn(`Could not list agent sessions: ${String(err)}`);
    }
    for (const name of names) {
      const file = path.join(this.dir, name);
      try {
        if (statSync(file).size > MAX_SESSION_BYTES * 2) throw new Error('too large');
        const s = AgentSession.load(file);
        if (!s) throw new Error('no meta line');
        s.repairInterrupted();
        this.sessions.set(s.id, s);
      } catch (err) {
        this.warn(`Skipped agent session ${name}: ${(err as Error).message}`);
      }
    }
  }

  get persistent() {
    return this.dir !== null;
  }

  list(): AgentSession[] {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string) {
    return this.sessions.get(id);
  }

  get size() {
    return this.sessions.size;
  }

  create(mode: AgentMode, title?: string, choice?: ModelChoice, toolset = 1): AgentSession {
    let id: string;
    do id = `as_${randomBytes(8).toString('hex')}`;
    while (this.sessions.has(id));
    let file: string | null = null;
    if (this.dir) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      file = path.join(this.dir, `${id}.jsonl`);
    }
    const s = new AgentSession(id, new Date().toISOString(), mode, file);
    if (choice) s.choice = { model: choice.model, effort: choice.effort };
    s.toolset = toolset;
    s.writeMeta();
    if (title) s.emit({ type: 'title', title });
    this.sessions.set(id, s);
    return s;
  }

  delete(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    if (this.dir) rmSync(path.join(this.dir, `${id}.jsonl`), { force: true });
    return true;
  }
}
