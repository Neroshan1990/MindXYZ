// A scripted language server for the manager tests. It speaks LSP over stdio and answers hover
// with what it holds, so tests can see which copy of a file the server has and how it started.
//   hover            -> JSON: { text, version, init, pid, open }
//   text "CRASH"     -> exits during hover
//   text "ASKCONFIG" -> asks its client workspace/configuration and workspace/applyEdit first
//   "ERROR" in text  -> one diagnostic per occurrence, with the document's version
//   definition       -> one location in the project and one outside the workspace
import { Buffer } from 'node:buffer';
import process from 'node:process';

let init = null;
const docs = new Map();
let buffer = Buffer.alloc(0);
let nextId = 1;
const waiting = new Map();

function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function ask(method, params) {
  const id = `fake${nextId++}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function publish(uri) {
  const doc = docs.get(uri);
  const diagnostics = [];
  let at = doc.text.indexOf('ERROR');
  while (at >= 0) {
    diagnostics.push({
      range: { start: { line: 0, character: at }, end: { line: 0, character: at + 5 } },
      severity: 1,
      message: 'fake error',
      relatedInformation: [
        { location: { uri: 'file:///outside/lib.d.ts', range: doc.range ?? zero }, message: 'x' },
      ],
    });
    at = doc.text.indexOf('ERROR', at + 1);
  }
  send({
    method: 'textDocument/publishDiagnostics',
    params: { uri, version: doc.version, diagnostics },
  });
}

const zero = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };

function applyChange(text, change) {
  if (!change.range) return change.text;
  const off = (p) => {
    let o = 0;
    for (let l = 0; l < p.line; l++) o = text.indexOf('\n', o) + 1;
    return o + p.character;
  };
  return text.slice(0, off(change.range.start)) + change.text + text.slice(off(change.range.end));
}

async function handle(msg) {
  if (msg.id !== undefined && msg.method === undefined) {
    waiting.get(msg.id)?.(msg.result ?? msg.error);
    waiting.delete(msg.id);
    return;
  }
  const p = msg.params ?? {};
  switch (msg.method) {
    case 'initialize':
      init = p;
      send({
        id: msg.id,
        result: {
          capabilities: { textDocumentSync: 2, hoverProvider: true, definitionProvider: true },
        },
      });
      send({ method: '$/fakeDetail', params: `fake ${p.initializationOptions?.mode}` });
      return;
    case 'textDocument/didOpen':
      docs.set(p.textDocument.uri, { text: p.textDocument.text, version: p.textDocument.version });
      publish(p.textDocument.uri);
      return;
    case 'textDocument/didChange': {
      const doc = docs.get(p.textDocument.uri);
      for (const c of p.contentChanges) doc.text = applyChange(doc.text, c);
      doc.version = p.textDocument.version;
      publish(p.textDocument.uri);
      return;
    }
    case 'textDocument/didClose':
      docs.delete(p.textDocument.uri);
      return;
    case 'textDocument/hover': {
      const doc = docs.get(p.textDocument.uri);
      if (doc?.text.includes('CRASH')) process.exit(3);
      const extra = {};
      if (doc?.text.includes('ASKCONFIG')) {
        extra.config = await ask('workspace/configuration', { items: [{ section: 'fmt' }] });
        extra.applied = await ask('workspace/applyEdit', { edit: { changes: {} } });
      }
      const value = JSON.stringify({
        text: doc?.text ?? null,
        version: doc?.version ?? null,
        init: init?.initializationOptions,
        rootUri: init?.rootUri,
        pid: process.pid,
        open: [...docs.keys()],
        ...extra,
      });
      send({ id: msg.id, result: { contents: { kind: 'plaintext', value } } });
      return;
    }
    case 'textDocument/definition':
      send({
        id: msg.id,
        result: [
          { uri: `${init.rootUri}/target.ts`, range: zero },
          { uri: 'file:///outside/lib.d.ts', range: zero },
        ],
      });
      return;
    case 'textDocument/references':
      send({
        id: msg.id,
        result: [
          { uri: p.textDocument.uri, range: zero },
          { uri: `${init.rootUri}/src/b.ts`, range: zero },
          { uri: 'file:///outside/lib.d.ts', range: zero },
        ],
      });
      return;
    case 'shutdown':
      send({ id: msg.id, result: null });
      return;
    case 'exit':
      process.exit(0);
      return;
    default:
      if (msg.id !== undefined) {
        send({ id: msg.id, error: { code: -32601, message: `fake: no ${msg.method}` } });
      }
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const body = buffer.subarray(end + 4, end + 4 + length).toString('utf8');
    buffer = buffer.subarray(end + 4 + length);
    void handle(JSON.parse(body));
  }
});
