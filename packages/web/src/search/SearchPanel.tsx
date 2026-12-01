import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import type { TextMatch, TextSearchResponse } from '@mindxyz/shared';
import { isAbort } from '../api/client';
import { api } from '../api/endpoints';
import { openAt } from '../editor/session';
import { baseName, errorMessage, parentOf, setState } from '../store';
import { ChevronIcon, FileIcon } from '../ui/icons';
import { excerpt } from './excerpt';

interface SearchState {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  word: boolean;
  glob: string;
  showGlob: boolean;
  /** Bumped to focus the input (Ctrl+Shift+F). */
  focusSeq: number;
  /** A language server's references (Find references), shown instead of the search results. */
  references: { title: string; data: TextSearchResponse } | null;
}

/** Kept in a store so the query survives switching views. */
export const useSearch = create<SearchState>()(() => ({
  query: '',
  regex: false,
  caseSensitive: false,
  word: false,
  glob: '',
  showGlob: false,
  focusSeq: 0,
  references: null,
}));

/** Show a symbol's references in the search view (desktop sidebar or the phone's Search view). */
export function showReferences(references: { title: string; data: TextSearchResponse }) {
  useSearch.setState({ references });
  if (matchMedia('(max-width: 767.98px)').matches) setState({ mobileView: 'search' });
  else setState({ sidebarView: 'search' });
}

export const focusSearch = () => useSearch.setState((s) => ({ focusSeq: s.focusSeq + 1 }));

type Result =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'done'; data: TextSearchResponse }
  | { state: 'error'; message: string };

/** Keep long lines readable: show a window around the first match. */

function Highlighted({ m }: { m: TextMatch }) {
  const { text, ranges } = excerpt(m);
  const parts: React.ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([a, b], i) => {
    if (a < pos || a >= text.length) return;
    parts.push(text.slice(pos, a), <mark key={i}>{text.slice(a, b)}</mark>);
    pos = b;
  });
  parts.push(text.slice(pos));
  return <>{parts}</>;
}

export function SearchPanel() {
  const s = useSearch();
  const [result, setResult] = useState<Result>({ state: 'idle' });
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (s.focusSeq) inputRef.current?.focus();
  }, [s.focusSeq]);

  useEffect(() => {
    if (!s.query.trim()) {
      setResult({ state: 'idle' });
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setResult({ state: 'loading' });
      try {
        const data = await api.searchText(
          {
            q: s.query,
            regex: s.regex,
            caseSensitive: s.caseSensitive,
            word: s.word,
            glob: s.glob,
          },
          ctrl.signal,
        );
        setCollapsed({});
        setResult({ state: 'done', data });
      } catch (err) {
        if (!isAbort(err)) setResult({ state: 'error', message: errorMessage(err) });
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [s.query, s.regex, s.caseSensitive, s.word, s.glob]);

  const toggle = (key: 'regex' | 'caseSensitive' | 'word' | 'showGlob') =>
    useSearch.setState((st) => ({ [key]: !st[key] }));
  // Find references replaces the results until it is closed (or a new search is typed).
  const shown: Result = s.references ? { state: 'done', data: s.references.data } : result;

  return (
    <div className="search-panel">
      <div className="search-form">
        <div className="search-input">
          <input
            ref={inputRef}
            type="search"
            value={s.query}
            placeholder="Search in files"
            aria-label="Search in files"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => useSearch.setState({ query: e.target.value, references: null })}
          />
          <div className="search-toggles">
            <button
              className={s.caseSensitive ? 'on' : ''}
              title="Match case"
              aria-pressed={s.caseSensitive}
              onClick={() => toggle('caseSensitive')}
            >
              Aa
            </button>
            <button
              className={s.word ? 'on' : ''}
              title="Whole word"
              aria-pressed={s.word}
              onClick={() => toggle('word')}
            >
              <u>ab</u>
            </button>
            <button
              className={s.regex ? 'on' : ''}
              title="Regular expression"
              aria-pressed={s.regex}
              onClick={() => toggle('regex')}
            >
              .*
            </button>
            <button
              className={s.showGlob ? 'on' : ''}
              title="Files to include/exclude"
              aria-pressed={s.showGlob}
              onClick={() => toggle('showGlob')}
            >
              ⋯
            </button>
          </div>
        </div>
        {s.showGlob && (
          <input
            value={s.glob}
            placeholder="Files, e.g. src/**, *.ts, !*.test.ts"
            aria-label="Files to include or exclude"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => useSearch.setState({ glob: e.target.value })}
          />
        )}
      </div>

      <div className="search-results">
        {s.references && (
          <div className="search-refs-head">
            <span>
              References to <code>{s.references.title}</code>
            </span>
            <button
              className="btn small"
              aria-label="Close references"
              onClick={() => useSearch.setState({ references: null })}
            >
              Close
            </button>
          </div>
        )}
        {shown.state === 'loading' && <div className="search-status">Searching…</div>}
        {shown.state === 'error' && <div className="search-status error">{shown.message}</div>}
        {shown.state === 'idle' && (
          <div className="search-status">
            Searches file contents with ripgrep. Files ignored by .gitignore are skipped.
          </div>
        )}
        {shown.state === 'done' && (
          <>
            <div className="search-status">
              {shown.data.matchCount === 0
                ? 'No results.'
                : `${shown.data.matchCount} ${s.references ? 'reference' : 'matching line'}${shown.data.matchCount === 1 ? '' : 's'} in ${shown.data.files.length} file${shown.data.files.length === 1 ? '' : 's'}`}
              {shown.data.truncated && ' (stopped early; narrow the search)'}
            </div>
            {shown.data.files.map((f) => {
              const open = !collapsed[f.path];
              return (
                <div key={f.path} className="search-file">
                  <button
                    className="search-file-head"
                    aria-expanded={open}
                    title={f.path}
                    onClick={() => setCollapsed((c) => ({ ...c, [f.path]: open }))}
                  >
                    <span className={`chevron${open ? ' open' : ''}`}>
                      <ChevronIcon />
                    </span>
                    <FileIcon className="entry-icon" />
                    <span className="search-file-name">{baseName(f.path)}</span>
                    <span className="search-file-dir">{parentOf(f.path)}</span>
                    <span className="search-count">{f.matches.length}</span>
                  </button>
                  {open &&
                    f.matches.map((m) => (
                      <button
                        key={m.line}
                        className="search-line"
                        onClick={() =>
                          void openAt(f.path, {
                            line: m.line,
                            from: m.ranges[0]?.[0] ?? 0,
                            to: m.ranges[0]?.[1] ?? 0,
                          })
                        }
                      >
                        <span className="search-lineno">{m.line}</span>
                        <span className="search-text">
                          <Highlighted m={m} />
                        </span>
                      </button>
                    ))}
                </div>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
