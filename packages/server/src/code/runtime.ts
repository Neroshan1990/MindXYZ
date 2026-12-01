import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CODE_INTEL_LANGUAGES,
  CODE_INTEL_SERVERS,
  CodeIntelValues,
  DEFAULT_CODE_INTEL,
  type CodeIntelLanguage,
  type CodeMachineResponse,
} from '@mindxyz/shared';
import { HttpError } from '../http';
import { SERVER_SPECS } from '../lsp/servers';
import { readJsonFile, writeJsonFile } from '../stateFile';

export const CODE_INTEL_OFF =
  'Code intelligence is off (Settings → Code intelligence). Use search_text and find_files.';

/**
 * The code intelligence settings as the workspace host applies them. The server keeps the real
 * copy (in DATA_DIR, which terminals cannot write) and sends it here when it starts and when it
 * changes. The host keeps the last one in its own state folder so a host restarted on its own
 * keeps the choice, but never with code execution on: that only comes from the server.
 */
export class CodeIntelRuntime {
  private values: CodeIntelValues;
  private trustedProjects: string[] = [];
  private readonly listeners = new Set<(v: CodeIntelValues) => void>();

  constructor(
    private readonly cacheFile: string | null,
    private readonly warn: (msg: string) => void = () => {},
  ) {
    this.values = DEFAULT_CODE_INTEL;
    if (!cacheFile) return;
    try {
      const raw = readJsonFile(cacheFile);
      if (raw !== undefined) {
        this.values = CodeIntelValues.parse({
          ...DEFAULT_CODE_INTEL,
          ...(raw as object),
          codeExecution: false,
        });
      }
    } catch (err) {
      this.warn(`Could not read ${cacheFile}, using defaults: ${(err as Error).message}`);
    }
  }

  get(): CodeIntelValues {
    return this.values;
  }

  /** Projects whose language servers may run project code (with code execution on). */
  trusted(): readonly string[] {
    return this.trustedProjects;
  }

  /** Never cached by the host: like code execution, trust only comes from the server. */
  apply(values: CodeIntelValues, trusted: readonly string[] = []) {
    this.values = values;
    this.trustedProjects = [...trusted];
    if (this.cacheFile) {
      try {
        writeJsonFile(this.cacheFile, { ...values, codeExecution: false });
      } catch (err) {
        this.warn(`Could not save code intelligence settings: ${(err as Error).message}`);
      }
    }
    for (const fn of this.listeners) fn(values);
  }

  onChange(fn: (v: CodeIntelValues) => void) {
    this.listeners.add(fn);
  }

  /** Throws the "off" answer (409) when the owner turned code intelligence off. */
  assertOn() {
    if (this.values.engine === 'off') throw new HttpError(409, CODE_INTEL_OFF);
  }
}

const MiB = 1024 * 1024;

/** A cgroup limit (v2, then v1) below the machine's, in bytes; null when there is none. */
async function cgroupMemoryLimit(): Promise<number | null> {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    const text = await readFile(file, 'utf8').catch(() => null);
    const n = text ? Number(text.trim()) : NaN;
    // "max", or v1's "no limit" (a huge number), mean unlimited.
    if (Number.isFinite(n) && n > 0 && n < os.totalmem()) return n;
  }
  return null;
}

/** CPUs a cgroup quota allows (v2 cpu.max "quota period"); null when unlimited. */
async function cgroupCpuLimit(): Promise<number | null> {
  const text = await readFile('/sys/fs/cgroup/cpu.max', 'utf8').catch(() => null);
  const [quota, period] = (text ?? '').trim().split(/\s+/).map(Number);
  if (!quota || !period || !Number.isFinite(quota)) return null;
  return Math.max(1, Math.ceil(quota / period));
}

async function isExecutable(file: string) {
  const st = await stat(file).catch(() => null);
  return !!st && st.isFile() && (st.mode & 0o111) !== 0;
}

/** The first of `names` found on PATH or in the workspace's node_modules/.bin. */
async function findProgram(names: readonly string[], dirs: string[]): Promise<string | null> {
  for (const name of names) {
    for (const dir of dirs) {
      const file = path.join(dir, name);
      if (await isExecutable(file)) return file;
    }
  }
  return null;
}

/**
 * What this machine (or container) offers the language servers: memory, CPUs, and which servers
 * are installed. Reported as the terminal user sees it.
 */
export async function detectMachine(root: string): Promise<CodeMachineResponse> {
  const [memLimit, cpuLimit] = await Promise.all([cgroupMemoryLimit(), cgroupCpuLimit()]);
  const totalMb = Math.round((memLimit ?? os.totalmem()) / MiB);
  const cores = Math.min(os.availableParallelism(), cpuLimit ?? Infinity);
  const dirs = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d)),
    path.join(root, 'node_modules', '.bin'),
  ];
  // Servers installed with MindXYZ first, then programs on PATH or in node_modules/.bin.
  const found = await Promise.all(
    CODE_INTEL_LANGUAGES.map(async (l) => {
      for (const spec of Object.values(SERVER_SPECS)) {
        if (spec.language !== l) continue;
        const cmd = spec.command({ root, mode: 'safe', memoryCapMb: 0 });
        if (cmd)
          return cmd.command === process.execPath ? (cmd.args[0] ?? cmd.command) : cmd.command;
      }
      return findProgram(CODE_INTEL_SERVERS[l], dirs);
    }),
  );
  const servers = Object.fromEntries(
    CODE_INTEL_LANGUAGES.map((l, i) => [l, found[i] ?? null]),
  ) as Record<CodeIntelLanguage, string | null>;
  return { totalMb, cores, servers };
}
