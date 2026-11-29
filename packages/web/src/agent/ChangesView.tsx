import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentRestoreStep, AgentSnapshotInfo } from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { errorMessage, notify } from '../store';
import { confirmDialog } from '../ui/dialogs';
import { DiffView, TOOL_LABELS } from './DiffView';
import { useAgent, useCurrentSession } from './store';

const ACTION: Record<AgentRestoreStep['action'], string> = {
  restore: 'Puts back the earlier text of',
  recreate: 'Brings back',
  delete: 'Deletes',
  'move back': 'Moves back',
  'remove folder': 'Removes the folder',
  'recreate folder': 'Recreates the folder',
};

const time = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const short = (text: string, n = 80) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

interface Group {
  seq: number;
  text: string;
  /** Oldest first, as made. */
  changes: AgentSnapshotInfo[];
}

/** What undoing one change would do: each path, with a diff where there is text. */
function Preview({ id }: { id: string }) {
  const [steps, setSteps] = useState<AgentRestoreStep[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api.agentRestorePreview(id).then(
      (r) => setSteps(r.steps),
      (err: unknown) => setError(errorMessage(err)),
    );
  }, [id]);
  if (error) return <p className="error small">{error}</p>;
  if (!steps) return <p className="muted-text small">Loading…</p>;
  if (steps.length === 0) return <p className="muted-text small">Nothing left to undo.</p>;
  return (
    <ul className="change-steps">
      {steps.map((s) => (
        <li key={`${s.action}:${s.path}`}>
          <p className="small">
            {ACTION[s.action]} <code>{s.path}</code>
            {s.conflict && (
              <span className="change-conflict">
                {' '}
                Changed since the agent&apos;s edit: Undo asks before overwriting it.
              </span>
            )}
          </p>
          {s.diff && <DiffView diff={s.diff} />}
        </li>
      ))}
    </ul>
  );
}

