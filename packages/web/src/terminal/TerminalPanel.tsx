import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import type { TerminalInfo } from '@mindxyz/shared';
import { openPalette } from '../palette/Palette';
import { confirmDialog } from '../ui/dialogs';
import { CloseIcon, PlayIcon } from '../ui/icons';
import {
  arrowSequence,
  fitTerminal,
  focusTerminal,
  killTerminal,
  mount,
  newTerminal,
  pasteInto,
  rowHeight,
  scrollByLines,
  typeInto,
  useTerminals,
} from './terminals';
import { openTextSheet } from './TextSheet';

async function requestClose(t: TerminalInfo) {
  if (!t.exited) {
    const ok = await confirmDialog({
      title: 'Close terminal?',
      message: `"${t.title}" is still running. Closing it ends the process.`,
      okLabel: 'Close terminal',
      danger: true,
    });
    if (!ok) return;
  }
  killTerminal(t.id);
}

export function TerminalPanel({ visible }: { visible: boolean }) {
  const sessions = useTerminals((s) => s.sessions);
  const active = useTerminals((s) => s.active);
  const hostRef = useRef<HTMLDivElement>(null);
  const activeInfo = sessions.find((t) => t.id === active);

  // Show the active terminal in the host.
  useEffect(() => {
    if (active && hostRef.current && visible) mount(active, hostRef.current);
  }, [active, visible]);

  // Re-fit on any size change (panel drag, window resize, soft keyboard).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const id = useTerminals.getState().active;
        if (id) fitTerminal(id);
      });
    });
    ro.observe(host);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, []);

  // xterm.js 6 does not scroll on touch: a vertical one-finger swipe scrolls here instead.
  // Taps still reach xterm (focus, soft keyboard) because nothing happens until the finger moves.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let scrolling = false;
    let pending = 0;
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      scrolling = false;
      pending = 0;
      if (e.touches.length !== 1 || !t) return;
      startX = t.clientX;
      startY = lastY = t.clientY;
    };
    const onMove = (e: TouchEvent) => {
      const id = useTerminals.getState().active;
      const t = e.touches[0];
      if (!id || e.touches.length !== 1 || !t) return;
      if (!scrolling) {
        const dy = Math.abs(t.clientY - startY);
        if (dy < 10 || dy < Math.abs(t.clientX - startX)) return;
        scrolling = true;
        lastY = t.clientY;
      }
      e.preventDefault();
      pending += t.clientY - lastY;
      lastY = t.clientY;
      const h = rowHeight(id) || 16;
      const lines = Math.trunc(pending / h);
      if (lines !== 0) {
        pending -= lines * h;
        // Finger moving down reveals earlier output.
        scrollByLines(id, -lines);
      }
    };
    host.addEventListener('touchstart', onStart, { passive: true });
    host.addEventListener('touchmove', onMove, { passive: false });
    return () => {
      host.removeEventListener('touchstart', onStart);
      host.removeEventListener('touchmove', onMove);
    };
  }, []);

  return (
    <div className="terminal-panel">
      <div className="term-tabs" role="tablist" aria-label="Terminals">
        {sessions.map((t) => (
          <div
            key={t.id}
            role="tab"
            tabIndex={0}
            aria-selected={t.id === active}
            className={`term-tab${t.id === active ? ' active' : ''}${t.exited ? ' exited' : ''}`}
            title={`${t.title} — /${t.cwd}`}
            onClick={() => {
              useTerminals.setState({ active: t.id });
              setTimeout(() => focusTerminal(t.id));
            }}
            onKeyDown={(e) => e.key === 'Enter' && useTerminals.setState({ active: t.id })}
            onAuxClick={(e) => e.button === 1 && void requestClose(t)}
          >
            <span className="term-tab-name">
              {t.title}
              {t.cwd && <span className="term-tab-cwd"> · {t.cwd.split('/').pop()}</span>}
            </span>
            <button
              className="tab-close"
              aria-label={`Close ${t.title}`}
              onClick={(e) => {
                e.stopPropagation();
                void requestClose(t);
              }}
            >
              <CloseIcon />
            </button>
          </div>
        ))}
        <button
          className="term-new"
          title="New terminal (Ctrl+`)"
          aria-label="New terminal"
          onClick={() => newTerminal()}
        >
          +
        </button>
        <button
          className="term-new term-run"
          title="Run task (Ctrl+Shift+B)"
          aria-label="Run task"
          onClick={() => openPalette('tasks')}
        >
          <PlayIcon />
        </button>
      </div>

      <div className="term-body">
        <div ref={hostRef} className="term-host" hidden={!activeInfo} />
        {!activeInfo && (
          <div className="term-empty">
            <p>No terminal open.</p>
            <div className="row">
              <button className="btn primary" onClick={() => newTerminal()}>
                New terminal
              </button>
              <button className="btn" onClick={() => openPalette('tasks')}>
                Run task…
              </button>
            </div>
            <p className="muted-text">
              Terminals keep running when you close the browser. Reopen the IDE to pick up where you
              left off.
            </p>
          </div>
        )}
      </div>

      {activeInfo && <KeyBar id={activeInfo.id} />}
    </div>
  );
}

