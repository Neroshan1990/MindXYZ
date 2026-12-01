import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CODE_INTEL,
  lspUri,
  type CodeIntelValues,
  type LspAttachment,
  type LspServerInfo,
} from '@mindxyz/shared';
import { MessageReader, frame } from '../src/lsp/jsonrpc';
import type { ServerSpec } from '../src/lsp/servers';
import { applyChanges, offsetAt } from '../src/lsp/text';
import { connectWs, startServer, tempDir, type TestServer, type WsClient } from './helpers';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-lsp.mjs');

const fakeSpec: ServerSpec = {
  id: 'typescript',
  language: 'typescript',
  label: 'Fake',
  runsProjectCode: true,
  command: () => ({ command: process.execPath, args: [FAKE] }),
  initializationOptions: (ctx) => ({ mode: ctx.mode, cap: ctx.memoryCapMb }),
  configuration: (section, ctx) => ({ section, mode: ctx.mode }),
  detail: (method, params) => (method === '$/fakeDetail' ? String(params) : undefined),
};

describe('LSP helpers', () => {
  it('frames and reads messages split anywhere, and refuses bad headers', () => {
    const got: unknown[] = [];
    const errors: Error[] = [];
    const reader = new MessageReader(
      (m) => got.push(m),
      (e) => errors.push(e),
    );
    const bytes = Buffer.concat([
      frame({ id: 1, method: 'a', params: { s: 'é😀' } }),
      frame({ method: 'b' }),
    ]);
    for (let i = 0; i < bytes.length; i += 7) reader.push(bytes.subarray(i, i + 7));
    expect(got).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'a', params: { s: 'é😀' } },
      { jsonrpc: '2.0', method: 'b' },
    ]);
    reader.push(Buffer.from('Nope: 1\r\n\r\n{}'));
    expect(errors).toHaveLength(1);
  });

  it('applies range edits in order, in UTF-16 positions', () => {
    const text = 'const a = 1;\nlet 😀 = 2;\n';
    expect(offsetAt(text, { line: 1, character: 4 })).toBe(17);
    expect(offsetAt(text, { line: 9, character: 0 })).toBe(text.length);
    const out = applyChanges(text, [
      { range: { start: { line: 1, character: 4 }, end: { line: 1, character: 6 } }, text: 'b' },
      { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } }, text: 'x' },
    ]);
    expect(out).toBe('const x = 1;\nlet b = 2;\n');
    expect(applyChanges(out, [{ text: 'all new' }])).toBe('all new');
  });
});

/** A browser's language server connection over /ws. */
class LspTab {
  private id = 0;
  constructor(
    readonly ws: WsClient,
    readonly key: string,
  ) {}

  static async attach(ws: WsClient, file: string) {
    ws.send({ type: 'lsp:attach', path: file });
    const msg = await ws.next((m) => m.type === 'lsp:attached' && m.path === file);
    return msg as unknown as { attachment: LspAttachment | null; reason: string | null };
  }

