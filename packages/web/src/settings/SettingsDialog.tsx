import { useState } from 'react';
import { create } from 'zustand';
import { api } from '../api/endpoints';
import { resetSettings, updateSettings, useSettings, type Settings } from '../settings';
import { setState, useStore } from '../store';
import { registerOverlay } from '../ui/overlays';
import { AgentSection } from './AgentSection';
import { CodeIntelSection } from './CodeIntelSection';
import { McpSection } from './McpSection';
import { ActivitySection, SecretsSection } from './ServerSections';

const useOpen = create<{ open: boolean }>()(() => ({ open: false }));
export const openSettings = () => useOpen.setState({ open: true });
const close = () => useOpen.setState({ open: false });
/** Called each time the Settings dialog closes (settings may have changed). */
export const onSettingsClosed = (listener: () => void) =>
  useOpen.subscribe((s, prev) => {
    if (prev.open && !s.open) listener();
  });

registerOverlay({
  priority: 10,
  isOpen: () => useOpen.getState().open,
  close,
  subscribe: useOpen.subscribe,
});

const SIZES = [11, 12, 13, 14, 15, 16, 18, 20];

function SizeSelect({
  value,
  onChange,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
}) {
  return (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
    >
      <option value="">Automatic</option>
      {SIZES.map((n) => (
        <option key={n} value={n}>
          {n}px
        </option>
      ))}
    </select>
  );
}

/** "Log out other devices": for a lost phone or a shared computer you forgot to log out of. */
function SignOutOthers() {
  const [state, setStateLocal] = useState<'idle' | 'confirm' | 'busy' | 'done' | 'error'>('idle');
  const run = async () => {
    setStateLocal('busy');
    try {
      await api.logoutOthers();
      setStateLocal('done');
    } catch {
      setStateLocal('error');
    }
  };
  return (
    <div className="setting signout-others">
      <span>
        {state === 'done'
          ? 'Every other device is signed out.'
          : state === 'error'
            ? 'Could not sign out other devices.'
            : 'Sign out every other browser and device using this IDE.'}
      </span>
      {state === 'confirm' ? (
        <span className="signout-actions">
          <button className="btn" onClick={() => setStateLocal('idle')}>
            Cancel
          </button>
          <button className="btn danger" onClick={() => void run()}>
            Sign them out
          </button>
        </span>
      ) : (
        <button
          className="btn"
          disabled={state === 'busy'}
          onClick={() => setStateLocal('confirm')}
        >
          Log out other devices
        </button>
      )}
    </div>
  );
}

export function SettingsDialog() {
  const open = useOpen((s) => s.open);
  const s = useSettings();
  const wrap = useStore((st) => st.wrap);
  if (!open) return null;

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    updateSettings({ [key]: value });

  return (
    <div className="overlay" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className="dialog settings"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onKeyDown={(e) => e.key === 'Escape' && close()}
      >
        <h3 id="settings-title">Settings</h3>
        <label className="setting">
          <span>Theme</span>
          <select
            value={s.theme}
            onChange={(e) => set('theme', e.target.value as Settings['theme'])}
            autoFocus
          >
            <option value="system">Match system</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        <label className="setting">
          <span>Editor font size</span>
          <SizeSelect value={s.editorFontSize} onChange={(v) => set('editorFontSize', v)} />
        </label>
        <label className="setting">
          <span>Terminal font size</span>
          <SizeSelect value={s.terminalFontSize} onChange={(v) => set('terminalFontSize', v)} />
        </label>
        <label className="setting">
          <span>Tab size</span>
          <select value={s.tabSize} onChange={(e) => set('tabSize', Number(e.target.value))}>
            {[2, 4, 8].map((n) => (
              <option key={n} value={n}>
                {n} spaces
              </option>
            ))}
          </select>
        </label>
        <label className="setting check">
          <input
            type="checkbox"
            checked={wrap}
            onChange={(e) => setState({ wrap: e.target.checked })}
          />
          <span>Wrap long lines in the editor</span>
        </label>
        <label className="setting check">
          <input
            type="checkbox"
            checked={s.showHidden}
            onChange={(e) => set('showHidden', e.target.checked)}
          />
          <span>Show hidden files (dotfiles) in the explorer</span>
        </label>
        <p className="muted-text small">
          Settings are stored in this browser. Shortcuts: Ctrl+P go to file · Ctrl+Shift+F search ·
          Ctrl+Shift+B run task · Ctrl+` terminal · Ctrl+S save
        </p>
        <SignOutOthers />
        <SecretsSection />
        <AgentSection />
        <CodeIntelSection />
        <McpSection />
        <ActivitySection />
        <div className="dialog-actions">
          <button className="btn" onClick={resetSettings}>
            Reset
          </button>
          <button className="btn primary" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
