import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  LSP_SERVER_INFO,
  type CodeIntelLanguage,
  type LspMode,
  type LspServerId,
} from '@mindxyz/shared';

/** What the manager knows about the server it starts for a project. */
export interface ServerContext {
  /** The project folder (absolute). */
  root: string;
  mode: LspMode;
  /** Settings' memory cap per server, in MB. */
  memoryCapMb: number;
}

export interface ServerSpec {
  id: LspServerId;
  language: CodeIntelLanguage;
  label: string;
  /**
   * Whether the server can run a project's code at all (TypeScript plugins and the project's own
   * TypeScript, a Python virtual environment's interpreter). Trusting a project matters only then.
   */
  runsProjectCode: boolean;
  /** The program to run, or null when it is not installed. */
  command(ctx: ServerContext): { command: string; args: string[] } | null;
  initializationOptions(ctx: ServerContext): unknown;
  /** The answer to a workspace/configuration item (the server asks; the host answers). */
  configuration(section: string | undefined, ctx: ServerContext): unknown;
  /** Notifications to send right after `initialized`. */
  afterInitialize?: { method: string; params: unknown }[];
  /**
   * A server notification the host keeps for the status line (e.g. the TypeScript version in use);
   * returns the text to show, or undefined to ignore it.
   */
  detail?(method: string, params: unknown, ctx: ServerContext): string | undefined;
  /** The status line once the server has started, until `detail` says more. */
  startedDetail?(ctx: ServerContext): string;
}

const requireHere = createRequire(import.meta.url);

/** A file installed with MindXYZ itself (its own node_modules), never the project's. */
function bundled(file: string): string | null {
  try {
    return requireHere.resolve(file);
  } catch {
    return null;
  }
}

/**
 * The folder of a package installed with MindXYZ, found by looking through the folders Node would
 * search (works when a package's "exports" hide its files from require.resolve).
 */
function packageDir(name: string): string | null {
  for (const dir of requireHere.resolve.paths(name) ?? []) {
    const candidate = path.join(dir, name);
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
  }
  return null;
}

/** The first of `names` on PATH. */
function onPath(names: readonly string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((d) => path.isAbsolute(d));
  for (const name of names) {
    for (const dir of dirs) {
      const file = path.join(dir, name);
      if (existsSync(file)) return file;
    }
  }
  return null;
}

/** A Node script from a package installed with MindXYZ, else a program on PATH. */
function nodeServer(pkg: string, script: string, pathNames: string[], args: string[]) {
  return () => {
    const dir = packageDir(pkg);
    const file = dir ? path.join(dir, script) : null;
    if (file && existsSync(file)) return { command: process.execPath, args: [file, ...args] };
    const installed = onPath(pathNames);
    return installed ? { command: installed, args } : null;
  };
}

/** MindXYZ's own TypeScript (6.x: TypeScript 7 has no tsserver.js for the language server). */
export const bundledTsserver = () => bundled('typescript/lib/tsserver.js');

const base = (id: LspServerId) => ({
  id,
  language: LSP_SERVER_INFO[id].language,
  label: LSP_SERVER_INFO[id].label,
});

const typescript: ServerSpec = {
  ...base('typescript'),
  runsProjectCode: true,
  command: nodeServer(
    'typescript-language-server',
    'lib/cli.mjs',
    ['typescript-language-server'],
    ['--stdio'],
  ),
  initializationOptions(ctx) {
    const ours = bundledTsserver();
    return {
      hostInfo: 'mindxyz',
      // Never download @types packages from npm into a cache, in either mode.
      disableAutomaticTypingAcquisition: true,
      maxTsServerMemory: ctx.memoryCapMb,
      // Safe: only MindXYZ's TypeScript, which loads no tsconfig plugins from the project.
      // Trusted: the project's own TypeScript (and its plugins) first, ours when it has none.
      // One tsserver for everything: its syntax-only helper answers from open files alone while
      // the project loads (references and definitions missing other files), and costs memory.
      tsserver: {
        useSyntaxServer: 'never',
        ...(ctx.mode === 'safe'
          ? { path: ours ?? undefined }
          : { fallbackPath: ours ?? undefined }),
      },
      preferences: { includeCompletionsForModuleExports: true, quotePreference: 'auto' },
    };
  },
  configuration(section) {
    if (section === 'formattingOptions') return { tabSize: 2, insertSpaces: true };
    return null;
  },
  detail(method, params) {
    if (method !== '$/typescriptVersion') return undefined;
    const p = params as { version?: string; source?: string };
    const whose =
      p.source === 'workspace'
        ? "the project's"
        : p.source === 'user-setting' || p.source === 'bundled'
          ? "MindXYZ's"
          : (p.source ?? '');
    return `TypeScript ${p.version ?? '?'} (${whose})`;
  },
};

