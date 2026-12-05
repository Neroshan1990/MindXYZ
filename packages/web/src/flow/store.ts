import { create } from 'zustand';
import type { FlowData, FlowProjectResponse, FlowRun, FlowStaticResponse } from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { editorView } from '../editor/session';
import { errorMessage, getState as appState, notify, showFlowTab } from '../store';
import { onConnected, onServerMessage } from '../sync';
import { functionAt } from './layout';

/** What the Flow tab shows: a recording, or the possible flow from a function. */
export type FlowSource =
  { kind: 'run'; id: string } | { kind: 'static'; path: string; name: string };

export interface FlowState {
  runs: FlowRun[];
  source: FlowSource | null;
  data: FlowData | null;
  possible: FlowStaticResponse | null;
  loading: boolean;
  error: string | null;
  selected: number | null;
  view: 'graph' | 'tree';
  /** The record form. */
  command: string;
  cwd: string;
  project: FlowProjectResponse | null;
  starting: boolean;
}

const narrow = () =>
  typeof matchMedia !== 'undefined' && matchMedia('(max-width: 499.98px)').matches;

export const useFlow = create<FlowState>()(() => ({
  runs: [],
  source: null,
  data: null,
  possible: null,
  loading: false,
  error: null,
  selected: null,
  view: narrow() ? 'tree' : 'graph',
  command: '',
  cwd: '',
  project: null,
  starting: false,
}));
const set = useFlow.setState;
const get = useFlow.getState;

let loadSeq = 0;

export async function loadRuns() {
  try {
    const { runs } = await api.flowRuns();
    set({ runs });
    return runs;
  } catch (err) {
    set({ error: errorMessage(err) });
    return get().runs;
  }
}

/** Show a source in the Flow tab and load what it needs. */
export async function showSource(source: FlowSource | null) {
  const seq = ++loadSeq;
  set({ source, selected: null, error: null, loading: !!source, data: null, possible: null });
  if (!source) return;
  try {
    if (source.kind === 'run') {
      const data = await api.flowRun(source.id);
      if (seq === loadSeq) set({ data, loading: false });
    } else {
      const possible = await api.flowStatic(source.path, source.name);
      if (seq !== loadSeq) return;
      set({
        possible,
        loading: false,
        selected: possible.entry ? 0 : null,
        error: possible.entry ? null : `${source.name} was not found in ${source.path}.`,
      });
    }
  } catch (err) {
    if (seq === loadSeq) set({ loading: false, error: errorMessage(err) });
  }
}

/** Open the Flow tab: the newest recording, unless something is shown already. */
export async function openFlow(source?: FlowSource) {
  showFlowTab();
  const runs = await loadRuns();
  if (source) return showSource(source);
  if (!get().source && runs[0]) return showSource({ kind: 'run', id: runs[0].id });
}

/** Whether the record form's folder can be recorded (code execution, trust). */
export async function checkProject(cwd = get().cwd) {
  try {
    const project = await api.flowProject(cwd);
    if (get().cwd === cwd) set({ project });
  } catch {
    if (get().cwd === cwd) set({ project: null });
  }
}

export async function trustProject() {
  const p = get().project;
  if (!p) return;
  try {
    await api.setCodeTrust(p.project, true);
    notify(`Trusted ${p.project || 'the workspace root'}.`);
  } catch (err) {
    notify(`Could not trust it: ${errorMessage(err)}`, 'error');
  }
  // The workspace host hears about it a moment later.
  for (let i = 0; i < 10; i++) {
    await checkProject();
    if (get().project?.trusted) break;
    await new Promise((r) => setTimeout(r, 300));
  }
}

export async function record() {
  const { command, cwd } = get();
  if (!command.trim()) return;
  set({ starting: true, error: null });
  try {
    const run = await api.flowStart(command.trim(), cwd);
    set((s) => ({ runs: [run, ...s.runs.filter((r) => r.id !== run.id)] }));
    await showSource({ kind: 'run', id: run.id });
  } catch (err) {
    set({ error: errorMessage(err) });
    void checkProject();
  } finally {
    set({ starting: false });
  }
}

export async function stopRecording(id: string) {
  try {
    await api.flowStop(id);
  } catch (err) {
    notify(`Could not stop it: ${errorMessage(err)}`, 'error');
  }
}

export async function deleteRun(id: string) {
  try {
    await api.flowDelete(id);
    const runs = get().runs.filter((r) => r.id !== id);
    set({ runs });
    const src = get().source;
    if (src?.kind === 'run' && src.id === id) {
      await showSource(runs[0] ? { kind: 'run', id: runs[0].id } : null);
    }
  } catch (err) {
    notify(`Could not delete it: ${errorMessage(err)}`, 'error');
  }
}

export const select = (fn: number | null) => set({ selected: fn });

/** The editor's "Show call flow": the possible flow from the function around the cursor. */
export async function showFlowFromCursor(path: string) {
  const view = editorView();
  const line = view ? view.state.doc.lineAt(view.state.selection.main.head).number : 1;
  try {
    const outline = await api.codeOutline(path);
    const name = functionAt(outline.symbols, line);
    if (!name) {
      notify('Put the cursor inside a function to see what it calls.');
      return;
    }
    await openFlow({ kind: 'static', path, name });
  } catch (err) {
    notify(`No call flow for this file: ${errorMessage(err)}`, 'error');
  }
}

// Recordings start and end elsewhere too (another tab, the agent): keep the list current.
onServerMessage((msg) => {
  if (msg.type !== 'flow:status') return;
  if (appState().flowTab === 'closed') return;
  void loadRuns();
  const src = get().source;
  if (src?.kind !== 'run' || src.id !== msg.id) return;
  if (msg.state === 'deleted') void showSource(null);
  else if (msg.state !== 'recording') void showSource(src);
});
onConnected(() => {
  if (appState().flowTab !== 'closed') void loadRuns();
});
