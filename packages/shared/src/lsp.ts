import { z } from 'zod';
import { CODE_INTEL_LANGUAGES, CodeIntelValues, type CodeIntelLanguage } from './codeIntel';

/**
 * Language servers in the editor (Phase 13a). The workspace host runs the servers and is their
 * only client; browser tabs talk to it over /ws (lsp:* messages), and it shares one server per
 * language and project between them.
 */

/** File extensions a language server is started for, with the LSP language ID they are sent as. */
export const LSP_FILE_TYPES: Record<string, { language: CodeIntelLanguage; languageId: string }> = {
  ts: { language: 'typescript', languageId: 'typescript' },
  mts: { language: 'typescript', languageId: 'typescript' },
  cts: { language: 'typescript', languageId: 'typescript' },
  tsx: { language: 'typescript', languageId: 'typescriptreact' },
  js: { language: 'typescript', languageId: 'javascript' },
  mjs: { language: 'typescript', languageId: 'javascript' },
  cjs: { language: 'typescript', languageId: 'javascript' },
  jsx: { language: 'typescript', languageId: 'javascriptreact' },
};

/** The language server file type of a path, or null when none serves it. */
export function lspFileType(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  // .d.ts and friends are TypeScript too; the last extension decides.
  return LSP_FILE_TYPES[name.slice(dot + 1).toLowerCase()] ?? null;
}

/** Files above this are not sent to a language server (a didOpen must fit in one /ws message). */
export const MAX_LSP_FILE_BYTES = 500_000;

/** The browser's URI for a workspace file: file:/// plus its workspace-relative path. */
export const lspUri = (relPath: string) =>
  'file:///' + relPath.split('/').map(encodeURIComponent).join('/');

/** The workspace-relative path of a browser URI (null when it is not one). */
export function lspPath(uri: string): string | null {
  if (!uri.startsWith('file:///')) return null;
  try {
    const rel = uri.slice('file:///'.length).split('/').map(decodeURIComponent).join('/');
    return rel.split('/').includes('..') ? null : rel;
  } catch {
    return null;
  }
}

/**
 * safe: the server never runs project code (TypeScript: MindXYZ's own TypeScript, so a project's
 * copy and its tsconfig plugins are never loaded). trusted: the project's own tools are used.
 */
export const LSP_MODES = ['safe', 'trusted'] as const;
export type LspMode = (typeof LSP_MODES)[number];

export const LSP_STATES = ['idle', 'starting', 'ready', 'stopped', 'failed'] as const;
export type LspState = (typeof LSP_STATES)[number];

/** Why a file has no language server. */
export const LSP_NONE_REASONS = ['off', 'language', 'unsupported', 'missing', 'too-large'] as const;
export type LspNoneReason = (typeof LSP_NONE_REASONS)[number];

const Language = z.enum(CODE_INTEL_LANGUAGES);

export const LspAttachment = z.object({
  /** The server: `<language>:<project>`. */
  key: z.string(),
  language: Language,
  languageId: z.string(),
  /** Workspace-relative project folder ('' for the workspace root). */
  project: z.string(),
  mode: z.enum(LSP_MODES),
  /** Code execution is on in Settings, so the project can be trusted. */
  canTrust: z.boolean(),
});
export type LspAttachment = z.infer<typeof LspAttachment>;

export const LspServerInfo = z.object({
  key: z.string(),
  language: Language,
  project: z.string(),
  mode: z.enum(LSP_MODES),
  state: z.enum(LSP_STATES),
  /** Memory of the server's processes, when running. */
  memoryMb: z.number().nullable(),
  /** e.g. "TypeScript 6.0.3 (MindXYZ's)" once the server says which it uses. */
  detail: z.string().nullable(),
  error: z.string().nullable(),
});
export type LspServerInfo = z.infer<typeof LspServerInfo>;

// --- Trust -------------------------------------------------------------------------------------

/** A workspace-relative folder: no leading slash, no "..", '' for the root. */
export const ProjectPath = z
  .string()
  .max(4096)
  .refine(
    (p) =>
      !p.startsWith('/') && !p.endsWith('/') && !p.includes('\\') && !p.split('/').includes('..'),
    'Not a workspace-relative folder',
  );

export const CodeTrustRequest = z.object({ project: ProjectPath, trusted: z.boolean() });
export type CodeTrustRequest = z.infer<typeof CodeTrustRequest>;

export interface CodeTrustResponse {
  /** Projects whose language servers may run project code (when code execution is on). */
  trusted: string[];
}

/** What the server sends the workspace host: the settings and the trusted projects. */
export const CodeIntelPush = z.object({
  values: CodeIntelValues,
  trusted: z.array(ProjectPath).max(500),
});
export type CodeIntelPush = z.infer<typeof CodeIntelPush>;
