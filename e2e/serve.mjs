// Starts MindXYZ for the browser tests the way deployments run it: the workspace host and the
// server as two processes talking over a unix socket. Needs a build (pnpm build).
// Playwright runs this (playwright.config.ts) and stops it after the tests.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFLICT_FILE, E2E_DIR, PASSWORD, PORT, WORKSPACE } from './paths.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(repo, 'packages/server/dist');
for (const f of ['index.js', 'host.js', 'hash-password.js']) {
  if (!fs.existsSync(path.join(dist, f))) {
    console.error(`Missing ${path.join(dist, f)}: run "pnpm build" first.`);
    process.exit(1);
  }
}

// A fresh workspace every run.
fs.rmSync(E2E_DIR, { recursive: true, force: true });
const runDir = path.join(E2E_DIR, 'run');
const dataDir = path.join(E2E_DIR, 'data');
for (const d of [WORKSPACE, runDir, dataDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(WORKSPACE, rel)), { recursive: true });
  fs.writeFileSync(path.join(WORKSPACE, rel), text);
};
write('hello.txt', 'hello\n');
write('conflict.txt', CONFLICT_FILE);
write('agent.txt', 'one\ntwo\n');
write('lib/shapes.ts', 'export class Box {\n  area(): number {\n    return 1;\n  }\n}\n');
// A small TypeScript project for the language server test (project "ts": its top-level folder).
write('ts/tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, target: 'es2022' } }));
write('ts/util.ts', 'export function twice(n: number): number {\n  return n * 2;\n}\n');
write('ts/main.ts', "import { twice } from './util';\n\nexport const four = twice(2);\n");
// For the code actions test (rename across files, references, a quick fix, format).
// With a tsconfig.json, so TypeScript knows every file of the project, open or not.
write(
  'code/tsconfig.json',
  JSON.stringify({ compilerOptions: { strict: true, target: 'es2022' } }),
);
write(
  'code/shapes.ts',
  'export function area(w: number, h: number): number {\n  return w * h;\n}\n',
);
write('code/use.ts', "import { area } from './shapes';\n\nexport const room = area(3, 4);\n");
write('code/extra.ts', 'export const size = room * 2;\n');
write('py/app.py', 'count: int = "three"\n');
// Function flow: a small app to record (flow tests trust the "flow" folder).
write(
  'flow/app.mjs',
  [
    'function leaf(n) {',
    '  return n + 1;',
    '}',
    'function mid(n) {',
    '  return leaf(n) + leaf(n);',
    '}',
    'function main() {',
    '  let t = 0;',
    '  for (let i = 0; i < 5; i++) t += mid(i);',
    "  console.log('total', t);",
    '}',
    'main();',
    '',
  ].join('\n'),
);
write(
  'flow/package.json',
  JSON.stringify({ name: 'flow-demo', private: true, scripts: { start: 'node app.mjs' } }),
);

// The agent's model, scripted: no API key, no network, no cost. A scenario is picked by text in
// the user's message; its turns are the model's answers, one per request.
const fakeScript = path.join(E2E_DIR, 'agent-fake.json');
fs.writeFileSync(
  fakeScript,
  JSON.stringify({
    scenarios: [
      {
        when: 'What is in agent.txt',
        turns: [
          {
            note: 'Reading agent.txt first.',
            tools: [{ name: 'read_file', input: { path: 'agent.txt' } }],
          },
          { text: 'agent.txt has two lines: one and two.' },
        ],
      },
      {
        when: 'Change agent.txt',
        turns: [
          {
            tools: [
              {
                name: 'edit_file',
                input: { path: 'agent.txt', old_string: 'two', new_string: 'TWO' },
              },
            ],
          },
          { text: 'Changed line two of agent.txt.' },
        ],
      },
      {
        when: 'Keep going after a summary',
        turns: [
          {
            compact: 'The user asked about agent.txt; it has two lines.',
            text: 'Going on from the summary.',
          },
        ],
      },
      {
        when: 'Add a third line',
        turns: [
          {
            tools: [
              {
                name: 'edit_file',
                input: { path: 'agent.txt', old_string: 'TWO\n', new_string: 'TWO\nthree\n' },
              },
            ],
          },
          { text: 'Added line three.' },
        ],
      },
      {
        when: 'Run the date',
        turns: [
          { tools: [{ name: 'run_command', input: { command: 'date' } }] },
          { text: 'Understood, I did not run it.' },
        ],
      },
      {
        when: 'Where is Box.area',
        turns: [
          {
            tools: [
              { name: 'find_symbol', input: { name: 'Box.area' } },
              { name: 'read_symbol', input: { path: 'lib/shapes.ts', name: 'Box.area' } },
            ],
          },
          { text: 'Box.area is in lib/shapes.ts and returns 1.' },
        ],
      },
      { when: 'Take your time', turns: [{ text: 'Thinking hard', delayMs: 20000 }] },
      { when: 'Hello from the phone', turns: [{ text: 'Hi! The phone layout works.' }] },
      {
        when: 'Write a wide file',
        turns: [
          {
            tools: [
              {
                name: 'write_file',
                input: {
                  path: 'wide.txt',
                  content: `short line\n${'a-very-long-line-'.repeat(20)}\nend\n`,
                },
              },
            ],
          },
          { text: 'Not written.' },
        ],
      },
      {
        when: 'Write a long file',
        turns: [
          {
            tools: [
              {
                name: 'write_file',
                input: {
                  path: 'long.txt',
                  content: Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n') + '\n',
                },
              },
            ],
          },
          { text: 'Not written.' },
        ],
      },
      {
        when: 'Show me formatting',
        turns: [
          {
            text: [
              '## Summary',
              '',
              'Here is **what changed** in `agent.txt:2`, with *care*.',
              '',
              '- first point',
              '- second point',
              '',
              '1. step one',
              '2. step two',
              '',
              '- [x] done task',
              '- [ ] open task',
              '',
              '| File | Lines | Status of the change in a fairly long column |',
              '| --- | ---: | --- |',
              '| agent.txt | 2 | changed and checked twice by the agent here |',
              '| hello.txt | 1 | unchanged |',
              '',
              '```ts',
              'const answer: number = 42; // the answer',
              '```',
              '',
              '> A quoted line.',
              '',
              'See [the docs](https://example.com/docs), [bad](javascript:alert(1)) and ![chart](https://img.example.test/leak.png?d=secret).',
            ].join('\n'),
          },
        ],
      },
    ],
  }),
);
// A folder of projects, like ~/projects: the repository is one level down.
write('project/notes.md', '# Notes\n\nline one\nline two\n');
const git = (...args) =>
  execFileSync('git', args, { cwd: path.join(WORKSPACE, 'project'), stdio: 'ignore' });
git('init', '-q', '-b', 'main');
git('add', '.');
git('-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', 'commit', '-q', '-m', 'init');

const hash = execFileSync(process.execPath, [path.join(dist, 'hash-password.js'), '--raw'], {
  input: PASSWORD,
})
  .toString()
  .trim();

// Children get a plain environment: nothing from this process leaks into the host's terminals.
const base = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: process.env.LANG ?? 'C.UTF-8',
  NODE_ENV: 'production',
  LOG_LEVEL: 'warn',
};
const socket = path.join(runDir, 'host.sock');
const children = [];
const start = (file, env) => {
  const child = spawn(process.execPath, [path.join(dist, file)], {
    env: { ...base, ...env },
    stdio: 'inherit',
  });
  child.on('exit', (code, signal) => {
    if (!stopping) {
      console.error(`${file} exited (${signal ?? code}); stopping.`);
      stop(1);
    }
  });
  children.push(child);
};

