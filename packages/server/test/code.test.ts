import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  CodeMapResponse,
  CodeOutlineResponse,
  CodeSymbol,
  CodeSymbolsResponse,
} from '@mindxyz/shared';
import { matchSymbols } from '../src/code/match';
import { codeLanguageOf, outlineOf } from '../src/code/outline';
import { startServer, tempDir, type TestServer } from './helpers';

/** "kind name line-end", children indented, owner as owner.name. */
function tree(symbols: CodeSymbol[], depth = 0, out: string[] = []): string[] {
  for (const s of symbols) {
    const range = s.line === s.endLine ? `${s.line}` : `${s.line}-${s.endLine}`;
    out.push(`${'  '.repeat(depth)}${s.kind} ${s.owner ? `${s.owner}.` : ''}${s.name} ${range}`);
    if (s.children) tree(s.children, depth + 1, out);
  }
  return out;
}
const outline = (file: string, src: string) => tree(outlineOf(file, src)!.symbols);
const details = (file: string, src: string) => {
  const out: string[] = [];
  const walk = (ss: CodeSymbol[]) =>
    ss.forEach((s) => {
      out.push(s.detail);
      if (s.children) walk(s.children);
    });
  walk(outlineOf(file, src)!.symbols);
  return out;
};

const TS = `import { a, b as c } from './x';
import * as fs from 'node:fs';
export interface Foo<T> { a: string; m(): void }
export type Bar = { x: number };
enum Color { Red, Green }
export default class Box<T> extends Base implements I {
  private n = 1;
  constructor(x: number) { super(); }
  get size(): number { return 1; }
  static make(a: string): Box<string> { return new Box(1); }
  async *gen() {}
}
export function top(a: number, b = 2): string { function inner() {} return ''; }
export const arrow = async (x: string) => x;
const obj = { method() {} };
let plain = 5;
namespace NS { export function f() {} }
describe('x', () => { const hidden = 1; });
`;

