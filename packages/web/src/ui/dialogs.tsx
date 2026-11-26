import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { registerOverlay } from './overlays';

interface PromptSpec {
  kind: 'prompt';
  title: string;
  label?: string;
  initial?: string;
  /** Pre-select this range of the initial value (e.g. the name without its extension). */
  selection?: [number, number];
  okLabel?: string;
  validate?: (value: string) => string | null;
  resolve: (value: string | null) => void;
}

interface ConfirmSpec {
  kind: 'confirm';
  title: string;
  message: string;
  okLabel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

type DialogSpec = PromptSpec | ConfirmSpec;

const useDialog = create<{ current: DialogSpec | null; seq: number }>()(() => ({
  current: null,
  seq: 0,
}));

/** Settles the open dialog's promise as cancelled (and closes it unless replaced). */
function cancel(prev: DialogSpec | null) {
  if (prev?.kind === 'prompt') prev.resolve(null);
  else if (prev?.kind === 'confirm') prev.resolve(false);
}

function show(spec: DialogSpec) {
  // A new dialog replaces any open one.
  cancel(useDialog.getState().current);
  useDialog.setState((s) => ({ current: spec, seq: s.seq + 1 }));
}

export function cancelDialog() {
  const { current } = useDialog.getState();
  useDialog.setState({ current: null });
  cancel(current);
}

registerOverlay({
  priority: 30,
  isOpen: () => !!useDialog.getState().current,
  close: cancelDialog,
  subscribe: useDialog.subscribe,
});

export function promptDialog(opts: Omit<PromptSpec, 'kind' | 'resolve'>): Promise<string | null> {
  return new Promise((resolve) => show({ kind: 'prompt', ...opts, resolve }));
}

export function confirmDialog(opts: Omit<ConfirmSpec, 'kind' | 'resolve'>): Promise<boolean> {
  return new Promise((resolve) => show({ kind: 'confirm', ...opts, resolve }));
}

/** Validation shared by "new file", "new folder" and "rename". */
export function validateFileName(name: string): string | null {
  const n = name.trim();
  if (!n) return 'Enter a name';
  if (n === '.' || n === '..') return 'Not a valid name';
  if (/[\\/\0]/.test(n)) return 'Names cannot contain / or \\';
  return null;
}

export function DialogHost() {
  const { current, seq } = useDialog();
  if (!current) return null;
  // Remount per dialog so input state starts fresh.
  return <DialogView key={seq} spec={current} />;
}

function DialogView({ spec }: { spec: DialogSpec }) {
  const [value, setValue] = useState(spec.kind === 'prompt' ? (spec.initial ?? '') : '');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (spec.kind === 'prompt' && inputRef.current) {
      const input = inputRef.current;
      input.focus();
      const [start, end] = spec.selection ?? [0, input.value.length];
      input.setSelectionRange(start, end);
    } else {
      okRef.current?.focus();
    }
  }, [spec]);

  const close = (result: string | null | boolean) => {
    useDialog.setState({ current: null });
    if (spec.kind === 'prompt') spec.resolve(typeof result === 'string' ? result : null);
    else spec.resolve(result === true);
  };

  const submit = () => {
    if (spec.kind === 'prompt') {
      const err = spec.validate?.(value) ?? null;
      if (err) return setError(err);
      close(value.trim());
    } else {
      close(true);
    }
  };

  return (
    <div className="overlay" onPointerDown={(e) => e.target === e.currentTarget && close(null)}>
      <form
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => e.key === 'Escape' && close(null)}
      >
        <h3 id="dialog-title">{spec.title}</h3>
        {spec.kind === 'confirm' && <p>{spec.message}</p>}
        {spec.kind === 'prompt' && (
          <label>
            {spec.label && <span className="label">{spec.label}</span>}
            <input
              ref={inputRef}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setError(null);
              }}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => close(null)}>
            Cancel
          </button>
          <button
            ref={okRef}
            type="submit"
            className={`btn ${spec.kind === 'confirm' && spec.danger ? 'danger' : 'primary'}`}
          >
            {spec.okLabel ?? 'OK'}
          </button>
        </div>
      </form>
    </div>
  );
}
