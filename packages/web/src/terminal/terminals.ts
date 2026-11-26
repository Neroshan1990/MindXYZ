import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal, type ITheme } from '@xterm/xterm';
import { create } from 'zustand';
import type { TerminalInfo } from '@mindxyz/shared';
import { isDark, onThemeChange, terminalFontSize, useSettings } from '../settings';
import { notify } from '../store';
import { onConnected, onServerMessage, sendMessage } from '../sync';
import { applyModifiers } from './keys';

interface TermState {
  sessions: TerminalInfo[];
  active: string | null;
  /** Sticky modifiers from the mobile key bar, applied to the next key typed. */
  ctrl: boolean;
  alt: boolean;
  /** Desktop bottom-panel height in px. */
  panelHeight: number;
}

const PANEL_KEY = 'mindxyz:panelHeight';

export const useTerminals = create<TermState>()(() => ({
  sessions: [],
  active: null,
  ctrl: false,
  alt: false,
  panelHeight: Number(localStorage.getItem(PANEL_KEY)) || 260,
}));

useTerminals.subscribe((s, prev) => {
  if (s.panelHeight !== prev.panelHeight) localStorage.setItem(PANEL_KEY, String(s.panelHeight));
});

interface Entry {
  term: Terminal;
  fit: FitAddon;
  /** Element xterm renders into; moved between hosts when switching tabs. */
  el: HTMLDivElement;
  opened: boolean;
  attached: boolean;
  resizeTimer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, Entry>();
const myRequests = new Set<string>();

// ---------------------------------------------------------------- theme

const LIGHT: ITheme = {
  background: '#ffffff',
  foreground: '#1d2026',
  cursor: '#3b6fd8',
  selectionBackground: 'rgba(59, 111, 216, 0.25)',
  black: '#1d2026',
  brightBlack: '#6a7080',
  white: '#d9dce3',
  brightWhite: '#f6f7f9',
};
const DARK: ITheme = {
  background: '#1e2128',
  foreground: '#e3e6ec',
  cursor: '#6b97f0',
  selectionBackground: 'rgba(107, 151, 240, 0.3)',
};
const theme = () => (isDark() ? DARK : LIGHT);
onThemeChange(() => entries.forEach((e) => (e.term.options.theme = theme())));

useSettings.subscribe((s, prev) => {
  if (s.terminalFontSize === prev.terminalFontSize) return;
  for (const [id, e] of entries) {
    e.term.options.fontSize = terminalFontSize();
    fitTerminal(id, true);
  }
});

// ---------------------------------------------------------------- input

function sendInput(id: string, data: string) {
  const { ctrl, alt } = useTerminals.getState();
  if (ctrl || alt) {
    data = applyModifiers(data, ctrl, alt);
    useTerminals.setState({ ctrl: false, alt: false });
  }
  sendMessage({ type: 'term:input', id, data });
}

async function copySelection(term: Terminal) {
  const text = term.getSelection();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    term.clearSelection();
  } catch {
    notify('Copy needs HTTPS or localhost', 'error');
  }
}

export async function pasteInto(id: string) {
  const entry = entries.get(id);
  if (!entry) return;
  try {
    const text = await navigator.clipboard.readText();
    if (text) entry.term.paste(text);
  } catch {
    notify('Clipboard access was blocked by the browser', 'error');
  }
  entry.term.focus();
}

// ---------------------------------------------------------------- instances

function ensureEntry(id: string): Entry {
  const existing = entries.get(id);
  if (existing) return existing;

  const term = new Terminal({
    fontFamily:
      "ui-monospace, 'SF Mono', 'Cascadia Code', 'JetBrains Mono', Menlo, Consolas, monospace",
    fontSize: terminalFontSize(),
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 5000,
    macOptionIsMeta: true,
    theme: theme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon());

  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    const mod = e.ctrlKey || e.metaKey;
    // Ctrl+Shift+C / Ctrl+C with a selection copies; Ctrl+C without one is still SIGINT.
    if (mod && e.key.toLowerCase() === 'c' && (e.shiftKey || term.hasSelection())) {
      void copySelection(term);
      return false;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'v') {
      void pasteInto(id);
      return false;
    }
    return true;
  });

  const el = document.createElement('div');
  el.className = 'xterm-host';
  const entry: Entry = { term, fit, el, opened: false, attached: false, resizeTimer: null };

  term.onData((data) => sendInput(id, data));
  term.onBinary((data) => sendInput(id, data));
  term.onResize(({ cols, rows }) => {
    if (entry.resizeTimer) clearTimeout(entry.resizeTimer);
    entry.resizeTimer = setTimeout(() => sendMessage({ type: 'term:resize', id, cols, rows }), 60);
  });

  entries.set(id, entry);
  return entry;
}

function disposeEntry(id: string) {
  const e = entries.get(id);
  if (!e) return;
  if (e.resizeTimer) clearTimeout(e.resizeTimer);
  e.term.dispose();
  e.el.remove();
  entries.delete(id);
}

/** Show terminal `id` inside `host` (the panel's container) and size it to fit. */
export function mount(id: string, host: HTMLElement) {
  const e = ensureEntry(id);
  if (e.el.parentElement !== host) host.replaceChildren(e.el);
  if (!e.opened) {
    e.term.open(e.el);
    e.opened = true;
  }
  fitTerminal(id, true);
}

