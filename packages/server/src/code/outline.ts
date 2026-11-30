import type { Parser, SyntaxNode } from '@lezer/common';
import { parser as cppParser } from '@lezer/cpp';
import { parser as goParser } from '@lezer/go';
import { parser as javaParser } from '@lezer/java';
import { parser as jsParser } from '@lezer/javascript';
import { parser as mdParser } from '@lezer/markdown';
import { parser as pyParser } from '@lezer/python';
import { parser as rustParser } from '@lezer/rust';
import type { CodeLanguage, CodeSymbol, SymbolKind } from '@mindxyz/shared';
import { edgesOf, type FileEdges } from './edges';

/**
 * Outlines of source files: the definitions a reader scans for (classes, functions, methods,
 * types, fields, top-level constants), from the Lezer parsers the editor uses. Only parsing:
 * nothing in the file is run, so this is safe on any repository.
 *
 * Each language is a table: which syntax nodes define a symbol, how to find its name, and which
 * nodes to look inside for nested definitions. Function bodies are never entered, so local helpers
 * and callbacks stay out of the outline.
 */

// ---------------------------------------------------------------- languages

const EXTENSIONS: Record<string, { language: CodeLanguage; dialect?: string }> = {
  ts: { language: 'typescript', dialect: 'ts' },
  mts: { language: 'typescript', dialect: 'ts' },
  cts: { language: 'typescript', dialect: 'ts' },
  tsx: { language: 'typescript', dialect: 'ts jsx' },
  js: { language: 'javascript', dialect: 'jsx' },
  mjs: { language: 'javascript', dialect: 'jsx' },
  cjs: { language: 'javascript', dialect: 'jsx' },
  jsx: { language: 'javascript', dialect: 'jsx' },
  py: { language: 'python' },
  pyi: { language: 'python' },
  go: { language: 'go' },
  rs: { language: 'rust' },
  java: { language: 'java' },
  c: { language: 'cpp' },
  h: { language: 'cpp' },
  cc: { language: 'cpp' },
  cpp: { language: 'cpp' },
  cxx: { language: 'cpp' },
  hh: { language: 'cpp' },
  hpp: { language: 'cpp' },
  hxx: { language: 'cpp' },
  md: { language: 'markdown' },
  markdown: { language: 'markdown' },
};

/** The language of a path, from its extension; null for files without an outline. */
export function codeLanguageOf(path: string): CodeLanguage | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  return (ext && EXTENSIONS[ext]?.language) || null;
}

export const OUTLINE_EXTENSIONS = Object.keys(EXTENSIONS);

const jsParsers = new Map<string, Parser>();
function parserFor(path: string): Parser | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
  const entry = EXTENSIONS[ext];
  if (!entry) return null;
  switch (entry.language) {
    case 'typescript':
    case 'javascript': {
      const dialect = entry.dialect ?? '';
      let p = jsParsers.get(dialect);
      if (!p) jsParsers.set(dialect, (p = jsParser.configure({ dialect })));
      return p;
    }
    case 'python':
      return pyParser;
    case 'go':
      return goParser;
    case 'rust':
      return rustParser;
    case 'java':
      return javaParser;
    case 'cpp':
      return cppParser;
    case 'markdown':
      return mdParser;
  }
}

// ---------------------------------------------------------------- rule tables

interface Ctx {
  text: (n: SyntaxNode) => string;
  /** The kind of the enclosing symbol; null at the top of the file. */
  parent: SymbolKind | null;
  /** The enclosing symbol's name. */
  parentName: string | null;
}

interface Rule {
  kind: SymbolKind | ((n: SyntaxNode, c: Ctx) => SymbolKind | null);
  name: (n: SyntaxNode, c: Ctx) => string | null;
  /** Look inside for nested definitions (class members, namespace contents). */
  container?: boolean;
  /** Set owner (Go receivers, C++ Foo::bar). */
  owner?: (n: SyntaxNode, c: Ctx) => string | undefined;
}

