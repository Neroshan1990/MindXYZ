import { useEffect, useState, type ReactNode } from 'react';
import {
  CODE_ENGINES,
  CODE_INTEL_LANGUAGES,
  CODE_INTEL_LANGUAGE_LABELS,
  CODE_INTEL_PROFILES,
  CODE_INTEL_PROFILE_INFO,
  CPU_PRIORITIES,
  MAX_SERVERS_LIMIT,
  PRECISE_INDEX,
  START_SERVERS,
  describeSelection,
  formatMb,
  formatRange,
  memoryEstimate,
  memoryNeeded,
  profileFit,
  profileValues,
  valueNote,
  type CodeIntelField,
  type CodeIntelProfileId,
  type CodeIntelValues,
  type CodeIntelWarning,
  type CodeMachineResponse,
} from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { errorMessage } from '../store';

const ENGINE_LABELS: Record<CodeIntelValues['engine'], string> = {
  off: 'Off',
  graph: 'Code graph',
  servers: 'Code graph + language servers',
};
const START_LABELS: Record<CodeIntelValues['startServers'], string> = {
  'on-use': 'When a language is first used',
  'on-open': 'When the project opens',
};
const PRECISE_LABELS: Record<CodeIntelValues['preciseIndex'], string> = {
  off: 'Off',
  idle: 'When idle',
  'on-save': 'On every save',
};
const CPU_LABELS: Record<CodeIntelValues['cpuPriority'], string> = {
  low: 'Low (terminals and builds first)',
  normal: 'Normal',
};
const MEMORY_CAPS = [512, 1024, 1536, 2048, 3072, 4096, 6144, 8192];
const IDLE_STOPS = [5, 10, 30, 60, 120];
const LEVEL_LABEL: Record<CodeIntelWarning['level'], string> = {
  info: 'Info',
  warn: 'Warning',
  danger: 'Danger',
};
const LEVEL_ICON: Record<CodeIntelWarning['level'], string> = {
  info: 'i',
  warn: '!',
  danger: '!',
};

const same = (a: CodeIntelValues, b: CodeIntelValues) => JSON.stringify(a) === JSON.stringify(b);

/** A control with what its value gives and costs underneath. */
function Field({
  field,
  label,
  values,
  children,
}: {
  field: CodeIntelField;
  label: string;
  values: CodeIntelValues;
  children: ReactNode;
}) {
  const note = valueNote(field, values);
  const id = `ci-note-${field}`;
  return (
    <div className="ci-field">
      <label className="setting">
        <span>{label}</span>
        {children}
      </label>
      <p className="ci-note small" id={id}>
        <span>
          <b>Gives:</b> {note.gives}
        </span>{' '}
        <span>
          <b>Costs:</b> {note.costs}
        </span>
      </p>
    </div>
  );
}

