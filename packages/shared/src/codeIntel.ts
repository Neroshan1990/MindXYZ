import { z } from 'zod';

/**
 * Code intelligence settings (Phase 13d): how much the code graph and the language servers may
 * cost in memory and CPU. Five profiles from Off to Maximum, plus Custom once any value is edited.
 * Every value says what it gives and what it costs, and a selection is checked against the
 * machine it runs on. The memory figures are estimates, to be replaced by measurements.
 */

/** Off: nothing runs. Graph: the syntax index (13b). Servers: graph plus language servers (13a). */
export const CODE_ENGINES = ['off', 'graph', 'servers'] as const;
export type CodeEngine = (typeof CODE_ENGINES)[number];

/** Languages a language server can be started for, in display order. */
export const CODE_INTEL_LANGUAGES = [
  'typescript',
  'python',
  'web',
  'bash',
  'go',
  'rust',
  'cpp',
] as const;
export type CodeIntelLanguage = (typeof CODE_INTEL_LANGUAGES)[number];

export const CODE_INTEL_LANGUAGE_LABELS: Record<CodeIntelLanguage, string> = {
  typescript: 'TypeScript/JS',
  python: 'Python',
  web: 'Web files (JSON, CSS, HTML, YAML, Dockerfile)',
  bash: 'Bash',
  go: 'Go',
  rust: 'Rust',
  cpp: 'C/C++',
};

/** Short names, for sentences that list languages. */
const SHORT: Record<CodeIntelLanguage, string> = {
  typescript: 'TypeScript',
  python: 'Python',
  web: 'web files',
  bash: 'Bash',
  go: 'Go',
  rust: 'Rust',
  cpp: 'C/C++',
};

/** The programs looked for on the machine, per language (any one of them is enough). */
export const CODE_INTEL_SERVERS: Record<CodeIntelLanguage, readonly string[]> = {
  typescript: ['typescript-language-server'],
  python: ['pyright-langserver', 'basedpyright-langserver', 'pylsp'],
  web: [
    'vscode-json-language-server',
    'vscode-css-language-server',
    'vscode-html-language-server',
    'yaml-language-server',
    'docker-langserver',
  ],
  bash: ['bash-language-server'],
  go: ['gopls'],
  rust: ['rust-analyzer'],
  cpp: ['clangd'],
};

/** Languages with a precise (SCIP) indexer. */
const PRECISE: ReadonlySet<CodeIntelLanguage> = new Set([
  'typescript',
  'python',
  'go',
  'rust',
  'cpp',
]);

export const START_SERVERS = ['on-use', 'on-open'] as const;
export const PRECISE_INDEX = ['off', 'idle', 'on-save'] as const;
export const CPU_PRIORITIES = ['low', 'normal'] as const;

/** The most servers at once Settings allows (every server there is: 11). */
export const MAX_SERVERS_LIMIT = 12;

const canonical = (langs: CodeIntelLanguage[]) =>
  CODE_INTEL_LANGUAGES.filter((l) => langs.includes(l));

export const CodeIntelValues = z.object({
  engine: z.enum(CODE_ENGINES),
  languages: z.array(z.enum(CODE_INTEL_LANGUAGES)).max(20).transform(canonical),
  /**
   * Language server processes running at once (web files have one per file type); starting one
   * more stops the least recently used.
   */
  maxServers: z.number().int().min(1).max(MAX_SERVERS_LIMIT),
  /** A server above this is stopped and restarted. Node-based servers also get it as heap limit. */
  memoryCapMb: z.number().int().min(256).max(16_384),
  /** Minutes without use before a server stops; null: never. */
  idleStopMinutes: z.number().int().min(1).max(1440).nullable(),
  startServers: z.enum(START_SERVERS),
  preciseIndex: z.enum(PRECISE_INDEX),
  cpuPriority: z.enum(CPU_PRIORITIES),
  /** edit_file and write_file answers include the file's new errors. */
  agentErrors: z.boolean(),
  /**
   * Allow servers features that run project code (build scripts, proc macros, tsserver plugins).
   * A trust decision, not a cost: no profile sets it, and choosing a profile keeps it.
   */
  codeExecution: z.boolean(),
});
export type CodeIntelValues = z.output<typeof CodeIntelValues>;

