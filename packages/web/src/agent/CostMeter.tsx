import { useEffect, useState } from 'react';
import {
  AGENT_MODEL_CONTEXT,
  type AgentCaps,
  type AgentModel,
  type AgentSpendingResponse,
  type AgentUsage,
} from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { errorMessage } from '../store';

export const usd = (n: number) => (n < 0.01 && n > 0 ? '<$0.01' : `$${n.toFixed(2)}`);
export const tokens = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);
export const totalTokens = (u: AgentUsage) =>
  u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;

type Level = 'ok' | 'near' | 'over';
const levelOf = (ratio: number): Level => (ratio >= 1 ? 'over' : ratio >= 0.8 ? 'near' : 'ok');

/** One row of a meter list: a name, a figure and a bar against a limit. */
function MeterRow({
  name,
  value,
  limit,
  figure,
}: {
  name: string;
  value: number;
  limit: number;
  figure: string;
}) {
  const ratio = limit > 0 ? value / limit : 0;
  const level = levelOf(ratio);
  return (
    <div className="meter-row" data-level={level}>
      <span className="meter-name">{name}</span>
      <span className="meter-figure">
        {figure}
        {/* Never color alone: the state is written out too. */}
        {level !== 'ok' && (
          <span className="meter-flag">
            {level === 'over' ? 'limit reached' : 'near the limit'}
          </span>
        )}
      </span>
      <div
        className="meter-track"
        role="meter"
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={Math.min(value, limit)}
        aria-valuetext={figure}
      >
        <div className="meter-fill" style={{ width: `${Math.min(100, ratio * 100)}%` }} />
      </div>
    </div>
  );
}

export interface MeterData {
  run: AgentUsage;
  session: AgentUsage;
  todayUsd: number;
  context: number;
}

/** What the open conversation has cost, against the limits in Settings → Agent. */
export function CostPanel({
  data,
  caps,
  model,
  running,
  compactAt,
}: {
  data: MeterData;
  caps: AgentCaps;
  model: AgentModel;
  running: boolean;
  /** Where the API summarizes the conversation (Settings → Agent); null when it never does. */
  compactAt: number | null;
}) {
  const { run, session } = data;
  // The conversation is summarized before it fills the window, so that is the limit that matters.
  const window = compactAt ?? AGENT_MODEL_CONTEXT[model];
  const prompt = session.inputTokens + session.cacheReadTokens + session.cacheWriteTokens;
  const cached = prompt > 0 ? Math.round((session.cacheReadTokens / prompt) * 100) : 0;
  return (
    <section className="agent-meter" aria-label="Cost and limits">
      <p className="meter-group small">{running ? 'This run' : 'Last run'}</p>
      <div className="meter-list">
        <MeterRow
          name="Cost"
          value={run.usd}
          limit={caps.maxUsdPerRun}
          figure={`${usd(run.usd)} of $${caps.maxUsdPerRun}`}
        />
        <MeterRow
          name="Requests"
          value={run.requests}
          limit={caps.maxRequestsPerRun}
          figure={`${run.requests} of ${caps.maxRequestsPerRun}`}
        />
        <MeterRow
          name="Tokens"
          value={totalTokens(run)}
          limit={caps.maxTokensPerRun}
          figure={`${tokens(totalTokens(run))} of ${tokens(caps.maxTokensPerRun)}`}
        />
      </div>
      <div className="meter-list">
        <MeterRow
          name="Today"
          value={data.todayUsd}
          limit={caps.maxUsdPerDay}
          figure={`${usd(data.todayUsd)} of $${caps.maxUsdPerDay}`}
        />
        <MeterRow
          name="Context"
          value={data.context}
          limit={window}
          figure={`${tokens(data.context)} of ${tokens(window)}`}
        />
      </div>
      <p className="meter-group small">This conversation</p>
      <dl className="meter-split small">
        <div>
          <dt>Cost</dt>
          <dd>{usd(session.usd)}</dd>
        </div>
        <div>
          <dt>Requests</dt>
          <dd>{session.requests}</dd>
        </div>
        <div>
          <dt>Input</dt>
          <dd>{tokens(session.inputTokens)}</dd>
        </div>
        <div>
          <dt>Cache writes</dt>
          <dd>{tokens(session.cacheWriteTokens)}</dd>
        </div>
        <div>
          <dt>Cache reads</dt>
          <dd>{tokens(session.cacheReadTokens)}</dd>
        </div>
        <div>
          <dt>Output</dt>
          <dd>{tokens(session.outputTokens)}</dd>
        </div>
      </dl>
      <p className="muted-text small meter-note">
        {cached > 0 && `${cached}% of the input came from the prompt cache. `}
        {compactAt !== null && `Long conversations are summarized at ${tokens(compactAt)} tokens. `}
        Estimates from list prices. Limits and spending by day: Settings → Agent.
      </p>
    </section>
  );
}