describe('outlines', () => {
  it('knows languages by extension', () => {
    expect(codeLanguageOf('a/b.tsx')).toBe('typescript');
    expect(codeLanguageOf('x.MJS')).toBe('javascript');
    expect(codeLanguageOf('lib.rs')).toBe('rust');
    expect(codeLanguageOf('inc/x.hpp')).toBe('cpp');
    expect(codeLanguageOf('README.md')).toBe('markdown');
    expect(codeLanguageOf('notes.txt')).toBeNull();
    expect(codeLanguageOf('Makefile')).toBeNull();
    expect(outlineOf('notes.txt', 'x')).toBeNull();
  });

  it('TypeScript: declarations, class and interface members, no locals or callbacks', () => {
    expect(outline('a.ts', TS)).toEqual([
      'interface Foo 3',
      '  property a 3',
      '  method m 3',
      'type Bar 4',
      'enum Color 5',
      'class Box 6-12',
      '  property n 7',
      '  constructor constructor 8',
      '  method size 9',
      '  method make 10',
      '  method gen 11',
      'function top 13',
      'function arrow 14',
      'constant obj 15',
      'variable plain 16',
      'namespace NS 17',
      '  function f 17',
    ]);
    const d = details('a.ts', TS);
    expect(d).toContain('export default class Box<T> extends Base implements I');
    expect(d).toContain('export function top(a: number, b = 2): string');
    expect(d).toContain('export interface Foo<T>');
    expect(d).toContain('static make(a: string): Box<string>');
  });

  it('JavaScript with JSX, and a multi-line class', () => {
    const src = `export function App() {\n  return <div/>;\n}\nconst Comp = () => <span/>;\nclass A {\n  #secret = 1;\n  run() {\n    return 1;\n  }\n}\n`;
    expect(outline('app.jsx', src)).toEqual([
      'function App 1-3',
      'function Comp 4',
      'class A 5-10',
      '  property #secret 6',
      '  method run 7-9',
    ]);
  });

  it('Python: classes, methods with decorators, fields and constants', () => {
    const src = `import os
@dataclass
class Foo(Base):
    x: int = 1
    def method(self, a: int) -> str:
        def inner(): pass
        return ''
    @property
    async def prop(self): pass
def top(a, *args, **kw):
    pass
CONST = 5
value = 6
`;
    expect(outline('m.py', src)).toEqual([
      'class Foo 2-9',
      '  field x 4',
      '  method method 5-7',
      '  method prop 8-9',
      'function top 10-11',
      'constant CONST 12',
      'variable value 13',
    ]);
    expect(details('m.py', src)).toContain('def method(self, a: int) -> str');
  });

  it('Go: types with fields and methods, functions, receivers as owners', () => {
    const src = `package main
import "fmt"
type Foo struct {
  A int
}
type I interface { M() }
type Alias = int
func (f *Foo) Method(a int) string { return "" }
func Top(a, b int) (int, error) { return 0, nil }
var X = 1
const (
  Y = 2
)
`;
    expect(outline('main.go', src)).toEqual([
      'struct Foo 3-5',
      '  field A 4',
      'interface I 6',
      '  method M 6',
      'type Alias 7',
      'method Foo.Method 8',
      'function Top 9',
      'variable X 10',
      'constant Y 12',
    ]);
  });

  it('Rust: items, impl blocks named by their type, trait methods', () => {
    const src = `use std::collections::HashMap;
mod inner { pub fn f() {} }
pub struct Foo<T> { a: T }
enum E { A, B(i32) }
pub trait Tr { fn m(&self); }
impl<T> Tr for Foo<T> { fn m(&self) {} }
impl Foo<i32> {
    pub fn new() -> Self { Foo { a: 1 } }
}
pub fn top(a: i32) -> i32 { a }
type Alias = i32;
const C: i32 = 1;
macro_rules! mac { () => {} }
`;
    expect(outline('lib.rs', src)).toEqual([
      'module inner 2',
      '  function f 2',
      'struct Foo 3',
      '  field a 3',
      'enum E 4',
      'trait Tr 5',
      '  method m 5',
      'impl Foo 6',
      '  method m 6',
      'impl Foo 7-9',
      '  method new 8',
      'function top 10',
      'type Alias 11',
      'constant C 12',
      'macro mac 13',
    ]);
    expect(details('lib.rs', src)).toContain('impl<T> Tr for Foo<T>');
  });

  it('Java: types, members, constructors; annotations left out of the detail', () => {
    const src = `package a.b;
import java.util.List;
public class Foo extends Bar {
  private int x;
  public Foo(int x) { this.x = x; }
  @Override
  public String toString() { return ""; }
  class Inner { void m() {} }
}
interface I { void m(); }
enum E { A, B; void f() {} }
record R(int a) {}
`;
    expect(outline('Foo.java', src)).toEqual([
      'class Foo 3-9',
      '  field x 4',
      '  constructor Foo 5',
      '  method toString 6-7',
      '  class Inner 8',
      '    method m 8',
      'interface I 10',
      '  method m 10',
      'enum E 11',
      '  method f 11',
      'class R 12',
    ]);
    expect(details('Foo.java', src)).toContain('public String toString()');
  });

  it('C and C++: namespaces, classes, methods inside and outside, prototypes', () => {
    const src = `#include <vector>
namespace ns {
class Foo : public Bar {
 public:
  Foo(int x);
  int method(int a) const { return a; }
  int field;
};
struct S { int a; };
int top(int a, char **b) { return 0; }
void Foo::outside() {}
enum class E { A };
typedef int T;
using U = int;
}
int proto(void);
`;
    expect(outline('x.cpp', src)).toEqual([
      'namespace ns 2-15',
      '  class Foo 3-8',
      '    constructor Foo 5',
      '    method method 6',
      '    field field 7',
      '  struct S 9',
      '    field a 9',
      '  function top 10',
      '  method Foo.outside 11',
      '  enum E 12',
      '  type T 13',
      '  type U 14',
      'function proto 16',
    ]);
  });

  it('Markdown: headings nested by level, each section to the next heading', () => {
    const src = `# Title\nintro\n## A\ntext\n### A.1\nmore\n## B\nSetext\n------\nend\n`;
    expect(outline('README.md', src)).toEqual([
      'heading Title 1-10',
      '  heading A 3-6',
      '    heading A.1 5-6',
      '  heading B 7',
      '  heading Setext 8-10',
    ]);
  });

  it('broken code still gives an outline of what parses', () => {
    const src = 'export function ok() {}\nclass Half {\n  m() {\n';
    expect(outline('b.ts', src)[0]).toBe('function ok 1');
    expect(outline('b.ts', src).join('\n')).toContain('class Half');
  });
});

