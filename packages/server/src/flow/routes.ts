import type { FastifyInstance } from 'fastify';
import {
  FlowRunId,
  FlowStartRequest,
  type FlowData,
  type FlowRun,
  type FlowRunsResponse,
} from '@mindxyz/shared';
import { z } from 'zod';
import { setAuditDetail } from '../audit';
import type { CodeIntelRuntime } from '../code/runtime';
import { HttpError, parseInput } from '../http';
import type { FlowRecorder } from './recorder';

const Params = z.object({ id: FlowRunId });

/** /api/flow/*: function-flow recordings, on the workspace host. */
export function registerFlowRoutes(
  app: FastifyInstance,
  recorder: FlowRecorder,
  runtime: CodeIntelRuntime,
) {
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
