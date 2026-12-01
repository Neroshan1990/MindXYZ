import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CODE_INTEL, lspFileType, lspUri, type LspServerInfo } from '@mindxyz/shared';
import { connectWs, startServer, tempDir, type TestServer, type WsClient } from './helpers';

/**
 * Each language server MindXYZ ships, for real: it starts from MindXYZ's own install, takes a
 * file and answers about it. One process per test file type, so these run one after another.
 */
const FILES: {
  path: string;
  text: string;
  expect: 'diagnostic' | 'symbol' | 'hover';
  at?: { line: number; character: number };
  match: RegExp;
}[] = [
  {
    path: 'py/app.py',
    text: 'count: int = "three"\n',
    expect: 'diagnostic',
    match: /not assignable/i,
  },
  { path: 'web/data.json', text: '{ "a": 1, }\n', expect: 'diagnostic', match: /trailing comma/i },
  {
    path: 'web/site.css',
    text: 'a { colr: red; }\n',
    expect: 'diagnostic',
    match: /unknown property/i,
  },
  {
    path: 'web/index.html',
    text: '<!doctype html>\n<html><body><div>hi</div></body></html>\n',
    expect: 'hover',
    at: { line: 1, character: 14 },
    match: /div/i,
  },
  { path: 'web/ci.yaml', text: 'jobs: [one, two\n', expect: 'diagnostic', match: /./ },
  {
    path: 'web/Dockerfile',
    text: 'FRM ubuntu\n',
    expect: 'diagnostic',
    match: /unknown instruction/i,
  },
  {
    path: 'sh/build.sh',
    text: '#!/bin/bash\nbuild_all() {\n  echo hi\n}\n',
    expect: 'symbol',
    match: /build_all/,
  },
];

describe('the language servers MindXYZ ships', () => {
  let s: TestServer;
  let ws: WsClient;
  let id = 0;

  beforeAll(async () => {
    const root = tempDir('mx-servers-');
    for (const f of FILES) {
      mkdirSync(path.join(root, path.dirname(f.path)), { recursive: true });
      writeFileSync(path.join(root, f.path), f.text);
    }
    s = await startServer({ root, dataDir: tempDir('mx-data-') });
    await s.call({
      method: 'PUT',
      url: '/api/code/settings',
      payload: {
        ...DEFAULT_CODE_INTEL,
        languages: ['typescript', 'python', 'web', 'bash'],
        maxServers: 8,
      },
    });
    ws = await connectWs(s);
  });
  afterAll(async () => {
    ws?.close();
    await s.close();
  });

  for (const f of FILES) {
    const server = lspFileType(f.path)!.server;
    it(`${server}: ${f.path}`, async () => {
      ws.send({ type: 'lsp:attach', path: f.path });
      const att = await ws.next((m) => m.type === 'lsp:attached' && m.path === f.path);
      expect(att.attachment).toMatchObject({ server, mode: 'safe' });
      const key = (att.attachment as { key: string; languageId: string }).key;
      const languageId = (att.attachment as { languageId: string }).languageId;
      const send = (message: object) =>
        ws.send({ type: 'lsp:msg', key, message: JSON.stringify({ jsonrpc: '2.0', ...message }) });
      const request = async (method: string, params: unknown) => {
        const n = ++id;
        send({ id: n, method, params });
        const m = await ws.next(
          (x) => x.type === 'lsp:msg' && JSON.parse(x.message as string).id === n,
          60_000,
        );
        return JSON.parse(m.message as string) as { result?: unknown; error?: { message: string } };
      };
      const init = await request('initialize', { capabilities: {} });
      expect(init.error).toBeUndefined();
      send({ method: 'initialized', params: {} });
      const uri = lspUri(f.path);
      send({
        method: 'textDocument/didOpen',
        params: { textDocument: { uri, languageId, version: 1, text: f.text } },
      });

      if (f.expect === 'diagnostic') {
        const m = await ws.next((x) => {
          if (x.type !== 'lsp:msg' || x.key !== key) return false;
          const j = JSON.parse(x.message as string);
          return (
            j.method === 'textDocument/publishDiagnostics' &&
            j.params.uri === uri &&
            j.params.diagnostics.length > 0
          );
        }, 60_000);
        const messages = JSON.parse(m.message as string).params.diagnostics.map(
          (d: { message: string }) => d.message,
        );
        expect(messages.join('\n')).toMatch(f.match);
      } else if (f.expect === 'hover') {
        await vi.waitFor(
          async () => {
            const r = await request('textDocument/hover', {
              textDocument: { uri },
              position: f.at,
            });
            expect(JSON.stringify(r.result ?? null)).toMatch(f.match);
          },
          { timeout: 30_000 },
        );
      } else {
        await vi.waitFor(
          async () => {
            const r = await request('textDocument/documentSymbol', { textDocument: { uri } });
            expect(JSON.stringify(r.result ?? null)).toMatch(f.match);
          },
          { timeout: 30_000 },
        );
      }
      const st = await ws.next(
        (m) =>
          m.type === 'lsp:status' &&
          (m.servers as LspServerInfo[]).some((x) => x.key === key && x.state === 'ready'),
        30_000,
      );
      const info = (st.servers as LspServerInfo[]).find((x) => x.key === key)!;
      expect(info.server).toBe(server);
    }, 90_000);
  }

  it('Python says which interpreter it uses: the system one in safe mode', async () => {
    const st = await ws.next(
      (m) =>
        m.type === 'lsp:status' &&
        (m.servers as LspServerInfo[]).some((x) => x.server === 'python' && x.detail !== null),
      10_000,
    );
    expect((st.servers as LspServerInfo[]).find((x) => x.server === 'python')!.detail).toBe(
      "Pyright, the system's Python",
    );
  });

  it('only TypeScript and Python can be trusted: the others never run project code', async () => {
    await s.call({
      method: 'PUT',
      url: '/api/code/settings',
      payload: {
        ...DEFAULT_CODE_INTEL,
        languages: ['typescript', 'python', 'web', 'bash'],
        maxServers: 8,
        codeExecution: true,
      },
    });
    for (const [file, canTrust] of [
      ['py/app.py', true],
      ['web/ci.yaml', false],
      ['sh/build.sh', false],
    ] as const) {
      ws.send({ type: 'lsp:attach', path: file });
      const att = await ws.next((m) => m.type === 'lsp:attached' && m.path === file);
      expect((att.attachment as { canTrust: boolean }).canTrust).toBe(canTrust);
    }
  });
});