  send(message: object) {
    this.ws.send({
      type: 'lsp:msg',
      key: this.key,
      message: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
  }

  async request(method: string, params: unknown, timeoutMs = 8000) {
    const id = ++this.id;
    this.send({ id, method, params });
    const msg = await this.ws.next(
      (m) =>
        m.type === 'lsp:msg' && m.key === this.key && JSON.parse(m.message as string).id === id,
      timeoutMs,
    );
    return JSON.parse(msg.message as string) as {
      result?: unknown;
      error?: { code: number; message: string };
    };
  }

  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  async notification(method: string, pred: (p: Record<string, unknown>) => boolean = () => true) {
    const msg = await this.ws.next((m) => {
      if (m.type !== 'lsp:msg' || m.key !== this.key) return false;
      const j = JSON.parse(m.message as string);
      return j.method === method && pred(j.params);
    }, 8000);
    return JSON.parse(msg.message as string).params as Record<string, unknown>;
  }

  open(rel: string, text: string, version = 1) {
    this.notify('textDocument/didOpen', {
      textDocument: { uri: lspUri(rel), languageId: 'typescript', version, text },
    });
  }

  async hover(rel: string) {
    const r = await this.request('textDocument/hover', {
      textDocument: { uri: lspUri(rel) },
      position: { line: 0, character: 0 },
    });
    if (r.error) throw new Error(r.error.message);
    return JSON.parse((r.result as { contents: { value: string } }).contents.value) as {
      text: string;
      version: number;
      init: { mode: string; cap: number };
      rootUri: string;
      pid: number;
      open: string[];
      config?: unknown;
      applied?: unknown;
    };
  }
}

async function status(ws: WsClient, pred: (s: LspServerInfo) => boolean) {
  const msg = await ws.next(
    (m) => m.type === 'lsp:status' && (m.servers as LspServerInfo[]).some(pred),
    10_000,
  );
  return (msg.servers as LspServerInfo[]).find(pred)!;
}

for (const split of [false, true]) {
  describe(`language servers through /ws (${split ? 'split' : 'single-process'} mode)`, () => {
    let s: TestServer;
    let root: string;
    const settings = (v: Partial<CodeIntelValues>) =>
      s.call({
        method: 'PUT',
        url: '/api/code/settings',
        payload: { ...DEFAULT_CODE_INTEL, ...v },
      });

    beforeAll(async () => {
      root = tempDir('mx-lsp-');
      mkdirSync(path.join(root, 'proj', '.git'), { recursive: true });
      mkdirSync(path.join(root, 'proj', 'src'), { recursive: true });
      mkdirSync(path.join(root, 'other'), { recursive: true });
      writeFileSync(path.join(root, 'proj', 'src', 'a.ts'), 'disk a\n');
      writeFileSync(path.join(root, 'proj', 'src', 'b.ts'), 'disk b\n');
      writeFileSync(path.join(root, 'other', 'c.ts'), 'disk c\n');
      writeFileSync(path.join(root, 'loose.ts'), 'loose\n');
      writeFileSync(path.join(root, 'notes.md'), '# hi\n');
      writeFileSync(path.join(root, 'big.ts'), 'x'.repeat(600_000));
      s = await startServer({
        split,
        root,
        dataDir: tempDir('mx-data-'),
        workspace: { lspSpecs: { typescript: fakeSpec } },
      });
      // The settings reach the workspace before the first test.
      await vi.waitFor(async () =>
        expect((await s.call({ method: 'GET', url: '/api/code/settings' })).json().applied).toBe(
          true,
        ),
      );
    });
    afterAll(() => s.close());

    it('says which server serves a file, or why none does', async () => {
      const ws = await connectWs(s);
      const a = await LspTab.attach(ws, 'proj/src/a.ts');
      expect(a.attachment).toEqual({
        key: 'typescript:proj',
        server: 'typescript',
        language: 'typescript',
        languageId: 'typescript',
        project: 'proj',
        mode: 'safe',
        canTrust: false,
      });
      // No .git: the top-level folder is the project; at the root, the workspace.
      expect((await LspTab.attach(ws, 'other/c.ts')).attachment?.key).toBe('typescript:other');
      expect((await LspTab.attach(ws, 'loose.ts')).attachment?.key).toBe('typescript:');
      expect(await LspTab.attach(ws, 'notes.md')).toMatchObject({
        attachment: null,
        reason: 'unsupported',
      });
      expect(await LspTab.attach(ws, 'big.ts')).toMatchObject({ reason: 'too-large' });
      expect(await LspTab.attach(ws, '../etc/passwd.ts')).toMatchObject({ attachment: null });
      ws.close();
    });

    it('starts the server on first use; errors, hover and the file copy the server holds', async () => {
      const ws = await connectWs(s);
      const { attachment } = await LspTab.attach(ws, 'proj/src/a.ts');
      const tab = new LspTab(ws, attachment!.key);
      const init = await tab.request('initialize', { capabilities: {} });
      expect(init.result).toMatchObject({ capabilities: { hoverProvider: true } });
      tab.notify('initialized', {});

      tab.open('proj/src/a.ts', 'one ERROR here', 7);
      const diag = await tab.notification('textDocument/publishDiagnostics');
      // The tab's own version and URI, and the related location outside the workspace dropped.
      expect(diag).toMatchObject({ uri: lspUri('proj/src/a.ts'), version: 7 });
      expect(
        (diag.diagnostics as { relatedInformation: unknown[] }[])[0]!.relatedInformation,
      ).toEqual([]);

      const h = await tab.hover('proj/src/a.ts');
      expect(h.text).toBe('one ERROR here');
      expect(h.init).toMatchObject({ mode: 'safe', cap: DEFAULT_CODE_INTEL.memoryCapMb });
      expect(h.rootUri).toBe(`file://${path.join(root, 'proj')}`);
      expect(
        // The detail can arrive while the server is still starting: wait for both.
        await status(
          ws,
          (x) => x.key === 'typescript:proj' && x.detail !== null && x.state === 'ready',
        ),
      ).toMatchObject({
        state: 'ready',
        mode: 'safe',
        detail: 'fake safe',
      });

      // Edits as ranges (what the editor sends for longer files) reach the server's copy.
      tab.notify('textDocument/didChange', {
        textDocument: { uri: lspUri('proj/src/a.ts'), version: 8 },
        contentChanges: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            text: 'two',
          },
        ],
      });
      await tab.notification('textDocument/publishDiagnostics', (p) => p.version === 8);
      expect((await tab.hover('proj/src/a.ts')).text).toBe('two ERROR here');

      // Definitions: in the workspace, as the browser's URI; outside it, dropped.
      const def = await tab.request('textDocument/definition', {
        textDocument: { uri: lspUri('proj/src/a.ts') },
        position: { line: 0, character: 0 },
      });
      expect(def.result).toEqual([{ uri: lspUri('proj/target.ts'), range: expect.any(Object) }]);

      // References come with their line: from the copy the server holds, or from disk.
      const refs = await tab.request('textDocument/references', {
        textDocument: { uri: lspUri('proj/src/a.ts') },
        position: { line: 0, character: 0 },
        context: { includeDeclaration: true },
      });
      expect(refs.result).toEqual([
        { uri: lspUri('proj/src/a.ts'), range: expect.any(Object), lineText: 'two ERROR here' },
        { uri: lspUri('proj/src/b.ts'), range: expect.any(Object), lineText: 'disk b' },
      ]);
      ws.close();
    });

    it('shares one server between tabs; the server holds the copy of the last tab to ask', async () => {
      const ws1 = await connectWs(s);
      const ws2 = await connectWs(s);
      const key = (await LspTab.attach(ws1, 'proj/src/b.ts')).attachment!.key;
      await LspTab.attach(ws2, 'proj/src/b.ts');
      const t1 = new LspTab(ws1, key);
      const t2 = new LspTab(ws2, key);
      await t1.request('initialize', { capabilities: {} });
      await t2.request('initialize', { capabilities: {} });
      t1.open('proj/src/b.ts', 'mine', 1);
      t2.open('proj/src/b.ts', 'theirs ERROR', 1);

      const h1 = await t1.hover('proj/src/b.ts');
      expect(h1.text).toBe('mine');
      const h2 = await t2.hover('proj/src/b.ts');
      expect(h2.text).toBe('theirs ERROR');
      expect(h2.pid).toBe(h1.pid);
      // Errors go to the tab whose copy the server checked, with that tab's version.
      expect(
        await t2.notification(
          'textDocument/publishDiagnostics',
          (p) => (p.diagnostics as unknown[]).length === 1,
        ),
      ).toMatchObject({ version: 1 });

      // When one tab closes the file, the server keeps the other's copy open.
      t2.notify('textDocument/didClose', { textDocument: { uri: lspUri('proj/src/b.ts') } });
      const after = await t1.hover('proj/src/b.ts');
      expect(after.text).toBe('mine');
      expect(after.open.some((u) => u.endsWith('/proj/src/b.ts'))).toBe(true);
      // Closing the last tab closes it on the server.
      ws1.close();
      await vi.waitFor(async () => {
        const t3 = new LspTab(ws2, key);
        t3.open('proj/src/a.ts', 'probe', 1);
        const h = await t3.hover('proj/src/a.ts');
        expect(h.open.some((u) => u.endsWith('/proj/src/b.ts'))).toBe(false);
      });
      ws2.close();
    });

    it('allows only editor methods, and answers the server itself', async () => {
      const ws = await connectWs(s);
      const tab = new LspTab(ws, (await LspTab.attach(ws, 'proj/src/a.ts')).attachment!.key);
      await tab.request('initialize', { capabilities: {} });
      const cmd = await tab.request('workspace/executeCommand', { command: 'x' });
      expect(cmd.error).toMatchObject({ code: -32601 });
      tab.open('proj/src/a.ts', 'ASKCONFIG', 1);
      const h = await tab.hover('proj/src/a.ts');
      expect(h.config).toEqual([{ section: 'fmt', mode: 'safe' }]);
      expect(h.applied).toMatchObject({ applied: false });
      // Unknown servers answer with an error rather than silence.
      const ghost = new LspTab(ws, 'typescript:nowhere');
      expect((await ghost.request('textDocument/hover', {})).error).toBeTruthy();
      ws.close();
    });

    it('restarts a crashed server with the open files, and gives up after 3 crashes', async () => {
      const ws = await connectWs(s);
      const key = (await LspTab.attach(ws, 'other/c.ts')).attachment!.key;
      const tab = new LspTab(ws, key);
      await tab.request('initialize', { capabilities: {} });
      tab.open('other/c.ts', 'fine', 1);
      const first = await tab.hover('other/c.ts');

      // Crash once: the request fails, the server comes back holding the same text.
      tab.notify('textDocument/didChange', {
        textDocument: { uri: lspUri('other/c.ts'), version: 2 },
        contentChanges: [{ text: 'CRASH' }],
      });
      expect(
        (
          await tab.request('textDocument/hover', {
            textDocument: { uri: lspUri('other/c.ts') },
            position: { line: 0, character: 0 },
          })
        ).error,
      ).toBeTruthy();
      tab.notify('textDocument/didChange', {
        textDocument: { uri: lspUri('other/c.ts'), version: 3 },
        contentChanges: [{ text: 'fine again' }],
      });
      await vi.waitFor(
        async () => {
          const h = await tab.hover('other/c.ts');
          expect(h.pid).not.toBe(first.pid);
          expect(h.text).toBe('fine again');
        },
        { timeout: 10_000 },
      );

      // Two more crashes within five minutes: failed, with the reason.
      for (const v of [4, 5]) {
        tab.notify('textDocument/didChange', {
          textDocument: { uri: lspUri('other/c.ts'), version: v },
          contentChanges: [{ text: 'CRASH' }],
        });
        await vi.waitFor(
          async () => {
            const r = await tab.request('textDocument/hover', {
              textDocument: { uri: lspUri('other/c.ts') },
              position: { line: 0, character: 0 },
            });
            expect(r.error).toBeTruthy();
          },
          { timeout: 10_000 },
        );
      }
      const failed = await status(ws, (x) => x.key === key && x.state === 'failed');
      expect(failed.error).toMatch(/Gave up after 3 crashes/);
      ws.close();
    }, 30_000);

    it('trusting a project restarts its server in trusted mode (with code execution on)', async () => {
      const ws = await connectWs(s);
      const key = (await LspTab.attach(ws, 'proj/src/a.ts')).attachment!.key;
      const tab = new LspTab(ws, key);
      await tab.request('initialize', { capabilities: {} });
      tab.open('proj/src/a.ts', 'trust me', 1);
      expect((await tab.hover('proj/src/a.ts')).init.mode).toBe('safe');

      // Trust alone is not enough: code execution is off in Settings.
      const t = await s.call({
        method: 'PUT',
        url: '/api/code/trust',
        payload: { project: 'proj', trusted: true },
      });
      expect(t.statusCode).toBe(200);
      expect(t.json()).toEqual({ trusted: ['proj'] });
      expect((await tab.hover('proj/src/a.ts')).init.mode).toBe('safe');

      await settings({ codeExecution: true });
      await status(ws, (x) => x.key === key && x.mode === 'trusted' && x.state === 'ready');
      expect((await tab.hover('proj/src/a.ts')).init.mode).toBe('trusted');
      expect((await LspTab.attach(ws, 'proj/src/a.ts')).attachment).toMatchObject({
        mode: 'trusted',
        canTrust: true,
      });

      // Bad project paths are refused; untrusting goes back to safe.
      const bad = await s.call({
        method: 'PUT',
        url: '/api/code/trust',
        payload: { project: '../x', trusted: true },
      });
      expect(bad.statusCode).toBe(400);
      await s.call({
        method: 'PUT',
        url: '/api/code/trust',
        payload: { project: 'proj', trusted: false },
      });
      await status(ws, (x) => x.key === key && x.mode === 'safe' && x.state === 'ready');
      expect((await tab.hover('proj/src/a.ts')).init.mode).toBe('safe');
      await settings({ codeExecution: false });
      ws.close();
    }, 20_000);

    it('turning servers off closes them for every tab', async () => {
      const ws = await connectWs(s);
      const key = (await LspTab.attach(ws, 'loose.ts')).attachment!.key;
      const tab = new LspTab(ws, key);
      await tab.request('initialize', { capabilities: {} });
      tab.open('loose.ts', 'x', 1);
      await tab.hover('loose.ts');
      await settings({ engine: 'graph' });
      const closed = await ws.next((m) => m.type === 'lsp:closed' && m.key === key);
      expect(closed.reason).toMatch(/Settings/);
      expect(await LspTab.attach(ws, 'loose.ts')).toMatchObject({
        attachment: null,
        reason: 'off',
      });
      await settings({ languages: ['python'] });
      expect(await LspTab.attach(ws, 'loose.ts')).toMatchObject({ reason: 'language' });
      await settings({});
      expect((await LspTab.attach(ws, 'loose.ts')).attachment?.key).toBe(key);
      ws.close();
    });
  });
}

