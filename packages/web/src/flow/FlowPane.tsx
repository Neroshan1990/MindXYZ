import { useEffect, useMemo, useState } from 'react';
import type { FlowFunction, FlowRun, Task } from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { onSettingsClosed, openSettings } from '../settings/SettingsDialog';
import { getState as appState, setState as setAppState } from '../store';
import { focusTerminal } from '../terminal/terminals';
import { confirmDialog } from '../ui/dialogs';
import { Details } from './Details';
import { Graph, slotVar } from './Graph';
import { fileSlots, firstCalls } from './layout';
import {
  checkProject,
  deleteRun,
  record,
  select,
  showSource,
  stopRecording,
  trustProject,
  useFlow,
} from './store';
import { Timeline, formatMs } from './Timeline';
import { Tree } from './Tree';

const STATE_LABEL: Record<FlowRun['state'], string> = {
  recording: 'Recording',
  done: 'Finished',
  stopped: 'Stopped',
  timeout: 'Stopped at the time limit',
  failed: 'Failed',
};

const when = (t: number) =>
  new Date(t).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

/** The Function flow tab: record a command, then see which functions ran, in order. */
export function FlowPane() {
  const s = useFlow();
  const [tasks, setTasks] = useState<Task[]>([]);

  useEffect(() => {
    api.tasks().then(
      (r) => setTasks(r.tasks),
      () => {},
    );
    // Start in the folder of the file being edited, if any.
    if (!useFlow.getState().cwd) {
      const top = appState().activePath?.split('/')[0];
      const cwd = top && appState().activePath?.includes('/') ? top : '';
      useFlow.setState({ cwd });
    }
  }, []);
  useEffect(() => {
    const t = setTimeout(() => void checkProject(s.cwd), 250);
    return () => clearTimeout(t);
  }, [s.cwd]);
  // Settings (code execution) or trust may change elsewhere: look again on coming back.
  useEffect(() => {
    const again = () => void checkProject();
    window.addEventListener('focus', again);
    const off = onSettingsClosed(again);
    return () => {
      window.removeEventListener('focus', again);
      off();
    };
  }, []);

  const run = s.data?.run ?? null;
  const recording = s.runs.find((r) => r.state === 'recording') ?? null;
  const functions = s.data?.functions ?? s.possible?.functions ?? null;
  const edges = s.data?.edges ?? s.possible?.edges ?? [];
  const possible = !!s.possible;

  const first = useMemo(() => {
    if (s.data) return firstCalls(s.data.spans);
    // A possible flow: the order the code graph found them in.
    return new Map((s.possible?.functions ?? []).map((f) => [f.id, f.id]));
  }, [s.data, s.possible]);
  const slots = useMemo(() => fileSlots(functions ?? [], first), [functions, first]);
  const selectedFn = s.selected !== null && functions ? functions[s.selected] : null;

  const pickTask = (command: string) => {
    const task = tasks.find((t) => t.command === command);
    useFlow.setState({ command, ...(task ? { cwd: task.cwd } : {}) });
  };

  const sourceValue = s.source?.kind === 'run' ? `run:${s.source.id}` : s.source ? 'static' : '';

  return (
    <div className="flow-pane">
      <div className="flow-head">
        <div className="flow-row">
          <label className="flow-field grow">
            <span>Show</span>
            <select
              aria-label="Flow to show"
              value={sourceValue}
              onChange={(e) => {
                const v = e.target.value;
                if (v.startsWith('run:')) void showSource({ kind: 'run', id: v.slice(4) });
              }}
            >
              {!s.source && <option value="">Nothing recorded yet</option>}
              {s.source?.kind === 'static' && (
                <option value="static">
                  Possible flow from {s.source.name} ({s.source.path})
                </option>
              )}
              {s.runs.length > 0 && (
                <optgroup label="Recordings">
                  {s.runs.map((r) => (
                    <option key={r.id} value={`run:${r.id}`}>
                      {r.command} · {when(r.startedAt)}
                      {r.state === 'recording'
                        ? ' · recording'
                        : r.state === 'failed'
                          ? ' · failed'
                          : ''}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          {s.source?.kind === 'run' && run && run.state !== 'recording' && (
            <button
              className="btn small"
              onClick={async () => {
                const ok = await confirmDialog({
                  title: 'Delete this recording?',
                  message: run.command,
                  okLabel: 'Delete',
                  danger: true,
                });
                if (ok) void deleteRun(run.id);
              }}
            >
              Delete
            </button>
          )}
        </div>

        <form
          className="flow-row flow-record"
          onSubmit={(e) => {
            e.preventDefault();
            void record();
          }}
        >
          <label className="flow-field grow">
            <span>Command</span>
            <input
              aria-label="Command to record"
              list="flow-tasks"
              placeholder="node app.js, python3 main.py, pnpm test…"
              value={s.command}
              onChange={(e) => pickTask(e.target.value)}
              spellCheck={false}
              autoCapitalize="off"
            />
            <datalist id="flow-tasks">
              {tasks.map((t) => (
                <option key={t.id} value={t.command}>
                  {t.label} ({t.cwd || 'workspace'})
                </option>
              ))}
            </datalist>
          </label>
          <label className="flow-field">
            <span>In folder</span>
            <input
              aria-label="Folder to run in"
              placeholder="(workspace)"
              value={s.cwd}
              onChange={(e) => useFlow.setState({ cwd: e.target.value.replace(/^\/+/, '') })}
              spellCheck={false}
              autoCapitalize="off"
            />
          </label>
          {recording ? (
            <button
              type="button"
              className="btn danger"
              onClick={() => void stopRecording(recording.id)}
            >
              ■ Stop
            </button>
          ) : (
            <button
              type="submit"
              className="btn primary"
              disabled={s.starting || !s.command.trim()}
            >
              ● Record
            </button>
          )}
        </form>
        <TrustNote />
        {s.error && (
          <p className="flow-error" role="alert">
            {s.error}
          </p>
        )}
      </div>

      {s.loading && <p className="flow-msg muted-text">Loading…</p>}
      {!s.loading && !s.source && <Intro />}
      {run?.state === 'recording' && (
        <div className="flow-msg">
          <p>
            <b>Recording</b> <code>{run.command}</code>. Use the app; it is recorded until it ends
            or you press Stop.
          </p>
          {run.terminalId && (
            <button
              className="btn small"
              onClick={() => {
                if (matchMedia('(max-width: 767.98px)').matches)
                  setAppState({ mobileView: 'terminal' });
                focusTerminal(run.terminalId!);
              }}
            >
              Show its terminal
            </button>
          )}
        </div>
      )}
      {run?.state === 'failed' && (
        <p className="flow-msg flow-error" role="alert">
          {run.error ?? 'The recording failed.'}
        </p>
      )}

      {functions && functions.length > 0 && run?.state !== 'recording' && (
        <>
          <Summary />
          <div className="flow-tabs" role="tablist" aria-label="Flow view">
            {(['graph', 'tree'] as const).map((v) => (
              <button
                key={v}
                role="tab"
                aria-selected={s.view === v}
                className={s.view === v ? 'active' : ''}
                onClick={() => useFlow.setState({ view: v })}
              >
                {v === 'graph' ? 'Graph' : 'Tree'}
              </button>
            ))}
            <Legend files={slots.files} other={slots.other} functions={functions} />
          </div>
          <div className={`flow-body${selectedFn ? ' with-details' : ''}`}>
            <div className="flow-main">
              {s.view === 'graph' ? (
                <>
                  <Graph
                    functions={functions}
                    edges={edges}
                    first={first}
                    slotOf={slots.slotOf}
                    possible={possible}
                    selected={s.selected}
                    onSelect={select}
                  />
                  {s.data && s.data.spans.length > 0 && (
                    <Timeline
                      data={s.data}
                      slotOf={slots.slotOf}
                      selected={s.selected}
                      onSelect={select}
                    />
                  )}
                </>
              ) : (
                <Tree
                  functions={functions}
                  tree={s.data?.tree ?? null}
                  edges={edges}
                  slotOf={slots.slotOf}
                  selected={s.selected}
                  onSelect={select}
                />
              )}
            </div>
            {selectedFn && (
              <Details
                fn={selectedFn}
                functions={functions}
                edges={edges}
                possible={possible}
                sampled={!!s.data?.run.processes.some((p) => !p.exact)}
                slotOf={slots.slotOf}
                onSelect={select}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Recording runs the project's code: say what is missing, with the button that fixes it. */
function TrustNote() {
  const p = useFlow((s) => s.project);
  if (!p || (p.codeExecution && p.trusted)) return null;
  const name = p.project || 'the workspace root';
  return (
    <div className="banner info" role="status" aria-label="Recording needs trust">
      {!p.codeExecution ? (
        <>
          <span>
            Recording runs the project&apos;s code. First turn on{' '}
            <b>Let MindXYZ run project code</b> in Settings → Code intelligence → Advanced.
          </span>
          <button className="btn" onClick={openSettings}>
            Open Settings
          </button>
        </>
      ) : (
        <>
          <span>
            Recording runs <b>{name}</b>&apos;s code. Trust it only if you trust its code.
          </span>
          <button className="btn" onClick={() => void trustProject()}>
            Trust {name}
          </button>
        </>
      )}
    </div>
  );
}

function Intro() {
  return (
    <div className="flow-msg">
      <p>
        <b>See how your app runs, from start to end.</b> Type a command (or pick a task) and press
        Record: MindXYZ runs it in a terminal and records which functions it calls, in what order,
        how often and for how long. Node.js and Python.
      </p>
      <p className="muted-text small">
        Only function names, files, lines, counts and times are recorded: never arguments or values.
        In the editor, “Show call flow” (⇶) draws what a function may call, without running
        anything.
      </p>
    </div>
  );
}

function Summary() {
  const { data, possible, source } = useFlow();
  if (possible && source?.kind === 'static') {
    return (
      <p className="flow-summary">
        <span className="chip">Possible</span>
        What <b>{source.name}</b> may call, from the code graph ({possible.functions.length}{' '}
        functions, matched by name: nothing ran).
        {possible.external > 0 && ` ${possible.external} calls to libraries or built-ins left out.`}
        {possible.truncated && ' Cut at 150 functions.'}
      </p>
    );
  }
  if (!data) return null;
  const { run } = data;
  const exact = run.processes.every((p) => p.exact);
  return (
    <p className="flow-summary">
      <span className="chip" data-state={run.state}>
        {STATE_LABEL[run.state]}
      </span>
      {run.durationMs !== null && <span>{formatMs(run.durationMs)}</span>}
      <span>
        {run.processes.length} process{run.processes.length === 1 ? '' : 'es'}
      </span>
      <span>{run.functions.toLocaleString()} functions</span>
      <span>{run.calls.toLocaleString()} calls</span>
      <span
        className="chip"
        title={
          exact
            ? 'Every call was recorded.'
            : 'Call counts are exact; the timeline is sampled every 0.2 ms, so very short calls can be missing from it.'
        }
      >
        {exact ? 'Exact' : 'Sampled timeline'}
      </span>
      {run.exitCode !== null && run.exitCode !== 0 && <span>exit code {run.exitCode}</span>}
      {data.spansTruncated && <span>timeline shows the longest 50,000 calls</span>}
      {run.processes.some((p) => p.truncated) && (
        <span>Python stopped listing calls after 1,000,000</span>
      )}
    </p>
  );
}

function Legend({
  files,
  other,
  functions,
}: {
  files: string[];
  other: boolean;
  functions: FlowFunction[];
}) {
  const outside = functions.some((f) => f.kind !== 'workspace');
  return (
    <ul className="flow-legend" aria-label="Colours: files">
      {files.slice(0, 8).map((p, i) => (
        <li key={p} title={p}>
          <span className="flow-swatch" style={{ background: slotVar(i) }} />
          {p.split('/').pop()}
        </li>
      ))}
      {(other || outside) && (
        <li>
          <span className="flow-swatch" style={{ background: slotVar(-1) }} />
          {other ? 'Other files, libraries' : 'Libraries, runtime'}
        </li>
      )}
    </ul>
  );
}
