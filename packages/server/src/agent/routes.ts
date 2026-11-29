import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AgentApprovalRequest,
  AgentMessageRequest,
  AgentModeRequest,
  AgentModelRequest,
  AgentProviders,
  AgentRestoreRequest,
  AgentRewindRequest,
  AgentSettings,
  CreateAgentSessionRequest,
  RenameAgentSessionRequest,
  type AgentEventRecord,
  type AgentSessionDetail,
  type AgentSessionsResponse,
  type AgentSpendingResponse,
  type AgentStatus,
} from '@mindxyz/shared';
import { noteAuditDetail } from '../audit';
import { isSameOrigin, parseInput } from '../http';
import type { AgentService } from './service';

const SessionParams = z.object({ id: z.string().regex(/^as_[0-9a-f]{16}$/) });
const ApprovalParams = SessionParams.extend({
  toolUseId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
});
const SnapshotParams = z.object({ id: z.string().regex(/^snap_[0-9a-f]{16}$/) });
const EventsQuery = z.object({ after: z.coerce.number().int().min(0).optional() });
const SnapshotsQuery = z.object({ session: z.string().optional() });
const OpenAIModelsQuery = z.object({
  baseUrl: AgentProviders.shape.openai.shape.baseUrl.optional(),
});

/** Days of spending shown in Settings → Agent. */
const SPENDING_DAYS = 30;

/** SSE comments every so often, so proxies keep the connection open. */
const KEEPALIVE_MS = 15_000;

/**
 * The agent's API. Served by the server itself (never proxied to the workspace host), so the
 * conversation, approvals and the key stay away from the terminals' user.
 */
