import type { SyntaxNode, Tree } from '@lezer/common';
import type { CodeLanguage, CodeSymbol } from '@mindxyz/shared';
import { flatten, type Lines } from './outline';

/**
 * The code graph's edges in one file, from the same syntax tree as its outline: what it imports
 * and what each function calls. Calls are found by name only (no types), so they are "syntactic":
 * obj.save() is a call to some save, whichever object that is.
 */

export interface ImportEdge {
  /** As written: './x', '..pkg.mod', 'crate::a::b', 'a.b.C', 'x.h', 'mod y'. */
  spec: string;
  /** Names it brings in, when the statement lists them. */
  names: string[];
  line: number;
  /** The statement's line, trimmed. */
  text: string;
}

export interface CallEdge {
  callee: string;
  /** What it was called on, when written: obj in obj.save(), Foo in Foo::new(). */
  qualifier: string | null;
  /** The enclosing definition, qualified ("Box.area"); null at the top of the file. */
  caller: string | null;
  line: number;
  text: string;
}

export interface FileEdges {
  imports: ImportEdge[];
  calls: CallEdge[];
}

/** Calls kept per file at most (generated files can have tens of thousands). */
export const MAX_CALLS_PER_FILE = 5000;

const CALLS = new Set([
  'CallExpression', // JS, Python, Rust, C++
  'NewExpression', // JS, C++
  'CallExpr', // Go
  'MethodInvocation', // Java
  'ObjectCreationExpression', // Java
]);
/** a.b, obj.Method, obj.field, p->m, ns::h: the name is the last part. */
const MEMBERS = new Set([
  'MemberExpression',
  'SelectorExpr',
  'FieldExpression',
  'ScopedIdentifier',
]);
const NAMES = new Set([
  'VariableName',
  'PropertyName',
  'FieldName',
  'FieldIdentifier',
  'Identifier',
  'TypeName',
  'TypeIdentifier',
  'MethodName',
]);
/** Calls that are imports, or too common to mean anything. */
const SKIP_CALLEES = new Set(['require', 'import', 'super']);

const lastName = (n: SyntaxNode): SyntaxNode | null => {
  let found: SyntaxNode | null = null;
  for (let c = n.firstChild; c; c = c.nextSibling) if (NAMES.has(c.name)) found = c;
  return found;
};

function calleeOf(
  call: SyntaxNode,
  text: (n: SyntaxNode) => string,
): { callee: string; qualifier: string | null } | null {
  if (call.name === 'MethodInvocation') {
    const m = call.getChild('MethodName');
    if (!m) return null;
    const first = call.firstChild;
    const qualifier = first && first !== m && first.name !== 'MethodName' ? text(first) : null;
    return { callee: text(m), qualifier };
  }
  for (let c = call.firstChild; c; c = c.nextSibling) {
    if (c.name === 'new' || c.name === 'ArgList' || c.name === 'Arguments') continue;
    if (MEMBERS.has(c.name)) {
      const name = lastName(c);
      if (!name) return null;
      const first = c.firstChild;
      return { callee: text(name), qualifier: first && first !== name ? text(first) : null };
    }
    if (NAMES.has(c.name)) return { callee: text(c), qualifier: null };
    return null; // f()(), (a || b)(), a[0]()…
  }
  return null;
}

