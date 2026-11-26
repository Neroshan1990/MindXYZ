import { useEffect, useRef, useState } from 'react';
import { getChunks, goToNextChunk, goToPreviousChunk, unifiedMergeView } from '@codemirror/merge';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import type { Tab, TabDiff } from '../store';
import { detectLanguage, loadLanguage } from './languages';
import { closeDiff, docText, editorLook, reloadDoc, saveMerged } from './session';

/** Buttons on each change in a conflict: keep the editor's text, or take what is on disk. */
function mergeButton(type: 'accept' | 'reject', action: (e: MouseEvent) => void) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `btn small merge-${type}`;
  b.textContent = type === 'accept' ? 'Keep mine' : 'Use disk';
  b.addEventListener('mousedown', action);
  return b;
}

const countChunks = (state: EditorState) => getChunks(state)?.chunks.length ?? 0;

/**
 * Unified diff of the editor's text against another version, in place of the editor.
 * - head: read-only, against the last commit.
 * - disk: a save conflict, against the file on disk. Each change can be kept or replaced by the
 *   disk version, and the text can be edited, before saving the result.
 */
export function DiffPane({ tab, diff }: { tab: Tab; diff: TabDiff }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [chunks, setChunks] = useState(0);
  const conflict = diff.kind === 'disk';

  useEffect(() => {
    const language = new Compartment();
    const view = new EditorView({
      parent: hostRef.current!,
      state: EditorState.create({
        doc: docText(tab.path) ?? '',
        extensions: [
          basicSetup,
          editorLook(),
          language.of([]),
          EditorState.readOnly.of(!conflict),
          EditorView.editable.of(conflict),
          unifiedMergeView({
            original: diff.original,
            mergeControls: conflict ? mergeButton : false,
            gutter: true,
            highlightChanges: true,
            syntaxHighlightDeletions: true,
            collapseUnchanged: { margin: 3, minSize: 8 },
          }),
          EditorView.updateListener.of((u) => setChunks(countChunks(u.state))),
        ],
      }),
    });
    viewRef.current = view;
    setChunks(countChunks(view.state));
    // Start at the first change.
    goToNextChunk(view);
    loadLanguage(detectLanguage(tab.path))
      .then((lang) => view.dispatch({ effects: language.reconfigure(lang) }))
      .catch(() => {
        /* plain text */
      });
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Rebuilt only when a different diff is opened; tab updates (saving, dirty) keep it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.path, diff]);

  const go = (cmd: typeof goToNextChunk) => {
    const view = viewRef.current;
    if (view) cmd(view);
  };
  const changes = `${chunks} ${chunks === 1 ? 'change' : 'changes'}`;

  return (
    <div
      className="diff-pane"
      onKeyDown={(e) => e.key === 'Escape' && !e.defaultPrevented && closeDiff(tab.path)}
    >
      <div className={`diff-bar${conflict ? ' conflict' : ''}`} role="toolbar">
        <span className="diff-title">
          {conflict ? (
            <>
              <b>Changed on disk while you were editing.</b> Red is the disk version, green is
              yours. Pick per change, or edit the text, then save.
            </>
          ) : (
            <>
              <b>Changes since the last commit.</b> Red was removed, green is new.
            </>
          )}{' '}
          <span className="muted-text">
            {chunks === 0 ? (conflict ? 'No differences left.' : 'No changes.') : changes}
          </span>
        </span>
        <span className="diff-actions">
          <button
            className="btn small"
            title="Previous change"
            aria-label="Previous change"
            disabled={chunks === 0}
            onClick={() => go(goToPreviousChunk)}
          >
            ↑
          </button>
          <button
            className="btn small"
            title="Next change"
            aria-label="Next change"
            disabled={chunks === 0}
            onClick={() => go(goToNextChunk)}
          >
            ↓
          </button>
          {conflict ? (
            <>
              <button className="btn small" onClick={() => void reloadDoc(tab.path)}>
                Take disk version
              </button>
              <button className="btn small" onClick={() => closeDiff(tab.path)}>
                Cancel
              </button>
              <button
                className="btn small primary"
                disabled={tab.saving}
                onClick={() => {
                  const view = viewRef.current;
                  if (view) void saveMerged(tab.path, view.state.doc.toString());
                }}
              >
                Save result
              </button>
            </>
          ) : (
            <button className="btn small" onClick={() => closeDiff(tab.path)}>
              Close diff
            </button>
          )}
        </span>
      </div>
      <div ref={hostRef} className="diff-host" />
    </div>
  );
}
