import { useEffect, useState } from 'react';
import { SECRET_NAME_RE, type AuditEntry, type SecretsResponse } from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { errorMessage } from '../store';

const dateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });

/**
 * API keys and tokens kept on the server (for model providers and, later, MCP). They can be added,
 * replaced and removed here, but the browser never gets a value back.
 */
export function SecretsSection() {
  const [data, setData] = useState<SecretsResponse | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () =>
    api.secrets().then(
      (d) => {
        setData(d);
        setError('');
      },
      (err: unknown) => setError(errorMessage(err)),
    );
  useEffect(() => {
    void load();
  }, []);

  const nameOk = SECRET_NAME_RE.test(name);
  const save = async () => {
    setBusy(true);
    try {
      await api.setSecret(name, value);
      setName('');
      setValue('');
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (n: string) => {
    try {
      await api.deleteSecret(n);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <section className="settings-section" aria-labelledby="secrets-title">
      <h4 id="secrets-title">API keys</h4>
      <p className="muted-text small">
        Stored on the server, never shown again in the browser. The agent uses ANTHROPIC_API_KEY to
        call Claude.
      </p>
      {data && !data.isolated && (
        <p className="settings-note small" role="note">
          Terminals run as the same user as the server here, so they could read stored keys. A
          deployment (Docker or systemd) keeps them out of reach.
        </p>
      )}
      {data && !data.persistent && (
        <p className="settings-note small" role="note">
          No data folder is set: keys are lost when the server restarts.
        </p>
      )}
      {data && data.secrets.length > 0 && (
        <ul className="secret-list">
          {data.secrets.map((s) => (
            <li key={s.name}>
              <code>{s.name}</code>
              <span className="muted-text small">
                {s.hint} · {dateTime(s.updatedAt)}
              </span>
              <button
                className="btn small"
                onClick={() => {
                  setName(s.name);
                  setValue('');
                }}
              >
                Replace
              </button>
              <button className="btn small danger" onClick={() => void remove(s.name)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="secret-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (nameOk && value.trim()) void save();
        }}
      >
        <input
          aria-label="Key name"
          placeholder="ANTHROPIC_API_KEY"
          value={name}
          autoCapitalize="characters"
          spellCheck={false}
          onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))}
        />
        <input
          aria-label="Key value"
          type="password"
          placeholder="Value"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <button className="btn" type="submit" disabled={busy || !nameOk || !value.trim()}>
          Save key
        </button>
      </form>
      {error && <p className="error small">{error}</p>}
    </section>
  );
}

function describe(e: AuditEntry): string {
  const d = e.detail ?? {};
  const pick = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : null);
  if (pick('command')) return `ran ${pick('command')} (exit ${String(d.exitCode ?? '–')})`;
  if (pick('from')) return `${pick('from')} → ${pick('to')}`;
  return pick('path') ?? pick('name') ?? pick('dir') ?? '';
}

/** The last changes made through the IDE, from the server's audit log. */
export function ActivitySection() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState('');

  return (
    <details
      className="settings-section"
      onToggle={(e) => {
        if (!(e.currentTarget as HTMLDetailsElement).open) return;
        api.audit(40).then(
          (r) => setEntries(r.entries),
          (err: unknown) => setError(errorMessage(err)),
        );
      }}
    >
      <summary>Recent activity</summary>
      {error && <p className="error small">{error}</p>}
      {entries?.length === 0 && <p className="muted-text small">Nothing recorded yet.</p>}
      {entries && entries.length > 0 && (
        <ol className="audit-list">
          {entries.map((e, i) => (
            <li key={`${e.ts}-${i}`} className={e.status >= 400 ? 'failed' : ''}>
              <span className="muted-text">{dateTime(e.ts)}</span>
              {e.actor?.kind === 'token' && (
                <span className="chip" title="An AI client with an access token">
                  {e.actor.name}
                </span>
              )}
              {e.actor?.kind === 'agent' && (
                <span className="chip" title={`The agent, session "${e.actor.name}"`}>
                  ✦ agent
                </span>
              )}
              <code>
                {e.method === 'TOOL'
                  ? e.path.replace(/^tool\//, '')
                  : `${e.method} ${e.path.replace(/^\/api\//, '')}`}
              </code>
              <span className="audit-detail">{describe(e)}</span>
              {e.status >= 400 && <span className="error">{e.status}</span>}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
