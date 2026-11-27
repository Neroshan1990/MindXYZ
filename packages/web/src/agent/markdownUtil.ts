// Pure helpers for rendering the agent's Markdown replies. No DOM or CodeMirror here, so they are
// unit-tested directly (test/agent-markdown.test.ts).
import { LANGUAGE_LABELS, detectLanguage, type LanguageId } from '../editor/languages';

/** Fence tags that are not a file extension or one of our language ids. */
const FENCE_ALIASES: Record<string, LanguageId> = {
  console: 'shell',
  shellsession: 'shell',
  terminal: 'shell',
  pwsh: 'powershell',
  ps: 'powershell',
  golang: 'go',
  'c++': 'cpp',
  docker: 'dockerfile',
  node: 'javascript',
  proto: 'protobuf',
  text: 'plain',
  txt: 'plain',
  plaintext: 'plain',
};

/** The language of a fenced code block, from its tag (`ts`, `bash`, `python`…). */
export function fenceLanguage(tag: string | undefined): LanguageId {
  const t = (tag ?? '').trim().toLowerCase().split(/[\s{]/)[0] ?? '';
  if (!t) return 'plain';
  const alias = FENCE_ALIASES[t];
  if (alias) return alias;
  if (t in LANGUAGE_LABELS) return t as LanguageId;
  return detectLanguage(t === 'dockerfile' || t === 'makefile' ? t : `x.${t}`);
}

/** Text-like extensions that have no highlighting but are still clearly file names. */
const FILE_EXTS = new Set(['txt', 'log', 'csv', 'tsv', 'lock', 'pdf', 'png', 'jpg', 'jpeg', 'gif']);
const FILE_NAMES = new Set(['dockerfile', 'makefile', 'readme', 'license', 'containerfile']);

export interface WorkspaceRef {
  path: string;
  line?: number;
}

/**
 * A workspace-relative file path in inline code or a relative link (`src/a.ts`, `package.json`,
 * `src/a.ts:42`, `src/a.ts#L42`), or null for anything else (`git status`, `npm`, URLs, folders).
 */
export function workspacePathOf(raw: string): WorkspaceRef | null {
  let s = raw.trim();
  if (!s || s.length > 300 || /\s/.test(s) || s.includes('://')) return null;
  let line: number | undefined;
  const m = /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(s);
  if (m && m[1]) {
    s = m[1];
    line = Number(m[2] ?? m[3]);
  }
  s = s.replace(/^\.\//, '');
  if (!/^[\w.@+-][\w.@+~/-]*$/.test(s) || s.endsWith('/')) return null;
  const parts = s.split('/');
  if (parts.some((p) => p === '' || p === '..' || p === '.')) return null;
  const name = parts[parts.length - 1]!.toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  const looksLikeFile =
    FILE_NAMES.has(name) ||
    (name.startsWith('.') && detectLanguage(name) !== 'plain') ||
    (ext !== '' &&
      /[a-z]/.test(ext) &&
      (detectLanguage(name) !== 'plain' || FILE_EXTS.has(ext) || parts.length > 1));
  if (!looksLikeFile) return null;
  return line && line > 0 ? { path: s, line } : { path: s };
}

export type Href =
  { kind: 'external'; url: string } | { kind: 'path'; path: string; line?: number } | null;

/**
 * Where a link in a reply may go. Web and mail links open in a new tab, a relative link to a
 * workspace file opens in the editor, and every other scheme (javascript:, data:, file:…) is
 * refused, so the link is shown as plain text.
 */
export function safeHref(href: string | null | undefined): Href {
  const h = (href ?? '').trim();
  if (!h) return null;
  if (/^(https?:|mailto:)/i.test(h)) {
    try {
      const u = new URL(h);
      return { kind: 'external', url: u.href };
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith('//') || h.startsWith('#')) return null;
  let decoded: string;
  try {
    decoded = decodeURI(h);
  } catch {
    return null;
  }
  const ref = workspacePathOf(decoded);
  return ref ? { kind: 'path', ...ref } : null;
}

/** Host name of a URL, for showing where a blocked image would have come from. */
export function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}
