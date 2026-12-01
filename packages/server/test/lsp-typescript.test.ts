import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CODE_INTEL, lspUri, type LspServerInfo } from '@mindxyz/shared';
import { connectWs, startServer, tempDir, type TestServer, type WsClient } from './helpers';

// The real typescript-language-server, with the TypeScript MindXYZ ships.
const tsPackage = path.dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const tsVersion = JSON.parse(readFileSync(path.join(tsPackage, 'package.json'), 'utf8')).version;

const A = "import { greet } from './b';\nconst n: number = greet('x');\n";

for (const split of [false, true]) {
  describe(`typescript-language-server (${split ? 'split' : 'single-process'} mode)`, () => {
    let s: TestServer;
    let ws: WsClient;
    let id = 0;

    const send = (message: object) =>
      ws.send({
        type: 'lsp:msg',
        key: 'typescript:proj',
        message: JSON.stringify({ jsonrpc: '2.0', ...message }),
      });
    const request = async (method: string, params: unknown) => {
      const n = ++id;
      send({ id: n, method, params });
      const m = await ws.next(
        (x) => x.type === 'lsp:msg' && JSON.parse(x.message as string).id === n,
        30_000,
      );
      return JSON.parse(m.message as string) as { result?: unknown; error?: unknown };
    };
    const status = async (pred: (x: LspServerInfo) => boolean) => {
      const m = await ws.next(
        (x) => x.type === 'lsp:status' && (x.servers as LspServerInfo[]).some(pred),
        30_000,
      );
      return (m.servers as LspServerInfo[]).find(pred)!;
    };

    beforeAll(async () => {
      const root = tempDir('mx-tsls-');
      mkdirSync(path.join(root, 'proj', '.git'), { recursive: true });
      mkdirSync(path.join(root, 'proj', 'src'), { recursive: true });
      writeFileSync(
        path.join(root, 'proj', 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            module: 'esnext',
            moduleResolution: 'bundler',
            target: 'es2022',
          },
          include: ['src'],
        }),
      );
      writeFileSync(
        path.join(root, 'proj', 'src', 'b.ts'),
        "export function greet(name: string): string {\n  return 'hi ' + name;\n}\n",
      );
      writeFileSync(path.join(root, 'proj', 'src', 'a.ts'), A);
      s = await startServer({ split, root, dataDir: tempDir('mx-data-') });
      await vi.waitFor(async () =>
        expect((await s.call({ method: 'GET', url: '/api/code/settings' })).json().applied).toBe(
          true,
        ),
      );
      ws = await connectWs(s);
    });
    afterAll(async () => {
      ws?.close();
      await s.close();
    });

    it('errors, hover and go to definition, with MindXYZ’s own TypeScript in safe mode', async () => {
      ws.send({ type: 'lsp:attach', path: 'proj/src/a.ts' });
      const att = await ws.next((m) => m.type === 'lsp:attached');
      expect(att.attachment).toMatchObject({ key: 'typescript:proj', mode: 'safe' });
      expect((await request('initialize', { capabilities: {} })).result).toMatchObject({
        capabilities: { hoverProvider: true, definitionProvider: true },
      });
      send({ method: 'initialized', params: {} });
      send({
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: lspUri('proj/src/a.ts'),
            languageId: 'typescript',
            version: 1,
            text: A,
          },
        },
      });

      const diag = await ws.next((m) => {
        if (m.type !== 'lsp:msg') return false;
        const j = JSON.parse(m.message as string);
        return j.method === 'textDocument/publishDiagnostics' && j.params.diagnostics.length > 0;
      }, 30_000);
      const params = JSON.parse(diag.message as string).params;
      expect(params.uri).toBe(lspUri('proj/src/a.ts'));
      expect(params.diagnostics[0].message).toMatch(/not assignable to type 'number'/);

      const hover = await request('textDocument/hover', {
        textDocument: { uri: lspUri('proj/src/a.ts') },
        position: { line: 1, character: 20 },
      });
      expect(JSON.stringify(hover.result)).toContain('greet(name: string): string');

      const def = await request('textDocument/definition', {
        textDocument: { uri: lspUri('proj/src/a.ts') },
        position: { line: 1, character: 20 },
      });
      const locations = def.result as { uri?: string; targetUri?: string }[];
      expect(locations.map((l) => l.uri ?? l.targetUri)).toEqual([lspUri('proj/src/b.ts')]);

      expect(await status((x) => x.detail !== null && x.state === 'ready')).toMatchObject({
        state: 'ready',
        mode: 'safe',
        detail: `TypeScript ${tsVersion} (MindXYZ's)`,
      });
    }, 60_000);

    it("uses the project's own TypeScript once the project is trusted", async () => {
      // The project brings its own TypeScript (here: a link to the same package).
      mkdirSync(path.join(s.root, 'proj', 'node_modules'), { recursive: true });
      symlinkSync(tsPackage, path.join(s.root, 'proj', 'node_modules', 'typescript'));
      await s.call({
        method: 'PUT',
        url: '/api/code/trust',
        payload: { project: 'proj', trusted: true },
      });
      await s.call({
        method: 'PUT',
        url: '/api/code/settings',
        payload: { ...DEFAULT_CODE_INTEL, codeExecution: true },
      });
      expect(
        await status((x) => x.mode === 'trusted' && x.detail !== null && x.state === 'ready'),
      ).toMatchObject({
        state: 'ready',
        detail: `TypeScript ${tsVersion} (the project's)`,
      });
    }, 60_000);
  });
}
