import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import {
  FlowProjectQuery,
  FlowRunId,
  FlowStartRequest,
  FlowStaticQuery,
  type CodeCallsResponse,
  type FlowData,
  type FlowEdge,
  type FlowFunction,
  type FlowProjectResponse,
  type FlowRun,
  type FlowRunsResponse,
  type FlowStaticResponse,
} from '@mindxyz/shared';
import { z } from 'zod';
import { setAuditDetail } from '../audit';
import type { CodeIndex } from '../code/index';
import type { CodeIntelRuntime } from '../code/runtime';
import type { PathGuard } from '../fs/pathGuard';
import { HttpError, parseInput } from '../http';
import type { FlowRecorder } from './recorder';

const Params = z.object({ id: FlowRunId });

/** The code graph's callees of a function as flow functions and edges ("possible" calls). */
export function staticFlow(res: CodeCallsResponse): FlowStaticResponse {
  if (!res.target) {
    return {
      entry: null,
      functions: [],
      edges: [],
      external: 0,
      truncated: false,
      complete: res.complete,
    };
  }
  const functions: FlowFunction[] = [];
  const ids = new Map<string, number>();
  const idOf = (path: string, symbol: string, line: number) => {
    const key = `${path}#${symbol}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = functions.length;
      functions.push({
        id,
        name: symbol,
        path,
        line,
        symbol,
        kind: 'workspace',
        calls: 0,
        totalMs: 0,
        selfMs: 0,
      });
      ids.set(key, id);
    }
    return id;
  };
  const { target } = res;
  const root = idOf(target.path, target.symbol, target.line);
  const edges = new Map<string, FlowEdge>([[`-1:${root}`, { from: -1, to: root, count: 1 }]]);
  // Each node's function id, by position (null: outside the workspace, left out).
  const nodeFn: (number | null)[] = [];
  let external = 0;
  for (const n of res.nodes) {
    if (!n.path || !n.symbol) {
      nodeFn.push(null);
      external++;
      continue;
    }
    const id = idOf(n.path, n.symbol, n.line);
    nodeFn.push(id);
    const from = n.parent === null ? root : nodeFn[n.parent];
    if (from === null || from === undefined) continue;
    edges.set(`${from}:${id}`, { from, to: id, count: 1 });
  }
  return {
    entry: target,
    functions,
    edges: [...edges.values()],
    external,
    truncated: res.truncated,
    complete: res.complete,
  };
}

/** /api/flow/*: function-flow recordings and possible flows, on the workspace host. */
export function registerFlowRoutes(
  app: FastifyInstance,
  deps: { recorder: FlowRecorder; runtime: CodeIntelRuntime; guard: PathGuard; index: CodeIndex },
) {
  const { recorder, runtime, guard, index } = deps;

  app.get('/api/flow/runs', async (): Promise<FlowRunsResponse> => ({
    runs: await recorder.list(),
    codeExecution: runtime.get().codeExecution,
  }));

  app.post('/api/flow/runs', async (req, reply): Promise<FlowRun> => {
    const body = parseInput(FlowStartRequest, req.body);
    setAuditDetail(reply, { command: body.command, cwd: body.cwd });
    return recorder.start(body);
  });

  app.get('/api/flow/runs/:id', async (req): Promise<FlowData> => {
    const { id } = parseInput(Params, req.params);
    const data = await recorder.data(id);
    if (!data) throw new HttpError(404, 'No such recording');
    return data;
  });

  app.get('/api/flow/project', async (req): Promise<FlowProjectResponse> => {
    const { cwd } = parseInput(FlowProjectQuery, req.query);
    return recorder.projectFor(cwd);
  });

  /** The possible flow from a function, from the code graph (nothing runs). */
  app.get('/api/flow/static', async (req): Promise<FlowStaticResponse> => {
    runtime.assertOn();
    const q = parseInput(FlowStaticQuery, req.query);
    const abs = await guard.resolve(q.path);
    const st = await fs.stat(abs).catch(() => null);
    if (!st?.isFile()) throw new HttpError(404, 'Not found');
    return staticFlow(await index.calls(guard.toRel(abs), q.name, 'callees', q.depth));
  });

  app.post('/api/flow/runs/:id/stop', async (req): Promise<FlowRun> => {
    const { id } = parseInput(Params, req.params);
    return recorder.stop(id);
  });

  app.delete('/api/flow/runs/:id', async (req) => {
    const { id } = parseInput(Params, req.params);
    await recorder.remove(id);
    return { ok: true };
  });
}
