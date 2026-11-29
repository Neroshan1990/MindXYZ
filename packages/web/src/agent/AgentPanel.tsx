import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import {
  AGENT_EFFORTS,
  AGENT_EFFORT_LABELS,
  AGENT_MODELS,
  AGENT_MODEL_LABELS,
  AGENT_MODEL_RATES,
  AGENT_MODES,
  AGENT_MODE_LABELS,
  type AgentDiff,
  type AgentEffort,
  type AgentEvent,
  type AgentMode,
  type AgentModel,
  type AgentToolSummary,
  type AgentUsage,
} from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { openFile } from '../editor/session';
import { openSettings } from '../settings/SettingsDialog';
import { errorMessage, notify } from '../store';
import { openMenu } from '../ui/ContextMenu';
import { confirmDialog, promptDialog } from '../ui/dialogs';
import { CostPanel, tokens, totalTokens, usd } from './CostMeter';
import { CopyButton, Markdown } from './Markdown';
import {
  decide,
  deleteSession,
  initAgent,
  loadStatus,
  newSession,
  openSession,
  renameSession,
  sendMessage,
  setMode,
  setModelChoice,
  stopAgent,
  useAgent,
  useCurrentSession,
} from './store';

const TOOL_LABELS: Record<string, string> = {
  list_files: 'List',
  read_file: 'Read',
  find_files: 'Find files',
  search_text: 'Search',
  git_status: 'Git status',
  git_diff: 'Git diff',
  write_file: 'Write',
  edit_file: 'Edit',
  create_folder: 'New folder',
  move: 'Move',
  delete: 'Delete',
  run_command: 'Run',
  open_in_editor: 'Show',
};

const EMPTY_USAGE: AgentUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  usd: 0,
  requests: 0,
};

/** What the user typed, as typed: line breaks kept, no Markdown. */
function UserText({ text }: { text: string }) {
  return <p className="agent-text">{text.trim()}</p>;
}

function PathLink({ path }: { path: string }) {
  return (
    <button className="link agent-path" title={`Open ${path}`} onClick={() => void openFile(path)}>
      {path || '(workspace root)'}
    </button>
  );
}

function Summary({ name, s }: { name: string; s: AgentToolSummary }) {
  return (
    <span className="agent-summary">
      {s.command !== undefined && <code className="agent-command">{s.command}</code>}
      {s.path !== undefined && name !== 'run_command' && <PathLink path={s.path} />}
      {s.to !== undefined && (
        <>
          {' → '}
          <PathLink path={s.to} />
        </>
      )}
      {s.query !== undefined && <code>{s.query}</code>}
      {s.cwd ? <span className="muted-text small"> in {s.cwd}</span> : null}
      {s.bytes !== undefined && <span className="muted-text small"> ({s.bytes} bytes)</span>}
    </span>
  );
}

/** A file change as a unified diff: one line-number column (new numbers; old ones for removed lines). */
function DiffView({ diff }: { diff: AgentDiff }) {
  const rows: ReactNode[] = [];
  diff.hunks.forEach((h, i) => {
    if (i > 0 || h.oldStart > 1 || h.newStart > 1) {
      rows.push(
        <div key={`gap-${i}`} className="agent-diff-line gap" aria-hidden="true">
          <span className="ln" />
          <span className="sign" />
          <span className="code">⋯</span>
        </div>,
      );
    }
    let o = h.oldStart;
    let n = h.newStart;
    h.lines.forEach((line, j) => {
      const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'same';
      const no = kind === 'del' ? o : n;
      if (kind !== 'add') o++;
      if (kind !== 'del') n++;
      rows.push(
        <div key={`${i}-${j}`} className={`agent-diff-line ${kind}`}>
          <span className="ln">{no}</span>
          <span className="sign">{kind === 'add' ? '+' : kind === 'del' ? '−' : ''}</span>
          <span className="code">{line.slice(1)}</span>
        </div>,
      );
    });
  });
  const empty = diff.added === 0 && diff.removed === 0;
  return (
    <div className="agent-diff">
      <div className="agent-diff-head small">
        {diff.newFile && <span className="chip">New file</span>}
        <span
          className="agent-diff-stat"
          aria-label={`${diff.added} added, ${diff.removed} removed`}
        >
          <span className="add">+{diff.added}</span> <span className="del">−{diff.removed}</span>
        </span>
        {diff.truncated && (
          <span className="muted-text">Showing the first part of a long change</span>
        )}
      </div>
      {empty ? (
        <p className="small muted-text agent-diff-none">
          {diff.newFile ? 'Creates an empty file.' : 'No change to the file’s text.'}
        </p>
      ) : (
        <div className="agent-diff-body">
          <div className="agent-diff-rows">{rows}</div>
        </div>
      )}
    </div>
  );
}