interface Spec {
  rules: Record<string, Rule>;
  /** Nodes that only wrap definitions: looked inside, but not symbols themselves. */
  through: ReadonlySet<string>;
  /** Wrappers whose start counts as the symbol's start (export, decorators). */
  startWrappers?: ReadonlySet<string>;
}

const child = (n: SyntaxNode, ...names: string[]): SyntaxNode | null => {
  for (let c = n.firstChild; c; c = c.nextSibling) if (names.includes(c.name)) return c;
  return null;
};

/** The first descendant with one of the names, looking through only the given node kinds. */
const find = (n: SyntaxNode, names: string[], via: string[]): SyntaxNode | null => {
  for (let c = n.firstChild; c; c = c.nextSibling) {
    if (names.includes(c.name)) return c;
    if (via.includes(c.name)) {
      const hit = find(c, names, via);
      if (hit) return hit;
    }
  }
  return null;
};

const nameOf =
  (...names: string[]) =>
  (n: SyntaxNode, c: Ctx) => {
    const hit = child(n, ...names);
    return hit ? c.text(hit) : null;
  };

const isTypeKind = (k: SymbolKind | null) =>
  k === 'class' ||
  k === 'interface' ||
  k === 'struct' ||
  k === 'enum' ||
  k === 'trait' ||
  k === 'impl';

const atTop = (c: Ctx) => c.parent === null || c.parent === 'namespace' || c.parent === 'module';

// TypeScript and JavaScript
const JS: Spec = {
  through: new Set(['ExportDeclaration', 'ClassBody', 'Block', 'AmbientDeclaration', 'ObjectType']),
  startWrappers: new Set(['ExportDeclaration']),
  rules: {
    FunctionDeclaration: { kind: 'function', name: nameOf('VariableDefinition') },
    ClassDeclaration: { kind: 'class', name: nameOf('VariableDefinition'), container: true },
    InterfaceDeclaration: { kind: 'interface', name: nameOf('TypeDefinition'), container: true },
    TypeAliasDeclaration: { kind: 'type', name: nameOf('TypeDefinition') },
    EnumDeclaration: { kind: 'enum', name: nameOf('TypeDefinition') },
    NamespaceDeclaration: {
      kind: 'namespace',
      name: nameOf('VariableDefinition', 'String'),
      container: true,
    },
    MethodDeclaration: {
      kind: (n, c) => {
        const name = nameOf('PropertyDefinition', 'PrivatePropertyDefinition')(n, c);
        return name === 'constructor' ? 'constructor' : 'method';
      },
      name: nameOf('PropertyDefinition', 'PrivatePropertyDefinition'),
    },
    PropertyDeclaration: {
      kind: 'property',
      name: nameOf('PropertyDefinition', 'PrivatePropertyDefinition'),
    },
    MethodType: {
      kind: (_n, c) => (c.parent === 'interface' ? 'method' : null),
      name: nameOf('PropertyDefinition'),
    },
    PropertyType: {
      kind: (_n, c) => (c.parent === 'interface' ? 'property' : null),
      name: nameOf('PropertyDefinition'),
    },
    VariableDeclaration: {
      kind: (n, c) => {
        if (!atTop(c)) return null;
        const def = child(n, 'VariableDefinition');
        let value = def?.nextSibling ?? null;
        while (value && (value.name === 'Equals' || value.name === 'TypeAnnotation'))
          value = value.nextSibling;
        if (value && (value.name === 'ArrowFunction' || value.name === 'FunctionExpression'))
          return 'function';
        return child(n, 'const') ? 'constant' : 'variable';
      },
      name: nameOf('VariableDefinition'),
    },
  },
};

