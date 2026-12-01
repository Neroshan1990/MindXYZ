import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { CodeIntelLanguage, LspMode } from '@mindxyz/shared';

/** What the manager knows about the server it starts for a project. */
export interface ServerContext {
  /** The project folder (absolute). */
  root: string;
  mode: LspMode;
  /** Settings' memory cap per server, in MB. */
  memoryCapMb: number;
}

export interface ServerSpec {
  language: CodeIntelLanguage;
  label: string;
  /** The program to run, or null when it is not installed. */
  command(ctx: ServerContext): { command: string; args: string[] } | null;
  initializationOptions(ctx: ServerContext): unknown;
  /** The answer to a workspace/configuration item (the server asks; the host answers). */
  configuration(section: string | undefined, ctx: ServerContext): unknown;
  /**
   * A server notification the host keeps for the status line (e.g. the TypeScript version in use);
   * returns the text to show, or undefined to ignore it.
   */
  detail?(method: string, params: unknown, ctx: ServerContext): string | undefined;
}

const requireHere = createRequire(import.meta.url);

/** A package installed with MindXYZ itself (its own node_modules), never the project's. */
function bundled(file: string): string | null {
  try {
    return requireHere.resolve(file);
  } catch {
    return null;
  }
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

/** MindXYZ's own TypeScript (6.x: TypeScript 7 has no tsserver.js for the language server). */
export const bundledTsserver = () => bundled('typescript/lib/tsserver.js');

const typescript: ServerSpec = {
  language: 'typescript',
  label: 'TypeScript',
  command() {
    const cli = bundled('typescript-language-server/lib/cli.mjs');
    if (cli) return { command: process.execPath, args: [cli, '--stdio'] };
    const installed = onPath(['typescript-language-server']);
    return installed ? { command: installed, args: ['--stdio'] } : null;
  },
  initializationOptions(ctx) {
    const ours = bundledTsserver();
    return {
      hostInfo: 'mindxyz',
      // Never download @types packages from npm into a cache, in either mode.
      disableAutomaticTypingAcquisition: true,
      maxTsServerMemory: ctx.memoryCapMb,
      // Safe: only MindXYZ's TypeScript, which loads no tsconfig plugins from the project.
      // Trusted: the project's own TypeScript (and its plugins) first, ours when it has none.
      tsserver:
        ctx.mode === 'safe' ? { path: ours ?? undefined } : { fallbackPath: ours ?? undefined },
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

export const SERVER_SPECS: Partial<Record<CodeIntelLanguage, ServerSpec>> = { typescript };