export const CODE_INTEL_PROFILES = ['off', 'lite', 'balanced', 'performance', 'maximum'] as const;
export type CodeIntelProfileId = (typeof CODE_INTEL_PROFILES)[number];
export type CodeIntelProfileChoice = CodeIntelProfileId | 'custom';

export type CodeIntelProfileValues = Omit<CodeIntelValues, 'codeExecution'>;

const QUIET = {
  maxServers: 1,
  memoryCapMb: 1024,
  idleStopMinutes: 10,
  startServers: 'on-use',
  preciseIndex: 'off',
  cpuPriority: 'low',
} as const;

export const CODE_INTEL_PROFILE_INFO: Record<
  CodeIntelProfileId,
  { label: string; runs: string; values: CodeIntelProfileValues }
> = {
  off: {
    label: 'Off',
    runs: 'Nothing',
    values: { ...QUIET, engine: 'off', languages: [], agentErrors: false },
  },
  lite: {
    label: 'Lite',
    runs: 'Code graph only',
    values: { ...QUIET, engine: 'graph', languages: [], agentErrors: false },
  },
  balanced: {
    label: 'Balanced',
    runs: 'Graph + servers for TypeScript, Python, web files',
    values: {
      engine: 'servers',
      languages: ['typescript', 'python', 'web'],
      maxServers: 3,
      memoryCapMb: 1536,
      idleStopMinutes: 10,
      startServers: 'on-use',
      preciseIndex: 'off',
      cpuPriority: 'low',
      agentErrors: true,
    },
  },
  performance: {
    label: 'Performance',
    runs: 'All languages, precise index when idle',
    values: {
      engine: 'servers',
      languages: [...CODE_INTEL_LANGUAGES],
      maxServers: 6,
      memoryCapMb: 4096,
      idleStopMinutes: 30,
      startServers: 'on-use',
      preciseIndex: 'idle',
      cpuPriority: 'low',
      agentErrors: true,
    },
  },
  maximum: {
    label: 'Maximum',
    runs: 'Everything warm, re-index on every save',
    values: {
      engine: 'servers',
      languages: [...CODE_INTEL_LANGUAGES],
      maxServers: 11,
      memoryCapMb: 4096,
      idleStopMinutes: null,
      startServers: 'on-open',
      preciseIndex: 'on-save',
      cpuPriority: 'normal',
      agentErrors: true,
    },
  },
};

export const DEFAULT_CODE_INTEL_PROFILE: CodeIntelProfileId = 'balanced';

/** A profile's values; code execution is kept from `current` (off when there is none). */
export function profileValues(
  id: CodeIntelProfileId,
  current?: Pick<CodeIntelValues, 'codeExecution'>,
): CodeIntelValues {
  const v = CODE_INTEL_PROFILE_INFO[id].values;
  return { ...v, languages: [...v.languages], codeExecution: current?.codeExecution ?? false };
}

export const DEFAULT_CODE_INTEL: CodeIntelValues = profileValues(DEFAULT_CODE_INTEL_PROFILE);

/** The profile these values are exactly, or 'custom'. Code execution is not part of a profile. */
export function profileOf(values: CodeIntelValues): CodeIntelProfileChoice {
  for (const id of CODE_INTEL_PROFILES) {
    const p = CODE_INTEL_PROFILE_INFO[id].values;
    const same = (Object.keys(p) as (keyof CodeIntelProfileValues)[]).every((k) =>
      k === 'languages'
        ? p.languages.join() === canonical(values.languages).join()
        : p[k] === values[k],
    );
    if (same) return id;
  }
  return 'custom';
}

// --- Estimates -------------------------------------------------------------------------------

interface MemRange {
  typical: number;
  worst: number;
}

interface ServerMemory extends MemRange {
  /** Server processes the language can run (web files: one per file type). */
  processes: number;
  /** The typical figure was measured (on the MindXYZ repository, 2026-12-02), not estimated. */
  measured: boolean;
}

/**
 * Memory per part, in MB, typical to worst, per server process. TypeScript, Python, web files and
 * Bash: typical measured on the MindXYZ repository (TypeScript 480, Pyright 140, HTML 130, CSS
 * 105, YAML 95, JSON and Dockerfile 70, Bash 120); worst estimated for large projects. Go, Rust
 * and C/C++ are estimates: their servers are not bundled.
 */
