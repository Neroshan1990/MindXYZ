import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  CodeCallsResponse,
  CodeImpactResponse,
  CodeReferencesResponse,
} from '@mindxyz/shared';
import { CodeIndex } from '../src/code/index';
import { analyzeFile } from '../src/code/outline';
import { buildContext, readManifest, resolveImport } from '../src/code/resolve';
import { PathGuard } from '../src/fs/pathGuard';
import { createFileLister } from '../src/search/fileList';
import { startServer, tempDir, type TestServer } from './helpers';

const edges = (file: string, src: string) => analyzeFile(file, src)!.edges;
const calls = (file: string, src: string) =>
  edges(file, src).calls.map(
    (c) => `${c.caller ?? '-'} → ${c.qualifier ? `${c.qualifier}.` : ''}${c.callee} @${c.line}`,
  );
const imports = (file: string, src: string) =>
  edges(file, src).imports.map((i) => `${i.spec} [${i.names.join(',')}] @${i.line}`);

describe('edges', () => {
  it('TypeScript: imports, re-exports, require, import(); calls by their enclosing definition', () => {
    const src = `import def, { a, b as c } from './x';
import type { T } from '../t';
export { z } from './z';
const m = require('./m');
export class Box {
  area() { return helper(this.w) + Math.max(1, 2); }
}
export function make() { const b = new Box(); b.area(); return import('./lazy'); }
setup();
`;
    expect(imports('a.ts', src)).toEqual([
      './x [def,a,b,c] @1',
      '../t [T] @2',
      './z [z] @3',
      './m [] @4',
      './lazy [] @8',
    ]);
    expect(calls('a.ts', src)).toEqual([
      'Box.area → helper @6',
      'Box.area → Math.max @6',
      'make → Box @8',
      'make → b.area @8',
      '- → setup @9',
    ]);
    expect(edges('a.ts', src).calls[0]!.text).toBe(
      'area() { return helper(this.w) + Math.max(1, 2); }',
    );
  });

  it('Python, Go, Rust, Java and C++', () => {
    expect(
      imports('m.py', 'import os.path as p, sys\nfrom .x import a as b, c\nfrom .. import d\n'),
    ).toEqual(['os.path [] @1', 'sys [] @1', '.x [a,c] @2', '.. [d] @3']);
    expect(calls('m.py', 'class K:\n    def f(self):\n        g(1)\n        self.h()\n')).toEqual([
      'K.f → g @3',
      'K.f → self.h @4',
    ]);
    expect(
      imports('main.go', 'package main\nimport (\n  "fmt"\n  m "example.com/mod/pkg"\n)\n'),
    ).toEqual(['fmt [] @3', 'example.com/mod/pkg [] @4']);
    expect(calls('main.go', 'package main\nfunc (f *Foo) Run() { g(1); f.Save() }\n')).toEqual([
      'Foo.Run → g @2',
      'Foo.Run → f.Save @2',
    ]);
    expect(
      imports('src/lib.rs', 'use crate::a::b::{C, d};\nuse super::x;\nmod y;\nmod z { }\n'),
    ).toEqual(['crate::a::b [C,d] @1', 'super::x [x] @2', 'mod y [] @3']);
    expect(
      calls('src/lib.rs', 'impl Foo { fn new() -> Self { g(1); Bar::make(); x.go(); } }\n'),
    ).toEqual(['Foo.new → g @1', 'Foo.new → Bar.make @1', 'Foo.new → x.go @1']);
    expect(imports('K.java', 'import a.b.C;\nimport static a.b.D.*;\nclass K {}\n')).toEqual([
      'a.b.C [C] @1',
      'a.b.D.* [] @2',
    ]);
    expect(calls('K.java', 'class K { void f() { g(1); obj.m(); new Box(); } }\n')).toEqual([
      'K.f → g @1',
      'K.f → obj.m @1',
      'K.f → Box @1',
    ]);
    expect(
      imports('x.cpp', '#include "x.h"\n#include <vector>\nint main() { return f(); }\n'),
    ).toEqual(['x.h [] @1', 'vector [] @2']);
    expect(calls('x.cpp', 'void Foo::run() { g(1); p->m(); ns::h(); }\n')).toEqual([
      'Foo.run → g @1',
      'Foo.run → p.m @1',
      'Foo.run → ns.h @1',
    ]);
  });
});

