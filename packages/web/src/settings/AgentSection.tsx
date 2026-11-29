import { useEffect, useState } from 'react';
import {
  AGENT_EFFORTS,
  AGENT_MODES,
  AGENT_MODE_LABELS,
  AgentRule,
  type AgentSettings,
  type AgentStatus,
} from '@mindxyz/shared';
import { SpendingChart } from '../agent/CostMeter';
import { loadStatus, useAgent } from '../agent/store';
import { ProvidersSection } from './ProvidersSection';
import { api } from '../api/endpoints';
import { errorMessage } from '../store';

const CAPS: { key: keyof AgentSettings['caps']; label: string; step: number }[] = [
  { key: 'maxUsdPerRun', label: 'Max $ per run', step: 0.5 },
  { key: 'maxUsdPerDay', label: 'Max $ per day', step: 1 },
  { key: 'maxRequestsPerRun', label: 'Max model requests per run', step: 1 },
  { key: 'maxTokensPerRun', label: 'Max tokens per run', step: 100_000 },
];

/** The built-in agent's model, limits and rules (kept on the server). */
export function AgentSection() {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [draft, setDraft] = useState<AgentSettings | null>(null);
  const [rule, setRule] = useState('');
  const [ruleAction, setRuleAction] = useState<AgentRule['action']>('ask');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api.agentStatus().then(
      (s) => {
        setStatus(s);
        setDraft(s.settings);
      },
      (err: unknown) => setError(errorMessage(err)),
    );
  }, []);

  if (!draft || !status) {
    return (
      <section className="settings-section" aria-labelledby="agent-title">
        <h4 id="agent-title">Agent</h4>
        {error && <p className="error small">{error}</p>}
      </section>
    );
  }

  const save = async (next: AgentSettings) => {
    setDraft(next);
    setSaved(false);
    try {
      const res = await api.agentSettings(next);
      setDraft(res.settings);
      useAgent.setState((s) =>
        s.status ? { status: { ...s.status, settings: res.settings } } : {},
      );
      // The model list follows the providers' settings: refresh it here and in the panel.
      if (next.providers !== draft.providers) {
        setStatus(await api.agentStatus());
        void loadStatus();
      }
      setError('');
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const addRule = () => {
    const parsed = AgentRule.safeParse({ action: ruleAction, pattern: rule });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Invalid rule');
      return;
    }
    setRule('');
    void save({ ...draft, rules: [...draft.rules, parsed.data] });
  };

  return (
    <section className="settings-section" aria-labelledby="agent-title">
      <h4 id="agent-title">Agent</h4>
      <p className="muted-text small">
        The agent panel (✦) runs on this server with Claude (<code>ANTHROPIC_API_KEY</code>), Gemini
        (<code>GEMINI_API_KEY</code>) or an OpenAI-compatible server, set up below; keys go under
        API keys
        {status.hasKey ? '' : ' (none is usable yet)'}. Costs are estimates from list prices; each
        provider's console has the real bill.
      </p>
      <label className="setting">
        <span>Model for new conversations</span>
        <select
          aria-label="Default agent model"
          value={draft.model}
          onChange={(e) => void save({ ...draft, model: e.target.value })}
        >
          {status.models.map((m) => (
            <option key={m.key} value={m.key}>
              {m.label}
              {m.ready ? '' : ' (needs key)'}
            </option>
          ))}
        </select>
      </label>
      <label className="setting">
        <span>
          Effort <span className="muted-text small">— more thinking costs more</span>
        </span>
        <select
          aria-label="Agent effort"
          value={draft.effort}
          onChange={(e) =>
            void save({ ...draft, effort: e.target.value as AgentSettings['effort'] })
          }
        >
          {AGENT_EFFORTS.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
      </label>
      <label className="setting">
        <span>Mode for new sessions</span>
        <select
          aria-label="Default agent mode"
          value={draft.defaultMode}
          onChange={(e) =>
            void save({ ...draft, defaultMode: e.target.value as AgentSettings['defaultMode'] })
          }
        >
          {AGENT_MODES.filter((m) => m !== 'auto' || draft.allowAuto).map((m) => (
            <option key={m} value={m}>
              {AGENT_MODE_LABELS[m]}
            </option>
          ))}
        </select>
      </label>
      <label className="setting check">
        <input
          type="checkbox"
          checked={draft.allowAuto}
          onChange={(e) =>
            void save({
              ...draft,
              allowAuto: e.target.checked,
              defaultMode:
                !e.target.checked && draft.defaultMode === 'auto' ? 'manual' : draft.defaultMode,
            })
          }
        />
        <span>Allow Auto mode</span>
      </label>
      {draft.allowAuto && (
        <p className="settings-note small" role="note">
          In Auto mode the agent runs commands without asking. A command can do anything the
          terminal user can, and cannot be undone. Rules below are guardrails, not a security
          boundary.
        </p>
      )}

      <label className="setting check">
        <input
          type="checkbox"
          checked={draft.compaction.enabled}
          onChange={(e) =>
            void save({ ...draft, compaction: { ...draft.compaction, enabled: e.target.checked } })
          }
        />
        <span>Summarize long conversations</span>
      </label>
      {draft.compaction.enabled && (
        <label className="setting">
          <span>
            Summarize at <span className="muted-text small">— tokens, 50,000 to 900,000</span>
          </span>
          <input
            type="number"
            className="agent-compact-at"
            aria-label="Summarize at (tokens)"
            min={50_000}
            max={900_000}
            step={10_000}
            defaultValue={draft.compaction.triggerTokens}
            onBlur={(e) => {
              const v = Math.round(Number(e.target.value));
              if (!Number.isFinite(v) || v === draft.compaction.triggerTokens) return;
              if (v < 50_000 || v > 900_000) {
                setError('Summarize at: between 50,000 and 900,000 tokens');
                return;
              }
              void save({ ...draft, compaction: { ...draft.compaction, triggerTokens: v } });
            }}
          />
        </label>
      )}
      <p className="muted-text small">
        When a conversation reaches that size, Claude summarizes the earlier part on the server and
        goes on from the summary. Each request then costs less; details from before the summary can
        be lost. Off: conversations grow to the model&apos;s 1M-token window, and every request pays
        for all of it.
      </p>

      <ProvidersSection
        providers={draft.providers}
        models={status.models}
        defaultModel={draft.model}
        onSave={(providers) => void save({ ...draft, providers })}
        onError={setError}
      />

      <p className="small">Spending</p>
      <SpendingChart />

      <p className="small">Limits</p>
      <div className="agent-caps">
        {CAPS.map((c) => (
          <label key={c.key} className="small">
            <span>{c.label}</span>
            <input
              type="number"
              min={c.step}
              step={c.step}
              defaultValue={draft.caps[c.key]}
              aria-label={c.label}
              onBlur={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0 && v !== draft.caps[c.key]) {
                  void save({ ...draft, caps: { ...draft.caps, [c.key]: v } });
                }
              }}
            />
          </label>
        ))}
      </div>

      <p className="small">Rules</p>
      <p className="muted-text small">
        <code>tool(pattern)</code>, for example <code>run_command(git status*)</code>,{' '}
        <code>write_file(docs/**)</code> or <code>delete</code>. Deny beats ask beats allow. Allow
        rules never match commands that chain or redirect (<code>;</code> <code>&amp;&amp;</code>{' '}
        <code>|</code> <code>&gt;</code>). Rules are guardrails: a command can do the same thing in
        ways a pattern does not foresee.
      </p>
      {draft.rules.length > 0 && (
        <ul className="agent-rules">
          {draft.rules.map((r, i) => (
            <li key={`${r.action}:${r.pattern}`}>
              <span className={`chip${r.action === 'deny' ? ' strong' : ''}`}>{r.action}</span>
              <code>{r.pattern}</code>
              <button
                className="btn small"
                aria-label={`Remove rule ${r.action} ${r.pattern}`}
                onClick={() =>
                  void save({ ...draft, rules: draft.rules.filter((_, j) => j !== i) })
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="agent-rule-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (rule.trim()) addRule();
        }}
      >
        <select
          aria-label="Rule action"
          value={ruleAction}
          onChange={(e) => setRuleAction(e.target.value as AgentRule['action'])}
        >
          <option value="allow">allow</option>
          <option value="ask">ask</option>
          <option value="deny">deny</option>
        </select>
        <input
          aria-label="Rule pattern"
          placeholder="run_command(npm test*)"
          value={rule}
          maxLength={500}
          onChange={(e) => setRule(e.target.value)}
        />
        <button className="btn small" type="submit" disabled={!rule.trim()}>
          Add
        </button>
      </form>
      {saved && !error && <p className="muted-text small">Saved.</p>}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