describe('language server lifecycle', () => {
  it('stops idle servers, keeps to the server limit, and restarts on the next request', async () => {
    const root = tempDir('mx-lsp-life-');
    for (const p of ['p1', 'p2']) {
      mkdirSync(path.join(root, p), { recursive: true });
      writeFileSync(path.join(root, p, 'x.ts'), 'x\n');
    }
    let clock = 1_000_000;
    const { LspManager } = await import('../src/lsp/manager');
    const { CodeIntelRuntime } = await import('../src/code/runtime');
    const { PathGuard } = await import('../src/fs/pathGuard');
    const runtime = new CodeIntelRuntime(null);
    runtime.apply({ ...DEFAULT_CODE_INTEL, maxServers: 1, idleStopMinutes: 1 });
    const lsp = new LspManager({
      guard: new PathGuard(root),
      runtime,
      specs: { typescript: fakeSpec },
      now: () => clock,
    });
    const inbox: { key: string; message: string }[] = [];
    const conn = lsp.connect((m) => {
      if (m.type === 'lsp:msg') inbox.push(m);
    });
    let id = 0;
    const ask = async (key: string, method: string, params: unknown) => {
      const n = ++id;
      lsp.fromClient(conn, key, JSON.stringify({ jsonrpc: '2.0', id: n, method, params }));
      await vi.waitFor(() => expect(inbox.some((m) => JSON.parse(m.message).id === n)).toBe(true), {
        timeout: 8000,
      });
      return JSON.parse(inbox.find((m) => JSON.parse(m.message).id === n)!.message);
    };
    const state = (key: string) => lsp.status().find((x) => x.key === key)?.state;

    const k1 = (await lsp.attach('p1/x.ts')).attachment!.key;
    const k2 = (await lsp.attach('p2/x.ts')).attachment!.key;
    await ask(k1, 'initialize', {});
    lsp.fromClient(
      conn,
      k1,
      JSON.stringify({
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: lspUri('p1/x.ts'),
            languageId: 'typescript',
            version: 1,
            text: 'one',
          },
        },
      }),
    );
    expect(state(k1)).toBe('ready');

    // A second project with a limit of one server: the first one stops.
    await ask(k2, 'initialize', {});
    expect(state(k2)).toBe('ready');
    expect(state(k1)).toBe('idle');

    // Asking the first again restarts it with its open file; the second makes room.
    const h = await ask(k1, 'textDocument/hover', {
      textDocument: { uri: lspUri('p1/x.ts') },
      position: { line: 0, character: 0 },
    });
    expect(JSON.parse(h.result.contents.value).text).toBe('one');
    expect(state(k2)).toBe('idle');

    // Idle for longer than the setting: stopped; memory is reported while running.
    await lsp.checkNow();
    expect(lsp.status().find((x) => x.key === k1)?.memoryMb).toBeGreaterThan(0);
    clock += 61_000;
    await lsp.checkNow();
    expect(state(k1)).toBe('idle');
    await lsp.dispose();
  }, 20_000);
});