describe('resolving imports', () => {
  const files = [
    'package.json',
    'packages/shared/package.json',
    'packages/shared/src/index.ts',
    'packages/shared/src/agent.ts',
    'web/src/app.tsx',
    'web/src/util/index.ts',
    'web/src/x.ts',
    'py/pkg/__init__.py',
    'py/pkg/mod.py',
    'py/pkg/sub/deep.py',
    'go/go.mod',
    'go/internal/store/store.go',
    'rs/Cargo.toml',
    'rs/src/lib.rs',
    'rs/src/a/mod.rs',
    'rs/src/a/b.rs',
    'rs/src/y.rs',
    'java/src/com/acme/Box.java',
    'c/include/x.h',
    'c/src/main.c',
    'c/src/local.h',
  ];
  const manifests = { packages: new Map<string, string>(), goModules: new Map<string, string>() };
  readManifest('packages/shared/package.json', '{"name":"@mindxyz/shared"}', manifests);
  readManifest('go/go.mod', 'module example.com/app\n\ngo 1.24\n', manifests);
  const ctx = buildContext(files, manifests);
  const r = (from: string, spec: string, lang: Parameters<typeof resolveImport>[2]) =>
    resolveImport(from, spec, lang, ctx);

  it('finds the file an import means, in each language', () => {
    expect(r('web/src/app.tsx', './x', 'typescript')).toBe('web/src/x.ts');
    expect(r('web/src/app.tsx', './x.js', 'typescript')).toBe('web/src/x.ts');
    expect(r('web/src/app.tsx', './util', 'typescript')).toBe('web/src/util/index.ts');
    expect(r('web/src/app.tsx', '@mindxyz/shared', 'typescript')).toBe(
      'packages/shared/src/index.ts',
    );
    expect(r('web/src/app.tsx', '@mindxyz/shared/agent', 'typescript')).toBe(
      'packages/shared/src/agent.ts',
    );
    expect(r('web/src/app.tsx', 'react', 'typescript')).toBeNull();
    expect(r('web/src/app.tsx', '../../../outside', 'typescript')).toBeNull();

    expect(r('py/pkg/sub/deep.py', '..mod', 'python')).toBe('py/pkg/mod.py');
    expect(r('py/pkg/mod.py', '.', 'python')).toBe('py/pkg/__init__.py');
    expect(r('py/main.py', 'pkg.sub.deep', 'python')).toBe('py/pkg/sub/deep.py');
    expect(r('py/main.py', 'os.path', 'python')).toBeNull();

    expect(r('go/main.go', 'example.com/app/internal/store', 'go')).toBe('go/internal/store');
    expect(r('go/main.go', 'fmt', 'go')).toBeNull();

    expect(r('rs/src/lib.rs', 'crate::a::b', 'rust')).toBe('rs/src/a/b.rs');
    expect(r('rs/src/lib.rs', 'crate::a::b::Thing', 'rust')).toBe('rs/src/a/b.rs');
    expect(r('rs/src/lib.rs', 'mod y', 'rust')).toBe('rs/src/y.rs');
    expect(r('rs/src/a/b.rs', 'super::Item', 'rust')).toBe('rs/src/a/mod.rs');
    expect(r('rs/src/lib.rs', 'serde::Deserialize', 'rust')).toBeNull();

    expect(r('java/src/com/acme/App.java', 'com.acme.Box', 'java')).toBe(
      'java/src/com/acme/Box.java',
    );
    expect(r('c/src/main.c', 'local.h', 'cpp')).toBe('c/src/local.h');
    expect(r('c/src/main.c', 'x.h', 'cpp')).toBe('c/include/x.h');
    expect(r('c/src/main.c', 'vector', 'cpp')).toBeNull();
  });
});

describe('the store', () => {
  it('keeps outlines across restarts and re-parses only files whose content changed', async () => {
    const root = tempDir('mx-graph-store-');
    const state = tempDir('mx-graph-state-');
    const file = path.join(root, 'a.ts');
    writeFileSync(file, 'export function alpha() {}\n');
    // A whole-second time, so setting it back below gives exactly the same value.
    const t0 = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    utimesSync(file, t0, t0);
    const open = () =>
      new CodeIndex(new PathGuard(root), createFileLister('rg', root), {
        storeFile: path.join(state, 'code.sqlite'),
      });
    const names = async (i: CodeIndex) => (await i.scan('')).files[0]?.symbols.map((s) => s.name);

    const first = open();
    expect(await names(first)).toEqual(['alpha']);
    first.store.close();
    expect(statSync(path.join(state, 'code.sqlite')).mode & 0o777).toBe(0o600);

    // Same size and time but other content: a restarted index trusts the store, so it shows
    // the stored outline (proving it did not parse the file again).
    writeFileSync(file, 'export function bravo() {}\n');
    utimesSync(file, t0, t0);
    const second = open();
    expect(await names(second)).toEqual(['alpha']);

    // With a new time the content is hashed; it differs from what was stored, so it is parsed.
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    second.store.close();
    const third = open();
    expect(await names(third)).toEqual(['bravo']);
    third.store.close();
  });

  it('an import becomes resolved when the file it names appears', async () => {
    const root = tempDir('mx-graph-late-');
    mkdirSync(path.join(root, 'app'));
    writeFileSync(path.join(root, 'app/late.ts'), "import { later } from './later';\nlater();\n");
    let list = ['app/late.ts'];
    const index = new CodeIndex(new PathGuard(root), () => Promise.resolve(list));
    expect((await index.impact('app/later.ts', undefined)).importers).toEqual([]);
    writeFileSync(path.join(root, 'app/later.ts'), 'export function later() {}\n');
    list = [...list, 'app/later.ts'];
    expect((await index.impact('app/later.ts', undefined)).importers).toEqual([
      { path: 'app/late.ts', depth: 1, line: 1 },
    ]);
  });
});

