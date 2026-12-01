import { statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CODE_INTEL_LANGUAGES,
  DEFAULT_CODE_INTEL,
  profileValues,
  type CodeIntelSettingsResponse,
  type CodeIntelValues,
  type CodeMachineResponse,
  type CreateTokenResponse,
} from '@mindxyz/shared';
import { CodeIntelRuntime } from '../src/code/runtime';
import { CodeIntelStore, registerCodeIntelRoutes } from '../src/code/settings';
import { startServer, tempDir, type TestServer } from './helpers';

type CallResult = { content: { type: string; text?: string }[]; isError?: boolean };

const put = (s: TestServer, values: unknown) =>
  s.call({ method: 'PUT', url: '/api/code/settings', payload: values as object });

/** Waits until the workspace (host or this process) applies `engine`. */
async function hostEngine(s: TestServer, engine: CodeIntelValues['engine']) {
  const runtime = (s.host ?? s.app).codeIntel;
  await vi.waitFor(() => expect(runtime.get().engine).toBe(engine), { timeout: 3000 });
}

for (const split of [false, true]) {
  describe(`code intelligence settings (${split ? 'split' : 'single-process'} mode)`, () => {
    let s: TestServer;
    let dataDir: string;

    beforeAll(async () => {
      dataDir = tempDir('mx-data-');
      s = await startServer({ split, dataDir });
      writeFileSync(path.join(s.root, 'a.ts'), 'export function hello() {}\n');
    });
    afterAll(() => s.close());

    it('starts on Balanced, applied to the workspace', async () => {
      const res = await s.call({ method: 'GET', url: '/api/code/settings' });
      expect(res.statusCode).toBe(200);
      const body = res.json() as CodeIntelSettingsResponse;
      expect(body.values).toEqual(DEFAULT_CODE_INTEL);
      expect(body.profile).toBe('balanced');
      await vi.waitFor(async () => {
        const again = await s.call({ method: 'GET', url: '/api/code/settings' });
        expect((again.json() as CodeIntelSettingsResponse).applied).toBe(true);
      });
    });

    it('describes the machine the workspace runs on', async () => {
      const res = await s.call({ method: 'GET', url: '/api/code/machine' });
      expect(res.statusCode).toBe(200);
      const m = res.json() as CodeMachineResponse;
      expect(m.totalMb).toBeGreaterThan(100);
      expect(m.cores).toBeGreaterThanOrEqual(1);
      expect(Object.keys(m.servers)).toEqual([...CODE_INTEL_LANGUAGES]);
      const anon = await s.app.inject({ method: 'GET', url: '/api/code/machine' });
      expect(anon.statusCode).toBe(401);
    });

    it('Off stops the code routes and tools; turning it back on brings them back', async () => {
      const off = await put(s, profileValues('off'));
      expect(off.statusCode).toBe(200);
      expect(off.json()).toMatchObject({ profile: 'off', applied: true });
      await hostEngine(s, 'off');

      const symbols = await s.call({ method: 'GET', url: '/api/code/symbols?q=hello' });
      expect(symbols.statusCode).toBe(409);
      expect(symbols.json().error).toMatch(/Code intelligence is off/);
      // Settings and the machine still answer.
      expect((await s.call({ method: 'GET', url: '/api/code/settings' })).statusCode).toBe(200);
      expect((await s.call({ method: 'GET', url: '/api/code/machine' })).statusCode).toBe(200);

      // An AI client gets the reason, and what to use instead.
      const token = await s.call({
        method: 'POST',
        url: '/api/tokens',
        payload: { name: 'code intel', scopes: ['read'], expiresInDays: 7 },
      });
      const client = new Client({ name: 'mindxyz-test', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://${s.address}/mcp`), {
          requestInit: {
            headers: { authorization: `Bearer ${(token.json() as CreateTokenResponse).token}` },
          },
        }),
      );
      const r = (await client.callTool({
        name: 'find_symbol',
        arguments: { name: 'hello' },
      })) as CallResult;
      expect(r.isError).toBe(true);
      expect(r.content[0]?.text).toMatch(/Code intelligence is off.*search_text/);
      await client.close();

      const lite = await put(s, profileValues('lite'));
      expect(lite.json()).toMatchObject({ profile: 'lite', applied: true });
      await hostEngine(s, 'graph');
      const again = await s.call({ method: 'GET', url: '/api/code/symbols?q=hello' });
      expect(again.statusCode).toBe(200);
      expect(again.json().results[0]).toMatchObject({ path: 'a.ts', name: 'hello' });
    });

    it('keeps a Custom choice in DATA_DIR (mode 600) and sends it again after a restart', async () => {
      const custom = { ...profileValues('balanced'), maxServers: 2, codeExecution: true };
      const res = await put(s, custom);
      expect(res.json()).toMatchObject({ profile: 'custom', applied: true });
      const file = path.join(dataDir, 'code-intel.json');
      expect(statSync(file).mode & 0o777).toBe(0o600);

      // A workspace that lost the choice (a host restarted with an old cache) gets it back from
      // the server when the server starts.
      (s.host ?? s.app).codeIntel.apply(profileValues('off'));
      await s.restartServer();
      await vi.waitFor(() => expect((s.host ?? s.app).codeIntel.get()).toEqual(custom), {
        timeout: 3000,
      });
      const after = await s.call({ method: 'GET', url: '/api/code/settings' });
      expect((after.json() as CodeIntelSettingsResponse).values).toEqual(custom);
    });

    it('refuses values outside the limits', async () => {
      const bad = await put(s, { ...profileValues('balanced'), memoryCapMb: 64 });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error).toMatch(/memoryCapMb/);
      const missing = await put(s, { engine: 'graph' });
      expect(missing.statusCode).toBe(400);
    });
  });
}

