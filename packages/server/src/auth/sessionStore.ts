import path from 'node:path';
import { readJsonFile, writeJsonFile } from '../stateFile';

/**
 * The session generation: every cookie carries the generation it was issued in, and only
 * cookies from the current one are accepted. "Log out other devices" raises it.
 *
 * Stored in the server's data directory, which must persist across restarts (otherwise
 * revoked cookies would become valid again) and should not be writable by terminals.
 */
export class SessionStore {
  private generation = 0;
  private readonly file: string | null;

  constructor(
    dataDir: string | null,
    private readonly warn: (msg: string) => void = () => {},
  ) {
    this.file = dataDir ? path.join(dataDir, 'session.json') : null;
    if (!this.file) return;
    try {
      const data = readJsonFile(this.file) as { generation?: unknown } | undefined;
      if (typeof data?.generation === 'number' && Number.isInteger(data.generation)) {
        this.generation = data.generation;
      }
    } catch (err) {
      this.warn(`Could not read ${this.file}: ${(err as Error).message}`);
    }
  }

  get current(): number {
    return this.generation;
  }

  /** Invalidate every existing session. Returns the new generation. */
  bump(): number {
    this.generation += 1;
    if (this.file) {
      try {
        writeJsonFile(this.file, { generation: this.generation });
      } catch (err) {
        // Still revoked for as long as this process runs; say why it will not survive a restart.
        this.warn(`Could not save ${this.file}: ${(err as Error).message}`);
      }
    }
    return this.generation;
  }
}
