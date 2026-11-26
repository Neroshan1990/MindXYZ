import { useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { login } from '../session';
import { useStore } from '../store';

export function LoginPage() {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resuming = useStore((s) => s.tabs.length > 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(password);
    } catch (err) {
      setPassword('');
      if (err instanceof ApiError) {
        setError(
          err.status === 429 ? 'Too many attempts. Wait a minute and try again.' : err.message,
        );
      } else {
        setError('Cannot reach the server.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <div className="login-brand">
          <img src="/favicon.svg" alt="" width={36} height={36} />
          <h1>MindXYZ</h1>
        </div>
        <p className="muted-text">
          {resuming
            ? 'Your session expired. Log in again to continue; unsaved changes are kept.'
            : 'Log in to your workspace.'}
        </p>
        {/* A hidden username field helps password managers file the entry. */}
        <input type="text" name="username" autoComplete="username" value="owner" readOnly hidden />
        <label>
          <span className="label">Password</span>
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="btn primary" type="submit" disabled={busy || !password}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
      </form>
    </div>
  );
}
