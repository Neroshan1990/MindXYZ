import { create } from 'zustand';
import type {
  AgentEvent,
  AgentEventRecord,
  AgentMode,
  AgentModelRequest,
  AgentSessionInfo,
  AgentSessionState,
  AgentStatus,
} from '@mindxyz/shared';
import { api } from '../api/endpoints';
import { errorMessage, notify } from '../store';

/**
 * The agent panel's state: the list of sessions and the one that is open, followed live over
 * server-sent events. The server keeps everything; this is a view of it.
 */
interface AgentView {
  status: AgentStatus | null;
  sessions: AgentSessionInfo[];
  currentId: string | null;
  events: AgentEventRecord[];
  /** Tool calls waiting for a decision. */
  pending: string[];
  state: AgentSessionState;
  /** Reply text and progress notes of the request being streamed now. */
  streamText: string;
  streamNotes: string;
  /** The latest usage event of the open conversation (its run, its total, today, context). */
  usage: UsageView | null;
  error: string;
  /**
   * A new session is being created. Until it is open, `currentId` still names the previous one,
   * so the mode picker, Send and the session controls wait, or they would act on that session.
   */
  switching: boolean;
  /** The panel shows the conversation's file changes instead of the transcript. */
  showChanges: boolean;
}

export type UsageView = Omit<Extract<AgentEvent, { type: 'usage' }>, 'type'>;
const usageView = (e: Extract<AgentEvent, { type: 'usage' }>): UsageView => ({
  run: e.run,
  session: e.session,
  todayUsd: e.todayUsd,
  ...(e.context === undefined ? {} : { context: e.context }),
});

export const useAgent = create<AgentView>()(() => ({
  status: null,
  sessions: [],
  currentId: null,
  events: [],
  pending: [],
  state: 'idle',
  streamText: '',
  streamNotes: '',
  usage: null,
  error: '',
  switching: false,
  showChanges: false,
}));

const set = useAgent.setState;
const get = useAgent.getState;

let source: EventSource | null = null;
let lastSeq = 0;

function apply(rec: { seq: number | null; event: AgentEvent }) {
  const e = rec.event;
  if (rec.seq !== null) {
    if (rec.seq <= lastSeq) return; // replayed after a reconnect
    lastSeq = rec.seq;
    set((s) => ({ events: [...s.events, rec as AgentEventRecord] }));
  }
  switch (e.type) {
    case 'text_delta':
      set((s) => ({ streamText: s.streamText + e.text }));
      break;
    case 'note_delta':
      set((s) => ({ streamNotes: s.streamNotes + e.text }));
      break;
    case 'assistant':
      set({ streamText: '', streamNotes: '' });
      break;
    case 'state':
      set({ state: e.state });
      if (e.state === 'idle') set({ pending: [], streamText: '', streamNotes: '' });
      break;
    case 'tool_call':
      if (e.decision === 'ask') set((s) => ({ pending: [...s.pending, e.id] }));
      break;
    case 'approval':
      set((s) => ({ pending: s.pending.filter((id) => id !== e.id) }));
      break;
    case 'usage':
      set({ usage: usageView(e) });
      break;
    case 'run_end':
      set({ pending: [], streamText: '', streamNotes: '' });
      void loadSessions();
      break;
    case 'title':
      set((s) => ({
        sessions: s.sessions.map((x) => (x.id === s.currentId ? { ...x, title: e.title } : x)),
      }));
      break;
    case 'mode':
      set((s) => ({
        sessions: s.sessions.map((x) => (x.id === s.currentId ? { ...x, mode: e.mode } : x)),
      }));
      break;
    case 'model':
      set((s) => ({
        sessions: s.sessions.map((x) =>
          x.id === s.currentId ? { ...x, model: e.model, effort: e.effort } : x,
        ),
      }));
      break;
    default:
  }
}

function follow(id: string) {
  source?.close();
  source = new EventSource(`${api.agentEventsUrl(id)}?after=${lastSeq}`);
  source.onmessage = (m: MessageEvent<string>) => {
    if (get().currentId !== id) return;
    try {
      apply(JSON.parse(m.data) as { seq: number | null; event: AgentEvent });
    } catch {
      /* not ours */
    }
  };
  // EventSource reconnects by itself, sending Last-Event-ID, so nothing is missed.
}

