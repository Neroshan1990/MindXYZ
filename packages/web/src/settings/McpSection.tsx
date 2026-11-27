import { useEffect, useState } from 'react';
import type { CreateTokenResponse, TokenInfo, TokenScope } from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { errorMessage } from '../store';

const SCOPES: { id: TokenScope; label: string; hint: string }[] = [
  { id: 'read', label: 'Read', hint: 'list, read and search files; git status and diff' },
  { id: 'edit', label: 'Edit', hint: 'create, change, move and delete files' },
  {
    id: 'execute',
    label: 'Run commands',
    hint: 'any command, as the terminal user: as powerful as a shell',
  },
  { id: 'ui', label: 'Show in IDE', hint: 'open a file in your browser tabs' },
];

const EXPIRY: { days: number | null; label: string }[] = [
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 90, label: '90 days' },
  { days: 365, label: '1 year' },
  { days: null, label: 'Never' },
];

const date = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : null;

function copy(text: string, setCopied: (v: string) => void, what: string) {
  navigator.clipboard?.writeText(text).then(
    () => setCopied(what),
    () => setCopied(''),
  );
}

/** Shown once after creating a token: the token and how to connect with it. */
function NewToken({ created, onDone }: { created: CreateTokenResponse; onDone: () => void }) {
  const [copied, setCopied] = useState('');
  const origin = window.location.origin;
  const claudeCode = `claude mcp add --transport http mindxyz ${origin}/mcp --header "Authorization: Bearer ${created.token}"`;
  const desktop = JSON.stringify(
    {
      mcpServers: {
        mindxyz: {
          command: 'node',
          args: ['/path/to/mindxyz-mcp.cjs'],
          env: { MINDXYZ_URL: origin, MINDXYZ_TOKEN: created.token },
        },
      },
    },
    null,
    2,
  );
  return (
    <div className="new-token" role="status">
      <p>
        <b>Copy this token now.</b> It is shown only once; MindXYZ keeps only a fingerprint of it.
      </p>
      <div className="token-row">
        <code className="token-value">{created.token}</code>
        <button className="btn small" onClick={() => copy(created.token, setCopied, 'token')}>
          {copied === 'token' ? 'Copied' : 'Copy'}
        </button>
      </div>
      <p className="small">Claude Code:</p>
      <div className="token-row">
        <code className="token-snippet">{claudeCode}</code>
        <button className="btn small" onClick={() => copy(claudeCode, setCopied, 'cc')}>
          {copied === 'cc' ? 'Copied' : 'Copy'}
        </button>
      </div>
      <p className="small">
        Claude Desktop and other clients that start local programs: download{' '}
        <a href="/mindxyz-mcp.cjs" download>
          mindxyz-mcp.cjs
        </a>{' '}
        (needs Node.js) and add to their config:
      </p>
      <div className="token-row">
        <pre className="token-snippet">{desktop}</pre>
        <button className="btn small" onClick={() => copy(desktop, setCopied, 'desktop')}>
          {copied === 'desktop' ? 'Copied' : 'Copy'}
        </button>
      </div>
      <button className="btn" onClick={onDone}>
        Done
      </button>
    </div>
  );
}

/** Access tokens that let AI clients use the workspace through MCP. */
export function McpSection() {
  const [tokens, setTokens] = useState<TokenInfo[] | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<TokenScope[]>(['read']);
  const [days, setDays] = useState<number | null>(90);
  const [created, setCreated] = useState<CreateTokenResponse | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () =>
    api.tokens().then(
      (r) => {
        setTokens(r.tokens);
        setError('');
      },
      (err: unknown) => setError(errorMessage(err)),
    );
  useEffect(() => {
    void load();
  }, []);

  const toggle = (s: TokenScope) =>
    setScopes((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));

  const create = async () => {
    setBusy(true);
    try {
      const res = await api.createToken({ name: name.trim(), scopes, expiresInDays: days });
      setCreated(res);
      setName('');
      setScopes(['read']);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    try {
      await api.revokeToken(id);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <section className="settings-section" aria-labelledby="mcp-title">
      <h4 id="mcp-title">AI clients (MCP)</h4>
      <p className="muted-text small">
        Let an AI client such as Claude Code work in this workspace. Each token allows only what you
        tick, and stops working the moment you revoke it. Everything it does is in Recent activity.
      </p>
      {created && <NewToken created={created} onDone={() => setCreated(null)} />}
      {tokens && tokens.length > 0 && (
        <ul className="token-list">
          {tokens.map((t) => (
            <li key={t.id}>
              <span className="token-name">{t.name}</span>
              <span className="scope-chips">
                {t.scopes.map((s) => (
                  <span key={s} className={`chip${s === 'execute' ? ' strong' : ''}`}>
                    {SCOPES.find((x) => x.id === s)?.label ?? s}
                  </span>
                ))}
              </span>
              <span className="muted-text small">
                {t.expiresAt ? `expires ${date(t.expiresAt)}` : 'never expires'} ·{' '}
                {t.lastUsedAt ? `used ${date(t.lastUsedAt)}` : 'not used yet'}
              </span>
              <button className="btn small danger" onClick={() => void revoke(t.id)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {!created && (
        <form
          className="token-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && scopes.length) void create();
          }}
        >
          <input
            aria-label="Token name"
            placeholder="Name, e.g. Claude Code on laptop"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
          />
          <fieldset className="scope-picks">
            <legend className="small muted-text">Allowed</legend>
            {SCOPES.map((s) => (
              <label key={s.id} className="setting check">
                <input
                  type="checkbox"
                  checked={scopes.includes(s.id)}
                  onChange={() => toggle(s.id)}
                />
                <span>
                  {s.label} <span className="muted-text small">— {s.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          {scopes.includes('execute') && (
            <p className="settings-note small" role="note">
              With Run commands the client can do anything the terminal user can, including reading
              every file and changing anything outside the workspace that user may change.
            </p>
          )}
          <label className="setting">
            <span>Expires after</span>
            <select
              aria-label="Expires after"
              value={days === null ? 'never' : String(days)}
              onChange={(e) => setDays(e.target.value === 'never' ? null : Number(e.target.value))}
            >
              {EXPIRY.map((x) => (
                <option key={x.label} value={x.days === null ? 'never' : String(x.days)}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
          <button
            className="btn"
            type="submit"
            disabled={busy || !name.trim() || scopes.length === 0}
          >
            Create token
          </button>
        </form>
      )}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
