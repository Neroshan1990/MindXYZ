import path from 'node:path';
import { z } from 'zod';
import { AgentSettings, DEFAULT_AGENT_SETTINGS } from '@mindxyz/shared';
import { readJsonFile, writeJsonFile } from '../stateFile';

/** The agent's settings (model, caps, rules), in DATA_DIR/agent/settings.json, mode 600. */
export class AgentSettingsStore {
  private readonly file: string | null;
  private value: AgentSettings = structuredClone(DEFAULT_AGENT_SETTINGS);

  constructor(
    agentDir: string | null,
    private readonly warn: (msg: string) => void,
  ) {
    this.file = agentDir ? path.join(agentDir, 'settings.json') : null;
    if (!this.file) return;
    try {
      const raw = readJsonFile(this.file);
      if (raw === undefined) return;
      // Fill in fields added in later versions from the defaults.
      const merged = { ...DEFAULT_AGENT_SETTINGS, ...(raw as object) };
      this.value = AgentSettings.parse(merged);
    } catch (err) {
      this.warn(`Could not read ${this.file}, using defaults: ${(err as Error).message}`);
    }
  }

  get(): AgentSettings {
    return this.value;
  }

  set(next: AgentSettings) {
    if (this.file) writeJsonFile(this.file, next);
    this.value = next;
  }
}

const Ledger = z.object({ days: z.record(z.string(), z.number()) });
const KEEP_DAYS = 62;

/** Estimated spend per UTC day across all sessions, for the daily cap. */
export class SpendLedger {
  private readonly file: string | null;
  private days: Record<string, number> = {};

  constructor(
    agentDir: string | null,
    private readonly warn: (msg: string) => void,
  ) {
    this.file = agentDir ? path.join(agentDir, 'usage.json') : null;
    if (!this.file) return;
    try {
      const raw = readJsonFile(this.file);
      if (raw !== undefined) this.days = Ledger.parse(raw).days;
    } catch (err) {
      this.warn(`Could not read ${this.file}: ${(err as Error).message}`);
    }
  }

  static day(now = Date.now()) {
    return new Date(now).toISOString().slice(0, 10);
  }

  today(now = Date.now()): number {
    return this.days[SpendLedger.day(now)] ?? 0;
  }

  /** The last `count` UTC days ending today, oldest first; days without spending are 0. */
  history(count: number, now = Date.now()): { day: string; usd: number }[] {
    const out: { day: string; usd: number }[] = [];
    for (let i = count - 1; i >= 0; i--) {
      const day = SpendLedger.day(now - i * 86_400_000);
      out.push({ day, usd: this.days[day] ?? 0 });
    }
    return out;
  }

  add(usd: number, now = Date.now()) {
    const day = SpendLedger.day(now);
    const next = { ...this.days, [day]: (this.days[day] ?? 0) + usd };
    for (const d of Object.keys(next).sort().slice(0, -KEEP_DAYS)) delete next[d];
    this.days = next;
    if (!this.file) return;
    try {
      writeJsonFile(this.file, { days: next });
    } catch (err) {
      this.warn(`Could not save agent spending: ${(err as Error).message}`);
    }
  }
}