export const CODE_INTEL_MEMORY: {
  graph: MemRange;
  indexer: MemRange;
  servers: Record<CodeIntelLanguage, ServerMemory>;
} = {
  graph: { typical: 30, worst: 120 },
  /** One precise indexing job at a time. */
  indexer: { typical: 0, worst: 1000 },
  servers: {
    typescript: { processes: 1, typical: 480, worst: 1500, measured: true },
    python: { processes: 1, typical: 150, worst: 800, measured: true },
    web: { processes: 5, typical: 95, worst: 250, measured: true },
    bash: { processes: 1, typical: 120, worst: 300, measured: true },
    go: { processes: 1, typical: 300, worst: 1000, measured: false },
    rust: { processes: 1, typical: 700, worst: 3000, measured: false },
    cpp: { processes: 1, typical: 500, worst: 3000, measured: false },
  },
};

/** Which servers are installed (the machine's), or null when not known: then all count. */
export type InstalledServers = Record<CodeIntelLanguage, string | null> | null | undefined;

/** The selected languages that can run a server: all of them, or those installed. */
const runnable = (v: CodeIntelValues, installed: InstalledServers) =>
  canonical(v.languages).filter((l) => !installed || !!installed[l]);

/** How many server processes the selected (and installed) languages can run in all. */
export const serverProcesses = (v: CodeIntelValues, installed?: InstalledServers) =>
  runnable(v, installed).reduce((n, l) => n + CODE_INTEL_MEMORY.servers[l].processes, 0);

const RAM_TIERS_MB = [1024, 2048, 4096, 8192, 16_384, 32_768, 65_536, 131_072];

/**
 * Extra memory the selection uses, typical to worst, in MB. Given the machine's installed servers,
 * languages without one cost nothing (they stay on the code graph).
 */
export function memoryEstimate(v: CodeIntelValues, installed?: InstalledServers): MemRange {
  if (v.engine === 'off') return { typical: 0, worst: 0 };
  const m = CODE_INTEL_MEMORY;
  let { typical, worst } = m.graph;
  if (v.engine === 'servers') {
    const langs = runnable(v, installed);
    // The servers that can run at once: the biggest processes, each held under the cap.
    const running = langs
      .flatMap((l) => Array.from({ length: m.servers[l].processes }, () => m.servers[l]))
      .sort((a, b) => b.worst - a.worst)
      .slice(0, v.maxServers);
    for (const s of running) {
      typical += Math.min(s.typical, v.memoryCapMb);
      worst += Math.min(s.worst, v.memoryCapMb);
    }
    if (v.preciseIndex !== 'off' && langs.some((l) => PRECISE.has(l))) {
      typical += m.indexer.typical;
      worst += Math.min(m.indexer.worst, v.memoryCapMb);
    }
  }
  return { typical, worst };
}

/** The machine memory a selection needs: its worst case within three quarters of it. 0: any. */
export function memoryNeeded(v: CodeIntelValues, installed?: InstalledServers): number {
  const { worst } = memoryEstimate(v, installed);
  if (worst === 0) return 0;
  return RAM_TIERS_MB.find((t) => worst <= t * 0.75) ?? RAM_TIERS_MB.at(-1)!;
}

const hasPrecise = (v: CodeIntelValues) => v.languages.some((l) => PRECISE.has(l));

