import { useLayoutEffect, useMemo, useRef } from 'react';
import { create } from 'zustand';
import { errorMessage, notify } from '../store';
import { CloseIcon } from '../ui/icons';
import { registerOverlay } from '../ui/overlays';
import { bufferText, useTerminals } from './terminals';

/**
 * Terminal output as plain text. Touch browsers cannot select inside xterm's canvas, so this
 * sheet shows a snapshot that the phone's own selection handles and copy menu work on.
 */
const useSheet = create<{ id: string | null }>()(() => ({ id: null }));

export const openTextSheet = (id: string) => useSheet.setState({ id });
const close = () => useSheet.setState({ id: null });

registerOverlay({
  priority: 10,
  isOpen: () => useSheet.getState().id !== null,
  close,
  subscribe: useSheet.subscribe,
});

export function TerminalTextSheet() {
  const id = useSheet((s) => s.id);
  return id ? <SheetView key={id} id={id} /> : null;
}

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    notify(`Copied ${what}`);
  } catch (err) {
    notify(`Could not copy: ${errorMessage(err)}`, 'error');
  }
}

function SheetView({ id }: { id: string }) {
  const title = useTerminals((s) => s.sessions.find((t) => t.id === id)?.title ?? 'Terminal');
  const text = useMemo(() => bufferText(id), [id]);
  const preRef = useRef<HTMLPreElement>(null);

  // Start at the end, where the latest output is.
  useLayoutEffect(() => {
    const pre = preRef.current;
    if (pre) pre.scrollTop = pre.scrollHeight;
  }, []);

  const copySelection = () => {
    const sel = window.getSelection();
    const inside = sel && preRef.current?.contains(sel.anchorNode) ? sel.toString() : '';
    if (inside) void copy(inside, 'selection');
    else void copy(text, 'all output');
  };

  return (
    <div className="sheet-backdrop" onPointerDown={close}>
      <div
        className="text-sheet"
        role="dialog"
        aria-label={`Text of ${title}`}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="text-sheet-header">
          <strong>{title}</strong>
          <span className="muted-text">Select text, then copy</span>
          <button aria-label="Close" onClick={close}>
            <CloseIcon />
          </button>
        </div>
        <pre ref={preRef} className="text-sheet-body">
          {text || ' '}
        </pre>
        <div className="dialog-actions">
          <button className="btn" onClick={() => void copy(text, 'all output')}>
            Copy all
          </button>
          {/* preventDefault keeps the text selection alive while the button is tapped. */}
          <button
            className="btn primary"
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={copySelection}
          >
            Copy selection
          </button>
        </div>
      </div>
    </div>
  );
}
