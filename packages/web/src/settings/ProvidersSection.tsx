import { useState } from 'react';
import {
  ProviderModel,
  modelKey,
  openaiNeedsKey,
  type AgentModelInfo,
  type AgentProviders,
} from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { errorMessage } from '../store';

type Kind = 'gemini' | 'openai';

const PRESETS = [
  { label: 'OpenAI', url: 'https://api.openai.com/v1' },
  { label: 'Ollama', url: 'http://localhost:11434/v1' },
  { label: 'LM Studio', url: 'http://localhost:1234/v1' },
];

const NUMBERS: {
  key: 'input' | 'cachedInput' | 'output' | 'context';
  label: string;
  step: number;
}[] = [
  { key: 'input', label: '$ in', step: 0.05 },
  { key: 'cachedInput', label: '$ cached', step: 0.01 },
  { key: 'output', label: '$ out', step: 0.05 },
  { key: 'context', label: 'Context', step: 1024 },
];

/** One provider's models: prices per million tokens and context window, each editable. */
function ModelList({
  kind,
  list,
  defaultModel,
  suggestions,
  onChange,
  onError,
}: {
  kind: Kind;
  list: ProviderModel[];
  defaultModel: string;
  suggestions: string[];
  onChange: (next: ProviderModel[]) => void;
  onError: (msg: string) => void;
}) {
  const [id, setId] = useState('');
  const set = (i: number, patch: Partial<ProviderModel>) => {
    const next = list.map((m, j) => (j === i ? { ...m, ...patch } : m));
    const parsed = ProviderModel.safeParse(next[i]);
    if (!parsed.success) return onError(parsed.error.issues[0]?.message ?? 'Invalid value');
    onChange(next);
  };
  const add = () => {
    const name = id.trim();
    if (!name) return;
    if (list.some((m) => m.id === name)) return onError(`${name} is already in the list`);
    const parsed = ProviderModel.safeParse({
      id: name,
      input: 0,
      cachedInput: 0,
      output: 0,
      context: kind === 'gemini' ? 1_048_576 : 32_768,
    });
    if (!parsed.success) return onError(parsed.error.issues[0]?.message ?? 'Invalid model name');
    setId('');
    onChange([...list, parsed.data]);
  };
  const listId = `${kind}-model-names`;

  return (
    <>
      {list.length === 0 && <p className="muted-text small">No models yet.</p>}
      <ul className="provider-models">
        {list.map((m, i) => {
          const isDefault = defaultModel === modelKey(kind, m.id);
          return (
            <li key={m.id} className="provider-model">
              <div className="provider-model-head">
                <code>{m.id}</code>
                <button
                  className="btn small"
                  aria-label={`Remove ${m.id}`}
                  disabled={isDefault}
                  title={
                    isDefault ? 'It is the model for new conversations; pick another first' : ''
                  }
                  onClick={() => onChange(list.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              </div>
              <div className="provider-model-fields">
                {NUMBERS.map((f) => (
                  <label key={f.key} className="small">
                    <span>{f.label}</span>
                    <input
                      type="number"
                      min={f.key === 'context' ? 1000 : 0}
                      step={f.step}
                      defaultValue={m[f.key]}
                      aria-label={`${m.id} ${f.label}`}
                      onBlur={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v) && v !== m[f.key])
                          set(i, { [f.key]: f.key === 'context' ? Math.round(v) : v });
                      }}
                    />
                  </label>
                ))}
                {kind === 'openai' && (
                  <label className="small provider-effort">
                    <input
                      type="checkbox"
                      checked={m.effort === true}
                      onChange={(e) => set(i, { effort: e.target.checked })}
                    />
                    <span>Send effort</span>
                  </label>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <form
        className="agent-rule-form"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <input
          aria-label={kind === 'gemini' ? 'Add a Gemini model' : 'Add an OpenAI-compatible model'}
          placeholder={kind === 'gemini' ? 'gemini-4-hydrogen' : 'gpt-5.4 or llama3.1:8b'}
          value={id}
          list={suggestions.length ? listId : undefined}
          maxLength={160}
          onChange={(e) => setId(e.target.value)}
        />
        {suggestions.length > 0 && (
          <datalist id={listId}>
            {suggestions.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        )}
        <button className="btn small" type="submit" disabled={!id.trim()}>
          Add
        </button>
      </form>
    </>
  );
}

/** Gemini and OpenAI-compatible models (Claude's are built in). */
export function ProvidersSection({
  providers,
  models,
  defaultModel,
  onSave,
  onError,
}: {
  providers: AgentProviders;
  models: AgentModelInfo[];
  defaultModel: string;
  onSave: (next: AgentProviders) => void;
  onError: (msg: string) => void;
}) {
  const [url, setUrl] = useState(providers.openai.baseUrl);
  const [names, setNames] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const geminiReady = models.some((m) => m.provider === 'gemini' && m.ready);
  const needsKey = openaiNeedsKey(providers.openai.baseUrl);

  const saveUrl = (next: string) => {
    const v = next.trim().replace(/\/+$/, '');
    setUrl(v);
    if (v === providers.openai.baseUrl) return;
    if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(v))
      return onError('Base URL: an http:// or https:// URL');
    onSave({ ...providers, openai: { ...providers.openai, baseUrl: v } });
  };
  const load = async () => {
    setLoading(true);
    try {
      const r = await api.agentOpenAIModels(url);
      setNames(r.models);
      onError(r.models.length ? '' : 'The server lists no models');
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="providers">
      <p className="small">Other providers</p>
      <p className="muted-text small">
        Pick these models per conversation in the Agent panel. What you share with the agent (files
        it reads, command output) goes to the provider you pick. Prices are US dollars per million
        tokens, for the cost estimates and limits; check them against the provider&apos;s price
        list. Summarizing long conversations is Claude-only: other models send the whole
        conversation each time.
      </p>

      <details className="provider" open>
        <summary>
          Google Gemini{' '}
          <span className="muted-text small">
            {providers.gemini.models.length === 0
              ? ''
              : geminiReady
                ? '· key set'
                : '· add GEMINI_API_KEY under API keys'}
          </span>
        </summary>
        <ModelList
          kind="gemini"
          list={providers.gemini.models}
          defaultModel={defaultModel}
          suggestions={[]}
          onChange={(list) => onSave({ ...providers, gemini: { models: list } })}
          onError={onError}
        />
      </details>

      <details className="provider" open>
        <summary>OpenAI-compatible (OpenAI, Ollama, LM Studio)</summary>
        <label className="setting">
          <span>Base URL</span>
          <input
            aria-label="OpenAI-compatible base URL"
            value={url}
            maxLength={500}
            onChange={(e) => setUrl(e.target.value)}
            onBlur={(e) => saveUrl(e.target.value)}
          />
        </label>
        <div className="row provider-presets">
          {PRESETS.map((p) => (
            <button key={p.label} className="btn small" onClick={() => saveUrl(p.url)}>
              {p.label}
            </button>
          ))}
          <button className="btn small" disabled={loading} onClick={() => void load()}>
            {loading ? 'Loading…' : 'Load models'}
          </button>
        </div>
        <p className="muted-text small">
          {needsKey
            ? 'OpenAI needs OPENAI_API_KEY under API keys.'
            : 'A server on your machine or network usually needs no key (OPENAI_API_KEY is sent if set).'}{' '}
          If MindXYZ runs in Docker, a server on the same computer is at{' '}
          <code>http://host.docker.internal:11434/v1</code> (Ollama) or <code>:1234/v1</code> (LM
          Studio), not <code>localhost</code>.
        </p>
        <ModelList
          kind="openai"
          list={providers.openai.models}
          defaultModel={defaultModel}
          suggestions={names.filter((n) => !providers.openai.models.some((m) => m.id === n))}
          onChange={(list) =>
            onSave({ ...providers, openai: { ...providers.openai, models: list } })
          }
          onError={onError}
        />
      </details>
    </div>
  );
}