/** The conversation's file changes, grouped by the message that led to them, with undo. */
export function ChangesView() {
  const current = useCurrentSession();
  const events = useAgent((s) => s.events);
  const running = useAgent((s) => s.state !== 'idle');
  const [snaps, setSnaps] = useState<AgentSnapshotInfo[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sessionId = current?.id;

  const load = useCallback(async () => {
    if (!sessionId) return;
    try {
      setSnaps((await api.agentSnapshots(sessionId)).snapshots);
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [sessionId]);

  // New changes and undos arrive as events; reload the list with them.
  useEffect(() => {
    void load();
  }, [load, events.length]);

  const groups = useMemo(() => {
    const byCall = new Map<string, { seq: number; text: string }>();
    let last = { seq: 0, text: '' };
    for (const { seq, event: e } of events) {
      if (e.type === 'user') last = { seq, text: e.text };
      if (e.type === 'tool_call') byCall.set(e.id, last);
    }
    const out = new Map<number, Group>();
    for (const s of snaps ?? []) {
      const g = byCall.get(s.toolUseId) ?? { seq: 0, text: '' };
      const group = out.get(g.seq) ?? { seq: g.seq, text: g.text, changes: [] };
      group.changes.push(s);
      out.set(g.seq, group);
    }
    return [...out.values()].sort((a, b) => b.seq - a.seq);
  }, [events, snaps]);

  const undo = async (s: AgentSnapshotInfo, force = false): Promise<void> => {
    setBusy(true);
    try {
      const r = await api.agentRestore(s.id, force);
      if (r.conflicts.length && !force) {
        const ok = await confirmDialog({
          title: 'Files changed since',
          message: `${r.conflicts.join(', ')} changed after the agent's edit. Undo anyway and lose those changes?`,
          okLabel: 'Undo anyway',
          danger: true,
        });
        if (ok) return await undo(s, true);
      } else {
        notify(`Undone: ${s.paths.join(', ')}`);
      }
    } catch (err) {
      notify(errorMessage(err), 'error');
    } finally {
      setBusy(false);
      void load();
    }
  };

  const rewind = async (from: AgentSnapshotInfo, force = false): Promise<void> => {
    if (!sessionId || !snaps) return;
    const at = snaps.findIndex((s) => s.id === from.id);
    const todo = snaps.slice(at).filter((s) => !s.restoredAt);
    if (!force) {
      const files = [...new Set(todo.flatMap((s) => s.paths))];
      const ok = await confirmDialog({
        title: `Undo ${todo.length} ${todo.length === 1 ? 'change' : 'changes'}?`,
        message: `Every file change from this message on is undone, newest first: ${files.join(', ')}. The conversation stays as it is; the agent is told at your next message.`,
        okLabel: 'Rewind',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const r = await api.agentRewind(sessionId, { snapshotId: from.id, force });
      if (r.stoppedAt) {
        const ok = await confirmDialog({
          title: 'Files changed since',
          message: `${r.conflicts.join(', ')} changed after the agent's edit, so the rewind stopped there${r.undone.length ? ` (${r.undone.length} undone so far)` : ''}. Undo anyway and lose those changes?`,
          okLabel: 'Undo anyway',
          danger: true,
        });
        if (ok) return await rewind(from, true);
      } else {
        notify(`Undone ${r.undone.length} ${r.undone.length === 1 ? 'change' : 'changes'}.`);
      }
    } catch (err) {
      notify(errorMessage(err), 'error');
    } finally {
      setBusy(false);
      void load();
    }
  };

  const total = snaps?.length ?? 0;
  const undoneCount = snaps?.filter((s) => s.restoredAt).length ?? 0;
  return (
    <div className="agent-changes" role="region" aria-label="File changes">
      <div className="agent-changes-head">
        <button className="btn small" onClick={() => useAgent.setState({ showChanges: false })}>
          ← Conversation
        </button>
        <span className="small muted-text">
          {total} file {total === 1 ? 'change' : 'changes'}
        </span>
      </div>
      {error && <p className="error small">{error}</p>}
      {snaps && total === 0 && (
        <p className="muted-text small agent-empty">
          No file changes in this conversation yet. Each change the agent makes is saved first, so
          it can be undone here.
        </p>
      )}
      {groups.map((g) => {
        const first = g.changes[0]!;
        const left = (snaps ?? [])
          .slice((snaps ?? []).indexOf(first))
          .filter((s) => !s.restoredAt).length;
        return (
          <section
            key={g.seq}
            className="change-group"
            aria-label={`Changes after: ${short(g.text, 60)}`}
          >
            <div className="change-group-head">
              <p className="small">
                <span className="muted-text">After </span>“{short(g.text) || 'an earlier message'}”
              </p>
              <button
                className="btn small danger"
                disabled={busy || running || left === 0}
                title={
                  running
                    ? 'Wait until the agent has finished'
                    : 'Undo every file change from this message on'
                }
                onClick={() => void rewind(first)}
              >
                Rewind to before this
              </button>
            </div>
            <ul className="change-list">
              {[...g.changes].reverse().map((s) => (
                <li key={s.id} className="change" data-undone={s.restoredAt ? 'true' : 'false'}>
                  <div className="change-head">
                    <span className="chip">{TOOL_LABELS[s.tool] ?? s.tool}</span>
                    <span className="change-paths">{s.paths.join(', ')}</span>
                    <span className="small muted-text">{time(s.createdAt)}</span>
                    {s.restoredAt && <span className="chip">Undone</span>}
                  </div>
                  {!s.restoredAt && (
                    <div className="change-actions">
                      <button
                        className="link small"
                        aria-expanded={open === s.id}
                        onClick={() => setOpen((v) => (v === s.id ? null : s.id))}
                      >
                        {open === s.id ? 'Hide preview' : 'Preview undo'}
                      </button>
                      <button className="btn small" disabled={busy} onClick={() => void undo(s)}>
                        Undo
                      </button>
                    </div>
                  )}
                  {open === s.id && !s.restoredAt && (
                    // Reloaded after any undo: the files it compares with may have changed.
                    <Preview key={`${s.id}:${undoneCount}`} id={s.id} />
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