export function registerAgentRoutes(
  app: FastifyInstance,
  agent: AgentService,
  opts: { onRevoke: (listener: () => void) => void },
) {
  const streams = new Set<ServerResponse>();
  const closeStreams = () => {
    for (const res of streams) res.end();
    streams.clear();
  };
  // Signed-out devices must stop receiving; this device reconnects with its fresh cookie.
  opts.onRevoke(closeStreams);
  app.addHook('preClose', async () => {
    closeStreams();
    await agent.stopAll();
  });

  app.get('/api/agent/status', async (): Promise<AgentStatus> => ({
    hasKey: agent.hasKey(),
    models: agent.models(),
    settings: agent.settings.get(),
    todayUsd: agent.ledger.today(),
    persistent: agent.sessions.persistent,
  }));

  app.get('/api/agent/spending', async (): Promise<AgentSpendingResponse> => ({
    days: agent.ledger.history(SPENDING_DAYS),
    todayUsd: agent.ledger.today(),
    maxUsdPerDay: agent.settings.get().caps.maxUsdPerDay,
  }));

  // The model names an OpenAI-compatible server offers (GET {baseUrl}/models), to fill the list
  // in Settings. A URL in the query is checked before saving; else the saved one is used.
  app.get('/api/agent/providers/openai/models', async (req) => {
    const { baseUrl } = parseInput(OpenAIModelsQuery, req.query);
    return { models: await agent.listOpenAIModels(baseUrl) };
  });

  app.put('/api/agent/settings', async (req) => {
    const next = parseInput(AgentSettings, req.body);
    noteAuditDetail(req, {
      model: next.model,
      allowAuto: next.allowAuto,
      rules: next.rules.length,
    });
    agent.updateSettings(next);
    return { settings: agent.settings.get() };
  });

  app.get('/api/agent/sessions', async (): Promise<AgentSessionsResponse> => ({
    sessions: agent.sessions.list().map((s) => agent.info(s)),
  }));

  app.post('/api/agent/sessions', async (req) => {
    const body = parseInput(CreateAgentSessionRequest, req.body ?? {});
    const s = agent.createSession(body.title, body.mode);
    noteAuditDetail(req, { session: s.id });
    return { session: agent.info(s) };
  });

  app.get('/api/agent/sessions/:id', async (req): Promise<AgentSessionDetail> => {
    const { id } = parseInput(SessionParams, req.params);
    const s = agent.session(id);
    return { session: agent.info(s), events: s.events, pending: agent.pendingIds(id) };
  });

  app.patch('/api/agent/sessions/:id', async (req) => {
    const { id } = parseInput(SessionParams, req.params);
    const { title } = parseInput(RenameAgentSessionRequest, req.body);
    agent.rename(id, title);
    return { session: agent.info(agent.session(id)) };
  });

  app.delete('/api/agent/sessions/:id', async (req) => {
    const { id } = parseInput(SessionParams, req.params);
    noteAuditDetail(req, { session: id });
    agent.deleteSession(id);
    return { ok: true };
  });

  app.post('/api/agent/sessions/:id/messages', async (req, reply) => {
    const { id } = parseInput(SessionParams, req.params);
    const { text } = parseInput(AgentMessageRequest, req.body);
    noteAuditDetail(req, { session: id, chars: text.length });
    agent.send(id, text);
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/agent/sessions/:id/mode', async (req) => {
    const { id } = parseInput(SessionParams, req.params);
    const { mode } = parseInput(AgentModeRequest, req.body);
    noteAuditDetail(req, { session: id, mode });
    agent.setMode(id, mode);
    return { session: agent.info(agent.session(id)) };
  });

  app.post('/api/agent/sessions/:id/model', async (req) => {
    const { id } = parseInput(SessionParams, req.params);
    const choice = parseInput(AgentModelRequest, req.body);
    noteAuditDetail(req, { session: id, ...choice });
    agent.setModel(id, choice);
    return { session: agent.info(agent.session(id)) };
  });

  app.post('/api/agent/sessions/:id/stop', async (req) => {
    const { id } = parseInput(SessionParams, req.params);
    noteAuditDetail(req, { session: id });
    agent.session(id);
    return { stopped: await agent.stop(id) };
  });

  app.post('/api/agent/sessions/:id/approvals/:toolUseId', async (req) => {
    const { id, toolUseId } = parseInput(ApprovalParams, req.params);
    const body = parseInput(AgentApprovalRequest, req.body);
    noteAuditDetail(req, {
      session: id,
      call: toolUseId,
      decision: body.decision,
      ...(body.always ? { always: true } : {}),
    });
    agent.decide(id, toolUseId, body);
    return { ok: true };
  });

  app.get('/api/agent/snapshots', async (req) => {
    const { session } = parseInput(SnapshotsQuery, req.query);
    return { snapshots: agent.snapshots.list(session) };
  });

  app.get('/api/agent/snapshots/:id/preview', async (req) => {
    const { id } = parseInput(SnapshotParams, req.params);
    return agent.previewRestore(id);
  });

  app.post('/api/agent/sessions/:id/rewind', async (req) => {
    const { id } = parseInput(SessionParams, req.params);
    const { snapshotId, force } = parseInput(AgentRewindRequest, req.body ?? {});
    const res = await agent.rewind(id, snapshotId, force === true);
    noteAuditDetail(req, {
      session: id,
      from: snapshotId,
      undone: res.undone.length,
      conflicts: res.conflicts,
    });
    return res;
  });

  app.post('/api/agent/snapshots/:id/restore', async (req) => {
    const { id } = parseInput(SnapshotParams, req.params);
    const { force } = parseInput(AgentRestoreRequest, req.body ?? {});
    const res = await agent.restore(id, force === true);
    noteAuditDetail(req, { snapshot: id, restored: res.restored, conflicts: res.conflicts });
    return res;
  });

  // Server-sent events: the saved events after `after` (or Last-Event-ID), then live ones.
  app.get('/api/agent/sessions/:id/events', async (req, reply) => {
    const { id } = parseInput(SessionParams, req.params);
    const { after } = parseInput(EventsQuery, req.query);
    // GETs skip the auth hook's origin check; this stream is private, so check it here too.
    const origin = req.headers.origin;
    if (origin && !isSameOrigin(origin, req.headers.host)) {
      return reply.code(403).send({ error: 'Cross-origin request rejected' });
    }
    const s = agent.session(id);
    const lastId = Number(req.headers['last-event-id']);
    const from = Number.isInteger(lastId) && lastId >= 0 ? lastId : (after ?? 0);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (rec: AgentEventRecord | { seq: null; event: unknown }) => {
      const idLine = rec.seq === null ? '' : `id: ${rec.seq}\n`;
      res.write(`${idLine}data: ${JSON.stringify(rec)}\n\n`);
    };
    res.write(`retry: 2000\n: state ${s.state}\n\n`);
    for (const rec of s.events) if (rec.seq > from) send(rec);
    send({ seq: null, event: { type: 'state', state: agent.isRunning(id) ? s.state : 'idle' } });
    s.listeners.add(send);
    streams.add(res);
    const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
    res.on('close', () => {
      clearInterval(keepalive);
      s.listeners.delete(send);
      streams.delete(res);
    });
  });
}
