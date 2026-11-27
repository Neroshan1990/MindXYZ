/**
 * MindXYZ MCP bridge: lets MCP clients that only start local programs (Claude Desktop, for
 * example) use a MindXYZ server. It passes messages between the client's stdin/stdout and the
 * server's /mcp endpoint.
 *
 *   MINDXYZ_URL=https://ide.example.com MINDXYZ_TOKEN=mxt_... node mindxyz-mcp.cjs
 *
 * Create the token in MindXYZ under Settings → AI clients. Diagnostics go to stderr.
 */
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';

type Message = Parameters<StdioServerTransport['send']>[0];

const fail = (msg: string): never => {
  process.stderr.write(`mindxyz-mcp: ${msg}\n`);
  process.exit(2);
};

function endpointFrom(raw: string | undefined): URL {
  if (!raw) return fail('set MINDXYZ_URL to your MindXYZ address, e.g. https://ide.example.com');
  let url: URL;
  try {
    url = new URL(raw!);
  } catch {
    return fail(`MINDXYZ_URL is not a URL: ${raw}`);
  }
  if (!url.pathname.endsWith('/mcp')) url = new URL('/mcp', url);
  return url;
}

async function main() {
  const endpoint = endpointFrom(process.env.MINDXYZ_URL);
  const token = process.env.MINDXYZ_TOKEN?.trim() || fail('set MINDXYZ_TOKEN to an access token');

  const remote = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const local = new StdioServerTransport();

  // A request the server could not answer (wrong token, server down) still gets a reply, so the
  // client shows an error instead of waiting forever.
  const replyWithError = (msg: Message, err: unknown) => {
    const m = msg as { id?: string | number; method?: string };
    if (m.id === undefined || !m.method) return;
    void local.send({
      jsonrpc: '2.0',
      id: m.id,
      error: { code: -32000, message: `MindXYZ: ${(err as Error).message ?? String(err)}` },
    } as Message);
  };

  local.onmessage = (msg) => {
    remote.send(msg).catch((err: unknown) => {
      process.stderr.write(`mindxyz-mcp: ${(err as Error).message ?? String(err)}\n`);
      replyWithError(msg, err);
    });
  };
  remote.onmessage = (msg) => {
    // Later requests must carry the negotiated protocol version.
    const result = (msg as { result?: { protocolVersion?: unknown } }).result;
    if (typeof result?.protocolVersion === 'string') {
      remote.setProtocolVersion?.(result.protocolVersion);
    }
    void local.send(msg);
  };
  remote.onerror = (err) => process.stderr.write(`mindxyz-mcp: ${err.message}\n`);
  local.onclose = () => void remote.close().finally(() => process.exit(0));

  await remote.start();
  await local.start();
}

main().catch((err: unknown) => fail((err as Error).message ?? String(err)));
