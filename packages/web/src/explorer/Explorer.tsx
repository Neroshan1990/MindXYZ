import { memo, useState, type DragEvent } from 'react';
import type { FsEntry } from '@mindxyz/shared';
import { openFile } from '../editor/session';
import { GIT_LABELS, useGit } from '../git';
import { openPalette } from '../palette/Palette';
import { useSettings } from '../settings';
import { parentOf, useStore } from '../store';
import { POLL_INTERVAL_MS, useLiveUpdates } from '../sync';
import { openMenu } from '../ui/ContextMenu';
import {
  ChevronIcon,
  CollapseIcon,
  FileIcon,
  FolderIcon,
  LinkBadge,
  NewFileIcon,
  NewFolderIcon,
  RefreshIcon,
  SearchIcon,
  UploadIcon,
} from '../ui/icons';
import { useLongPress } from '../ui/useLongPress';
import {
  download,
  entryMenuItems,
  newEntry,
  openTerminalIn,
  pickAndUpload,
  uploadFiles,
} from './actions';
import { collapseAll, loadDir, refreshVisible, toggleDir } from './tree';

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');

/** Folder a drop lands in: the row's folder (or a file's parent), else the root. */
const dropTarget = (e: DragEvent): string =>
  (e.target as Element).closest<HTMLElement>('[data-drop-dir]')?.dataset.dropDir ?? '';

export function Explorer() {
  const name = useStore((s) => s.me?.workspaceName ?? 'Workspace');
  const root = useStore((s) => s.me?.workspaceRoot);
  const [dropDir, setDropDir] = useState<string | null>(null);
  const livePaused = useLiveUpdates((s) => s.paused);
  const rootMenu = useLongPress((x, y) =>
    openMenu(x, y, [
      { label: 'New file…', action: () => void newEntry('', 'file') },
      { label: 'New folder…', action: () => void newEntry('', 'dir') },
      { label: 'Upload files…', action: () => pickAndUpload('') },
      { label: 'Download workspace (.tar.gz)', action: () => download('') },
      { label: 'Open in terminal', action: () => openTerminalIn('') },
      { label: 'Refresh', action: refreshVisible },
    ]),
  );

  return (
    <div className="explorer">
      <div className="explorer-header">
        <h2 title={root}>{name}</h2>
        <div className="icon-buttons">
          <button
            title="Go to file (Ctrl+P)"
            aria-label="Go to file"
            onClick={() => openPalette('files')}
          >
            <SearchIcon />
          </button>
          <button title="New file" aria-label="New file" onClick={() => void newEntry('', 'file')}>
            <NewFileIcon />
          </button>
          <button
            title="New folder"
            aria-label="New folder"
            onClick={() => void newEntry('', 'dir')}
          >
            <NewFolderIcon />
          </button>
          <button title="Upload files" aria-label="Upload files" onClick={() => pickAndUpload('')}>
            <UploadIcon />
          </button>
          <button title="Refresh" aria-label="Refresh" onClick={refreshVisible}>
            <RefreshIcon />
          </button>
          <button title="Collapse all" aria-label="Collapse all" onClick={collapseAll}>
            <CollapseIcon />
          </button>
        </div>
      </div>
      {livePaused && (
        <div className="live-paused" role="status" title={livePaused}>
          Live updates paused; refreshing every {POLL_INTERVAL_MS / 1000} s.
        </div>
      )}
      <div
        className={`tree${dropDir === '' ? ' drop-root' : ''}`}
        role="tree"
        aria-label="Files"
        data-drop-dir=""
        data-drop-active={dropDir ?? undefined}
        {...rootMenu.handlers}
        onDragOver={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          setDropDir(dropTarget(e));
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropDir(null);
        }}
        onDrop={(e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setDropDir(null);
          void uploadFiles(dropTarget(e), [...e.dataTransfer.files]);
        }}
      >
        <TreeDir dir="" depth={0} dropDir={dropDir} />
      </div>
    </div>
  );
}

function TreeDir({ dir, depth, dropDir }: { dir: string; depth: number; dropDir: string | null }) {
  const allEntries = useStore((s) => s.dirs[dir]);
  const showHidden = useSettings((s) => s.showHidden);
  const error = useStore((s) => s.dirErrors[dir]);
  const pad = { paddingLeft: 8 + depth * 14 };
  const entries = showHidden ? allEntries : allEntries?.filter((e) => !e.name.startsWith('.'));

  if (error) {
    return (
      <div className="tree-note error" style={pad}>
        {error}{' '}
        <button className="link" onClick={() => void loadDir(dir)}>
          Retry
        </button>
      </div>
    );
  }
  if (!entries) {
    return (
      <div className="tree-note" style={pad}>
        Loading…
      </div>
    );
  }
  if (entries.length === 0) {
    return (
      <div className="tree-note" style={pad}>
        {depth === 0 ? 'This folder is empty.' : 'Empty'}
      </div>
    );
  }
  return (
    <div role="group">
      {entries.map((e) => (
        <TreeNode key={e.path} entry={e} depth={depth} dropDir={dropDir} />
      ))}
    </div>
  );
}

const TreeNode = memo(function TreeNode({
  entry,
  depth,
  dropDir,
}: {
  entry: FsEntry;
  depth: number;
  dropDir: string | null;
}) {
  const isDir = entry.type === 'dir';
  const expanded = useStore((s) => isDir && !!s.expanded[entry.path]);
  const active = useStore((s) => s.activePath === entry.path);
  const dirty = useStore((s) => !isDir && s.tabs.some((t) => t.path === entry.path && t.dirty));
  const git = useGit((s) =>
    isDir ? (s.dirs[entry.path] ? 'dir' : undefined) : s.files[entry.path],
  );
  const press = useLongPress((x, y) => openMenu(x, y, entryMenuItems(entry), entry.name));
  const myDropDir = isDir ? entry.path : parentOf(entry.path);

  const onClick = () => {
    if (press.justFired()) return;
    if (isDir) toggleDir(entry.path);
    else void openFile(entry.path);
  };

  const classes = [
    'tree-row',
    active && 'active',
    entry.name.startsWith('.') && 'hidden-file',
    git && git !== 'dir' && `git-${git}`,
    isDir && dropDir === entry.path && 'drop-target',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <button
        role="treeitem"
        aria-expanded={isDir ? expanded : undefined}
        aria-selected={active}
        className={classes}
        style={{ paddingLeft: 8 + depth * 14 }}
        title={git && git !== 'dir' ? `${entry.path} — ${GIT_LABELS[git]}` : entry.path}
        data-drop-dir={myDropDir}
        onClick={onClick}
        {...press.handlers}
      >
        <span className={`chevron${expanded ? ' open' : ''}`}>{isDir && <ChevronIcon />}</span>
        <span className={`entry-icon ${isDir ? 'dir' : 'file'}`}>
          {isDir ? <FolderIcon /> : <FileIcon />}
          {entry.symlink && <LinkBadge className="link-badge" />}
        </span>
        <span className="entry-name">{entry.name}</span>
        {dirty && <span className="dirty-dot" aria-label="unsaved" />}
        {git === 'dir' && <span className="git-dot" aria-label="contains changes" />}
        {git && git !== 'dir' && <span className="git-badge">{git}</span>}
      </button>
      {expanded && <TreeDir dir={entry.path} depth={depth + 1} dropDir={dropDir} />}
    </>
  );
});