function Warnings({ warnings }: { warnings: CodeIntelWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="ci-warnings" aria-label="Warnings for this selection">
      {warnings.map((w) => (
        <li key={w.text} className={`ci-warning ${w.level}`}>
          <span className="ci-warning-icon" aria-hidden="true">
            {LEVEL_ICON[w.level]}
          </span>
          <span>
            <b>{LEVEL_LABEL[w.level]}:</b> {w.text}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Settings → Code intelligence: how much memory and CPU the code graph and language servers may
 * use. Profiles from Off to Maximum, Custom once a value is edited, a note under every control,
 * and warnings for this machine. Kept on the server; Save asks again when there is a danger.
 */
export function CodeIntelSection() {
  const [saved, setSaved] = useState<CodeIntelValues | null>(null);
  const [draft, setDraft] = useState<CodeIntelValues | null>(null);
  const [applied, setApplied] = useState(true);
  const [machine, setMachine] = useState<CodeMachineResponse | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.codeSettings().then(
      (r) => {
        setSaved(r.values);
        setDraft(r.values);
        setApplied(r.applied);
      },
      (err: unknown) => setError(errorMessage(err)),
    );
    // The machine is optional: without it the page just has no machine warnings.
    api.codeMachine().then(setMachine, () => setMachine(null));
  }, []);

  if (!draft || !saved) {
    return (
      <section className="settings-section" aria-labelledby="ci-title">
        <h4 id="ci-title">Code intelligence</h4>
        {error && <p className="error small">{error}</p>}
      </section>
    );
  }

  const summary = describeSelection(draft, machine);
  const current = summary.profile;
  const dirty = !same(draft, saved);
  const danger = summary.warnings.filter((w) => w.level === 'danger');
  const edit = (patch: Partial<CodeIntelValues>) => {
    setDraft({ ...draft, ...patch });
    setConfirming(false);
    setStatus('');
  };

  const save = async () => {
    if (danger.length > 0 && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    try {
      const r = await api.saveCodeSettings(draft);
      setSaved(r.values);
      setDraft(r.values);
      setApplied(r.applied);
      setConfirming(false);
      setError('');
      setStatus(
        r.applied
          ? 'Saved.'
          : 'Saved. The workspace is not answering; it gets this when it is back.',
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const servers = draft.engine === 'servers';
  const installed = machine
    ? CODE_INTEL_LANGUAGES.filter((l) => machine.servers[l]).map(
        (l) => CODE_INTEL_LANGUAGE_LABELS[l],
      )
    : [];

  return (
    <section className="settings-section" aria-labelledby="ci-title">
      <h4 id="ci-title">Code intelligence</h4>
      <p className="muted-text small">
        How much memory and CPU code navigation may use, for the editor, the agent and AI clients:
        the code graph, and language servers for errors, completion and safe renames in the editor.
      </p>
      {machine && (
        <p className="muted-text small" data-testid="ci-machine">
          This machine: {formatMb(machine.totalMb)} of memory, {machine.cores} core
          {machine.cores === 1 ? '' : 's'}. Language servers installed:{' '}
          {installed.length > 0 ? installed.join(', ') : 'none'}.
          {installed.length < CODE_INTEL_LANGUAGES.length &&
            ' Sizes count only these: a language without a server stays on the code graph.'}
        </p>
      )}

      <div className="ci-profiles" role="radiogroup" aria-label="Code intelligence profile">
        {CODE_INTEL_PROFILES.map((id: CodeIntelProfileId) => {
          const info = CODE_INTEL_PROFILE_INFO[id];
          const v = profileValues(id, draft);
          const fit = machine ? profileFit(id, machine) : { fits: true };
          const needs = memoryNeeded(v, machine?.servers);
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={current === id}
              className={`ci-profile${current === id ? ' selected' : ''}`}
              disabled={!fit.fits}
              title={fit.reason}
              onClick={() => edit(profileValues(id, draft))}
            >
              <span className="ci-profile-name">
                {info.label}
                {id === 'balanced' && <span className="muted-text"> · default</span>}
              </span>
              <span className="ci-profile-runs">{info.runs}</span>
              <span className="ci-profile-mem">
                {formatRange(memoryEstimate(v, machine?.servers))}
                {needs > 0 && ` · needs ${formatMb(needs)}`}
              </span>
              {!fit.fits && <span className="ci-profile-why">{fit.reason}</span>}
            </button>
          );
        })}
        {current === 'custom' && (
          <button type="button" role="radio" aria-checked="true" className="ci-profile selected">
            <span className="ci-profile-name">Custom</span>
            <span className="ci-profile-runs">{summary.runs}</span>
            <span className="ci-profile-mem">
              {formatRange(summary.memory)}
              {summary.needsMb > 0 && ` · needs ${formatMb(summary.needsMb)}`}
            </span>
          </button>
        )}
      </div>

      <div className="ci-drawbacks">
        <p className="small">
          Drawbacks of{' '}
          {current === 'custom' ? 'this selection' : CODE_INTEL_PROFILE_INFO[current].label}
        </p>
        <ul className="small" aria-label="Drawbacks">
          {summary.drawbacks.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      </div>
      <Warnings warnings={summary.warnings} />

      <details className="ci-advanced">
        <summary>Advanced</summary>
        <Field field="engine" label="Engine" values={draft}>
          <select
            aria-label="Engine"
            value={draft.engine}
            onChange={(e) => edit({ engine: e.target.value as CodeIntelValues['engine'] })}
          >
            {CODE_ENGINES.map((x) => (
              <option key={x} value={x}>
                {ENGINE_LABELS[x]}
              </option>
            ))}
          </select>
        </Field>
        <div className="ci-field">
          <fieldset className="ci-languages" disabled={!servers}>
            <legend className="small">Languages</legend>
            {CODE_INTEL_LANGUAGES.map((l) => (
              <label key={l} className="setting check">
                <input
                  type="checkbox"
                  checked={draft.languages.includes(l)}
                  onChange={(e) =>
                    edit({
                      languages: e.target.checked
                        ? CODE_INTEL_LANGUAGES.filter((x) => x === l || draft.languages.includes(x))
                        : draft.languages.filter((x) => x !== l),
                    })
                  }
                />
                <span>
                  {CODE_INTEL_LANGUAGE_LABELS[l]}
                  {machine && !machine.servers[l] && (
                    <span className="muted-text small"> · not installed</span>
                  )}
                </span>
              </label>
            ))}
          </fieldset>
          <p className="ci-note small">
            <b>Gives:</b> {valueNote('languages', draft).gives} <b>Costs:</b>{' '}
            {valueNote('languages', draft).costs}
          </p>
        </div>
        <Field field="maxServers" label="Servers at once" values={draft}>
          <input
            type="number"
            aria-label="Servers at once"
            min={1}
            max={MAX_SERVERS_LIMIT}
            value={draft.maxServers}
            disabled={!servers}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value));
              if (n >= 1 && n <= MAX_SERVERS_LIMIT) edit({ maxServers: n });
            }}
          />
        </Field>
        <Field field="memoryCapMb" label="Memory cap per server" values={draft}>
          <select
            aria-label="Memory cap per server"
            value={draft.memoryCapMb}
            disabled={!servers}
            onChange={(e) => edit({ memoryCapMb: Number(e.target.value) })}
          >
            {[...new Set([...MEMORY_CAPS, draft.memoryCapMb])]
              .sort((a, b) => a - b)
              .map((mb) => (
                <option key={mb} value={mb}>
                  {formatMb(mb)}
                </option>
              ))}
          </select>
        </Field>
        <Field field="idleStopMinutes" label="Stop an unused server after" values={draft}>
          <select
            aria-label="Stop an unused server after"
            value={draft.idleStopMinutes ?? 'never'}
            disabled={!servers}
            onChange={(e) =>
              edit({
                idleStopMinutes: e.target.value === 'never' ? null : Number(e.target.value),
              })
            }
          >
            {[
              ...new Set([
                ...IDLE_STOPS,
                ...(draft.idleStopMinutes === null ? [] : [draft.idleStopMinutes]),
              ]),
            ]
              .sort((a, b) => a - b)
              .map((m) => (
                <option key={m} value={m}>
                  {m} min
                </option>
              ))}
            <option value="never">Never</option>
          </select>
        </Field>
        <Field field="startServers" label="Start servers" values={draft}>
          <select
            aria-label="Start servers"
            value={draft.startServers}
            disabled={!servers}
            onChange={(e) =>
              edit({ startServers: e.target.value as CodeIntelValues['startServers'] })
            }
          >
            {START_SERVERS.map((x) => (
              <option key={x} value={x}>
                {START_LABELS[x]}
              </option>
            ))}
          </select>
        </Field>
        <Field field="preciseIndex" label="Precise indexing" values={draft}>
          <select
            aria-label="Precise indexing"
            value={draft.preciseIndex}
            disabled={!servers}
            onChange={(e) =>
              edit({ preciseIndex: e.target.value as CodeIntelValues['preciseIndex'] })
            }
          >
            {PRECISE_INDEX.map((x) => (
              <option key={x} value={x}>
                {PRECISE_LABELS[x]}
              </option>
            ))}
          </select>
        </Field>
        <Field field="cpuPriority" label="CPU priority" values={draft}>
          <select
            aria-label="CPU priority"
            value={draft.cpuPriority}
            disabled={!servers}
            onChange={(e) =>
              edit({ cpuPriority: e.target.value as CodeIntelValues['cpuPriority'] })
            }
          >
            {CPU_PRIORITIES.map((x) => (
              <option key={x} value={x}>
                {CPU_LABELS[x]}
              </option>
            ))}
          </select>
        </Field>
        <div className="ci-field">
          <label className="setting check">
            <input
              type="checkbox"
              checked={draft.agentErrors}
              disabled={!servers}
              onChange={(e) => edit({ agentErrors: e.target.checked })}
            />
            <span>Errors for the agent after each edit</span>
          </label>
          <p className="ci-note small">
            <b>Gives:</b> {valueNote('agentErrors', draft).gives} <b>Costs:</b>{' '}
            {valueNote('agentErrors', draft).costs}
          </p>
        </div>
        <div className="ci-field">
          <label className="setting check">
            <input
              type="checkbox"
              checked={draft.codeExecution}
              onChange={(e) => edit({ codeExecution: e.target.checked })}
            />
            <span>Let MindXYZ run project code (language servers, Function flow)</span>
          </label>
          <p className="ci-note small">
            <b>Gives:</b> {valueNote('codeExecution', draft).gives} <b>Costs:</b>{' '}
            {valueNote('codeExecution', draft).costs}
          </p>
        </div>
      </details>

      {confirming && (
        <div className="ci-confirm" role="alert">
          <p className="small">{danger.map((w) => w.text).join(' ')} Save anyway?</p>
          <span className="signout-actions">
            <button className="btn" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button className="btn danger" disabled={busy} onClick={() => void save()}>
              Save anyway
            </button>
          </span>
        </div>
      )}
      <div className="ci-actions">
        {!applied && !dirty && !status && (
          <span className="muted-text small">Saved, but the workspace has not taken it yet.</span>
        )}
        {status && !dirty && <span className="muted-text small">{status}</span>}
        {dirty && (
          <button className="btn" onClick={() => edit(saved)}>
            Discard
          </button>
        )}
        {!confirming && (
          <button className="btn primary" disabled={!dirty || busy} onClick={() => void save()}>
            Save
          </button>
        )}
      </div>
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