/** Extra keys for touch keyboards, which lack Esc, Tab, Ctrl and arrows. Shown on coarse pointers only. */
function KeyBar({ id }: { id: string }) {
  const ctrl = useTerminals((s) => s.ctrl);
  const alt = useTerminals((s) => s.alt);

  // Acting on pointerdown with preventDefault keeps focus (and the soft keyboard) on the terminal.
  const press = (action: () => void) => ({
    onPointerDown: (e: ReactPointerEvent) => {
      e.preventDefault();
      action();
    },
    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
    onClick: (e: React.MouseEvent) => e.detail === 0 && action(), // keyboard activation
    tabIndex: -1,
  });
  const key = (data: string | (() => string)) =>
    press(() => typeInto(id, typeof data === 'function' ? data() : data));

  return (
    <div className="keybar" role="toolbar" aria-label="Terminal keys">
      <button {...key('\x1b')}>Esc</button>
      <button {...key('\t')}>Tab</button>
      <button
        className={ctrl ? 'on' : ''}
        aria-pressed={ctrl}
        {...press(() => {
          useTerminals.setState({ ctrl: !ctrl });
          focusTerminal(id);
        })}
      >
        Ctrl
      </button>
      <button
        className={alt ? 'on' : ''}
        aria-pressed={alt}
        {...press(() => {
          useTerminals.setState({ alt: !alt });
          focusTerminal(id);
        })}
      >
        Alt
      </button>
      <button aria-label="Left" {...key(() => arrowSequence(id, 'D'))}>
        ←
      </button>
      <button aria-label="Down" {...key(() => arrowSequence(id, 'B'))}>
        ↓
      </button>
      <button aria-label="Up" {...key(() => arrowSequence(id, 'A'))}>
        ↑
      </button>
      <button aria-label="Right" {...key(() => arrowSequence(id, 'C'))}>
        →
      </button>
      <button {...key('|')}>|</button>
      <button {...key('~')}>~</button>
      <button {...key('/')}>/</button>
      <button {...key('-')}>-</button>
      <button aria-label="Paste" {...press(() => void pasteInto(id))}>
        Paste
      </button>
      <button aria-label="Select text" {...press(() => openTextSheet(id))}>
        Select
      </button>
    </div>
  );
}

/** Drag handle on top of the desktop bottom panel. */
export function PanelResizer() {
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = useTerminals.getState().panelHeight;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const max = window.innerHeight - 160;
      useTerminals.setState({
        panelHeight: Math.round(Math.min(max, Math.max(80, startH + startY - ev.clientY))),
      });
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  };
  return (
    <div
      className="panel-resizer"
      role="separator"
      aria-orientation="horizontal"
      onPointerDown={onPointerDown}
    />
  );
}