// Python
const PY: Spec = {
  through: new Set(['DecoratedStatement', 'Body']),
  startWrappers: new Set(['DecoratedStatement']),
  rules: {
    ClassDefinition: { kind: 'class', name: nameOf('VariableName'), container: true },
    FunctionDefinition: {
      kind: (_n, c) => (c.parent === 'class' ? 'method' : 'function'),
      name: nameOf('VariableName'),
    },
    AssignStatement: {
      kind: (n, c) => {
        if (n.firstChild?.name !== 'VariableName') return null;
        if (c.parent === 'class') return 'field';
        if (c.parent !== null) return null;
        const name = c.text(n.firstChild);
        return /^[A-Z][A-Z0-9_]*$/.test(name) ? 'constant' : 'variable';
      },
      name: (n, c) => (n.firstChild ? c.text(n.firstChild) : null),
    },
  },
};

// Go
const goTypeKind = (n: SyntaxNode): SymbolKind =>
  child(n, 'StructType') ? 'struct' : child(n, 'InterfaceType') ? 'interface' : 'type';
const GO: Spec = {
  through: new Set([
    'TypeDecl',
    'VarDecl',
    'ConstDecl',
    'SpecList',
    'StructType',
    'StructBody',
    'InterfaceType',
    'InterfaceBody',
  ]),
  rules: {
    TypeSpec: { kind: goTypeKind, name: nameOf('DefName'), container: true },
    FunctionDecl: { kind: 'function', name: nameOf('DefName') },
    MethodDecl: {
      kind: 'method',
      name: nameOf('FieldName'),
      owner: (n, c) => {
        const recv = child(n, 'Parameters');
        const t = recv && find(recv, ['TypeName'], ['Parameter', 'PointerType', 'GenericType']);
        return t ? c.text(t) : undefined;
      },
    },
    VarSpec: { kind: (_n, c) => (c.parent === null ? 'variable' : null), name: nameOf('DefName') },
    ConstSpec: {
      kind: (_n, c) => (c.parent === null ? 'constant' : null),
      name: nameOf('DefName'),
    },
    FieldDecl: {
      kind: (_n, c) => (c.parent === 'struct' ? 'field' : null),
      name: nameOf('FieldName'),
    },
    MethodElem: {
      kind: (_n, c) => (c.parent === 'interface' ? 'method' : null),
      name: nameOf('FieldName'),
    },
  },
};

// Rust
const rustImplName = (n: SyntaxNode, c: Ctx): string | null => {
  // impl Trait for Type { … } names Type; impl Type { … } names Type.
  const types = ['TypeIdentifier', 'GenericType', 'ScopedTypeIdentifier', 'ReferenceType'];
  let target: SyntaxNode | null = null;
  let afterFor = false;
  for (let ch = n.firstChild; ch; ch = ch.nextSibling) {
    if (ch.name === 'for') afterFor = true;
    else if (types.includes(ch.name) && (afterFor || !target)) target = ch;
  }
  if (!target) return null;
  const base =
    target.name === 'GenericType'
      ? (child(target, 'TypeIdentifier', 'ScopedTypeIdentifier') ?? target)
      : target;
  return c.text(base);
};
const RUST: Spec = {
  through: new Set(['DeclarationList', 'FieldDeclarationList']),
  rules: {
    FunctionItem: {
      kind: (_n, c) => (c.parent === 'impl' || c.parent === 'trait' ? 'method' : 'function'),
      name: nameOf('BoundIdentifier', 'Identifier'),
    },
    StructItem: { kind: 'struct', name: nameOf('TypeIdentifier'), container: true },
    UnionItem: { kind: 'struct', name: nameOf('TypeIdentifier'), container: true },
    EnumItem: { kind: 'enum', name: nameOf('TypeIdentifier') },
    TraitItem: { kind: 'trait', name: nameOf('TypeIdentifier'), container: true },
    ImplItem: { kind: 'impl', name: rustImplName, container: true },
    ModItem: { kind: 'module', name: nameOf('BoundIdentifier', 'Identifier'), container: true },
    TypeItem: { kind: 'type', name: nameOf('TypeIdentifier') },
    ConstItem: { kind: 'constant', name: nameOf('BoundIdentifier', 'Identifier') },
    StaticItem: { kind: 'constant', name: nameOf('BoundIdentifier', 'Identifier') },
    MacroDefinition: { kind: 'macro', name: nameOf('Identifier') },
    FieldDeclaration: {
      kind: (_n, c) => (c.parent === 'struct' ? 'field' : null),
      name: nameOf('FieldIdentifier'),
    },
  },
};

