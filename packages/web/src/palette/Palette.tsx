import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { create } from 'zustand';
import type { FileMatch, Task } from '@mindxyz/shared';
import { isAbort } from '../api/client';
import { api } from '../api/endpoints';
import { openAt, openFile } from '../editor/session';
import { baseName, errorMessage, getState, parentOf, setState } from '../store';
import { newTerminal } from '../terminal/terminals';
import { registerOverlay } from '../ui/overlays';
import { parseGoTo } from './goto';

type Kind = 'files' | 'tasks';

const usePalette = create<{ kind: Kind | null }>()(() => ({ kind: null }));

export const openPalette = (kind: Kind) => usePalette.setState({ kind });
const closePalette = () => usePalette.setState({ kind: null });

registerOverlay({
  priority: 10,
  isOpen: () => usePalette.getState().kind !== null,
  close: closePalette,
  subscribe: usePalette.subscribe,
});

interface Item {
  key: string;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: string;
  run: () => void;
}

const isMobile = () => matchMedia('(max-width: 767.98px)').matches;

function highlight(text: string, positions: number[], offset = 0): ReactNode {
  if (!positions.length) return text;
  const set = new Set(positions.map((p) => p - offset));
  return [...text].map((ch, i) => (set.has(i) ? <mark key={i}>{ch}</mark> : ch));
}

// ---------------------------------------------------------------- data sources

function useFileItems(query: string): { items: Item[]; status: string } {
  const [state, setLocal] = useState<{ items: Item[]; status: string }>({ items: [], status: '' });

  useEffect(() => {
    const goTo = parseGoTo(query);
    const search = goTo ? goTo.path : query;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await api.searchFiles(search, ctrl.signal);
        const recent = search
          ? []
          : getState()
              .tabs.map((t) => t.path)
              .reverse();
        const seen = new Set(recent);
        const matches: FileMatch[] = [
          ...recent.map((path) => ({ path, positions: [], score: 0 })),
          ...res.results.filter((r) => !seen.has(r.path)),
        ];
        const items = matches.map((m) => {
          const name = baseName(m.path);
          const dir = parentOf(m.path);
          const nameStart = m.path.length - name.length;
          return {
            key: m.path,
            title: highlight(
              name,
              m.positions.filter((p) => p >= nameStart),
              nameStart,
            ),
            subtitle: dir
              ? highlight(
                  dir,
                  m.positions.filter((p) => p < dir.length),
                )
              : undefined,
            badge: goTo ? `:${goTo.line}` : undefined,
            run: () => {
              if (goTo) void openAt(m.path, { line: goTo.line, from: goTo.col, to: goTo.col });
              else void openFile(m.path);
            },
          } satisfies Item;
        });
        setLocal({
          items,
          status: items.length ? '' : res.total ? 'No matching files' : 'No files found',
        });
      } catch (err) {
        if (!isAbort(err)) setLocal({ items: [], status: errorMessage(err) });
      }
    }, 60);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query]);

  return state;
}

let taskCache: { at: number; tasks: Promise<Task[]> } | null = null;
const loadTasks = () => {
  if (!taskCache || Date.now() - taskCache.at > 10_000) {
    taskCache = { at: Date.now(), tasks: api.tasks().then((r) => r.tasks) };
    taskCache.tasks.catch(() => (taskCache = null));
  }
  return taskCache.tasks;
};

export function runTask(task: Pick<Task, 'command' | 'cwd'>) {
  newTerminal({ cwd: task.cwd, command: task.command });
  if (isMobile()) setState({ mobileView: 'terminal' });
}

function useTaskItems(query: string): { items: Item[]; status: string } {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    loadTasks().then(setTasks, (err: unknown) => setError(errorMessage(err)));
  }, []);

  return useMemo(() => {
    if (error) return { items: [], status: error };
    if (!tasks) return { items: [], status: 'Detecting tasks…' };
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const items: Item[] = tasks
      .filter((t) => {
        const hay = `${t.label} ${t.command} ${t.cwd} ${t.source}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .map((t) => ({
        key: t.id,
        title: t.label,
        subtitle: (
          <>
            <code>{t.command}</code>
            {t.cwd && <> · {t.cwd}</>}
            {t.detail && <span className="palette-detail"> — {t.detail}</span>}
          </>
        ),
        badge: t.source,
        run: () => runTask(t),
      }));
    // Free text that matches no task runs as a command in the workspace root.
    if (query.trim() && !items.length) {
      items.push({
        key: '__custom',
        title: <>Run “{query.trim()}”</>,
        subtitle: 'in a new terminal at the workspace root',
        run: () => runTask({ command: query.trim(), cwd: '' }),
      });
    }
    return {
      items,
      status: tasks.length
        ? ''
        : 'No tasks found (package.json, Makefile, Gradle, Maven, Cargo, Go, Python, Compose, CMake).',
    };
  }, [tasks, error, query]);
}

// ---------------------------------------------------------------- UI

export function Palette() {
  const kind = usePalette((s) => s.kind);
  if (kind === 'files') return <FilePalette />;
  if (kind === 'tasks') return <TaskPalette />;
  return null;
}

function FilePalette() {
  const [query, setQuery] = useState('');
  const { items, status } = useFileItems(query);
  return (
    <PaletteView
      label="Go to file"
      placeholder="Go to file… (path:line jumps to a line)"
      {...{ query, setQuery, items, status }}
    />
  );
}

function TaskPalette() {
  const [query, setQuery] = useState('');
  const { items, status } = useTaskItems(query);
  return (
    <PaletteView
      label="Run task"
      placeholder="Run task… or type a command"
      {...{ query, setQuery, items, status }}
    />
  );
}

interface ViewProps {
  label: string;
  placeholder: string;
  query: string;
  setQuery: (q: string) => void;
  items: Item[];
  status: string;
}

function PaletteView({ label, placeholder, query, setQuery, items, status }: ViewProps) {
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => setIndex(0), [query]);
  useEffect(() => {
    listRef.current?.children[index]?.scrollIntoView({ block: 'nearest' });
  }, [index]);

  const pick = (item: Item | undefined) => {
    if (!item) return;
    closePalette();
    item.run();
  };

  return (
    <div
      className="overlay palette-overlay"
      onPointerDown={(e) => e.target === e.currentTarget && closePalette()}
    >
      <div className="palette" role="dialog" aria-label={label}>
        <input
          autoFocus
          value={query}
          placeholder={placeholder}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') closePalette();
            else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setIndex((i) => Math.min(i + 1, items.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setIndex((i) => Math.max(i - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(items[index]);
            }
          }}
        />
        <div className="palette-list" role="listbox" ref={listRef}>
          {items.map((item, i) => (
            <button
              key={item.key}
              role="option"
              aria-selected={i === index}
              className={i === index ? 'selected' : ''}
              onPointerMove={() => setIndex(i)}
              onClick={() => pick(item)}
            >
              <span className="palette-title">{item.title}</span>
              {item.badge && <span className="palette-badge">{item.badge}</span>}
              {item.subtitle && <span className="palette-sub">{item.subtitle}</span>}
            </button>
          ))}
          {status && <div className="palette-status">{status}</div>}
        </div>
      </div>
    </div>
  );
}
