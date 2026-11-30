import type { ReactNode } from 'react';
import type { AgentDiff } from '@mindxyz/shared';

/** Short names for the agent's tools, as shown on their cards. */
export const TOOL_LABELS: Record<string, string> = {
  list_files: 'List',
  read_file: 'Read',
  find_files: 'Find files',
  search_text: 'Search',
  git_status: 'Git status',
  git_diff: 'Git diff',
  outline: 'Outline',
  find_symbol: 'Find definition',
  repo_map: 'Map',
  read_symbol: 'Read definition',
  find_references: 'References',
  call_hierarchy: 'Calls',
  impact: 'Impact',
  write_file: 'Write',
  edit_file: 'Edit',
  create_folder: 'New folder',
  move: 'Move',
  delete: 'Delete',
  run_command: 'Run',
  open_in_editor: 'Show',
};

/** A file change as a unified diff: one line-number column (new numbers; old ones for removed lines). */
export function DiffView({ diff }: { diff: AgentDiff }) {
  const rows: ReactNode[] = [];
  diff.hunks.forEach((h, i) => {
    if (i > 0 || h.oldStart > 1 || h.newStart > 1) {
      rows.push(
        <div key={`gap-${i}`} className="agent-diff-line gap" aria-hidden="true">
          <span className="ln" />
          <span className="sign" />
          <span className="code">⋯</span>
        </div>,
      );
    }
    let o = h.oldStart;
    let n = h.newStart;
    h.lines.forEach((line, j) => {
      const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'same';
      const no = kind === 'del' ? o : n;
      if (kind !== 'add') o++;
      if (kind !== 'del') n++;
      rows.push(
        <div key={`${i}-${j}`} className={`agent-diff-line ${kind}`}>
          <span className="ln">{no}</span>
          <span className="sign">{kind === 'add' ? '+' : kind === 'del' ? '−' : ''}</span>
          <span className="code">{line.slice(1)}</span>
        </div>,
      );
    });
  });
  const empty = diff.added === 0 && diff.removed === 0;
  return (
    <div className="agent-diff">
      <div className="agent-diff-head small">
        {diff.newFile && <span className="chip">New file</span>}
        <span
          className="agent-diff-stat"
          aria-label={`${diff.added} added, ${diff.removed} removed`}
        >
          <span className="add">+{diff.added}</span> <span className="del">−{diff.removed}</span>
        </span>
        {diff.truncated && (
          <span className="muted-text">Showing the first part of a long change</span>
        )}
      </div>
      {empty ? (
        <p className="small muted-text agent-diff-none">
          {diff.newFile ? 'Creates an empty file.' : 'No change to the file’s text.'}
        </p>
      ) : (
        <div className="agent-diff-body">
          <div className="agent-diff-rows">{rows}</div>
        </div>
      )}
    </div>
  );
}