const dayLabel = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

/** Spending per day for the last 30 days: one series of columns, the daily cap as a line. */
export function SpendingChart() {
  const [data, setData] = useState<AgentSpendingResponse | null>(null);
  const [error, setError] = useState('');
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    api.agentSpending().then(setData, (err: unknown) => setError(errorMessage(err)));
  }, []);

  if (error) return <p className="error small">{error}</p>;
  if (!data) return null;

  const max = Math.max(...data.days.map((d) => d.usd), 0);
  const total = data.days.reduce((a, d) => a + d.usd, 0);
  // Scale to the spending, so cents stay visible; the cap line shows when it fits.
  const top = max > 0 ? max * 1.15 : 1;
  const capInView = data.maxUsdPerDay <= top;
  const shown = hover === null ? null : data.days[hover];

  return (
    <div className="spend">
      <p className="small spend-head">
        Last 30 days: <strong>{usd(total)}</strong> · today <strong>{usd(data.todayUsd)}</strong>
        {!capInView && (
          <span className="muted-text"> · daily limit ${data.maxUsdPerDay}, above this scale</span>
        )}
      </p>
      <div className="spend-plot" onPointerLeave={() => setHover(null)}>
        <span className="spend-axis small muted-text">{max > 0 ? usd(max) : '$0'}</span>
        {capInView && (
          <div
            className="spend-cap"
            style={{ bottom: `${(data.maxUsdPerDay / top) * 100}%` }}
            aria-hidden="true"
          >
            <span className="small">limit ${data.maxUsdPerDay}</span>
          </div>
        )}
        <div className="spend-cols">
          {data.days.map((d, i) => (
            <div
              key={d.day}
              className={`spend-col${hover === i ? ' active' : ''}`}
              tabIndex={0}
              aria-label={`${dayLabel(d.day)}: ${usd(d.usd)}`}
              onPointerEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
            >
              {d.usd > 0 && (
                <div className="spend-bar" style={{ height: `${(d.usd / top) * 100}%` }} />
              )}
            </div>
          ))}
        </div>
        {shown && hover !== null && (
          <div
            className="spend-tip small"
            role="status"
            style={{
              left: `${((hover + 0.5) / data.days.length) * 100}%`,
              // Near the edges, open towards the middle so it stays inside the chart.
              transform: `translateX(${hover < 5 ? '-15%' : hover >= data.days.length - 5 ? '-85%' : '-50%'})`,
            }}
          >
            {dayLabel(shown.day)}: <strong>{usd(shown.usd)}</strong>
          </div>
        )}
      </div>
      <div className="spend-x small muted-text">
        <span>{dayLabel(data.days[0]!.day)}</span>
        <span>today</span>
      </div>
      <details className="spend-table">
        <summary className="small">Show as table</summary>
        <table className="small">
          <thead>
            <tr>
              <th scope="col">Day (UTC)</th>
              <th scope="col">Estimated spend</th>
            </tr>
          </thead>
          <tbody>
            {[...data.days].reverse().map((d) => (
              <tr key={d.day}>
                <td>{d.day}</td>
                <td>{usd(d.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