/** "300 MB", "2.4 GB". */
export function formatMb(mb: number): string {
  if (mb < 1000) return `${Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
}

/** "300 MB–2.4 GB", "none". */
export function formatRange(r: MemRange): string {
  if (r.worst === 0) return 'none';
  return `${formatMb(r.typical)}–${formatMb(r.worst)}`;
}

const list = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

const ordinal = (n: number) =>
  `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** What the selection runs, in a few words. */
export function runsOf(v: CodeIntelValues): string {
  const id = profileOf(v);
  if (id !== 'custom') return CODE_INTEL_PROFILE_INFO[id].runs;
  if (v.engine === 'off') return 'Nothing';
  if (v.engine === 'graph' || v.languages.length === 0) return 'Code graph only';
  const langs =
    v.languages.length === CODE_INTEL_LANGUAGES.length
      ? 'all languages'
      : list(v.languages.map((l) => SHORT[l]));
  return `Graph + servers for ${langs}`;
}

/** What the selection gives up, one sentence each. */
export function drawbacksOf(v: CodeIntelValues): string[] {
  if (v.engine === 'off') {
    return [
      'No navigation or errors; the agent searches by text, so tasks take more steps and cost more.',
    ];
  }
  if (v.engine === 'graph' || v.languages.length === 0) {
    return [
      'Symbols matched by name; no completion, type errors or safe rename; no errors after agent edits.',
    ];
  }
  const out: string[] = [];
  if (v.startServers === 'on-use') out.push('First use of a language waits for its server.');
  else out.push('Servers for every language start at project open.');
  if (serverProcesses(v) > v.maxServers) {
    out.push(`A ${ordinal(v.maxServers + 1)} server stops the least recently used one.`);
  }
  const off = CODE_INTEL_LANGUAGES.filter((l) => !v.languages.includes(l)).map((l) => SHORT[l]);
  if (off.length > 0) out.push(`${list(off)} off.`);
  const heavy = v.languages.filter((l) => l === 'rust' || l === 'cpp');
  if (heavy.length > 0) {
    out.push(`${heavy.map((l) => SHORT[l]).join(' or ')} alone can use 2–4 GB.`);
  }
  if (v.preciseIndex === 'idle' && hasPrecise(v)) out.push('Background indexing after changes.');
  if (v.preciseIndex === 'on-save' && hasPrecise(v))
    out.push('Indexing on every save slows builds.');
  if (v.idleStopMinutes === null) out.push('Servers never stop.');
  else if (v.idleStopMinutes >= 30) out.push(`Servers kept ${v.idleStopMinutes} min.`);
  if (v.cpuPriority === 'normal') out.push('Servers and indexing compete with builds for CPU.');
  if (!v.agentErrors) out.push('No errors after agent edits.');
  return out;
}

// --- Notes under each control ----------------------------------------------------------------

export interface CodeIntelNote {
  gives: string;
  costs: string;
}

export type CodeIntelField = keyof CodeIntelValues;

/** What the field's current value gives and what it costs. */
export function valueNote(field: CodeIntelField, v: CodeIntelValues): CodeIntelNote {
  switch (field) {
    case 'engine':
      return {
        off: {
          gives: 'Nothing runs: no memory or CPU used.',
          costs:
            'No outline, symbols or call graph; the agent searches by text, taking more steps.',
        },
        graph: {
          gives:
            'Outlines, symbols, references, callers and impact from a syntax index of every file.',
          costs: '30–120 MB. Matched by name, not by type; no completion or type errors.',
        },
        servers: {
          gives:
            'The graph, plus completion, hover, type errors and safe rename from language servers.',
          costs: 'Hundreds of MB per language; language servers may run project code (see below).',
        },
      }[v.engine];
    case 'languages': {
      const worst = v.languages.reduce((s, l) => s + CODE_INTEL_MEMORY.servers[l].worst, 0);
      return {
        gives:
          v.languages.length === 0
            ? 'No language server; every language stays on the code graph.'
            : `Servers for ${list(v.languages.map((l) => SHORT[l]))}.`,
        costs:
          v.languages.length === 0
            ? 'None.'
            : `Up to ${formatMb(worst)} if all run at their largest; Rust and C/C++ are the heaviest.`,
      };
    }
    case 'maxServers':
      return {
        gives: `${v.maxServers} server${v.maxServers === 1 ? '' : 's'} ready at once (web files have one per file type).`,
        costs: `Opening a ${ordinal(v.maxServers + 1)} stops the least recently used one; going back to it waits for a restart.`,
      };
    case 'memoryCapMb':
      return {
        gives: `A server stops and restarts above ${formatMb(v.memoryCapMb)}, so one project cannot take the machine.`,
        costs:
          v.memoryCapMb < 2048
            ? 'Big TypeScript or Rust projects can hit it and restart often.'
            : 'A runaway server can hold this much until it is stopped.',
      };
    case 'idleStopMinutes':
      return v.idleStopMinutes === null
        ? {
            gives: 'Servers stay warm: answers come at once.',
            costs: 'Their memory is never given back.',
          }
        : {
            gives: `Memory is given back ${v.idleStopMinutes} min after a language was last used.`,
            costs: 'The next use waits for the server to start and load the project.',
          };
    case 'startServers':
      return v.startServers === 'on-use'
        ? {
            gives: 'Only languages you open start a server.',
            costs: 'The first hover or completion in a language waits for its server.',
          }
        : {
            gives: 'Every selected language is ready when the project opens.',
            costs: 'Memory and CPU for languages you may not touch.',
          };
    case 'preciseIndex':
      return {
        off: {
          gives: 'No background indexing.',
          costs: 'References and callers come from the syntax graph: matched by name.',
        },
        idle: {
          gives: 'Exact references and callers, refreshed when the machine is idle.',
          costs: 'An indexing job after changes: CPU and up to 1 GB while it runs.',
        },
        'on-save': {
          gives: 'Exact references and callers, up to date after every save.',
          costs: 'Indexing on each save competes with builds and tests.',
        },
      }[v.preciseIndex];
    case 'cpuPriority':
      return v.cpuPriority === 'low'
        ? {
            gives: 'Terminals and builds come first (nice and ionice).',
            costs: 'Indexing and first answers are slower while a build runs.',
          }
        : {
            gives: 'Servers and indexing get the CPU as soon as they need it.',
            costs: 'Builds and terminals slow down while a server indexes.',
          };
    case 'agentErrors':
      return v.agentErrors
        ? {
            gives:
              "The agent sees an edited file's new errors in the edit's answer and fixes them.",
            costs: 'A short wait after each agent edit, and a few hundred tokens per answer.',
          }
        : {
            gives: 'Edit answers stay short.',
            costs: 'The agent finds broken imports or types only when it runs a build.',
          };
    case 'codeExecution':
      return v.codeExecution
        ? {
            gives:
              'Full results for projects that need build scripts, proc macros or tsserver plugins; trusted projects can be recorded in Function flow.',
            costs:
              'Opening a project can run its code as the terminal user, before any approval: a cloned repo can run anything.',
          }
        : {
            gives: "Language servers never run a project's code.",
            costs:
              'Rust proc macros, build-script output and tsserver plugins are missing from results, and Function flow cannot record.',
          };
  }
}

// --- Warnings for a selection on a machine ---------------------------------------------------

export interface CodeIntelMachine {
  /** Memory the workspace host may use: the machine's, or its container's limit. */
  totalMb: number;
  cores: number;
  /** The server program found for each language, or null when none is installed. */
  servers: Record<CodeIntelLanguage, string | null>;
}

export type CodeIntelWarningLevel = 'info' | 'warn' | 'danger';

export interface CodeIntelWarning {
  level: CodeIntelWarningLevel;
  text: string;
  /** The control it is about, if one. */
  field?: CodeIntelField;
}

export interface CodeIntelSummary {
  profile: CodeIntelProfileChoice;
  runs: string;
  memory: MemRange;
  /** Machine memory the selection needs (0: any). */
  needsMb: number;
  drawbacks: string[];
  /** Most severe first. */
  warnings: CodeIntelWarning[];
}

const RANK: Record<CodeIntelWarningLevel, number> = { danger: 0, warn: 1, info: 2 };

/** Everything the Settings page shows about a selection; machine checks only when it is known. */
export function describeSelection(
  v: CodeIntelValues,
  machine?: CodeIntelMachine | null,
): CodeIntelSummary {
  const memory = memoryEstimate(v, machine?.servers);
  const warnings: CodeIntelWarning[] = [];
  const servers = v.engine === 'servers';

  // Options with no effect.
  if (!servers) {
    const unused = [
      v.languages.length > 0 && 'languages',
      v.preciseIndex !== 'off' && 'precise indexing',
      v.agentErrors && 'errors for the agent',
      v.codeExecution && 'code execution',
    ].filter((x): x is string => typeof x === 'string');
    if (unused.length > 0) {
      warnings.push({
        level: 'info',
        field: 'engine',
        text: `Without language servers, ${list(unused)} ${unused.length === 1 ? 'has' : 'have'} no effect.`,
      });
    }
  } else {
    if (v.languages.length === 0) {
      warnings.push({
        level: 'warn',
        field: 'languages',
        text: 'No language selected: no server will start, so this is the same as Lite.',
      });
    } else if (v.maxServers > serverProcesses(v)) {
      const n = serverProcesses(v);
      warnings.push({
        level: 'info',
        field: 'maxServers',
        text: `The selected languages run at most ${n} server${n === 1 ? '' : 's'}; a limit of ${v.maxServers} has no effect.`,
      });
    }
    if (v.preciseIndex !== 'off' && v.languages.length > 0 && !hasPrecise(v)) {
      warnings.push({
        level: 'info',
        field: 'preciseIndex',
        text: 'None of the selected languages has a precise indexer; precise indexing has no effect.',
      });
    }
    if (v.languages.includes('rust') && v.memoryCapMb < 2048) {
      warnings.push({
        level: 'warn',
        field: 'memoryCapMb',
        text: `rust-analyzer usually needs 2 GB or more; under a ${formatMb(v.memoryCapMb)} cap it will be stopped and restarted on real crates.`,
      });
    }
    if (v.codeExecution) {
      warnings.push({
        level: 'warn',
        field: 'codeExecution',
        text: 'Language servers may run project code (build scripts, proc macros, plugins) as the terminal user, without an approval. Turn it on only for code you trust.',
      });
    }
  }

  if (machine) {
    if (memory.worst > machine.totalMb * 0.75) {
      warnings.push({
        level: 'danger',
        text: `The worst case, ${formatMb(memory.worst)}, is over three quarters of the ${formatMb(machine.totalMb)} this machine has: builds and terminals can be killed for memory.`,
      });
    } else if (memory.worst > machine.totalMb * 0.5) {
      warnings.push({
        level: 'warn',
        text: `The worst case, ${formatMb(memory.worst)}, is over half of the ${formatMb(machine.totalMb)} this machine has: builds may slow down.`,
      });
    }
    if (servers && machine.cores <= 2) {
      if (v.preciseIndex !== 'off' && hasPrecise(v)) {
        warnings.push({
          level: 'warn',
          field: 'preciseIndex',
          text: `Precise indexing on ${machine.cores} core${machine.cores === 1 ? '' : 's'} slows terminals and builds while it runs.`,
        });
      }
      if (v.cpuPriority === 'normal') {
        warnings.push({
          level: 'warn',
          field: 'cpuPriority',
          text: `With ${machine.cores} core${machine.cores === 1 ? '' : 's'}, servers at normal priority compete with every build.`,
        });
      }
    }
    if (servers) {
      const missing = v.languages.filter((l) => !machine.servers[l]);
      if (missing.length > 0) {
        warnings.push({
          level: 'info',
          field: 'languages',
          text: `Not installed: ${missing.map((l) => `${SHORT[l]} (${CODE_INTEL_SERVERS[l][0]})`).join(', ')}. Until one is, ${missing.length === 1 ? 'that language stays' : 'those languages stay'} on the code graph.`,
        });
      }
    }
  }

  warnings.sort((a, b) => RANK[a.level] - RANK[b.level]);
  return {
    profile: profileOf(v),
    runs: runsOf(v),
    memory,
    needsMb: memoryNeeded(v, machine?.servers),
    drawbacks: drawbacksOf(v),
    warnings,
  };
}

export interface CodeIntelProfileFit {
  fits: boolean;
  /** Why it does not fit. */
  reason?: string;
}

/** Whether a profile fits this machine's memory; profiles that do not are greyed out. */
export function profileFit(id: CodeIntelProfileId, machine: CodeIntelMachine): CodeIntelProfileFit {
  // Only the servers installed here count: a language without one stays on the code graph.
  const needs = memoryNeeded(profileValues(id), machine.servers);
  // A "16 GB" machine reports a little less (the kernel's share, a VM's overhead).
  if (needs * 0.9 <= machine.totalMb) return { fits: true };
  return {
    fits: false,
    reason: `Needs about ${formatMb(needs)}; this machine has ${formatMb(machine.totalMb)}.`,
  };
}

// --- API ---------------------------------------------------------------------------------------

export interface CodeIntelSettingsResponse {
  values: CodeIntelValues;
  profile: CodeIntelProfileChoice;
  /** False when the workspace host could not be told yet; it is told as soon as it answers. */
  applied: boolean;
}

export type CodeMachineResponse = CodeIntelMachine;
