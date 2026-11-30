import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditResponse, CreateTokenResponse, TokenScope } from '@mindxyz/shared';
import { connectWs, startServer, tempDir, type TestServer } from './helpers';

const here = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.resolve(here, '../dist/mcp-stdio.cjs');

const READ_TOOLS = [
  'list_files',
  'read_file',
  'find_files',
  'search_text',
  'git_status',
  'git_diff',
  'outline',
  'find_symbol',
  'repo_map',
  'read_symbol',
  'find_references',
  'call_hierarchy',
  'impact',
];

type CallResult = { content: { type: string; text?: string }[]; isError?: boolean };
const textOf = (r: unknown) => (r as CallResult).content.map((c) => c.text ?? '').join('\n');

async function createToken(s: TestServer, scopes: TokenScope[], name = 'test client') {
  const res = await s.call({
    method: 'POST',
    url: '/api/tokens',
    payload: { name, scopes, expiresInDays: 30 },
  });
  expect(res.statusCode).toBe(200);
  return res.json() as CreateTokenResponse;
}

async function connect(s: TestServer, token: string) {
  const client = new Client({ name: 'mindxyz-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://${s.address}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

/** A tool the token may not use: either refused outright or answered with an error. */
async function expectRefused(client: Client, name: string, args: Record<string, unknown>) {
  let refused: boolean;
  try {
    const r = (await client.callTool({ name, arguments: args })) as CallResult;
    refused = r.isError === true;
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
}

const rawPost = (s: TestServer, headers: Record<string, string>) =>
  fetch(`http://${s.address}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

for (const split of [false, true]) {
  describe(`MCP endpoint (${split ? 'separate workspace host' : 'single process'})`, () => {
    let s: TestServer;
    let dataDir: string;
    beforeAll(async () => {
      dataDir = tempDir('mx-data-');
      s = await startServer({ split, dataDir });
      mkdirSync(path.join(s.root, 'src'));
      writeFileSync(path.join(s.root, 'src/app.ts'), 'const a = 1;\nconst b = 2;\nconst b2 = 2;\n');
    });
    afterAll(() => s.close());

    it('refuses requests without a valid token, with a cookie, or from another origin', async () => {
      const none = await rawPost(s, {});
      expect(none.status).toBe(401);
      expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
      expect((await rawPost(s, { authorization: 'Bearer mxt_nope' })).status).toBe(401);
      expect((await rawPost(s, { cookie: s.cookie })).status).toBe(401);

      const { token } = await createToken(s, ['read']);
      const foreign = await rawPost(s, {
        authorization: `Bearer ${token}`,
        origin: 'https://evil.example',
      });
      expect(foreign.status).toBe(403);
      expect((await fetch(`http://${s.address}/mcp`)).status).toBe(405);
      // Tokens open /mcp only, never the browser API.
      const api = await fetch(`http://${s.address}/api/fs/list`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(api.status).toBe(401);
    });

    it('a read-only token sees and uses read tools only', async () => {
      const { token } = await createToken(s, ['read'], 'reader');
      const client = await connect(s, token);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());

        const read = await client.callTool({
          name: 'read_file',
          arguments: { path: 'src/app.ts' },
        });
        expect(textOf(read)).toMatch(
          /^1\tconst a = 1;\n2\tconst b = 2;\n3\tconst b2 = 2;\n\n\[etag h/,
        );

        const list = await client.callTool({ name: 'list_files', arguments: {} });
        expect(textOf(list)).toContain('src/');

        await expectRefused(client, 'write_file', { path: 'x.txt', content: 'no' });
        await expectRefused(client, 'run_command', { command: 'touch pwned' });
        expect(existsSync(path.join(s.root, 'x.txt'))).toBe(false);
        expect(existsSync(path.join(s.root, 'pwned'))).toBe(false);
      } finally {
        await client.close();
      }
    });

    it('an edit token changes files safely, and every tab hears about it', async () => {
      const { token } = await createToken(s, ['read', 'edit'], 'editor');
      const client = await connect(s, token);
      const ws = await connectWs(s);
      try {
        const created = await client.callTool({
          name: 'write_file',
          arguments: { path: 'src/new.txt', content: 'hello\n' },
        });
        expect(textOf(created)).toMatch(/^Created src\/new.txt/);
        expect(
          await ws.next((m) => m.type === 'fs:changed' && m.path === 'src/new.txt'),
        ).toMatchObject({
          kind: 'add',
        });

        // Replacing without having read the file is refused.
        const blind = (await client.callTool({
          name: 'write_file',
          arguments: { path: 'src/new.txt', content: 'overwritten' },
        })) as CallResult;
        expect(blind.isError).toBe(true);
        expect(textOf(blind)).toContain('already exists');

        const ambiguous = (await client.callTool({
          name: 'edit_file',
          arguments: { path: 'src/app.ts', old_string: '= 2;', new_string: '= 3;' },
        })) as CallResult;
        expect(ambiguous.isError).toBe(true);
        expect(textOf(ambiguous)).toContain('appears 2 times');

        const edited = await client.callTool({
          name: 'edit_file',
          arguments: {
            path: 'src/app.ts',
            old_string: 'const b = 2;',
            new_string: 'const b = 20;',
          },
        });
        expect(textOf(edited)).toMatch(/^Edited src\/app.ts: 1 replacement/);
        expect(readFileSync(path.join(s.root, 'src/app.ts'), 'utf8')).toBe(
          'const a = 1;\nconst b = 20;\nconst b2 = 2;\n',
        );

        // A stale etag (the file changed after it was read) is a conflict, not an overwrite.
        const stale = (await client.callTool({
          name: 'write_file',
          arguments: { path: 'src/app.ts', content: 'gone', etag: 'h-stale' },
        })) as CallResult;
        expect(stale.isError).toBe(true);
        expect(textOf(stale)).toContain('changed since you read it');
        expect(readFileSync(path.join(s.root, 'src/app.ts'), 'utf8')).toContain('const b = 20;');

        await expectRefused(client, 'run_command', { command: 'true' });
      } finally {
        ws.close();
        await client.close();
      }
    });

    it('an execute token runs commands; a ui token opens files in the IDE', async () => {
      const { token } = await createToken(s, ['execute', 'ui'], 'runner');
      const client = await connect(s, token);
      const ws = await connectWs(s);
      try {
        const run = await client.callTool({
          name: 'run_command',
          arguments: { command: 'echo "in $(basename "$PWD")"; exit 3', cwd: 'src' },
        });
        expect(textOf(run)).toBe('in src\n[exit code 3]');

        const open = await client.callTool({
          name: 'open_in_editor',
          arguments: { path: 'src/app.ts', line: 2 },
        });
        expect(textOf(open)).toMatch(/^Opened src\/app.ts at line 2 in 1 IDE tab/);
        expect(await ws.next((m) => m.type === 'ui:open')).toEqual({
          type: 'ui:open',
          path: 'src/app.ts',
          line: 2,
        });
      } finally {
        ws.close();
        await client.close();
      }
    });

    it('shows uncommitted changes as a diff with workspace paths', async () => {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: path.join(s.root, 'src'), stdio: 'ignore' });
      git('init', '-q', '-b', 'main');
      git('add', 'app.ts');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
      writeFileSync(
        path.join(s.root, 'src/app.ts'),
        'const a = 1;\nconst b = 21;\nconst b2 = 2;\n',
      );
      const { token } = await createToken(s, ['read']);
      const client = await connect(s, token);
      try {
        const diff = textOf(await client.callTool({ name: 'git_diff', arguments: {} }));
        expect(diff).toContain('--- a/src/app.ts');
        expect(diff).toContain('-const b = 20;');
        expect(diff).toContain('+const b = 21;');
        const status = textOf(await client.callTool({ name: 'git_status', arguments: {} }));
        expect(status).toContain('M src/app.ts');
      } finally {
        await client.close();
      }
    });

    it('records each tool call with the token, never file contents', async () => {
      const res = await s.call({ method: 'GET', url: '/api/audit?limit=100' });
      const entries = (res.json() as AuditResponse).entries;
      const write = entries.find((e) => e.path === 'tool/write_file' && e.status === 200);
      expect(write).toMatchObject({
        method: 'TOOL',
        actor: { kind: 'token', name: 'editor' },
        detail: { path: 'src/new.txt', bytes: 6, create: true },
      });
      const refused = entries.find((e) => e.path === 'tool/edit_file' && e.status === 400);
      expect(refused?.detail).toEqual({ path: 'src/app.ts' });
      const run = entries.find((e) => e.path === 'tool/run_command');
      expect(run?.detail).toMatchObject({ cwd: 'src' });
      // Tool calls are logged once: the workspace requests they make are not logged again.
      expect(entries.filter((e) => e.path === '/api/fs/write')).toEqual([]);
      expect(JSON.stringify(entries)).not.toContain('hello');
    });

    it('revoking a token takes effect on the next request', async () => {
      const { token, info } = await createToken(s, ['read'], 'short-lived');
      const client = await connect(s, token);
      try {
        await client.listTools();
        const del = await s.call({ method: 'DELETE', url: `/api/tokens/${info.id}` });
        expect(del.statusCode).toBe(200);
        await expect(client.listTools()).rejects.toThrow();
      } finally {
        await client.close().catch(() => {});
      }
      const tokens = (await s.call({ method: 'GET', url: '/api/tokens' })).json() as {
        tokens: { name: string; lastUsedAt: string | null }[];
      };
      expect(tokens.tokens.some((t) => t.name === 'short-lived')).toBe(false);
      expect(tokens.tokens.find((t) => t.name === 'reader')?.lastUsedAt).not.toBeNull();
      const file = path.join(dataDir, 'tokens.json');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      // The secret is everything after "mxt_<id>_"; base64url may itself contain "_".
      expect(readFileSync(file, 'utf8')).not.toContain(token.slice('mxt_12345678_'.length));
    });

    it('managing tokens needs a browser session and the CSRF header', async () => {
      const anon = await s.app.inject({ method: 'GET', url: '/api/tokens' });
      expect(anon.statusCode).toBe(401);
      const noCsrf = await s.app.inject({
        method: 'POST',
        url: '/api/tokens',
        headers: { cookie: s.cookie },
        payload: { name: 'x', scopes: ['read'], expiresInDays: 1 },
      });
      expect(noCsrf.statusCode).toBe(403);
      const bad = await s.call({
        method: 'POST',
        url: '/api/tokens',
        payload: { name: 'x', scopes: ['root'], expiresInDays: 1 },
      });
      expect(bad.statusCode).toBe(400);
    });
  });
}

describe.skipIf(!existsSync(BRIDGE))('stdio bridge (dist/mcp-stdio.cjs)', () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer({ split: true });
    writeFileSync(path.join(s.root, 'bridged.txt'), 'via stdio\n');
  });
  afterAll(() => s.close());

  it('lets a stdio client list and call tools', async () => {
    const { token } = await createToken(s, ['read'], 'desktop');
    const client = new Client({ name: 'bridge-test', version: '1.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [BRIDGE],
        env: {
          PATH: process.env.PATH ?? '',
          MINDXYZ_URL: `http://${s.address}`,
          MINDXYZ_TOKEN: token,
        },
        stderr: 'pipe',
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('read_file');
      const r = await client.callTool({ name: 'read_file', arguments: { path: 'bridged.txt' } });
      expect(textOf(r)).toMatch(/^1\tvia stdio/);
    } finally {
      await client.close();
    }
  });
});
