import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CODE_INTEL,
  type FlowData,
  type FlowFunction,
  type FlowRun,
  type FlowStaticResponse,
} from '@mindxyz/shared';
import { connectWs, startServer, tempDir, type TestServer } from './helpers';

const hasPython = spawnSync('python3', ['--version']).status === 0;

const APP_MJS = `function leaf(n) {
  return n + 1;
}
function mid(n) {
  return leaf(n) + leaf(n);
}
function greet(name) {
  return name.length;
}
function main() {
  let t = greet('SECRET-ARG-123');
  for (let i = 0; i < 5; i++) t += mid(i);
  console.log('total', t);
}
main();
`;

const APP_TS = `interface Shape {
  w: number;
  h: number;
}

class Box {
  readonly s: Shape;
  constructor(s: Shape) {
    this.s = s;
  }
  area(): number {
    return this.s.w * this.s.h;
  }
}

function total(list: Box[]): number {
  let t = 0;
  for (const b of list) t += b.area();
  return t;
}

console.log(total([new Box({ w: 2, h: 3 }), new Box({ w: 1, h: 1 })]));
`;

const PARENT_MJS = `import { execFileSync } from 'node:child_process';
function launch() {
  execFileSync(process.execPath, ['app.mjs'], { stdio: 'inherit' });
}
launch();
`;

const SERVER_MJS = `import { writeFileSync } from 'node:fs';
function work() {
  let x = 0;
  for (let i = 0; i < 200000; i++) x += i;
  return x;
}
function tick() {
  work();
}
setInterval(tick, 5);
writeFileSync('ready.txt', 'yes');
`;

const APP_PY = `class Box:
    def __init__(self, w, h):
        self.w = w
        self.h = h

    def area(self):
        return self.w * self.h


def leaf(n):
    return n + 1


def mid(n):
    return leaf(n) + leaf(n)


def greet(name):
    return len(name)


def main():
    t = greet("SECRET-ARG-123")
    for i in range(5):
        t += mid(i)
    t += Box(2, 3).area()
    print("total", t)


if __name__ == "__main__":
    main()
`;