describe('matching symbols', () => {
  const files = [
    { path: 'a.ts', language: 'typescript' as const, symbols: outlineOf('a.ts', TS)!.symbols },
    {
      path: 'b.ts',
      language: 'typescript' as const,
      symbols: outlineOf('b.ts', 'export function makeBox() {}\nconst make = 1;\n')!.symbols,
    },
  ];

  it('exact names first, then case, prefix and substring; kinds break ties', () => {
    const { results, total } = matchSymbols(files, 'make', { limit: 10 });
    expect(
      results.map((r) => `${r.path}:${r.container ? `${r.container}.` : ''}${r.name}`),
    ).toEqual(['a.ts:Box.make', 'b.ts:make', 'b.ts:makeBox']);
    expect(total).toBe(3);
    expect(matchSymbols(files, 'BOX', { limit: 10 }).results[0]).toMatchObject({
      name: 'Box',
      kind: 'class',
      line: 6,
      endLine: 12,
    });
  });

  it('Container.name narrows to members; kind filters', () => {
    expect(matchSymbols(files, 'Box.size', { limit: 10 }).results).toEqual([
      expect.objectContaining({ name: 'size', container: 'Box', kind: 'method' }),
    ]);
    expect(matchSymbols(files, 'NS::f', { limit: 10 }).results).toHaveLength(1);
    expect(matchSymbols(files, 'make', { kind: 'function', limit: 10 }).results).toEqual([
      expect.objectContaining({ name: 'makeBox' }),
    ]);
    expect(matchSymbols(files, 'Nope.make', { limit: 10 }).results).toEqual([]);
  });
});