let stopping = false;
function stop(code = 0) {
  stopping = true;
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500).unref();
}
process.on('SIGTERM', () => stop());
process.on('SIGINT', () => stop());

start('host.js', {
  HOST_SOCKET: socket,
  WORKSPACE_ROOT: WORKSPACE,
  SHELL: '/bin/bash',
  // The code index's SQLite file goes with the rest of this run, not in ~/.local/state.
  CODE_INDEX_DIR: path.join(E2E_DIR, 'code-index'),
});

// Start the server once the host listens.
const deadline = Date.now() + 15_000;
while (
  !(await new Promise((resolve) => {
    const s = net.connect(socket, () => {
      s.end();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  }))
) {
  if (Date.now() > deadline) {
    console.error('The workspace host did not start.');
    stop(1);
  }
  await new Promise((r) => setTimeout(r, 100));
}

start('index.js', {
  HOST: '127.0.0.1',
  PORT: String(PORT),
  HOST_SOCKET: socket,
  DATA_DIR: dataDir,
  WEB_DIST: path.join(repo, 'packages/web/dist'),
  SESSION_SECRET: randomBytes(48).toString('base64'),
  AUTH_PASSWORD_HASH: hash,
  // Plain http on localhost: a Secure cookie would not be sent back.
  COOKIE_SECURE: 'false',
  // Every test logs in.
  LOGIN_RATE_LIMIT: '1000',
  MINDXYZ_AGENT_FAKE: fakeScript,
  MINDXYZ_E2E: '1',
});
