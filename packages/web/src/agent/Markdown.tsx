// Renders the agent's replies as GitHub-flavored Markdown. react-markdown builds React elements
// (never innerHTML) and ignores raw HTML in the text. On top of that, because a reply can carry
// text injected from files or command output:
// - images are never loaded (a fetched image URL could leak data with no click), only named;
// - links open only for http(s) and mailto, in a new tab; relative workspace paths open in the
//   editor; anything else is plain text;
// - inline code that names a workspace file opens it in the editor.
import { memo, useEffect, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Language, LanguageSupport } from '@codemirror/language';
import { classHighlighter, highlightCode } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';
import { LANGUAGE_LABELS, loadLanguage } from '../editor/languages';
import { openAt, openFile } from '../editor/session';
import {
  fenceLanguage,
  hostOf,
  safeHref,
  workspacePathOf,
  type WorkspaceRef,
} from './markdownUtil';

const HIGHLIGHT_LIMIT = 20_000;

/** Copy text, showing "Copied" on the button for a moment. */
export function CopyButton({
  text,
  label = 'Copy',
  title,
}: {
  text: string;
  label?: string;
  title?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      className="agent-copy small"
      title={title ?? label}
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => setCopied(true),
          () => setCopied(false),
        );
      }}
    >
      {copied ? 'Copied' : label}
    </button>
  );
}

const openRef = (ref: WorkspaceRef) =>
  void (ref.line ? openAt(ref.path, { line: ref.line, from: 0, to: 0 }) : openFile(ref.path));

function languageOf(ext: Extension): Language | null {
  if (ext instanceof LanguageSupport) return ext.language;
  if (ext instanceof Language) return ext;
  return null;
}

/** A fenced code block: language label, Copy, and the editor's syntax colors once loaded. */
function CodeBlock({ code, tag, streaming }: { code: string; tag: string; streaming: boolean }) {
  const lang = fenceLanguage(tag);
  const [lit, setLit] = useState<{ code: string; nodes: ReactNode[] } | null>(null);
  useEffect(() => {
    if (streaming || lang === 'plain' || code.length > HIGHLIGHT_LIMIT) return;
    let live = true;
    loadLanguage(lang)
      .then((ext) => {
        const language = languageOf(ext);
        if (!live || !language) return;
        const nodes: ReactNode[] = [];
        highlightCode(
          code,
          language.parser.parse(code),
          classHighlighter,
          (text, cls) =>
            nodes.push(
              cls ? (
                <span key={nodes.length} className={cls}>
                  {text}
                </span>
              ) : (
                text
              ),
            ),
          () => nodes.push('\n'),
        );
        setLit({ code, nodes });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [code, lang, streaming]);
  const label = tag && lang === 'plain' ? tag : lang === 'plain' ? 'Text' : LANGUAGE_LABELS[lang];
  return (
    <div className="agent-codeblock">
      <div className="agent-codeblock-head">
        <span className="small muted-text">{label}</span>
        <CopyButton text={code} title="Copy code" />
      </div>
      <pre>
        <code>{lit?.code === code ? lit.nodes : code}</code>
      </pre>
    </div>
  );
}

/** The bits of a hast node we read; react-markdown passes it as `node`. */
interface HNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HNode[];
}
const textOf = (n: HNode | undefined): string =>
  !n ? '' : n.type === 'text' ? (n.value ?? '') : (n.children ?? []).map(textOf).join('');

function makeComponents(streaming: boolean): Components {
  return {
    pre({ node }: ExtraProps) {
      const code = (node as HNode | undefined)?.children?.find((c) => c.tagName === 'code');
      const cls = code?.properties?.className;
      const first = Array.isArray(cls)
        ? String(cls.find((c) => String(c).startsWith('language-')) ?? '')
        : '';
      return (
        <CodeBlock
          code={textOf(code).replace(/\n$/, '')}
          tag={first.replace(/^language-/, '')}
          streaming={streaming}
        />
      );
    },
    code({ children, node }) {
      const text = textOf(node as HNode | undefined);
      const ref = workspacePathOf(text);
      if (!ref) return <code>{children}</code>;
      return (
        <button
          className="link agent-md-path"
          title={`Open ${ref.path}${ref.line ? ` at line ${ref.line}` : ''}`}
          onClick={() => openRef(ref)}
        >
          <code>{children}</code>
        </button>
      );
    },
    a({ href, children }) {
      const target = safeHref(href);
      if (!target) {
        return <span title={href ? `Link not opened: ${href}` : undefined}>{children}</span>;
      }
      if (target.kind === 'path') {
        return (
          <button
            className="link agent-md-link"
            title={`Open ${target.path}`}
            onClick={() => openRef(target)}
          >
            {children}
          </button>
        );
      }
      return (
        <a href={target.url} target="_blank" rel="noopener noreferrer" title={target.url}>
          {children}
        </a>
      );
    },
    img({ src, alt }) {
      const where = typeof src === 'string' ? hostOf(src) : '';
      return (
        <span
          className="agent-md-image small"
          title={`Images in replies are not loaded${typeof src === 'string' && src ? `: ${src}` : ''}`}
        >
          image: {alt || 'untitled'}
          {where ? ` (${where})` : ''}
        </span>
      );
    },
    table({ children }) {
      return (
        <div className="agent-md-table">
          <table>{children}</table>
        </div>
      );
    },
  };
}

const COMPONENTS = makeComponents(false);
const STREAMING_COMPONENTS = makeComponents(true);
const REMARK = [remarkGfm];

/** One reply (or progress note) rendered as Markdown. */
export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  className,
}: {
  text: string;
  streaming?: boolean;
  className?: string;
}) {
  return (
    <div className={`agent-md${className ? ` ${className}` : ''}`}>
      <ReactMarkdown
        remarkPlugins={REMARK}
        components={streaming ? STREAMING_COMPONENTS : COMPONENTS}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
