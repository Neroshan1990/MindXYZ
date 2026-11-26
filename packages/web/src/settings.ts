import { create } from 'zustand';

export interface Settings {
  theme: 'system' | 'light' | 'dark';
  /** null = automatic (smaller with a mouse, larger on touch screens). */
  editorFontSize: number | null;
  terminalFontSize: number | null;
  tabSize: number;
  showHidden: boolean;
}

const KEY = 'mindxyz:settings';
const DEFAULTS: Settings = {
  theme: 'system',
  editorFontSize: null,
  terminalFontSize: null,
  tabSize: 2,
  showHidden: true,
};

function load(): Settings {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    return DEFAULTS;
  }
}

export const useSettings = create<Settings>()(load);

export const updateSettings = (patch: Partial<Settings>) => useSettings.setState(patch);
export const resetSettings = () => useSettings.setState(DEFAULTS);

const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const coarse = () => matchMedia('(pointer: coarse)').matches;

export const isDark = () => {
  const t = useSettings.getState().theme;
  return t === 'dark' || (t === 'system' && darkQuery.matches);
};

export const editorFontSize = () => useSettings.getState().editorFontSize ?? (coarse() ? 14 : 13.5);
export const terminalFontSize = () => useSettings.getState().terminalFontSize ?? 13;

const themeListeners = new Set<() => void>();
/** Called when the resolved light/dark theme changes. */
export function onThemeChange(listener: () => void) {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
}

let lastDark: boolean | null = null;

/** Push settings into the DOM (theme attribute, CSS variables) and notify listeners. */
function apply() {
  const root = document.documentElement;
  const dark = isDark();
  root.dataset.theme = dark ? 'dark' : 'light';
  root.style.setProperty('--editor-font-size', `${editorFontSize()}px`);
  if (dark !== lastDark) {
    lastDark = dark;
    themeListeners.forEach((l) => l());
    document
      .querySelectorAll('meta[name="theme-color"]')
      .forEach((m) => m.setAttribute('content', dark ? '#16181d' : '#f6f7f9'));
  }
}

useSettings.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
  apply();
});
darkQuery.addEventListener('change', apply);
apply();