/** The interpreter of a project's virtual environment (.venv or venv), if it has one. */
function projectPython(root: string): string | null {
  for (const dir of ['.venv', 'venv']) {
    const file = path.join(root, dir, 'bin', 'python');
    if (existsSync(file)) return file;
  }
  return null;
}

const python: ServerSpec = {
  ...base('python'),
  runsProjectCode: true,
  command: nodeServer(
    'pyright',
    'langserver.index.js',
    ['pyright-langserver', 'basedpyright-langserver'],
    ['--stdio'],
  ),
  initializationOptions: () => ({}),
  configuration(section, ctx) {
    // Pyright runs an interpreter to find installed packages (with the project folder removed
    // from its import path). Safe: the system's python3. Trusted: the project's own venv.
    const venv = ctx.mode === 'trusted' ? projectPython(ctx.root) : null;
    if (section === 'python') return venv ? { pythonPath: venv } : {};
    if (section === 'python.analysis') {
      return {
        autoSearchPaths: true,
        diagnosticMode: 'openFilesOnly',
        typeCheckingMode: 'standard',
      };
    }
    return {};
  },
  startedDetail: (ctx) =>
    ctx.mode === 'trusted' && projectPython(ctx.root)
      ? "Pyright, the project's Python"
      : "Pyright, the system's Python",
};

/** The VS Code JSON, CSS and HTML servers, from vscode-langservers-extracted. */
const extracted = (id: 'json' | 'css' | 'html', name: string, extra: () => unknown) => ({
  ...base(id),
  runsProjectCode: false,
  command: nodeServer('vscode-langservers-extracted', `bin/${name}`, [name], ['--stdio']),
  initializationOptions: extra,
});

const json: ServerSpec = {
  // Schemas on the web are asked of the client (the host), which refuses: opening a file never
  // makes the workspace fetch a URL written in it. Schemas on disk are read.
  ...extracted('json', 'vscode-json-language-server', () => ({
    handledSchemaProtocols: ['file'],
    provideFormatter: true,
  })),
  configuration: (section) =>
    section === 'json' ? { validate: { enable: true }, format: { enable: true } } : {},
};

const css: ServerSpec = {
  ...extracted('css', 'vscode-css-language-server', () => ({ provideFormatter: true })),
  configuration: (section) =>
    section === 'css' || section === 'scss' || section === 'less' ? { validate: true } : {},
};

const html: ServerSpec = {
  ...extracted('html', 'vscode-html-language-server', () => ({
    provideFormatter: true,
    embeddedLanguages: { css: true, javascript: true },
  })),
  configuration: (section) =>
    section === 'html' ? { validate: { scripts: true, styles: true } } : {},
};

const yaml: ServerSpec = {
  ...base('yaml'),
  runsProjectCode: false,
  command: nodeServer(
    'yaml-language-server',
    'bin/yaml-language-server',
    ['yaml-language-server'],
    ['--stdio'],
  ),
  initializationOptions: () => ({}),
  // Web schemas go to the client (the host refuses them) and the schema catalogue is off, so YAML
  // files never make the workspace fetch anything.
  afterInitialize: [{ method: 'yaml/registerContentRequest', params: null }],
  configuration: (section) =>
    section === 'yaml'
      ? {
          validate: true,
          hover: true,
          completion: true,
          format: { enable: true },
          schemaStore: { enable: false },
          kubernetesCRDStore: { enable: false },
        }
      : {},
};

const dockerfile: ServerSpec = {
  ...base('dockerfile'),
  runsProjectCode: false,
  command: nodeServer(
    'dockerfile-language-server-nodejs',
    'bin/docker-langserver',
    ['docker-langserver'],
    ['--stdio'],
  ),
  initializationOptions: () => ({}),
  configuration: () => ({}),
};

const bash: ServerSpec = {
  ...base('bash'),
  // It runs shellcheck (when installed), which only reads files; explainshell stays off.
  runsProjectCode: false,
  command: nodeServer('bash-language-server', 'out/cli.js', ['bash-language-server'], ['start']),
  initializationOptions: () => ({}),
  configuration: (section) =>
    section === 'bashIde' ? { explainshellEndpoint: '', backgroundAnalysisMaxFiles: 500 } : {},
};

export const SERVER_SPECS: Partial<Record<LspServerId, ServerSpec>> = {
  typescript,
  python,
  json,
  css,
  html,
  yaml,
  dockerfile,
  bash,
};