for (const split of [false, true]) {
  describe(`code graph routes (${split ? 'separate workspace host' : 'single process'})`, () => {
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
      execFileSync('git', ['init', '-q'], { cwd: s.root });
      write(
        'lib/shapes.ts',
        'export class Box {\n  area() {\n    return 1;\n  }\n}\nexport function make() {\n  return new Box();\n}\n',
      );
      write(
        'app/main.ts',
        "import { make } from '../lib/shapes';\nexport function run() {\n  return make().area();\n}\nexport function main() {\n  run();\n}\n",
      );
      write(
        'test/shapes.test.ts',
        "import { make } from '../lib/shapes';\nit('makes', () => {\n  make();\n});\n",
      );
      write('packages/util/package.json', '{"name":"@acme/util"}');
      write('packages/util/src/index.ts', 'export function pad() {}\n');
      write('app/uses-util.ts', "import { pad } from '@acme/util';\npad();\n");
    });
    afterAll(() => s.close());

    it('finds calls and imports of a name', async () => {
      const res = await get<CodeReferencesResponse>('/api/code/references?q=make');
      expect(res.status).toBe(200);
      expect(
        res.body.results.map((r) => `${r.kind} ${r.path}:${r.line} ${r.caller ?? '-'}`),
      ).toEqual([
        'import app/main.ts:1 -',
        'import test/shapes.test.ts:1 -',
        'call app/main.ts:3 run',
        'call test/shapes.test.ts:3 -',
      ]);
      const under = await get<CodeReferencesResponse>('/api/code/references?q=make&path=test');
      expect(under.body.results.map((r) => r.path)).toEqual([
        'test/shapes.test.ts',
        'test/shapes.test.ts',
      ]);
    });

    it('call hierarchy: callers up the chain, callees down to their definitions', async () => {
      const up = await get<CodeCallsResponse>(
        '/api/code/calls?path=lib/shapes.ts&name=make&direction=callers&depth=2',
      );
      expect(up.body.target).toMatchObject({ path: 'lib/shapes.ts', symbol: 'make', line: 6 });
      expect(up.body.nodes.map((n) => `${n.depth} ${n.symbol ?? '-'} ${n.path}:${n.line}`)).toEqual(
        ['1 run app/main.ts:3', '2 main app/main.ts:6', '1 - test/shapes.test.ts:3'],
      );
      const down = await get<CodeCallsResponse>(
        '/api/code/calls?path=app/main.ts&name=run&direction=callees&depth=2',
      );
      // make().area(): the outer call comes first on the line.
      expect(down.body.nodes.map((n) => `${n.depth} ${n.symbol} ${n.path}:${n.line}`)).toEqual([
        '1 Box.area lib/shapes.ts:2',
        '1 make lib/shapes.ts:6',
        '2 Box lib/shapes.ts:1',
      ]);
      const none = await get<CodeCallsResponse>('/api/code/calls?path=app/main.ts&name=nope');
      expect(none.body.target).toBeNull();
      expect((await get('/api/code/calls?path=notes.txt&name=x')).status).toBe(404);
    });

    it('impact: importers, callers and the tests to run; workspace packages resolve', async () => {
      const res = await get<CodeImpactResponse>('/api/code/impact?path=lib/shapes.ts&name=make');
      expect(res.body.importers.map((i) => `${i.depth} ${i.path}`)).toEqual([
        '1 app/main.ts',
        '1 test/shapes.test.ts',
      ]);
      expect(res.body.callers.map((c) => `${c.depth} ${c.symbol ?? '-'}`)).toEqual([
        '1 run',
        '2 main',
        '1 -',
      ]);
      expect(res.body.tests).toEqual(['test/shapes.test.ts']);
      const util = await get<CodeImpactResponse>(
        '/api/code/impact?path=packages/util/src/index.ts',
      );
      expect(util.body.importers.map((i) => i.path)).toEqual(['app/uses-util.ts']);
    });
  });
}