/** Resize to the container. `announce` also tells the server, even if the size is unchanged. */
export function fitTerminal(id: string, announce = false) {
  const e = entries.get(id);
  if (!e?.opened || !e.el.isConnected || e.el.clientWidth === 0) return;
  const dims = e.fit.proposeDimensions();
  if (!dims || !Number.isFinite(dims.cols) || dims.cols < 2 || dims.rows < 1) return;
  e.fit.fit();
  // Another device may have resized the shared PTY; reclaim it when this one is shown.
  if (announce) sendMessage({ type: 'term:resize', id, cols: e.term.cols, rows: e.term.rows });
}

export const focusTerminal = (id: string) => entries.get(id)?.term.focus();

/** Feed key-bar input as if typed (so Ctrl/Alt latches and app cursor mode apply). */
export function typeInto(id: string, data: string) {
  const e = entries.get(id);
  if (!e) return;
  e.term.input(data, true);
  e.term.focus();
}

export function arrowSequence(id: string, dir: 'A' | 'B' | 'C' | 'D') {
  const app = entries.get(id)?.term.modes.applicationCursorKeysMode;
  return (app ? '\x1bO' : '\x1b[') + dir;
}

/** Height of one terminal row in CSS pixels (0 if not rendered). */
export function rowHeight(id: string): number {
  const e = entries.get(id);
  const screen = e?.opened ? e.el.querySelector('.xterm-screen') : null;
  return screen && e ? screen.clientHeight / e.term.rows : 0;
}

/**
 * Scrolls the scrollback by whole lines (negative = earlier output). Full-screen programs
 * (vim, less, htop) run on the alternate screen, which has no scrollback, so they get arrow
 * keys instead, as on most mobile terminals.
 */
export function scrollByLines(id: string, lines: number) {
  const e = entries.get(id);
  if (!e || lines === 0) return;
  if (e.term.buffer.active.type === 'alternate') {
    e.term.input(arrowSequence(id, lines < 0 ? 'A' : 'B').repeat(Math.abs(lines)), true);
  } else {
    e.term.scrollLines(lines);
  }
}

// ---------------------------------------------------------------- commands

let requestSeq = 0;

/** Start a new shell (optionally in a folder, optionally running a command). */
export function newTerminal(opts: { cwd?: string; command?: string } = {}) {
  const requestId = `r${Date.now().toString(36)}${++requestSeq}`;
  myRequests.add(requestId);
  const active = useTerminals.getState().active;
  const ref = active ? entries.get(active)?.term : undefined;
  sendMessage({
    type: 'term:create',
    cols: ref?.cols ?? 80,
    rows: ref?.rows ?? 24,
    cwd: opts.cwd,
    command: opts.command,
    requestId,
  });
}

export function killTerminal(id: string) {
  sendMessage({ type: 'term:kill', id });
}

/** Text of a terminal's buffer with soft-wrapped rows joined (used by tests). */
export function bufferText(id: string): string {
  const term = entries.get(id)?.term;
  if (!term) return '';
  const buf = term.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n').trimEnd();
}

if (import.meta.env.DEV) {
  // Hook for browser tests driven over the DevTools protocol.
  (window as unknown as Record<string, unknown>).__mindxyzTerminal = {
    text: () => {
      const id = useTerminals.getState().active;
      return id ? bufferText(id) : '';
    },
  };
}

// ---------------------------------------------------------------- server messages

onConnected(() => {
  // After (re)connecting, the server no longer streams to us: re-attach everything.
  entries.forEach((e) => (e.attached = false));
  sendMessage({ type: 'term:list' });
});

onServerMessage((msg) => {
  switch (msg.type) {
    case 'term:sessions': {
      const ids = new Set(msg.sessions.map((s) => s.id));
      for (const id of [...entries.keys()]) if (!ids.has(id)) disposeEntry(id);
      for (const s of msg.sessions) {
        const e = ensureEntry(s.id);
        if (!e.attached) {
          e.attached = true;
          sendMessage({ type: 'term:attach', id: s.id });
        }
      }
      const { active } = useTerminals.getState();
      useTerminals.setState({
        sessions: msg.sessions,
        active:
          active && ids.has(active) ? active : (msg.sessions[msg.sessions.length - 1]?.id ?? null),
      });
      break;
    }
    case 'term:created': {
      ensureEntry(msg.id).attached = true; // the server attaches the creator automatically
      if (msg.requestId && myRequests.delete(msg.requestId)) {
        useTerminals.setState({ active: msg.id });
      }
      break;
    }
    case 'term:data': {
      const e = ensureEntry(msg.id);
      if (msg.replay) e.term.reset();
      if (msg.data) e.term.write(msg.data);
      break;
    }
    case 'term:exit': {
      const code = msg.code === null ? '' : ` with code ${msg.code}`;
      entries.get(msg.id)?.term.write(`\r\n\x1b[2m[process exited${code}]\x1b[0m\r\n`);
      break;
    }
    case 'error':
      if (
        msg.message.startsWith('Could not start terminal') ||
        msg.message.startsWith('Too many')
      ) {
        notify(msg.message, 'error');
      }
      break;
  }
});