// Java
const JAVA: Spec = {
  through: new Set([
    'ClassBody',
    'InterfaceBody',
    'EnumBody',
    'EnumBodyDeclarations',
    'RecordBody',
  ]),
  rules: {
    ClassDeclaration: { kind: 'class', name: nameOf('Definition'), container: true },
    InterfaceDeclaration: { kind: 'interface', name: nameOf('Definition'), container: true },
    EnumDeclaration: { kind: 'enum', name: nameOf('Definition'), container: true },
    RecordDeclaration: { kind: 'class', name: nameOf('Definition'), container: true },
    AnnotationTypeDeclaration: { kind: 'interface', name: nameOf('Definition'), container: true },
    MethodDeclaration: { kind: 'method', name: nameOf('Definition') },
    ConstructorDeclaration: { kind: 'constructor', name: nameOf('Definition') },
    FieldDeclaration: {
      kind: 'field',
      name: (n, c) => {
        const d = find(n, ['Definition'], ['VariableDeclarator']);
        return d ? c.text(d) : null;
      },
    },
  },
};

// C and C++
const declaratorOf = (n: SyntaxNode) =>
  find(n, ['FunctionDeclarator'], ['PointerDeclarator', 'ReferenceDeclarator']);
const cppFunctionName = (n: SyntaxNode, c: Ctx): string | null => {
  const d = declaratorOf(n);
  const first = d?.firstChild;
  if (!first || first.name === 'ParameterList') return null;
  const full = c.text(first).replace(/\s+/g, '');
  return full.split('::').pop() || null;
};
const cppOwner = (n: SyntaxNode, c: Ctx): string | undefined => {
  const first = declaratorOf(n)?.firstChild;
  if (!first) return undefined;
  const parts = c.text(first).replace(/\s+/g, '').split('::');
  return parts.length > 1 ? parts.slice(0, -1).join('::') : undefined;
};
const cppFunctionKind = (n: SyntaxNode, c: Ctx): SymbolKind | null => {
  if (!declaratorOf(n)) return n.name === 'FieldDeclaration' ? 'field' : null;
  const name = cppFunctionName(n, c);
  if (isTypeKind(c.parent) || cppOwner(n, c)) {
    const owner = cppOwner(n, c) ?? c.parentName;
    return name && owner && owner.split('::').pop() === name ? 'constructor' : 'method';
  }
  return 'function';
};
const withBody =
  (kind: SymbolKind, body: string) =>
  (n: SyntaxNode): SymbolKind | null =>
    child(n, body) ? kind : null;
const CPP: Spec = {
  through: new Set([
    'CompoundStatement',
    'FieldDeclarationList',
    'TemplateDeclaration',
    'LinkageSpecification',
    'DeclarationList',
  ]),
  rules: {
    NamespaceDefinition: {
      kind: 'namespace',
      name: (n, c) => {
        const id = child(n, 'Identifier', 'NamespaceIdentifier');
        return id ? c.text(id) : '(anonymous)';
      },
      container: true,
    },
    ClassSpecifier: {
      kind: withBody('class', 'FieldDeclarationList'),
      name: nameOf('TypeIdentifier'),
      container: true,
    },
    StructSpecifier: {
      kind: withBody('struct', 'FieldDeclarationList'),
      name: nameOf('TypeIdentifier'),
      container: true,
    },
    UnionSpecifier: {
      kind: withBody('struct', 'FieldDeclarationList'),
      name: nameOf('TypeIdentifier'),
      container: true,
    },
    EnumSpecifier: { kind: withBody('enum', 'EnumeratorList'), name: nameOf('TypeIdentifier') },
    FunctionDefinition: { kind: cppFunctionKind, name: cppFunctionName, owner: cppOwner },
    Declaration: { kind: cppFunctionKind, name: cppFunctionName, owner: cppOwner },
    FieldDeclaration: {
      kind: cppFunctionKind,
      name: (n, c) => cppFunctionName(n, c) ?? nameOf('FieldIdentifier')(n, c),
    },
    TypeDefinition: { kind: 'type', name: nameOf('TypeIdentifier') },
    AliasDeclaration: { kind: 'type', name: nameOf('TypeIdentifier') },
  },
};

