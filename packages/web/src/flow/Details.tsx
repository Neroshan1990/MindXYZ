import type { FlowEdge, FlowFunction } from '@mindxyz/shared';
import { openAt } from '../editor/session';
import { fnLabel, slotVar } from './Graph';
import { formatMs } from './Timeline';

/** The selected function: where it is, its numbers, who called it and what it called. */
export function Details({
  fn,
  functions,
  edges,
  possible,
  sampled,
  slotOf,
  onSelect,
}: {
  fn: FlowFunction;
  functions: FlowFunction[];
  edges: FlowEdge[];
  possible: boolean;
  /** Node's timeline: a call shorter than a sample can show no time. */
  sampled: boolean;
  slotOf: (f: FlowFunction) => number;
  onSelect: (fn: number) => void;
}) {
  const time = (ms: number) => (sampled && ms === 0 ? 'under 0.2 ms' : formatMs(ms));
  const callers = edges.filter((e) => e.to === fn.id && e.from >= 0 && e.from !== fn.id);
  const callees = edges.filter((e) => e.from === fn.id && e.to !== fn.id);
  const self = edges.find((e) => e.from === fn.id && e.to === fn.id);
  const started = edges.some((e) => e.to === fn.id && e.from < 0);
  const link = (e: FlowEdge, other: number) => {
    const f = functions[other]!;
    return (
      <li key={`${e.from}:${e.to}`}>
        <button className="link" onClick={() => onSelect(other)}>
          <span className="flow-swatch" style={{ background: slotVar(slotOf(f)) }} />
          {fnLabel(f)}
        </button>
        {!possible && (
          <span className="muted-text small">
            {e.count > 0 ? ` ×${e.count.toLocaleString()}` : ''}
            {e.inferred ? ' (caller from the code)' : ''}
          </span>
        )}
      </li>
    );
  };
  return (
    <aside className="flow-details" aria-label="Selected function">
      <h3>{fnLabel(fn)}</h3>
      {fn.kind === 'workspace' ? (
        <p className="flow-where-line">
          <span className="muted-text small">
            {fn.path}:{fn.line}
          </span>
          <button
            className="btn small"
            onClick={() => void openAt(fn.path, { line: fn.line, from: 0, to: 0 })}
          >
            Open
          </button>
        </p>
      ) : (
        <p className="muted-text small">
          {fn.kind === 'library'
            ? 'Code in an installed package, shown as one box.'
            : 'Node.js itself: built-in modules and garbage collection.'}
        </p>
      )}
      {!possible && (
        <dl className="flow-numbers">
          <dt>Calls</dt>
          <dd>{fn.calls.toLocaleString()}</dd>
          <dt>Total time</dt>
          <dd>{time(fn.totalMs)}</dd>
          <dt>Self time</dt>
          <dd>{time(fn.selfMs)}</dd>
        </dl>
      )}
      {self && (
        <p className="small">Calls itself{possible ? '' : ` ×${self.count.toLocaleString()}`}.</p>
      )}
      <h4>Called by</h4>
      {callers.length || started ? (
        <ul className="flow-links">
          {started && (
            <li className="muted-text small">
              {possible ? 'The starting point' : 'The process start'}
            </li>
          )}
          {callers.map((e) => link(e, e.from))}
        </ul>
      ) : (
        <p className="muted-text small">
          Not seen being called{possible ? '' : ' (too quick for the timeline)'}.
        </p>
      )}
      <h4>{possible ? 'May call' : 'Calls'}</h4>
      {callees.length ? (
        <ul className="flow-links">{callees.map((e) => link(e, e.to))}</ul>
      ) : (
        <p className="muted-text small">Nothing{possible ? ' in the workspace' : ' seen'}.</p>
      )}
    </aside>
  );
}