describe('code intelligence on the workspace side', () => {
  afterEach(() => vi.useRealTimers());

  it("the host's own copy survives its restart, but never with code execution on", () => {
    const file = path.join(tempDir('mx-cache-'), 'code-intel.json');
    const first = new CodeIntelRuntime(file);
    first.apply({ ...profileValues('performance'), codeExecution: true }, ['proj']);
    expect(first.get().codeExecution).toBe(true);
    expect(first.trusted()).toEqual(['proj']);
    const restarted = new CodeIntelRuntime(file);
    expect(restarted.get()).toEqual(profileValues('performance'));
    // Trusted projects, like code execution, only ever come from the server.
    expect(restarted.trusted()).toEqual([]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('a stored file from an older version is completed from the defaults', () => {
    const dir = tempDir('mx-data-');
    writeFileSync(path.join(dir, 'code-intel.json'), JSON.stringify({ engine: 'graph' }));
    const store = new CodeIntelStore(dir, () => {});
    expect(store.get()).toEqual({ ...DEFAULT_CODE_INTEL, engine: 'graph' });
    writeFileSync(path.join(dir, 'code-intel.json'), '{"engine": "warp"}');
    const warnings: string[] = [];
    expect(new CodeIntelStore(dir, (m) => warnings.push(m)).get()).toEqual(DEFAULT_CODE_INTEL);
    expect(warnings[0]).toMatch(/using defaults/);
  });

  it('keeps sending to a workspace host that is down, backing off, until it answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const sent: number[] = [];
    let up = false;
    const app = Fastify();
    registerCodeIntelRoutes(app, new CodeIntelStore(null, () => {}), async () => {
      sent.push(Date.now());
      return up;
    });
    await app.ready();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1500); // the next wait is 2 s
    expect(sent).toHaveLength(2);
    up = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(3);
    const res = await app.inject({ method: 'GET', url: '/api/code/settings' });
    expect((res.json() as CodeIntelSettingsResponse).applied).toBe(true);
    await app.close();
  });
});
