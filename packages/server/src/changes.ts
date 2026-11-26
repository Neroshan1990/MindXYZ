import type { ServerMessage } from '@mindxyz/shared';

export type ChangeKind = Extract<ServerMessage, { type: 'fs:changed' }>['kind'];
export type ChangeListener = (rel: string, kind: ChangeKind) => void;

/**
 * Changes made through the IDE's own routes (saves, renames, uploads, deletes). They are sent to
 * every client whether or not anyone watches that folder, and even when file watching has failed,
 * so an open editor always learns about a write made by another tab, device or tool.
 */
export class ChangeFeed {
  private readonly listeners = new Set<ChangeListener>();

  on(listener: ChangeListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(rel: string, kind: ChangeKind) {
    for (const l of this.listeners) l(rel, kind);
  }
}