const SPECS: Record<Exclude<CodeLanguage, 'markdown'>, Spec> = {
  typescript: JS,
  javascript: JS,
  python: PY,
  go: GO,
  rust: RUST,
  java: JAVA,
  cpp: CPP,
};

// ---------------------------------------------------------------- building the outline

const MAX_DETAIL = 160;
/** Symbols kept per file, so one generated file cannot fill the index. */
export const MAX_SYMBOLS_PER_FILE = 2000;

export class Lines {
  private readonly starts: number[] = [0];
  constructor(readonly source: string) {
    for (let i = source.indexOf('\n'); i !== -1; i = source.indexOf('\n', i + 1))
      this.starts.push(i + 1);
  }
  /** One line's text (from 1), trimmed and cut at 200 characters. */
  lineText(line: number): string {
    const start = this.starts[line - 1] ?? this.source.length;
    const next = this.starts[line];
    return this.source
      .slice(start, next === undefined ? undefined : next - 1)
      .trim()
      .slice(0, 200);
  }
  get count() {
    return this.starts.length;
  }
  /** Line number (from 1) of an offset. */
  at(pos: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
}

/** Nodes holding a definition's body: its one-line description stops where they start. */
const BODIES = new Set([
  'Block',
  'ClassBody',
  'Body',
  'CompoundStatement',
  'DeclarationList',
  'FieldDeclarationList',
  'EnumVariantList',
  'EnumeratorList',
  'InterfaceBody',
  'EnumBody',
  'RecordBody',
  'ConstructorBody',
]);

function bodyStart(n: SyntaxNode): number | null {
  for (let c = n.firstChild; c; c = c.nextSibling) {
    if (BODIES.has(c.name)) return c.from;
    // An interface's members; a type alias's object type is its definition, so it stays.
    if (c.name === 'ObjectType' && n.name === 'InterfaceDeclaration') return c.from;
  }
  return null;
}

/** The declaration's first meaningful line: no decorators or attributes, no body brace. */
function detailOf(text: string): string {
  const line =
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('@') && !l.startsWith('#[')) ?? '';
  const flat = line.replace(/\s+/g, ' ').replace(/\s*\{\s*$/, '');
  return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL - 1)}…` : flat;
}

export interface Outline {
  language: CodeLanguage;
  symbols: CodeSymbol[];
  lines: number;
}

/** The outline of a file; null when its language has none. */
export function outlineOf(path: string, source: string): Outline | null {
  return analyzeFile(path, source, false)?.outline ?? null;
}

/** The outline and, unless `withEdges` is false, the imports and calls, from one parse. */
export function analyzeFile(
  path: string,
  source: string,
  withEdges = true,
): { outline: Outline; edges: FileEdges } | null {
  const language = codeLanguageOf(path);
  const parser = parserFor(path);
  if (!language || !parser) return null;
  const tree = parser.parse(source);
  const lines = new Lines(source);
  const symbols =
    language === 'markdown'
      ? markdownOutline(tree.topNode, source, lines)
      : codeOutline(SPECS[language], tree.topNode, source, lines);
  const outline = {
    language,
    symbols,
    lines: source.endsWith('\n') ? lines.count - 1 : lines.count,
  };
  const edges = withEdges ? edgesOf(tree, language, symbols, lines) : { imports: [], calls: [] };
  return { outline, edges };
}

function codeOutline(spec: Spec, root: SyntaxNode, source: string, lines: Lines): CodeSymbol[] {
  const text = (n: SyntaxNode) => source.slice(n.from, n.to);
  let count = 0;

  const walk = (node: SyntaxNode, out: CodeSymbol[], parent: CodeSymbol | null) => {
    for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
      if (count >= MAX_SYMBOLS_PER_FILE) return;
      const rule = spec.rules[ch.name];
      if (rule) {
        const ctx: Ctx = { text, parent: parent?.kind ?? null, parentName: parent?.name ?? null };
        const kind = typeof rule.kind === 'function' ? rule.kind(ch, ctx) : rule.kind;
        const name = kind ? rule.name(ch, ctx)?.trim() : null;
        if (kind && name) {
          const wrapper = ch.parent && spec.startWrappers?.has(ch.parent.name) ? ch.parent : null;
          const from = wrapper?.from ?? ch.from;
          const detailFrom = wrapper?.name === 'ExportDeclaration' ? wrapper.from : ch.from;
          const detailTo = Math.min(bodyStart(ch) ?? ch.to, detailFrom + 2000);
          const sym: CodeSymbol = {
            name,
            kind,
            line: lines.at(from),
            endLine: lines.at(Math.max(ch.to - 1, ch.from)),
            detail: detailOf(source.slice(detailFrom, detailTo)),
          };
          const owner = rule.owner?.(ch, ctx);
          if (owner) sym.owner = owner;
          out.push(sym);
          count++;
          if (rule.container) {
            const kids: CodeSymbol[] = [];
            walk(ch, kids, sym);
            if (kids.length) sym.children = kids;
          }
          continue;
        }
      }
      if (spec.through.has(ch.name)) walk(ch, out, parent);
    }
  };

  const out: CodeSymbol[] = [];
  walk(root, out, null);
  return out;
}

const HEADING = /^(?:ATXHeading|SetextHeading)([1-6])$/;

function markdownOutline(root: SyntaxNode, source: string, lines: Lines): CodeSymbol[] {
  const heads: { level: number; sym: CodeSymbol }[] = [];
  for (let ch = root.firstChild; ch; ch = ch.nextSibling) {
    const m = HEADING.exec(ch.name);
    if (!m) continue;
    const raw = source.slice(ch.from, ch.to);
    const title = ch.name.startsWith('ATX')
      ? raw.replace(/^#{1,6}\s*/, '').replace(/\s+#+\s*$/, '')
      : (raw.split('\n')[0] ?? '');
    const name = title.trim();
    if (!name) continue;
    const line = lines.at(ch.from);
    heads.push({
      level: Number(m[1]),
      sym: {
        name,
        kind: 'heading',
        line,
        endLine: line,
        detail: detailOf(raw.split('\n')[0] ?? ''),
      },
    });
    if (heads.length >= MAX_SYMBOLS_PER_FILE) break;
  }
  // A section runs to the line before the next heading of the same or a higher level.
  const lastLine = source.endsWith('\n') ? lines.count - 1 : lines.count;
  for (let i = 0; i < heads.length; i++) {
    const next = heads.slice(i + 1).find((h) => h.level <= heads[i]!.level);
    heads[i]!.sym.endLine = next ? next.sym.line - 1 : lastLine;
  }
  const out: CodeSymbol[] = [];
  const stack: { level: number; sym: CodeSymbol }[] = [];
  for (const h of heads) {
    while (stack.length && stack.at(-1)!.level >= h.level) stack.pop();
    const parent = stack.at(-1);
    if (parent) (parent.sym.children ??= []).push(h.sym);
    else out.push(h.sym);
    stack.push(h);
  }
  return out;
}

// ---------------------------------------------------------------- helpers for callers

/** Every symbol with the names of the symbols around it (outermost first). */
export function* flatten(
  symbols: CodeSymbol[],
  container: string[] = [],
): Generator<{ symbol: CodeSymbol; container: string[] }> {
  for (const s of symbols) {
    yield { symbol: s, container: s.owner ? [s.owner] : container };
    if (s.children) yield* flatten(s.children, [...container, s.name]);
  }
}