type CallEvent = Extract<AgentEvent, { type: 'tool_call' }>;
type ResultEvent = Extract<AgentEvent, { type: 'tool_result' }>;

function ToolCall({
  call,
  result,
  decision,
  restored,
  pending,
}: {
  call: CallEvent;
  result?: ResultEvent;
  decision?: 'allow' | 'deny';
  restored: boolean;
  pending: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const label = TOOL_LABELS[call.name] ?? call.name;
  const status = pending
    ? 'Waiting for you'
    : !result
      ? 'Running…'
      : call.decision === 'deny'
        ? 'Blocked'
        : decision === 'deny'
          ? 'Declined'
          : result.ok
            ? restored
              ? 'Undone'
              : 'Done'
            : 'Failed';

  const undo = async (force = false) => {
    if (!result?.snapshotId) return;
    setBusy(true);
    try {
      const r = await api.agentRestore(result.snapshotId, force);
      if (r.conflicts.length && !force) {
        const ok = await confirmDialog({
          title: 'Files changed since',
          message: `${r.conflicts.join(', ')} changed after the agent's edit. Undo anyway and lose those changes?`,
          okLabel: 'Undo anyway',
          danger: true,
        });
        if (ok) await undo(true);
      } else if (r.restored.length) {
        notify(`Undone: ${r.restored.join(', ')}`);
      }
    } catch (err) {
      notify(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`agent-tool${pending ? ' asking' : ''}`} data-status={status}>
      <div className="agent-tool-head">
        <span
          className={`chip${call.name === 'run_command' || call.name === 'delete' ? ' strong' : ''}`}
        >
          {label}
        </span>
        <Summary name={call.name} s={call.summary} />
        <span className="agent-tool-status small">{status}</span>
      </div>
      {call.summary.diff && (pending || open) && <DiffView diff={call.summary.diff} />}
      {!call.summary.diff && call.summary.oldText !== undefined && (pending || open) && (
        <div className="agent-edit">
          <pre className="agent-old">{call.summary.oldText}</pre>
          <pre className="agent-new">{call.summary.newText}</pre>
        </div>
      )}
      {pending && (
        <div className="agent-approval" role="group" aria-label={`Approve ${label}`}>
          {call.reason && <p className="small">{call.reason}</p>}
          <p className="small muted-text">
            {call.canUndo
              ? 'This change can be undone.'
              : call.name === 'run_command'
                ? 'Commands cannot be undone. It runs in a terminal tab you can watch and stop.'
                : call.name === 'open_in_editor'
                  ? 'Opens a file in your IDE tabs.'
                  : 'This change cannot be undone.'}
          </p>
          <div className="agent-approval-buttons">
            <button className="btn primary small" onClick={() => void decide(call.id, 'allow')}>
              Approve
            </button>
            {call.canAlways && (
              <button
                className="btn small"
                title="Approve, and from now on allow exactly this without asking"
                onClick={() => void decide(call.id, 'allow', true)}
              >
                Approve always
              </button>
            )}
            <button className="btn small danger" onClick={() => void decide(call.id, 'deny')}>
              Deny
            </button>
          </div>
        </div>
      )}
      {result && (
        <div className="agent-tool-foot">
          <button className="link small" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            {open ? 'Hide result' : 'Show result'}
          </button>
          {result.snapshotId && !restored && (
            <button className="btn small" disabled={busy} onClick={() => void undo()}>
              Undo
            </button>
          )}
        </div>
      )}
      {result && open && <pre className="agent-result">{result.text}</pre>}
    </div>
  );
}

function Transcript() {
  const events = useAgent((s) => s.events);
  const pending = useAgent((s) => s.pending);
  const streamText = useAgent((s) => s.streamText);
  const streamNotes = useAgent((s) => s.streamNotes);
  const state = useAgent((s) => s.state);
  const end = useRef<HTMLDivElement>(null);

  const { results, decisions, restored } = useMemo(() => {
    const results = new Map<string, ResultEvent>();
    const decisions = new Map<string, 'allow' | 'deny'>();
    const restored = new Set<string>();
    for (const { event: e } of events) {
      if (e.type === 'tool_result') results.set(e.id, e);
      if (e.type === 'approval') decisions.set(e.id, e.decision);
      if (e.type === 'restored' && e.conflicts.length === 0) restored.add(e.snapshotId);
    }
    return { results, decisions, restored };
  }, [events]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [events.length, streamText, streamNotes, pending.length]);

  const items: ReactNode[] = [];
  for (const { seq, event: e } of events) {
    if (e.type === 'user') {
      items.push(
        <div key={seq} className="agent-msg user">
          <UserText text={e.text} />
        </div>,
      );
    } else if (e.type === 'assistant') {
      if (!e.text && e.notes.length === 0) continue;
      items.push(
        <div key={seq} className="agent-msg assistant">
          {e.notes.map((n, i) => (
            <Markdown key={i} text={n} className="agent-note" />
          ))}
          {e.text && <Markdown text={e.text} />}
          {e.text && (
            <div className="agent-msg-foot">
              <CopyButton text={e.text} label="Copy reply" title="Copy this reply as Markdown" />
            </div>
          )}
        </div>,
      );
    } else if (e.type === 'tool_call') {
      const result = results.get(e.id);
      items.push(
        <ToolCall
          key={seq}
          call={e}
          result={result}
          decision={decisions.get(e.id)}
          restored={!!result?.snapshotId && restored.has(result.snapshotId)}
          pending={pending.includes(e.id)}
        />,
      );
    } else if (e.type === 'mode') {
      items.push(
        <p key={seq} className="agent-line small">
          Mode: {AGENT_MODE_LABELS[e.mode]}
        </p>,
      );
    } else if (e.type === 'model') {
      items.push(
        <p key={seq} className="agent-line small">
          Model: {AGENT_MODEL_LABELS[e.model]}, {AGENT_EFFORT_LABELS[e.effort].toLowerCase()} effort
        </p>,
      );
    } else if (e.type === 'run_end' && (e.reason !== 'done' || e.message)) {
      const what = {
        done: '',
        stopped: 'Stopped.',
        cap: 'Limit reached.',
        refusal: 'Declined.',
        error: 'Error.',
        interrupted: 'Interrupted.',
      }[e.reason];
      items.push(
        <p
          key={seq}
          className={`agent-line small${e.reason === 'error' ? ' error' : ''}`}
          role="status"
        >
          {what} {e.message}
        </p>,
      );
    }
  }

  return (
    <div className="agent-transcript" aria-live="polite">
      {items.length === 0 && state === 'idle' && (
        <p className="muted-text small agent-empty">
          Ask the agent to explain, change or fix something in your workspace. In Manual mode it
          asks before every change and command; each file change can be undone.
        </p>
      )}
      {items}
      {(streamNotes || streamText) && (
        <div className="agent-msg assistant streaming">
          {streamNotes && <Markdown text={streamNotes} streaming className="agent-note" />}
          {streamText && <Markdown text={streamText} streaming />}
        </div>
      )}
      {state === 'running' && !streamText && (
        <p className="agent-line small muted-text">Working…</p>
      )}
      <div ref={end} />
    </div>
  );
}

function SessionBar() {
  const sessions = useAgent((s) => s.sessions);
  const current = useCurrentSession();
  const running = useAgent((s) => s.state !== 'idle');
  const switching = useAgent((s) => s.switching);

  const rename = async () => {
    if (!current) return;
    const title = await promptDialog({
      title: 'Rename session',
      initial: current.title,
      okLabel: 'Rename',
    });
    if (title?.trim()) await renameSession(current.id, title.trim());
  };
  const remove = async () => {
    if (!current) return;
    const ok = await confirmDialog({
      title: 'Delete session?',
      message: `"${current.title}" and its undo history will be deleted. Files are not changed.`,
      okLabel: 'Delete',
      danger: true,
    });
    if (ok) await deleteSession(current.id);
  };
  // Rename and Delete live in a menu (a bottom sheet on phones), so the picker keeps its room.
  const more = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (!current) return;
    const r = e.currentTarget.getBoundingClientRect();
    openMenu(
      r.left,
      r.bottom + 4,
      [
        { label: 'Rename', action: () => void rename() },
        { label: 'Delete', action: () => void remove(), danger: true, disabled: running },
      ],
      current.title,
    );
  };

  return (
    <div className="agent-sessionbar">
      <select
        aria-label="Agent session"
        value={current?.id ?? ''}
        disabled={switching}
        onChange={(e) => void openSession(e.target.value)}
      >
        {!current && <option value="">No session</option>}
        {sessions.map((s) => (
          <option key={s.id} value={s.id}>
            {s.title}
          </option>
        ))}
      </select>
      <button
        className="btn small"
        disabled={switching}
        onClick={() => void newSession()}
        title="New session"
      >
        New
      </button>
      <button
        className="btn small agent-more"
        aria-label="Conversation actions"
        aria-haspopup="menu"
        title="Rename or delete this conversation"
        disabled={!current || switching}
        onClick={more}
      >
        ⋯
      </button>
    </div>
  );
}

const modelName = (m: AgentModel) => AGENT_MODEL_LABELS[m].replace(/^Claude /, '');

/** What a switch in the middle of a conversation costs, in plain words. */
function switchNote(from: AgentModel, to: AgentModel): string {
  const base = `${modelName(to)} answers from your next message. The prompt cache starts over, so that message costs more.`;
  return from === 'claude-opus-5-5' && to === 'claude-sonnet-5-5'
    ? `${base} ${modelName(to)} can't read ${modelName(from)}'s earlier reasoning, so it works from the conversation itself.`
    : base;
}

/** The model and effort of the open conversation, from its next message on. */
function ModelPicker({ locked }: { locked: boolean }) {
  const current = useCurrentSession();
  const status = useAgent((s) => s.status);
  const hasReplies = useAgent((s) => s.events.some((r) => r.event.type === 'assistant'));
  const model: AgentModel = current?.model ?? status?.settings.model ?? AGENT_MODELS[0];
  const effort: AgentEffort = current?.effort ?? status?.settings.effort ?? 'medium';
  const disabled = !current || locked;
  const title = locked
    ? 'Applies from the next message; wait for the agent to finish'
    : 'Applies from the next message. Prices are per million tokens, input / output.';

  const change = async (next: { model: AgentModel; effort: AgentEffort }) => {
    if (!(await setModelChoice(next))) return;
    if (hasReplies && next.model !== model) notify(switchNote(model, next.model));
  };

  return (
    <>
      <label className="agent-pick agent-pick-model" title={title}>
        <span className="small muted-text">Model</span>
        <select
          aria-label="Agent model"
          value={model}
          disabled={disabled}
          onChange={(e) => void change({ model: e.target.value as AgentModel, effort })}
        >
          {AGENT_MODELS.map((m) => (
            <option key={m} value={m}>
              {`${modelName(m)} · $${AGENT_MODEL_RATES[m].input} / $${AGENT_MODEL_RATES[m].output}`}
            </option>
          ))}
        </select>
      </label>
      <label className="agent-pick agent-pick-effort" title={title}>
        <span className="small muted-text">Effort</span>
        <select
          aria-label="Agent effort"
          value={effort}
          disabled={disabled}
          onChange={(e) => void change({ model, effort: e.target.value as AgentEffort })}
        >
          {AGENT_EFFORTS.map((x) => (
            <option key={x} value={x}>
              {AGENT_EFFORT_LABELS[x]}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

function Composer() {
  const [text, setText] = useState('');
  const [meterOpen, setMeterOpen] = useState(false);
  const state = useAgent((s) => s.state);
  const status = useAgent((s) => s.status);
  const current = useCurrentSession();
  const usage = useAgent((s) => s.usage);
  const error = useAgent((s) => s.error);
  const switching = useAgent((s) => s.switching);
  const running = state !== 'idle';
  const mode: AgentMode = current?.mode ?? status?.settings.defaultMode ?? 'manual';
  const modes = AGENT_MODES.filter(
    (m) => m !== 'auto' || status?.settings.allowAuto || mode === 'auto',
  );

  const submit = async () => {
    const t = text.trim();
    if (!t || running || switching) return;
    if (await sendMessage(t)) setText('');
  };

  return (
    <div className="agent-composer">
      {error && <p className="error small">{error}</p>}
      <textarea
        aria-label="Message to the agent"
        placeholder="Ask the agent… (Ctrl+Enter to send)"
        value={text}
        rows={3}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {meterOpen && status && (
        <div id="agent-meter">
          <CostPanel
            data={{
              run: usage?.run ?? EMPTY_USAGE,
              session: usage?.session ?? current?.usage ?? EMPTY_USAGE,
              todayUsd: usage?.todayUsd ?? status.todayUsd,
              context: usage?.context ?? 0,
            }}
            caps={status.settings.caps}
            model={current?.model ?? status.settings.model}
            running={running}
          />
        </div>
      )}
      {/* One grid, so labels and controls line up at any width (see .agent-controls). */}
      <div className="agent-controls">
        <ModelPicker locked={running || switching} />
        <label className="agent-pick agent-pick-mode">
          <span className="small muted-text">Mode</span>
          <select
            aria-label="Agent mode"
            value={mode}
            disabled={!current || switching}
            onChange={(e) => void setMode(e.target.value as AgentMode)}
          >
            {modes.map((m) => (
              <option key={m} value={m}>
                {AGENT_MODE_LABELS[m]}
              </option>
            ))}
          </select>
        </label>
        <button
          className="link agent-usage small"
          aria-expanded={meterOpen}
          aria-controls="agent-meter"
          title="Cost, limits and context"
          onClick={() => {
            // The limits may have changed in Settings, on this device or another.
            if (!meterOpen) void loadStatus();
            setMeterOpen((v) => !v);
          }}
        >
          {usage
            ? `${usd(usage.run.usd)} · ${tokens(totalTokens(usage.run))} tok · today ${usd(usage.todayUsd)}`
            : `today ${usd(status?.todayUsd ?? 0)}`}
        </button>
        {running ? (
          <button className="btn danger agent-send" onClick={() => void stopAgent()}>
            Stop
          </button>
        ) : (
          <button
            className="btn primary agent-send"
            disabled={!text.trim() || switching}
            onClick={() => void submit()}
          >
            Send
          </button>
        )}
      </div>
    </div>
  );
}

/** The agent: chat with Claude about the workspace; it acts through the same tools as MCP clients. */
export function AgentPanel() {
  const status = useAgent((s) => s.status);
  const noKey = !!status && !status.hasKey;

  useEffect(() => {
    void initAgent();
  }, []);

  return (
    <div className="agent-panel">
      <div className="explorer-header agent-header">
        <h2>Agent</h2>
        {!noKey && <SessionBar />}
      </div>
      {noKey ? (
        <div className="agent-nokey">
          <p>
            The agent uses Claude through your Anthropic API key. Add <code>ANTHROPIC_API_KEY</code>{' '}
            in Settings → API keys; it stays on the server.
          </p>
          <button className="btn primary" onClick={openSettings}>
            Open Settings
          </button>
          <button className="btn" onClick={() => void initAgent()}>
            Check again
          </button>
        </div>
      ) : (
        <>
          <Transcript />
          <Composer />
        </>
      )}
    </div>
  );
}