for (const split of [false, true]) {
  describe(`code index routes (${split ? 'separate workspace host' : 'single process'})`, () => {
    let s: TestServer;
    const write = (p: string, text: string) => {
      mkdirSync(path.dirname(path.join(s.root, p)), { recursive: true });
      writeFileSync(path.join(s.root, p), text);
    };
    const get = async <T>(url: string) => {
      const res = await s.call({ method: 'GET', url });
      return { status: res.statusCode, body: res.json() as T };
    };

    beforeAll(async () => {
      s = await startServer({ split });
      // rg applies .gitignore inside git repositories only.
      execFileSync('git', ['init', '-q'], { cwd: s.root });
      write('src/shapes.ts', 'export class Box {\n  area() {\n    return 1;\n  }\n}\n');
      write('src/util/strings.py', 'def pad(s):\n    return s\n');
      write('README.md', '# Project\n## Setup\n');
      write('notes.txt', 'function notCode() {}\n');
      write('.gitignore', 'build/\n');
      write('build/out.js', 'function ignored() {}\n');
      // Minified files are left out of workspace-wide answers.
      write('vendor/lib.min.js', `function minified(){${'x=1;'.repeat(10_000)}}`);
    });
    afterAll(() => s.close());

    it('outlines a file; refuses folders, other kinds of files and paths outside', async () => {
      const ok = await get<CodeOutlineResponse>('/api/code/outline?path=src/shapes.ts');
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ path: 'src/shapes.ts', language: 'typescript', lines: 5 });
      expect(tree(ok.body.symbols)).toEqual(['class Box 1-5', '  method area 2-4']);

      expect((await get('/api/code/outline?path=src')).status).toBe(400);
      expect((await get('/api/code/outline?path=notes.txt')).status).toBe(415);
      expect((await get('/api/code/outline?path=missing.ts')).status).toBe(404);
      expect((await get('/api/code/outline?path=../etc/passwd.ts')).status).toBe(403);
    });

    it('a symlink out of the workspace is not followed', async () => {
      const outside = tempDir('mx-outside-');
      writeFileSync(path.join(outside, 'secret.ts'), 'export const KEY = 1;\n');
      symlinkSync(path.join(outside, 'secret.ts'), path.join(s.root, 'link.ts'));
      try {
        expect((await get('/api/code/outline?path=link.ts')).status).toBe(403);
        const found = await get<CodeSymbolsResponse>('/api/code/symbols?q=KEY');
        expect(found.body.results).toEqual([]);
      } finally {
        rmSync(path.join(s.root, 'link.ts'));
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it('finds definitions across the workspace; ignored and minified files stay out', async () => {
      const box = await get<CodeSymbolsResponse>('/api/code/symbols?q=area');
      expect(box.body.results).toEqual([
        {
          path: 'src/shapes.ts',
          name: 'area',
          kind: 'method',
          container: 'Box',
          line: 2,
          endLine: 4,
          detail: 'area()',
        },
      ]);
      expect(box.body.complete).toBe(true);
      expect((await get<CodeSymbolsResponse>('/api/code/symbols?q=ignored')).body.total).toBe(0);
      expect((await get<CodeSymbolsResponse>('/api/code/symbols?q=minified')).body.total).toBe(0);
      expect((await get<CodeSymbolsResponse>('/api/code/symbols?q=notCode')).body.total).toBe(0);
      // Under a folder only.
      const pad = await get<CodeSymbolsResponse>('/api/code/symbols?q=pad&path=src/util');
      expect(pad.body.results.map((r) => r.path)).toEqual(['src/util/strings.py']);
      expect(
        (await get<CodeSymbolsResponse>('/api/code/symbols?q=area&path=src/util')).body.total,
      ).toBe(0);
    });

    it('maps a folder, two levels deep, sorted by path', async () => {
      const map = await get<CodeMapResponse>('/api/code/map');
      expect(map.body.files.map((f) => f.path)).toEqual([
        'README.md',
        'src/shapes.ts',
        'src/util/strings.py',
      ]);
      expect(map.body.total).toBe(4); // the minified file is counted but has no outline
      const sub = await get<CodeMapResponse>('/api/code/map?path=src/');
      expect(sub.body.files.map((f) => f.path)).toEqual(['src/shapes.ts', 'src/util/strings.py']);
      expect((await get('/api/code/map?path=nowhere')).status).toBe(404);
    });

    it('follows changes: edited files are parsed again, deleted ones disappear', async () => {
      write('src/later.go', 'package x\nfunc First() {}\n');
      // The file list is reused for a few seconds; a new file shows up after that.
      await new Promise((r) => setTimeout(r, 10_500));
      expect((await get<CodeSymbolsResponse>('/api/code/symbols?q=First')).body.total).toBe(1);

      write('src/later.go', 'package x\nfunc Second() {}\n');
      const future = new Date(Date.now() + 5000);
      utimesSync(path.join(s.root, 'src/later.go'), future, future);
      expect((await get<CodeSymbolsResponse>('/api/code/symbols?q=First')).body.total).toBe(0);
      expect((await get<CodeSymbolsResponse>('/api/code/symbols?q=Second')).body.total).toBe(1);

      rmSync(path.join(s.root, 'src/later.go'));
      expect((await get<CodeSymbolsResponse>('/api/code/symbols?q=Second')).body.total).toBe(0);
    }, 20_000);
  });
}