const unquote = (s: string) => s.replace(/^['"`<]|['"`>]$/g, '');

function importOf(
  n: SyntaxNode,
  language: CodeLanguage,
  text: (n: SyntaxNode) => string,
): { spec: string; names: string[] }[] {
  const kids: SyntaxNode[] = [];
  for (let c = n.firstChild; c; c = c.nextSibling) kids.push(c);
  const all = (names: string[], root = n) => {
    const out: string[] = [];
    const walk = (x: SyntaxNode) => {
      for (let c = x.firstChild; c; c = c.nextSibling) {
        if (names.includes(c.name)) out.push(text(c));
        else walk(c);
      }
    };
    walk(root);
    return out;
  };
  switch (language) {
    case 'typescript':
    case 'javascript': {
      if (n.name === 'ImportDeclaration' || n.name === 'ExportDeclaration') {
        const str = kids.find((k) => k.name === 'String');
        if (!str || !kids.some((k) => k.name === 'from' || k.name === 'import')) return [];
        if (n.name === 'ExportDeclaration' && !kids.some((k) => k.name === 'from')) return [];
        return [{ spec: unquote(text(str)), names: all(['VariableDefinition', 'VariableName']) }];
      }
      return [];
    }
    case 'python': {
      if (n.name !== 'ImportStatement') return [];
      const out: { spec: string; names: string[] }[] = [];
      if (kids[0]?.name === 'from') {
        let spec = '';
        let i = 1;
        for (; i < kids.length && kids[i]!.name !== 'import'; i++) spec += text(kids[i]!);
        const names: string[] = [];
        for (i++; i < kids.length; i++) {
          if (kids[i]!.name === 'as') i++;
          else if (kids[i]!.name === 'VariableName') names.push(text(kids[i]!));
        }
        return [{ spec, names }];
      }
      let spec = '';
      for (let i = 1; i < kids.length; i++) {
        const k = kids[i]!;
        if (k.name === 'as') {
          i++;
        } else if (k.name === ',') {
          if (spec) out.push({ spec, names: [] });
          spec = '';
        } else spec += text(k);
      }
      if (spec) out.push({ spec, names: [] });
      return out;
    }
    case 'go': {
      if (n.name !== 'ImportSpec') return [];
      const str = n.getChild('String');
      return str ? [{ spec: unquote(text(str)), names: [] }] : [];
    }
    case 'rust': {
      if (n.name === 'ModItem') {
        // `mod y;` (no body) pulls in y.rs or y/mod.rs.
        if (n.getChild('DeclarationList')) return [];
        const id = n.getChild('BoundIdentifier') ?? n.getChild('Identifier');
        return id ? [{ spec: `mod ${text(id)}`, names: [] }] : [];
      }
      if (n.name !== 'UseDeclaration') return [];
      const target = kids.find((k) => k.name !== 'use' && k.name !== ';' && k.name !== 'Vis');
      if (!target) return [];
      const list = target.getChild('UseList');
      const path = list ? text(target).slice(0, list.from - target.from) : text(target);
      const names = list ? all(['BoundIdentifier', 'Identifier'], list) : [];
      if (!list) {
        const last = path.split('::').pop();
        if (last) names.push(last);
      }
      return [{ spec: path.replace(/\s+/g, '').replace(/::$/, ''), names }];
    }
    case 'java': {
      if (n.name !== 'ImportDeclaration') return [];
      const id = n.getChild('ScopedIdentifier') ?? n.getChild('Identifier');
      if (!id) return [];
      const star = n.getChild('Asterisk');
      const spec = text(id) + (star ? '.*' : '');
      return [{ spec, names: star ? [] : [text(id).split('.').pop()!] }];
    }
    case 'cpp': {
      if (n.name !== 'PreprocDirective' || !text(n).startsWith('#include')) return [];
      const str = n.getChild('String') ?? n.getChild('SystemLibString');
      return str ? [{ spec: unquote(text(str)), names: [] }] : [];
    }
    default:
      return [];
  }
}

const IMPORT_NODES = new Set([
  'ImportDeclaration',
  'ExportDeclaration',
  'ImportStatement',
  'ImportSpec',
  'UseDeclaration',
  'ModItem',
  'PreprocDirective',
]);

/** Definitions that can call things, innermost found by line. */
const CALLER_KINDS = new Set([
  'function',
  'method',
  'constructor',
  'class',
  'struct',
  'impl',
  'module',
  'namespace',
  'trait',
  'interface',
  'enum',
  'variable',
  'constant',
  'property',
  'field',
]);

export function edgesOf(
  tree: Tree,
  language: CodeLanguage,
  symbols: CodeSymbol[],
  lines: Lines,
): FileEdges {
  if (language === 'markdown') return { imports: [], calls: [] };
  const source = lines.source;
  const text = (n: SyntaxNode) => source.slice(n.from, n.to);
  const lineAt = (pos: number) => lines.at(pos);

  // Callers by line: the innermost definition containing the call.
  const defs = [...flatten(symbols)]
    .filter(({ symbol }) => CALLER_KINDS.has(symbol.kind))
    .map(({ symbol, container }) => ({
      name: [...container, symbol.name].join('.'),
      line: symbol.line,
      endLine: symbol.endLine,
      span: symbol.endLine - symbol.line,
    }));
  const callerAt = (line: number) => {
    let best: (typeof defs)[number] | null = null;
    for (const d of defs) {
      if (d.line <= line && line <= d.endLine && (!best || d.span <= best.span)) best = d;
    }
    return best?.name ?? null;
  };

  const imports: ImportEdge[] = [];
  const calls: CallEdge[] = [];
  const textOfLine = (line: number) => lines.lineText(line);

  tree.iterate({
    enter: (ref) => {
      const n = ref.node;
      if (IMPORT_NODES.has(n.name)) {
        const found = importOf(n, language, text);
        for (const imp of found) {
          const line = lineAt(n.from);
          imports.push({ ...imp, line, text: textOfLine(line) });
        }
        // An import statement holds no calls; `export function f() {…}` and `mod m {…}` do.
        if (found.length && n.name !== 'ExportDeclaration' && n.name !== 'ModItem') return false;
      }
      if (CALLS.has(n.name) && calls.length < MAX_CALLS_PER_FILE) {
        const target = calleeOf(n, text);
        if (target) {
          // require('x') and import('x') are imports in JS.
          if (
            (language === 'javascript' || language === 'typescript') &&
            target.callee === 'require' &&
            target.qualifier === null
          ) {
            const arg = n.getChild('ArgList')?.getChild('String');
            if (arg) {
              const line = lineAt(n.from);
              imports.push({ spec: unquote(text(arg)), names: [], line, text: textOfLine(line) });
            }
          } else if (!SKIP_CALLEES.has(target.callee)) {
            const line = lineAt(n.from);
            calls.push({ ...target, caller: callerAt(line), line, text: textOfLine(line) });
          }
        }
      }
      if (n.name === 'DynamicImport') {
        const arg = n.getChild('String');
        if (arg) {
          const line = lineAt(n.from);
          imports.push({ spec: unquote(text(arg)), names: [], line, text: textOfLine(line) });
        }
      }
      return undefined;
    },
  });
  return { imports, calls };
}
