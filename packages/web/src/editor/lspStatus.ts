import { create } from 'zustand';
import type { LspAttachment, LspServerInfo } from '@mindxyz/shared';
import { onServerMessage } from '../sync';

/**
 * Language server state for the editor's toolbar and banners. Small and always loaded; the client
 * itself (editor/lsp.ts, with @codemirror/lsp-client) loads only when a file needs it.
 */
export const useLsp = create<{
  servers: Record<string, LspServerInfo>;
  /** The server of each open file (null: none, with no reason to show). */
  attached: Record<string, LspAttachment | null>;
}>()(() => ({ servers: {}, attached: {} }));

export function setAttached(path: string, attachment: LspAttachment | null) {
  useLsp.setState((s) => ({ attached: { ...s.attached, [path]: attachment } }));
}

export function forgetAttached(path: string) {
  useLsp.setState((s) => {
    const attached = { ...s.attached };
    delete attached[path];
    return { attached };
  });
}

onServerMessage((msg) => {
  if (msg.type === 'lsp:status') {
    useLsp.setState({ servers: Object.fromEntries(msg.servers.map((s) => [s.key, s])) });
  }
});

/** What the toolbar says about a file's language server. */
export function serverLabel(server: LspServerInfo | undefined): string | null {
  if (!server) return null;
  const name = server.language === 'typescript' ? 'TypeScript' : server.language;
  switch (server.state) {
    case 'starting':
      return `${name}: starting…`;
    case 'ready':
      return `${name}: ready`;
    case 'failed':
      return `${name}: stopped`;
    case 'stopped':
      return `${name}: restarting…`;
    default:
      // idle: stopped to save memory, starts again on the next request
      return `${name}: paused`;
  }
}