export async function loadStatus() {
  try {
    set({ status: await api.agentStatus() });
  } catch (err) {
    set({ error: errorMessage(err) });
  }
}

export async function loadSessions() {
  try {
    const { sessions } = await api.agentSessions();
    set({ sessions });
    return sessions;
  } catch (err) {
    set({ error: errorMessage(err) });
    return [];
  }
}

export async function openSession(id: string) {
  source?.close();
  source = null;
  lastSeq = 0;
  set({
    currentId: id,
    events: [],
    pending: [],
    streamText: '',
    streamNotes: '',
    usage: null,
    error: '',
    showChanges: false,
  });
  try {
    const d = await api.agentSession(id);
    if (get().currentId !== id) return;
    lastSeq = d.events.at(-1)?.seq ?? 0;
    const lastUsage = [...d.events].reverse().find((r) => r.event.type === 'usage')?.event;
    set({
      events: d.events,
      pending: d.pending,
      state: d.session.state,
      usage: lastUsage?.type === 'usage' ? usageView(lastUsage) : null,
    });
    follow(id);
  } catch (err) {
    set({ error: errorMessage(err) });
  }
}

/** Opens the most recent session, or none. Called when the panel is first shown. */
export async function initAgent() {
  await loadStatus();
  const sessions = await loadSessions();
  if (!get().currentId && sessions[0]) await openSession(sessions[0].id);
}

/** Creates a session and opens it, with `switching` set until it is the current one. */
async function createAndOpen(): Promise<string> {
  set({ switching: true });
  try {
    const { session } = await api.agentCreate();
    set((s) => ({ sessions: [session, ...s.sessions] }));
    await openSession(session.id);
    return session.id;
  } finally {
    set({ switching: false });
  }
}

export async function newSession() {
  if (get().switching) return;
  try {
    await createAndOpen();
  } catch (err) {
    notify(errorMessage(err), 'error');
  }
}

/** Send a message; starts a session first if none is open. */
export async function sendMessage(text: string): Promise<boolean> {
  if (get().switching) return false;
  try {
    const id = get().currentId ?? (await createAndOpen());
    // Before the request: the live events that follow (waiting, idle) must not be overwritten.
    set({ state: 'running', error: '' });
    await api.agentSend(id, text);
    return true;
  } catch (err) {
    set({ error: errorMessage(err), state: 'idle' });
    return false;
  }
}

export async function setMode(mode: AgentMode) {
  const id = get().currentId;
  if (!id || get().switching) return;
  try {
    const { session } = await api.agentMode(id, mode);
    set((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? session : x)) }));
  } catch (err) {
    notify(errorMessage(err), 'error');
  }
}

/** The model and effort for the open conversation's next messages. Returns whether it changed. */
export async function setModelChoice(choice: AgentModelRequest): Promise<boolean> {
  const id = get().currentId;
  if (!id || get().switching) return false;
  try {
    const { session } = await api.agentModel(id, choice);
    set((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? session : x)) }));
    return true;
  } catch (err) {
    notify(errorMessage(err), 'error');
    return false;
  }
}

export async function stopAgent() {
  const id = get().currentId;
  if (id) await api.agentStop(id).catch((err: unknown) => notify(errorMessage(err), 'error'));
}

export async function decide(callId: string, decision: 'allow' | 'deny', always = false) {
  const id = get().currentId;
  if (!id) return;
  try {
    await api.agentDecide(id, callId, { decision, ...(always ? { always } : {}) });
  } catch (err) {
    notify(errorMessage(err), 'error');
  }
}

export async function renameSession(id: string, title: string) {
  try {
    const { session } = await api.agentRename(id, title);
    set((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? session : x)) }));
  } catch (err) {
    notify(errorMessage(err), 'error');
  }
}

export async function deleteSession(id: string) {
  try {
    await api.agentDelete(id);
    const sessions = get().sessions.filter((x) => x.id !== id);
    set({ sessions });
    if (get().currentId === id) {
      source?.close();
      source = null;
      set({ currentId: null, events: [], pending: [], usage: null });
      if (sessions[0]) await openSession(sessions[0].id);
    }
  } catch (err) {
    notify(errorMessage(err), 'error');
  }
}

/** The session that is open, as listed. */
export const useCurrentSession = () =>
  useAgent((s) => s.sessions.find((x) => x.id === s.currentId) ?? null);