for (const split of [false, true]) {
  describe(`function flow recordings (${split ? 'split' : 'single-process'} mode)`, () => {
    let s: TestServer;

    const start = (command: string, cwd = 'proj') =>
      s.call({ method: 'POST', url: '/api/flow/runs', payload: { command, cwd } });
    const data = async (id: string) =>
      (await s.call({ method: 'GET', url: `/api/flow/runs/${id}` })).json() as FlowData;
    /** Record a command to the end. */
    const record = async (command: string) => {
      const res = await start(command);
      expect(res.statusCode, res.body).toBe(200);
      const run = res.json() as FlowRun;
      let d!: FlowData;
      await vi.waitFor(
        async () => {
          d = await data(run.id);
          expect(d.run.state).not.toBe('recording');
        },
        { timeout: 20_000, interval: 100 },
      );
      return d;
    };
    const fn = (d: FlowData, name: string) =>
      d.functions.find((f) => f.name === name) as FlowFunction;

    beforeAll(async () => {
      const root = tempDir('mx-flow-');
      const proj = path.join(root, 'proj');
      mkdirSync(path.join(proj, '.git'), { recursive: true });
      writeFileSync(path.join(proj, 'app.mjs'), APP_MJS);
      writeFileSync(path.join(proj, 'app.ts'), APP_TS);
      writeFileSync(path.join(proj, 'parent.mjs'), PARENT_MJS);
      writeFileSync(path.join(proj, 'server.mjs'), SERVER_MJS);
      writeFileSync(path.join(proj, 'app.py'), APP_PY);
      s = await startServer({ split, root, dataDir: tempDir('mx-data-') });
      await vi.waitFor(async () =>
        expect((await s.call({ method: 'GET', url: '/api/code/settings' })).json().applied).toBe(
          true,
        ),
      );
    });
    afterAll(async () => {
      await s.close();
    });

    it('needs code execution on and the project trusted', async () => {
      let res = await start('node app.mjs');
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/Let MindXYZ run project code/);
      await s.call({
        method: 'PUT',
        url: '/api/code/settings',
        payload: { ...DEFAULT_CODE_INTEL, codeExecution: true },
      });
      await vi.waitFor(async () => {
        res = await start('node app.mjs');
        expect(res.json().error).toMatch(/Trust proj first/);
      });
      await s.call({
        method: 'PUT',
        url: '/api/code/trust',
        payload: { project: 'proj', trusted: true },
      });
      // The host hears about trust asynchronously in split mode.
      await vi.waitFor(async () => {
        res = await start('node app.mjs');
        expect(res.statusCode).toBe(200);
      });
      const id = (res.json() as FlowRun).id;
      await vi.waitFor(async () => expect((await data(id)).run.state).not.toBe('recording'), {
        timeout: 20_000,
      });
    });

    it('records a Node script: exact counts, the call edges, names from the code index', async () => {
      const d = await record('node app.mjs');
      expect(d.run).toMatchObject({ state: 'done', exitCode: 0, cwd: 'proj', project: 'proj' });
      expect(d.run.processes).toEqual([
        expect.objectContaining({
          runtime: 'node',
          main: 'proj/app.mjs',
          exact: false,
          ended: 'exit',
        }),
      ]);
      const [main, mid, leaf] = ['main', 'mid', 'leaf'].map((n) => fn(d, n));
      expect(main).toMatchObject({ calls: 1, path: 'proj/app.mjs', line: 10, symbol: 'main' });
      expect(mid).toMatchObject({ calls: 5, line: 4, symbol: 'mid' });
      expect(leaf).toMatchObject({ calls: 10, line: 1 });
      expect(fn(d, 'greet').calls).toBe(1);
      // Every call has its caller: sampled, or (too quick for the timeline) from the code graph.
      const edge = (from: string, to: string) =>
        d.edges.find((e) => e.from === fn(d, from).id && e.to === fn(d, to).id);
      expect(edge('mid', 'leaf')).toBeDefined();
      expect(edge('main', 'mid')).toBeDefined();
      expect(d.tree.filter((n) => n.parent === null).map((n) => d.functions[n.fn]!.name)).toContain(
        '(top level)',
      );
      expect(d.functions.some((f) => f.name === '(outside the workspace)')).toBe(false);
      // Argument values are never recorded.
      expect(JSON.stringify(d)).not.toContain('SECRET-ARG-123');
      expect(d.tracks).toEqual([{ proc: 0, label: 'node proj/app.mjs' }]);
      expect(d.run.functions).toBe(d.functions.length);
      expect(d.run.calls).toBeGreaterThanOrEqual(17);
    });

    it('records TypeScript run directly by Node, at the right lines', async () => {
      const d = await record('node app.ts');
      expect(d.run.state).toBe('done');
      const area = fn(d, 'area');
      expect(area).toMatchObject({ path: 'proj/app.ts', line: 11, calls: 2, symbol: 'Box.area' });
      expect(fn(d, 'total')).toMatchObject({ line: 16, calls: 1 });
    });

    it('follows child processes', async () => {
      const d = await record('node parent.mjs');
      expect(d.run.processes.map((p) => p.main).sort()).toEqual([
        'proj/app.mjs',
        'proj/parent.mjs',
      ]);
      expect(fn(d, 'launch').calls).toBe(1);
      expect(fn(d, 'leaf').calls).toBe(10);
      expect(d.tracks).toHaveLength(2);
    });

    it('stops a server, keeps what it recorded, and allows one recording at a time', async () => {
      const ready = path.join(s.root, 'proj', 'ready.txt');
      const res = await start('node server.mjs');
      const run = res.json() as FlowRun;
      expect(run.state).toBe('recording');
      expect((await start('node app.mjs')).statusCode).toBe(409);
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000 });
      await new Promise((r) => setTimeout(r, 300));
      const ws = await connectWs(s);
      await s.call({ method: 'POST', url: `/api/flow/runs/${run.id}/stop` });
      const status = await ws.next((m) => m.type === 'flow:status' && m.id === run.id, 15_000);
      ws.close();
      expect(status.state).toBe('stopped');
      const d = await data(run.id);
      expect(d.run.state).toBe('stopped');
      expect(d.run.processes[0]!.ended).toBe('SIGHUP');
      expect(fn(d, 'tick').calls).toBeGreaterThan(3);
      expect(d.spans.length).toBeGreaterThan(0);
    });

    it.skipIf(!hasPython)('records Python: every call, qualified names', async () => {
      for (const prefix of ['', 'MINDXYZ_FLOW_SETPROFILE=1 ']) {
        const d = await record(`${prefix}python3 app.py`);
        expect(d.run.state, prefix).toBe('done');
        expect(d.run.processes[0]).toMatchObject({
          runtime: 'python',
          main: 'proj/app.py',
          exact: true,
        });
        expect(fn(d, 'main').calls).toBe(1);
        expect(fn(d, 'mid').calls).toBe(5);
        expect(fn(d, 'leaf')).toMatchObject({ calls: 10, line: 10, symbol: 'leaf' });
        expect(fn(d, 'Box.area')).toMatchObject({ calls: 1, symbol: 'Box.area' });
        expect(fn(d, '(top level)').calls).toBe(1);
        const edge = d.edges.find((e) => e.from === fn(d, 'mid').id && e.to === fn(d, 'leaf').id);
        expect(edge?.count).toBe(10);
        expect(JSON.stringify(d)).not.toContain('SECRET-ARG-123');
      }
    });

    it('says when nothing was recorded, lists and deletes recordings', async () => {
      const d = await record('echo hello');
      expect(d.run.state).toBe('failed');
      expect(d.run.error).toMatch(/Nothing was recorded/);
      const list = (await s.call({ method: 'GET', url: '/api/flow/runs' })).json();
      expect(list.runs[0].id).toBe(d.run.id);
      expect(list.runs.every((r: FlowRun) => r.state !== 'recording')).toBe(true);
      expect(
        (await s.call({ method: 'DELETE', url: `/api/flow/runs/${d.run.id}` })).statusCode,
      ).toBe(200);
      expect((await s.call({ method: 'GET', url: `/api/flow/runs/${d.run.id}` })).statusCode).toBe(
        404,
      );
      expect((await s.call({ method: 'GET', url: '/api/flow/runs/nope' })).statusCode).toBe(400);
      // Nothing of the recordings lands in the workspace.
      expect(readdirSync(path.join(s.root, 'proj')).sort()).toEqual(
        ['.git', 'app.mjs', 'app.py', 'app.ts', 'parent.mjs', 'ready.txt', 'server.mjs'].sort(),
      );
    });

    it('tells the view whether a folder can be recorded', async () => {
      const r = (await s.call({ method: 'GET', url: '/api/flow/project?cwd=proj' })).json();
      expect(r).toEqual({ cwd: 'proj', project: 'proj', trusted: true, codeExecution: true });
      const root = (await s.call({ method: 'GET', url: '/api/flow/project' })).json();
      expect(root).toMatchObject({ project: '', trusted: false });
      expect((await s.call({ method: 'GET', url: '/api/flow/project?cwd=nope' })).statusCode).toBe(
        404,
      );
    });

    it('gives the possible flow from a function, from the code graph', async () => {
      const res = await s.call({
        method: 'GET',
        url: '/api/flow/static?path=proj/app.mjs&name=main',
      });
      expect(res.statusCode, res.body).toBe(200);
      const f = res.json() as FlowStaticResponse;
      expect(f.entry).toMatchObject({ path: 'proj/app.mjs', symbol: 'main', line: 10 });
      const names = f.functions.map((x) => x.name);
      expect(names.slice(0, 1)).toEqual(['main']);
      expect(names).toEqual(expect.arrayContaining(['greet', 'mid', 'leaf']));
      const id = (n: string) => f.functions.find((x) => x.name === n)!.id;
      expect(f.edges).toEqual(
        expect.arrayContaining([
          { from: -1, to: id('main'), count: 1 },
          { from: id('main'), to: id('mid'), count: 1 },
          { from: id('mid'), to: id('leaf'), count: 1 },
        ]),
      );
      expect(f.external).toBeGreaterThan(0); // console.log
      const missing = await s.call({
        method: 'GET',
        url: '/api/flow/static?path=proj/app.mjs&name=nothing',
      });
      expect(missing.json().entry).toBeNull();
    });
  });
}
