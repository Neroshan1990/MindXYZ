import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import {
  CONFLICT_FILE,
  PASSWORD,
  login,
  openFromExplorer,
  readWorkspace,
  terminalText,
  treeItem,
  writeWorkspace,
} from './helpers';

test('login refuses a wrong password and opens the workspace with the right one', async ({
  page,
}) => {
  await page.goto('/');
  await page.getByLabel('Password').fill('not the password');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('alert')).toContainText('Wrong password');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(treeItem(page, 'hello.txt')).toBeVisible();
  await expect(page.getByText('Connected')).toBeVisible();
});

test('edits a file and saves it with Ctrl+S', async ({ page }) => {
  await login(page);
  await openFromExplorer(page, 'hello.txt');
  await page.locator('.cm-host .cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('second line');
  await expect(page.locator('.toolbar-status')).toContainText('Unsaved');
  await page.keyboard.press('Control+s');
  await expect(page.locator('.toolbar-status')).not.toContainText('Unsaved');
  expect(readWorkspace('hello.txt')).toBe('hello\nsecond line');
});

test('a save conflict is resolved change by change in the diff view', async ({ page }) => {
  await login(page);
  await openFromExplorer(page, 'conflict.txt');
  await page.locator('.cm-host .cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('mine\n');

  // Someone else changes the file on disk while it has unsaved edits here.
  writeWorkspace('conflict.txt', CONFLICT_FILE.replace('b\n', 'B from disk\n'));
  await expect(page.getByRole('alert')).toContainText('changed on disk');
  await page.getByRole('button', { name: 'Compare…' }).click();

  const diff = page.locator('.diff-pane');
  await expect(diff.locator('.diff-bar')).toContainText('Changed on disk');
  await expect(diff.locator('.diff-bar')).toContainText('2 changes');
  // Line 2: take the disk version. The added last line: keep mine.
  await diff.getByRole('button', { name: 'Use disk' }).first().click();
  await expect(diff.locator('.diff-bar')).toContainText('1 change');
  await diff.getByRole('button', { name: 'Keep mine' }).first().click();
  await expect(diff.locator('.diff-bar')).toContainText('No differences left');
  await diff.getByRole('button', { name: 'Save result' }).click();

  await expect(diff).toBeHidden();
  await expect
    .poll(() => readWorkspace('conflict.txt'))
    .toBe(CONFLICT_FILE.replace('b\n', 'B from disk\n') + 'mine\n');
  await expect(page.getByRole('alert')).toBeHidden();
  await expect(page.locator('.toolbar-status')).not.toContainText('Unsaved');
});

test('compares a changed file with the last commit, in a repository one folder down', async ({
  page,
}) => {
  writeWorkspace('project/notes.md', '# Notes\n\nline one\nline TWO\n');
  await login(page);
  await treeItem(page, 'project').click();
  const notes = treeItem(page, 'notes.md');
  await expect(notes.locator('.git-badge')).toHaveText('M', { timeout: 20_000 });
  await notes.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Compare with last commit' }).click();

  const bar = page.locator('.diff-bar');
  await expect(bar).toContainText('Changes since the last commit');
  await expect(bar).toContainText('1 change');
  await expect(page.locator('.diff-host .cm-deletedChunk')).toContainText('line two');
  // Read-only: typing changes nothing.
  await page.locator('.diff-host .cm-content').click();
  await page.keyboard.type('xyz');
  await expect(page.locator('.diff-host .cm-content')).not.toContainText('xyz');
  await page.getByRole('button', { name: 'Close diff' }).click();
  await expect(bar).toBeHidden();
  await expect(page.locator('.cm-host .cm-content')).toContainText('line TWO');
});

test('a terminal runs commands as a user without the server secrets', async ({ page }) => {
  await login(page);
  await page
    .getByRole('tablist', { name: 'Terminals' })
    .getByRole('button', { name: 'New terminal' })
    .click();
  await expect(page.locator('.term-host .xterm')).toBeVisible();
  await page.locator('.term-host').click();
  await page.keyboard.type(
    'echo "answer=$((6*7)) secrets=$(env | grep -c -e SESSION_SECRET -e AUTH_PASSWORD_HASH)"\n',
  );
  await expect(terminalText(page)).toContainText('answer=42 secrets=0');
});

test('a command run through the API shows up as a terminal', async ({ page, baseURL }) => {
  await login(page);
  const res = await page.request.post('/api/exec', {
    headers: { 'x-requested-with': 'mindxyz', origin: baseURL! },
    data: { command: 'echo from-the-api; exit 4' },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ exitCode: 4, output: 'from-the-api\n' });
  const tab = page.getByRole('tab', { name: /▶ echo from-the-api/ });
  await expect(tab).toBeVisible();
  await tab.click();
  await expect(terminalText(page)).toContainText('from-the-api');
});

test('a write from elsewhere reaches an open editor', async ({ page, baseURL }) => {
  await login(page);
  await openFromExplorer(page, 'hello.txt');
  const current = (await (await page.request.get('/api/fs/read?path=hello.txt')).json()) as {
    etag: string;
  };
  // Another device or a tool saves through the API.
  await page.request.put('/api/fs/write', {
    headers: { 'x-requested-with': 'mindxyz', origin: baseURL! },
    data: { path: 'hello.txt', content: 'written by a tool\n', etag: current.etag },
  });
  await expect(page.locator('.cm-host .cm-content')).toHaveText('written by a tool');
});

test('shows when live updates are paused', async ({ page }) => {
  // Pretend the server ran out of file watches: inject the message it would send.
  await page.routeWebSocket('**/ws', (ws) => {
    ws.connectToServer();
    setTimeout(
      () =>
        ws.send(JSON.stringify({ type: 'fs:watch-error', code: 'ENOSPC', message: 'watch limit' })),
      500,
    );
  });
  await login(page);
  await expect(page.locator('.live-paused')).toContainText('Live updates paused');
});

test('API keys are stored on the server and never shown again', async ({ page }) => {
  const value = 'sk-e2e-0123456789-abcdef-WXYZ';
  await login(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Key name').fill('e2e_test_key');
  await page.getByLabel('Key value').fill(value);
  await page.getByRole('button', { name: 'Save key' }).click();

  const row = page.locator('.secret-list li', { hasText: 'E2E_TEST_KEY' });
  await expect(row).toContainText('…WXYZ');
  await expect(page.getByLabel('Key value')).toHaveValue('');
  expect(await page.content()).not.toContain(value);

  await page.getByText('Recent activity', { exact: true }).click();
  await expect(page.locator('.audit-list')).toContainText('secrets/E2E_TEST_KEY');

  await row.getByRole('button', { name: 'Remove' }).click();
  await expect(row).toBeHidden();
});

test('Settings → Code intelligence: profiles, their costs, warnings for the machine, and Off', async ({
  page,
}) => {
  await login(page);
  // A small machine with the bundled servers and rust-analyzer, no Bash server, Go or C/C++:
  // sizes count only what is installed. The big profiles do not fit, Balanced warns.
  await page.route('**/api/code/machine', (route) =>
    route.fulfill({
      json: {
        totalMb: 3700,
        cores: 2,
        servers: {
          typescript: '/app/node_modules/typescript-language-server/lib/cli.mjs',
          python: '/app/node_modules/pyright/langserver.index.js',
          web: '/app/node_modules/vscode-langservers-extracted/bin/vscode-json-language-server',
          bash: null,
          go: null,
          rust: '/usr/bin/rust-analyzer',
          cpp: null,
        },
      },
    }),
  );
  await page.getByRole('button', { name: 'Settings' }).click();
  const section = page.getByRole('region', { name: 'Code intelligence' });
  const profiles = section.getByRole('radiogroup', { name: 'Code intelligence profile' });
  const radio = (name: string) => profiles.getByRole('radio', { name: new RegExp(`^${name}`) });
  const drawbacks = section.getByRole('list', { name: 'Drawbacks' });
  const warnings = section.getByRole('list', { name: 'Warnings for this selection' });
  const saveButton = section.getByRole('button', { name: 'Save', exact: true });
  const symbols = () => page.request.get('/api/code/symbols?q=hello');

  try {
    await expect(profiles.getByRole('radio')).toHaveCount(5);
    await expect(radio('Balanced')).toHaveAttribute('aria-checked', 'true');
    await expect(radio('Balanced')).toContainText('755 MB–2.6 GB · needs 4 GB');
    await expect(radio('Performance')).toBeDisabled();
    await expect(radio('Performance')).toContainText('Needs about 16 GB; this machine has 3.6 GB.');
    await expect(section.getByTestId('ci-machine')).toContainText(
      '3.6 GB of memory, 2 cores. Language servers installed: TypeScript/JS, Python, Web files (JSON, CSS, HTML, YAML, Dockerfile), Rust. Sizes count only these',
    );
    await expect(drawbacks).toContainText('First use of a language waits for its server.');
    await expect(warnings).toContainText('Warning: The worst case, 2.6 GB, is over half');
    await expect(warnings).not.toContainText('Not installed');

    // Off: nothing runs, and the code routes (and the agent's code tools) say so.
    await radio('Off').click();
    await expect(drawbacks).toContainText('the agent searches by text');
    await expect(warnings).toBeHidden();
    await saveButton.click();
    await expect(section).toContainText('Saved.');
    await expect.poll(async () => (await symbols()).status()).toBe(409);
    expect((await (await symbols()).json()).error).toMatch(/Code intelligence is off/);

    // Editing a value makes it Custom, with its notes; a danger asks before saving.
    await radio('Balanced').click();
    await section.getByText('Advanced').click();
    await section.getByLabel('Rust').check();
    await expect(radio('Custom')).toHaveAttribute('aria-checked', 'true');
    await expect(section).toContainText('Drawbacks of this selection');
    await expect(drawbacks).toContainText('Rust alone can use 2–4 GB.');
    await expect(section).toContainText('A server stops and restarts above 1.5 GB');
    await expect(warnings).toContainText('Danger: The worst case');
    await expect(warnings).toContainText('Warning: rust-analyzer usually needs 2 GB');
    await saveButton.click();
    const confirm = section.getByRole('alert');
    await expect(confirm).toContainText('Save anyway?');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toBeHidden();
    await saveButton.click();
    await confirm.getByRole('button', { name: 'Save anyway' }).click();
    await expect(section).toContainText('Saved.');
    await expect.poll(async () => (await symbols()).status()).toBe(200);

    // Back to Balanced: no danger, so no question.
    await radio('Balanced').click();
    await saveButton.click();
    await expect(section).toContainText('Saved.');
    await expect(radio('Balanced')).toHaveAttribute('aria-checked', 'true');
  } finally {
    // Whatever happened above, later tests need the code tools on.
    await page.request.put('/api/code/settings', {
      headers: { 'x-requested-with': 'mindxyz' },
      data: {
        engine: 'servers',
        languages: ['typescript', 'python', 'web'],
        maxServers: 3,
        memoryCapMb: 1536,
        idleStopMinutes: 10,
        startServers: 'on-use',
        preciseIndex: 'off',
        cpuPriority: 'low',
        agentErrors: true,
        codeExecution: false,
      },
    });
  }
});

test('TypeScript in the editor: errors, hover, go to definition, and trusting the project', async ({
  page,
}) => {
  const balanced = {
    engine: 'servers',
    languages: ['typescript', 'python', 'web'],
    maxServers: 3,
    memoryCapMb: 1536,
    idleStopMinutes: 10,
    startServers: 'on-use',
    preciseIndex: 'off',
    cpuPriority: 'low',
    agentErrors: true,
  };
  const headers = { 'x-requested-with': 'mindxyz' };
  await login(page);
  await treeItem(page, 'ts').click();
  await openFromExplorer(page, 'main.ts');
  const chip = page.locator('.lsp-chip');
  await expect(chip).toHaveText('TypeScript: ready', { timeout: 30_000 });
  await expect(chip).toHaveAttribute('title', /TypeScript \d+\.\d+\.\d+ \(MindXYZ's\)/);

  // Hover: the type, from the server.
  const content = page.locator('.cm-host .cm-content');
  await content.getByText('twice', { exact: true }).last().hover();
  await expect(page.locator('.cm-tooltip-hover')).toContainText('twice(n: number): number', {
    timeout: 15_000,
  });

  // An error appears where it is typed.
  await content.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('const s: string = four;');
  await expect(page.locator('.cm-lintRange-error')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.cm-lintRange-error')).toHaveText('s');

  // Go to definition (F12) opens the other file at the function.
  await content.getByText('twice', { exact: true }).last().click();
  await page.keyboard.press('F12');
  await expect(page.locator('.editor-pane .crumbs')).toHaveText('ts/util.ts');
  await expect(page.locator('.cm-activeLine')).toContainText('export function twice');

  // With code execution off, there is nothing to trust.
  const trustBanner = page.getByRole('status', { name: 'Project trust' });
  await expect(trustBanner).toHaveCount(0);

  try {
    // Code execution on: the project runs in safe mode until it is trusted.
    await page.request.put('/api/code/settings', {
      headers,
      data: { ...balanced, codeExecution: true },
    });
    await page.getByRole('button', { name: 'Close util.ts' }).click();
    await openFromExplorer(page, 'util.ts');
    await expect(trustBanner).toContainText('Safe mode for ts');
    await trustBanner.getByRole('button', { name: 'Trust project' }).click();
    await expect(trustBanner).toHaveCount(0);
    await expect(chip).toHaveText('TypeScript: ready · trusted', { timeout: 30_000 });
  } finally {
    await page.request.put('/api/code/trust', { headers, data: { project: 'ts', trusted: false } });
    await page.request.put('/api/code/settings', {
      headers,
      data: { ...balanced, codeExecution: false },
    });
  }
});

test('code actions: references, rename across files into tabs, a quick fix, format', async ({
  page,
}) => {
  await login(page);
  await treeItem(page, 'code').click();
  await openFromExplorer(page, 'use.ts');
  const chip = page.locator('.lsp-chip');
  await expect(chip).toHaveText('TypeScript: ready', { timeout: 30_000 });
  const content = page.locator('.cm-host .cm-content');
  const crumbs = page.locator('.editor-pane .crumbs');

  // Find references (Shift+F12): listed in the search view, with their lines.
  await content.getByText('area', { exact: true }).last().click();
  await page.keyboard.press('Shift+F12');
  const results = page.locator('.search-results');
  await expect(results.locator('.search-refs-head')).toContainText('References to area');
  await expect(results.locator('.search-status')).toHaveText('3 references in 2 files');
  // Line number, then the line: the definition in shapes.ts, the import and the call in use.ts.
  await expect(results.locator('.search-line')).toHaveText([
    /^1export function area\(w: number/,
    /^1import \{ area \} from '\.\/shapes';/,
    /^3export const room = area\(3, 4\);/,
  ]);
  await results.locator('.search-line').first().click();
  await expect(crumbs).toHaveText('code/shapes.ts');
  await results.getByRole('button', { name: 'Close references' }).click();
  await expect(results.locator('.search-refs-head')).toHaveCount(0);

  // Rename (F2) in shapes.ts: use.ts is not open, so it opens in a tab with the change unsaved.
  await page.getByRole('button', { name: 'Close use.ts' }).click();
  await content.getByText('area', { exact: true }).first().click();
  await page.keyboard.press('F2');
  const dialog = page.getByRole('dialog', { name: 'Rename area' });
  await dialog.getByRole('textbox').fill('surface');
  await dialog.getByRole('button', { name: 'Rename' }).click();
  await expect(
    page.locator('.toast', { hasText: 'Renamed area to surface in 2 files.' }),
  ).toContainText('Not saved yet: review the tabs and save them.');
  await expect(content).toContainText('export function surface(');
  await expect(page.getByRole('tab', { name: /use\.ts/ })).toHaveClass(/dirty/);
  expect(readWorkspace('code/use.ts')).toContain('area(3, 4)');
  await page.getByRole('tab', { name: /use\.ts/ }).click();
  await expect(content).toContainText("import { surface } from './shapes';");
  await expect(content).toContainText('export const room = surface(3, 4);');

  // A quick fix (Ctrl+.) from the Code actions menu: add the missing import.
  await page
    .getByRole('navigation', { name: 'Views' })
    .getByRole('button', { name: 'Explorer' })
    .click();
  await treeItem(page, 'extra.ts').click();
  await expect(crumbs).toHaveText('code/extra.ts');
  await expect(page.locator('.cm-lintRange-error')).toHaveText('room', { timeout: 15_000 });
  await content.getByText('room', { exact: true }).click();
  await page.getByRole('button', { name: 'Code actions' }).click();
  await page.getByRole('menuitem', { name: /Quick fix/ }).click();
  await page.getByRole('menuitem', { name: /Add import from "\.\/use"/ }).click();
  await expect(content).toContainText('import { room } from "./use";');
  await expect(page.locator('.cm-lintRange-error')).toHaveCount(0, { timeout: 15_000 });

  // Format document from the same menu.
  await content.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nexport const   messy={a:1}');
  await page.getByRole('button', { name: 'Code actions' }).click();
  await page.getByRole('menuitem', { name: /Format document/ }).click();
  await expect(content).toContainText('export const messy = { a: 1 }');
  // Nothing was saved along the way.
  expect(readWorkspace('code/extra.ts')).toBe('export const size = room * 2;\n');
});

test('Python files get errors and hover from Pyright', async ({ page }) => {
  await login(page);
  await treeItem(page, 'py').click();
  await openFromExplorer(page, 'app.py');
  await expect(page.locator('.lsp-chip')).toHaveText('Python: ready', { timeout: 30_000 });
  await expect(page.locator('.lsp-chip')).toHaveAttribute('title', /Pyright, the system's Python/);
  await expect(page.locator('.cm-lintRange-error')).toHaveText('"three"', { timeout: 30_000 });
  // Python's highlighting leaves plain names unwrapped: hover over the start of the line.
  await page
    .locator('.cm-host .cm-line')
    .first()
    .hover({ position: { x: 12, y: 8 } });
  await expect(page.locator('.cm-tooltip-hover')).toContainText('count: int', { timeout: 15_000 });
});

test('phone layout: code actions from the toolbar, references in the Search view @phone', async ({
  page,
}) => {
  await login(page);
  await treeItem(page, 'ts').tap();
  await treeItem(page, 'util.ts').tap();
  await expect(page.locator('.editor-pane .crumbs')).toHaveText('ts/util.ts');
  const button = page.getByRole('button', { name: 'Code actions' });
  await expect(button).toBeVisible({ timeout: 30_000 });
  await page.locator('.cm-host .cm-content').getByText('twice', { exact: true }).tap();
  await button.tap();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Go to definition',
    'Find references',
    'Rename symbol',
    'Quick fix',
    'Format document',
  ]);
  await menu.getByRole('menuitem', { name: 'Find references' }).tap();
  await expect(page.locator('.search-refs-head')).toContainText('References to twice');
  await expect(page.locator('.search-line')).toHaveCount(3, { timeout: 15_000 });
  // Sorted by file: main.ts (the import, the call), then util.ts (the definition).
  await page.locator('.search-line').first().tap();
  await expect(page.locator('.editor-pane .crumbs')).toHaveText('ts/main.ts');
});

test('"Log out other devices" signs out another browser', async ({ page, browser }) => {
  const other = await browser.newPage();
  try {
    await login(other);
    await login(page);
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Log out other devices' }).click();
    await page.getByRole('button', { name: 'Sign them out' }).click();
    await expect(page.getByText('Every other device is signed out.')).toBeVisible();

    await other.reload();
    await expect(other.getByLabel('Password')).toBeVisible();
    // This device keeps working.
    await page.reload();
    await expect(treeItem(page, 'hello.txt')).toBeVisible();
  } finally {
    await other.close();
  }
});

/** One JSON-RPC request to the stateless MCP endpoint, as an AI client sends it. */
async function mcp(
  request: APIRequestContext,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await request.post('/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method, params },
  });
  return { status: res.status(), body: res.status() === 200 ? await res.json() : null };
}

test('an AI client token is created in Settings, shown once, limited and revocable', async ({
  page,
  playwright,
  baseURL,
}) => {
  await login(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Token name').fill('e2e reader');
  // Read is ticked by default; nothing else.
  await expect(page.getByRole('checkbox', { name: /^Read/ })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: /^Run commands/ })).not.toBeChecked();
  await page.getByRole('button', { name: 'Create token' }).click();

  const shown = page.locator('.new-token .token-value');
  await expect(shown).toHaveText(/^mxt_/);
  const token = (await shown.textContent())!;
  await expect(page.locator('.new-token')).toContainText(`${baseURL}/mcp`);
  await page.locator('.new-token').getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('.new-token')).toBeHidden();
  const row = page.locator('.token-list li', { hasText: 'e2e reader' });
  await expect(row).toContainText('Read');
  expect(await page.content()).not.toContain(token);

  // An outside client, without the browser's cookie.
  const client = await playwright.request.newContext({ baseURL });
  try {
    const list = await mcp(client, token, 'tools/list');
    expect(list.status).toBe(200);
    const names = (list.body.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toContain('read_file');
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('run_command');

    await row.getByRole('button', { name: 'Revoke' }).click();
    await expect(row).toBeHidden();
    expect((await mcp(client, token, 'tools/list')).status).toBe(401);
  } finally {
    await client.dispose();
  }
});

test('an AI client can point the open IDE at a file', async ({ page, baseURL, playwright }) => {
  await login(page);
  const created = await page.request.post('/api/tokens', {
    headers: { 'x-requested-with': 'mindxyz', origin: baseURL! },
    data: { name: 'e2e ui', scopes: ['ui'], expiresInDays: 1 },
  });
  const { token } = (await created.json()) as { token: string };
  const client = await playwright.request.newContext({ baseURL });
  try {
    const call = await mcp(client, token, 'tools/call', {
      name: 'open_in_editor',
      arguments: { path: 'project/notes.md', line: 3 },
    });
    expect(call.status).toBe(200);
    expect(call.body.result.content[0].text).toMatch(/^Opened project\/notes.md at line 3/);
  } finally {
    await client.dispose();
  }
  await expect(page.locator('.editor-pane .crumbs')).toHaveText('project/notes.md');
  await expect(page.locator('.toast')).toContainText('An AI client opened project/notes.md:3');
});

// ---------------------------------------------------------------- the agent (fake model)

/** Start a new conversation and wait until the panel has switched to it (slow CI runners). */
async function newConversation(page: Page) {
  const picker = page.locator('.agent-sessionbar select');
  const before = (await picker.count()) ? await picker.inputValue() : '';
  await page.getByRole('button', { name: 'New', exact: true }).click();
  if (before) await expect(picker).not.toHaveValue(before);
  await expect(transcript(page)).toContainText('Ask the agent to explain');
}

async function openAgent(page: Page, fresh = true) {
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Agent' })).toBeVisible();
  if (fresh) await newConversation(page);
}

// All tests share one server, which allows two agent runs at once, and a run waiting for an
// approval counts. Stop whatever a test left running so one failure cannot fail the next tests.
test.afterEach(async ({ page }) => {
  const list = await page.request.get('/api/agent/sessions').catch(() => null);
  if (!list?.ok()) return;
  const { sessions } = (await list.json()) as { sessions: { id: string; state: string }[] };
  const origin = new URL(page.url()).origin;
  for (const s of sessions.filter((x) => x.state !== 'idle')) {
    const r = await page.request.post(`/api/agent/sessions/${s.id}/stop`, {
      headers: { 'x-requested-with': 'mindxyz', origin },
    });
    expect(r.ok(), `stopping leftover agent run ${s.id}`).toBe(true);
  }
});

async function ask(page: Page, text: string) {
  await page.getByLabel('Message to the agent').fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
}

const transcript = (page: Page) => page.locator('.agent-transcript');
const rect = async (l: Locator) => {
  const b = await l.boundingBox();
  if (!b) throw new Error('not visible');
  return b;
};
const toolRow = (page: Page, chip: string) =>
  page
    .locator('.agent-tool')
    .filter({ has: page.locator('.chip', { hasText: chip }) })
    .last();

test('the agent answers from the workspace, with its progress and tool calls', async ({ page }) => {
  await login(page);
  await openAgent(page, false);
  await ask(page, 'What is in agent.txt?');
  await expect(transcript(page)).toContainText('agent.txt has two lines: one and two.');
  await expect(transcript(page)).toContainText('Reading agent.txt first.');
  const row = toolRow(page, 'Read');
  await expect(row).toContainText('agent.txt');
  await expect(row.locator('.agent-tool-status')).toHaveText('Done');
  await row.getByRole('button', { name: 'Show result' }).click();
  await expect(row.locator('.agent-result')).toContainText('2\ttwo');
});

test('the agent finds and reads a definition with the code tools', async ({ page }) => {
  await login(page);
  await openAgent(page);
  await ask(page, 'Where is Box.area defined?');
  await expect(transcript(page)).toContainText('Box.area is in lib/shapes.ts and returns 1.');
  const find = toolRow(page, 'Find definition');
  await expect(find).toContainText('Box.area');
  await expect(find.locator('.agent-tool-status')).toHaveText('Done');
  await find.getByRole('button', { name: 'Show result' }).click();
  await expect(find.locator('.agent-result')).toContainText('lib/shapes.ts:2-4  method Box.area');
  const read = toolRow(page, 'Read definition');
  await expect(read).toContainText('lib/shapes.ts');
  await read.getByRole('button', { name: 'Show result' }).click();
  await expect(read.locator('.agent-result')).toContainText('3\t    return 1;');
});

test('an agent edit waits for approval, and Undo puts the file back', async ({ page }) => {
  await login(page);
  await openAgent(page);
  await ask(page, 'Change agent.txt please');
  const row = toolRow(page, 'Edit');
  await expect(row.locator('.agent-tool-status')).toHaveText('Waiting for you');
  // The approval shows the change as a diff of the file, with its context and line numbers.
  const diff = row.locator('.agent-diff');
  await expect(diff.locator('.agent-diff-stat')).toHaveText('+1 −1');
  await expect(diff.locator('.agent-diff-line.same .code')).toHaveText('one');
  await expect(diff.locator('.agent-diff-line.del .code')).toHaveText('two');
  await expect(diff.locator('.agent-diff-line.add .code')).toHaveText('TWO');
  await expect(diff.locator('.agent-diff-line.add .ln')).toHaveText('2');
  await expect(row).toContainText('This change can be undone.');
  expect(readWorkspace('agent.txt')).toBe('one\ntwo\n');
  await row.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(row.locator('.agent-tool-status')).toHaveText('Done');
  await expect(transcript(page)).toContainText('Changed line two of agent.txt.');
  expect(readWorkspace('agent.txt')).toBe('one\nTWO\n');
  await row.getByRole('button', { name: 'Undo' }).click();
  await expect(row.locator('.agent-tool-status')).toHaveText('Undone');
  await expect.poll(() => readWorkspace('agent.txt')).toBe('one\ntwo\n');
});

test('a denied command is not run, and Stop ends a run', async ({ page }) => {
  await login(page);
  await openAgent(page);
  await ask(page, 'Run the date command');
  const row = toolRow(page, 'Run');
  await expect(row).toContainText('Commands cannot be undone');
  await row.getByRole('button', { name: 'Deny' }).click();
  await expect(row.locator('.agent-tool-status')).toHaveText('Declined');
  await expect(transcript(page)).toContainText('Understood, I did not run it.');
  await expect(page.getByRole('tab', { name: /▶ date/ })).toHaveCount(0);

  await ask(page, 'Take your time');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(transcript(page)).toContainText('Stopped.');
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
});

test('in Plan mode the agent cannot change files', async ({ page }) => {
  await login(page);
  await openAgent(page);
  await page.getByLabel('Agent mode', { exact: true }).selectOption('plan');
  await expect(transcript(page)).toContainText('Mode: Plan');
  await ask(page, 'Change agent.txt now');
  const row = toolRow(page, 'Edit');
  await expect(row.locator('.agent-tool-status')).toHaveText('Blocked');
  await expect(transcript(page)).toContainText('Changed line two');
  expect(readWorkspace('agent.txt')).toBe('one\ntwo\n');
});

test('the model picker sets the model and effort for the next message', async ({ page }) => {
  await login(page);
  await openAgent(page);
  const model = page.getByLabel('Agent model', { exact: true });
  const effort = page.getByLabel('Agent effort', { exact: true });
  // Grouped by provider; prices per million tokens. (The browser tests' fake has every key.)
  await expect(model.locator('optgroup')).toHaveCount(2);
  await expect(model.locator('optgroup').first()).toHaveAttribute('label', 'Anthropic');
  await expect(model.locator('option')).toHaveText([
    'Opus 5.5 · $4 / $20',
    'Sonnet 5.5 · $2 / $10',
    'Gemini 4 Hydrogen · $1.5 / $7.5',
    'Gemini 3.8 Flash · $0.75 / $3.75',
  ]);
  // A wide panel has the three pickers on one row.
  const mode = page.getByLabel('Agent mode', { exact: true });
  const tops = await Promise.all([model, effort, mode].map(async (l) => (await rect(l)).y));
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(1);

  await model.selectOption('claude-sonnet-5-5');
  await expect(transcript(page)).toContainText('Model: Claude Sonnet 5.5, medium effort');
  await effort.selectOption('low');
  await expect(transcript(page)).toContainText('Model: Claude Sonnet 5.5, low effort');

  await ask(page, 'What is in agent.txt?');
  await expect(transcript(page)).toContainText('agent.txt has two lines: one and two.');
  const id = await page.locator('.agent-sessionbar select').inputValue();
  const detail = await (await page.request.get(`/api/agent/sessions/${id}`)).json();
  const answers = (detail as { events: { event: { type: string; model?: string } }[] }).events
    .map((r) => r.event)
    .filter((e) => e.type === 'assistant');
  expect(answers.map((e) => e.model)).toEqual(['claude-sonnet-5-5', 'claude-sonnet-5-5']);

  // Switching after replies says what it costs.
  await model.selectOption('claude-opus-5-5');
  await expect(page.locator('.toast')).toContainText('Opus 5.5 answers from your next message');
  await expect(model).toHaveValue('claude-opus-5-5');
  await expect(effort).toHaveValue('low');
});

test('Settings adds a local model; the picker offers it and a conversation runs on it', async ({
  page,
}) => {
  await login(page);
  const origin = new URL(page.url()).origin;
  const before = (await (await page.request.get('/api/agent/status')).json()) as {
    settings: Record<string, unknown>;
  };
  try {
    await page.getByRole('button', { name: 'Settings' }).click();
    const gemini = page.locator('.provider').filter({ hasText: 'Google Gemini' });
    await expect(gemini.locator('.provider-model code')).toHaveText([
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
    ]);
    const openai = page.locator('.provider').filter({ hasText: 'OpenAI-compatible' });
    await openai.getByRole('button', { name: 'Ollama' }).click();
    await expect(page.getByLabel('OpenAI-compatible base URL')).toHaveValue(
      'http://localhost:11434/v1',
    );
    await openai.getByLabel('Add an OpenAI-compatible model').fill('qwen3:8b');
    await openai.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(openai.locator('.provider-model code')).toHaveText(['qwen3:8b']);
    await openai.getByLabel('qwen3:8b Context').fill('32768');
    await openai.getByLabel('qwen3:8b Context').blur();
    await expect(page.getByText('Saved.')).toBeVisible();
    // Escape closes Settings from inside it.
    await openai.getByLabel('Add an OpenAI-compatible model').press('Escape');
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden();

    await openAgent(page);
    const model = page.getByLabel('Agent model', { exact: true });
    await expect(model.locator('optgroup').last()).toHaveAttribute('label', 'OpenAI-compatible');
    await model.selectOption('openai:qwen3:8b');
    await expect(transcript(page)).toContainText('Model: qwen3:8b');
    await expect(page.getByLabel('Agent effort', { exact: true })).toBeDisabled();
    await ask(page, 'What is in agent.txt?');
    await expect(transcript(page)).toContainText('agent.txt has two lines');
    const id = await page.locator('.agent-sessionbar select').inputValue();
    const detail = (await (await page.request.get(`/api/agent/sessions/${id}`)).json()) as {
      events: { event: { type: string; model?: string } }[];
    };
    expect(detail.events.map((r) => r.event).filter((e) => e.type === 'assistant')[0]?.model).toBe(
      'qwen3:8b',
    );
  } finally {
    const r = await page.request.put('/api/agent/settings', {
      headers: { 'x-requested-with': 'mindxyz', origin },
      data: before.settings,
    });
    expect(r.ok()).toBe(true);
  }
});

test('a summarized conversation shows where, with the summary; Settings sets when', async ({
  page,
}) => {
  await login(page);
  await openAgent(page);
  await ask(page, 'What is in agent.txt?');
  await expect(transcript(page)).toContainText('agent.txt has two lines');
  await ask(page, 'Keep going after a summary');
  await expect(transcript(page)).toContainText('Going on from the summary.');
  const marker = transcript(page).locator('.agent-compacted');
  await expect(marker).toContainText('Earlier conversation summarized (it had passed 150k tokens)');
  const summary = marker.locator('p');
  await expect(summary).toBeHidden();
  await marker.locator('summary').click();
  await expect(summary).toBeVisible();
  await expect(summary).toHaveText('The user asked about agent.txt; it has two lines.');

  await page.getByRole('button', { name: 'Settings' }).click();
  const at = page.getByLabel('Summarize at (tokens)');
  await expect(at).toHaveValue('150000');
  await at.fill('60000');
  await at.blur();
  await expect(page.getByText('Saved.')).toBeVisible();
  const status = (await (await page.request.get('/api/agent/status')).json()) as {
    settings: { compaction: { enabled: boolean; triggerTokens: number } };
  };
  expect(status.settings.compaction).toEqual({ enabled: true, triggerTokens: 60_000 });
  // Back to the default for the other tests.
  await at.fill('150000');
  await at.blur();
  await expect
    .poll(async () => {
      const s = (await (await page.request.get('/api/agent/status')).json()) as typeof status;
      return s.settings.compaction.triggerTokens;
    })
    .toBe(150_000);
});

test('File changes lists the edits by message; preview, undo one, rewind the rest', async ({
  page,
}) => {
  await login(page);
  await openAgent(page);
  await page.getByLabel('Agent mode', { exact: true }).selectOption('auto-edit');
  await ask(page, 'Change agent.txt please');
  await expect(transcript(page)).toContainText('Changed line two of agent.txt.');
  await ask(page, 'Add a third line');
  await expect(transcript(page)).toContainText('Added line three.');
  expect(readWorkspace('agent.txt')).toBe('one\nTWO\nthree\n');

  await page.getByRole('button', { name: 'Conversation actions' }).click();
  await page.getByRole('menuitem', { name: 'File changes' }).click();
  const view = page.getByRole('region', { name: 'File changes', exact: true });
  await expect(view).toContainText('2 file changes');
  const groups = view.locator('.change-group');
  await expect(groups).toHaveCount(2);
  // Newest message first.
  await expect(groups.first()).toContainText('Add a third line');
  await expect(groups.last()).toContainText('Change agent.txt please');

  // Preview: what Undo does to the file as it is now.
  const latest = groups.first().locator('.change');
  await latest.getByRole('button', { name: 'Preview undo' }).click();
  await expect(latest).toContainText('Puts back the earlier text of agent.txt');
  await expect(latest.locator('.agent-diff-line.del .code')).toHaveText('three');
  await latest.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(latest.locator('.chip', { hasText: 'Undone' })).toBeVisible();
  await expect.poll(() => readWorkspace('agent.txt')).toBe('one\nTWO\n');

  // Rewind to before the first message: its change is undone too.
  await groups.last().getByRole('button', { name: 'Rewind to before this' }).click();
  const dialog = page.getByRole('dialog', { name: 'Undo 1 change?' });
  await expect(dialog).toContainText('agent.txt');
  await dialog.getByRole('button', { name: 'Rewind' }).click();
  await expect.poll(() => readWorkspace('agent.txt')).toBe('one\ntwo\n');
  await expect(view.locator('.change[data-undone="true"]')).toHaveCount(2);
  await expect(groups.last().getByRole('button', { name: 'Rewind to before this' })).toBeDisabled();

  await view.getByRole('button', { name: '← Conversation' }).click();
  await expect(transcript(page)).toContainText('Added line three.');
});

test('the cost meter shows the run against its limits, and Settings shows spending by day', async ({
  page,
}) => {
  await login(page);
  await openAgent(page);
  await ask(page, 'What is in agent.txt?');
  await expect(transcript(page)).toContainText('agent.txt has two lines: one and two.');

  // The fake model reports 1,000 input and 100 output tokens per request; two requests.
  const button = page.getByRole('button', { name: /tok · today/ });
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.click();
  const meter = page.getByRole('region', { name: 'Cost and limits' });
  await expect(meter).toBeVisible();
  await expect(meter).toContainText('Last run');
  await expect(meter.getByRole('meter', { name: 'Requests' })).toHaveAttribute(
    'aria-valuetext',
    '2 of 40',
  );
  await expect(meter.getByRole('meter', { name: 'Tokens' })).toHaveAttribute(
    'aria-valuetext',
    '2k of 4M',
  );
  // Context: the latest request's prompt, against where the conversation gets summarized.
  await expect(meter.getByRole('meter', { name: 'Context' })).toHaveAttribute(
    'aria-valuetext',
    '1k of 150k',
  );
  await expect(meter).toContainText('Long conversations are summarized at 150k tokens.');
  await expect(meter.getByRole('meter', { name: 'Today' })).toHaveAttribute(
    'aria-valuetext',
    /of \$10$/,
  );
  await expect(meter.locator('.meter-row[data-level="ok"]')).toHaveCount(5);
  await expect(meter.locator('.meter-split')).toContainText('Output');
  await button.click();
  await expect(meter).toBeHidden();

  // Settings → Agent: 30 days, today last, with a table view.
  await page.getByRole('button', { name: 'Settings' }).click();
  const chart = page.locator('.spend');
  await expect(chart.locator('.spend-col')).toHaveCount(30);
  await expect(chart.locator('.spend-col').last()).toHaveAttribute(
    'aria-label',
    /: (<)?\$0\.\d\d$/,
  );
  await chart.locator('.spend-col').last().hover();
  await expect(chart.locator('.spend-tip')).toBeVisible();
  await chart.getByText('Show as table').click();
  await expect(chart.locator('tbody tr')).toHaveCount(30);
  const today = new Date().toISOString().slice(0, 10);
  await expect(chart.locator('tbody tr').first().locator('td').first()).toHaveText(today);
});

test('while a new conversation opens, the mode picker and Send wait for it', async ({ page }) => {
  await login(page);
  await openAgent(page);
  const picker = page.locator('.agent-sessionbar select');
  const mode = page.getByLabel('Agent mode', { exact: true });
  const first = await picker.inputValue();

  // Hold the create request, as a slow connection would.
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/agent/sessions', async (route) => {
    if (route.request().method() === 'POST') await held;
    await route.continue();
  });
  await page.getByLabel('Message to the agent').fill('Change agent.txt now');
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await expect(mode).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'New', exact: true })).toBeDisabled();
  await expect(picker).toBeDisabled();

  release();
  await expect(picker).not.toHaveValue(first);
  await expect(mode).toBeEnabled();
  await mode.selectOption('plan');
  await expect(transcript(page)).toContainText('Mode: Plan');
  await page.unroute('**/api/agent/sessions');

  // The change went to the new conversation; the first one kept its mode.
  const second = await picker.inputValue();
  const list = await page.request.get('/api/agent/sessions');
  const { sessions } = (await list.json()) as { sessions: { id: string; mode: string }[] };
  expect(sessions.find((s) => s.id === second)?.mode).toBe('plan');
  expect(sessions.find((s) => s.id === first)?.mode).not.toBe('plan');
});

test('agent replies are formatted Markdown, with safe links and no remote images', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const imageRequests: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('img.example.test')) imageRequests.push(r.url());
  });
  await login(page);
  await openAgent(page);
  await ask(page, 'Show me formatting');
  const reply = transcript(page).locator('.agent-msg.assistant').last();
  await expect(reply.locator('h2')).toHaveText('Summary');
  await expect(reply.locator('strong')).toHaveText('what changed');
  await expect(reply.locator('em')).toHaveText('care');
  await expect(reply.locator('ul').first().locator('li')).toHaveCount(2);
  await expect(reply.locator('ol li')).toHaveCount(2);
  await expect(reply.locator('input[type=checkbox]')).toHaveCount(2);
  await expect(reply.locator('table tbody tr')).toHaveCount(2);
  await expect(reply.locator('th').nth(1)).toHaveText('Lines');
  await expect(reply.locator('blockquote')).toHaveText('A quoted line.');
  await expect(reply).not.toContainText('**');
  await expect(reply).not.toContainText('| ---');

  // Code: language label, editor colors, Copy.
  const block = reply.locator('.agent-codeblock');
  await expect(block.locator('.agent-codeblock-head')).toContainText('TypeScript');
  await expect(block.locator('.tok-keyword').first()).toHaveText('const');
  await expect(block.locator('.tok-comment')).toHaveText('// the answer');
  await block.getByRole('button', { name: 'Copy' }).click();
  await expect(block.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'const answer: number = 42; // the answer',
  );

  // Links: web links open in a new tab, javascript: is plain text, the image is not loaded.
  const docs = reply.getByRole('link', { name: 'the docs' });
  await expect(docs).toHaveAttribute('href', 'https://example.com/docs');
  await expect(docs).toHaveAttribute('target', '_blank');
  await expect(docs).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(reply.getByRole('link', { name: 'bad' })).toHaveCount(0);
  await expect(reply).toContainText('bad');
  await expect(reply.locator('img')).toHaveCount(0);
  await expect(reply.locator('.agent-md-image')).toContainText('image: chart (img.example.test)');
  expect(imageRequests).toEqual([]);

  // Copy reply gives the Markdown as written.
  await reply.getByRole('button', { name: 'Copy reply' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('## Summary');

  // A file path in inline code opens that file in the editor.
  await reply.getByRole('button', { name: 'agent.txt:2' }).click();
  await expect(page.locator('.editor-pane .crumbs')).toHaveText('agent.txt');
});

test('phone layout: formatted replies fit the screen @phone', async ({ page }) => {
  await login(page);
  await page.locator('.bottomnav').getByRole('button', { name: /Agent/ }).tap();
  await newConversation(page);
  await page.getByLabel('Message to the agent').fill('Show me formatting on the phone');
  await page.getByRole('button', { name: 'Send' }).tap();
  const reply = transcript(page).locator('.agent-msg.assistant').last();
  await expect(reply.locator('table')).toBeVisible();
  await expect(reply.locator('.agent-codeblock .tok-keyword').first()).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const box = await reply.boundingBox();
  const width = page.viewportSize()!.width;
  expect(box!.x + box!.width).toBeLessThanOrEqual(width);
});

test('phone layout: a diff in an approval scrolls inside its box @phone', async ({ page }) => {
  await login(page);
  await page.locator('.bottomnav').getByRole('button', { name: /Agent/ }).tap();
  await newConversation(page);
  await page.getByLabel('Message to the agent').fill('Write a wide file');
  await page.getByRole('button', { name: 'Send' }).tap();
  const row = toolRow(page, 'Write');
  await expect(row.locator('.agent-tool-status')).toHaveText('Waiting for you');
  const diff = row.locator('.agent-diff');
  await expect(diff.locator('.chip')).toHaveText('New file');
  await expect(diff.locator('.agent-diff-stat')).toHaveText('+3 −0');
  const body = diff.locator('.agent-diff-body');
  const inner = await body.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(inner).toBeGreaterThan(0);
  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(pageOverflow).toBeLessThanOrEqual(0);
  await row.getByRole('button', { name: 'Deny' }).tap();
  await expect(row.locator('.agent-tool-status')).toHaveText('Declined');
  expect(() => readWorkspace('wide.txt')).toThrow();
});

test('phone layout: the agent controls line up and are big enough to tap @phone', async ({
  page,
}) => {
  await login(page);
  await page.locator('.bottomnav').getByRole('button', { name: /Agent/ }).tap();
  await newConversation(page);
  const model = await rect(page.getByLabel('Agent model', { exact: true }));
  const effort = await rect(page.getByLabel('Agent effort', { exact: true }));
  const mode = await rect(page.getByLabel('Agent mode', { exact: true }));
  const send = await rect(page.getByRole('button', { name: 'Send' }));
  // Model and Effort share a row; Mode starts under Model; Send sits on Mode's row.
  expect(Math.abs(model.y - effort.y)).toBeLessThan(1);
  expect(mode.y).toBeGreaterThanOrEqual(model.y + model.height);
  expect(Math.abs(mode.x - model.x)).toBeLessThan(1);
  expect(Math.abs(send.y + send.height - (mode.y + mode.height))).toBeLessThan(1);
  // The model's name and prices fit in its select.
  const fits = await page.getByLabel('Agent model', { exact: true }).evaluate((el) => {
    const s = el as HTMLSelectElement;
    const ctx = document.createElement('canvas').getContext('2d')!;
    const cs = getComputedStyle(s);
    ctx.font = `${cs.fontSize} ${cs.fontFamily}`;
    const text = ctx.measureText(s.selectedOptions[0]?.text ?? '').width;
    return text + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) <= s.clientWidth;
  });
  expect(fits).toBe(true);

  // Touch targets are at least 44px tall, and text is 16px so iOS does not zoom on focus.
  for (const l of [
    page.getByRole('button', { name: 'New', exact: true }),
    page.getByRole('button', { name: 'Conversation actions' }),
    page.getByRole('button', { name: 'Send' }),
    page.getByLabel('Agent session'),
    page.getByLabel('Agent model', { exact: true }),
  ]) {
    expect((await rect(l)).height).toBeGreaterThanOrEqual(44);
  }
  const fontSize = (l: Locator) => l.evaluate((el) => getComputedStyle(el).fontSize);
  expect(await fontSize(page.getByLabel('Message to the agent'))).toBe('16px');
  expect(await fontSize(page.getByLabel('Agent mode', { exact: true }))).toBe('16px');

  // While the keyboard is open, the pickers step aside; the box and Send stay.
  await page.evaluate(() => document.documentElement.classList.add('keyboard-open'));
  await expect(page.getByLabel('Agent model', { exact: true })).toBeHidden();
  await expect(page.getByLabel('Agent mode', { exact: true })).toBeHidden();
  await expect(page.getByLabel('Message to the agent')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  await page.evaluate(() => document.documentElement.classList.remove('keyboard-open'));
  await expect(page.getByLabel('Agent mode', { exact: true })).toBeVisible();

  // Rename and Delete are in the ⋯ menu.
  await page.getByRole('button', { name: 'Conversation actions' }).tap();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem')).toHaveText(['File changes', 'Rename', 'Delete']);
  await menu.getByRole('menuitem', { name: 'Rename' }).tap();
  const dialog = page.getByRole('dialog', { name: 'Rename session' });
  await dialog.getByRole('textbox').fill('Phone chat');
  await dialog.getByRole('button', { name: 'Rename' }).tap();
  await expect(page.getByLabel('Agent session').locator('option:checked')).toHaveText('Phone chat');
});

test('phone layout: with a long diff, Approve and Deny stay in view @phone', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 640 });
  await login(page);
  await page.locator('.bottomnav').getByRole('button', { name: /Agent/ }).tap();
  await newConversation(page);
  await page.getByLabel('Message to the agent').fill('Write a long file');
  await page.getByRole('button', { name: 'Send' }).tap();
  const row = toolRow(page, 'Write');
  await expect(row.locator('.agent-tool-status')).toHaveText('Waiting for you');
  await expect(row.locator('.agent-diff-stat')).toHaveText('+80 −0');
  const deny = row.getByRole('button', { name: 'Deny' });
  expect((await rect(deny)).height).toBeGreaterThanOrEqual(44);

  // The card is taller than the transcript. Scroll to its top: the buttons are still in view.
  const area = await rect(transcript(page));
  expect((await rect(row)).height).toBeGreaterThan(area.height);
  await row.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const head = await rect(row.locator('.agent-tool-head'));
  expect(head.y).toBeGreaterThanOrEqual(area.y - 1);
  const b = await rect(deny);
  expect(b.y).toBeGreaterThanOrEqual(area.y);
  expect(b.y + b.height).toBeLessThanOrEqual(area.y + area.height + 1);
  await deny.tap();
  await expect(row.locator('.agent-tool-status')).toHaveText('Declined');
  expect(() => readWorkspace('long.txt')).toThrow();
});

test('phone layout: the agent is one of the views @phone', async ({ page }) => {
  await login(page);
  await page.locator('.bottomnav').getByRole('button', { name: /Agent/ }).tap();
  await expect(page.getByRole('heading', { name: 'Agent' })).toBeVisible();
  await expect(page.locator('.editor')).toBeHidden();
  await page.getByLabel('Message to the agent').fill('Hello from the phone');
  await page.getByRole('button', { name: 'Send' }).tap();
  await expect(transcript(page)).toContainText('Hi! The phone layout works.');
});

test('phone layout: one view at a time with a bottom bar @phone', async ({ page }) => {
  await login(page);
  const nav = page.locator('.bottomnav');
  await expect(nav).toBeVisible();
  await treeItem(page, 'hello.txt').tap();
  await expect(page.locator('.editor-pane .crumbs')).toHaveText(/hello\.txt$/);
  await expect(page.locator('.sidebar')).toBeHidden();
  await nav.getByRole('button', { name: /Terminal/ }).tap();
  await expect(page.locator('.terminal-panel')).toBeVisible();
  await nav.getByRole('button', { name: /Files/ }).tap();
  await expect(treeItem(page, 'hello.txt')).toBeVisible();
});

/** Code execution on and the "flow" folder trusted for `body`; both put back afterwards. */
async function withFlowTrust(page: Page, body: () => Promise<void>, trust = true) {
  const headers = { 'x-requested-with': 'mindxyz' };
  const values = (await (await page.request.get('/api/code/settings')).json()).values;
  try {
    await page.request.put('/api/code/settings', {
      headers,
      data: { ...values, codeExecution: true },
    });
    if (trust) {
      await page.request.put('/api/code/trust', {
        headers,
        data: { project: 'flow', trusted: true },
      });
    }
    await body();
  } finally {
    await page.request.put('/api/code/trust', {
      headers,
      data: { project: 'flow', trusted: false },
    });
    await page.request.put('/api/code/settings', { headers, data: values });
  }
}

test('function flow: record an app, see its calls in order, open the code, the possible flow', async ({
  page,
}) => {
  await login(page);
  await page.getByRole('button', { name: 'Function flow' }).click();
  const pane = page.locator('.flow-pane');
  await expect(pane).toContainText('See how your app runs');
  await pane.getByLabel('Command to record').fill('node app.mjs');
  await pane.getByLabel('Folder to run in').fill('flow');
  // Code execution is off: recording says what it needs.
  const note = page.getByRole('status', { name: 'Recording needs trust' });
  await expect(note).toContainText('Let MindXYZ run project code');

  await withFlowTrust(
    page,
    async () => {
      // On again: the folder still needs trusting, from the note.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(note).toContainText('Trust flow');
      await note.getByRole('button', { name: 'Trust flow' }).click();
      await expect(note).toHaveCount(0);

      await pane.getByRole('button', { name: '● Record' }).click();
      const graph = pane.locator('.flow-graph svg');
      const node = (name: string) => graph.locator(`.flow-node[data-fn="${name}"]`);
      await expect(node('leaf')).toBeVisible({ timeout: 20_000 });
      await expect(pane.locator('.flow-summary')).toContainText('Finished');
      await expect(node('main')).toContainText('×1');
      await expect(node('mid')).toContainText('×5');
      await expect(node('leaf')).toContainText('×10');
      // Start to end, left to right.
      const x = async (name: string) => (await node(name).boundingBox())!.x;
      expect(await x('main')).toBeLessThan(await x('mid'));
      expect(await x('mid')).toBeLessThan(await x('leaf'));
      await expect(pane.locator('.flow-legend')).toContainText('app.mjs');
      await expect(pane.locator('.flow-timeline canvas')).toBeVisible();

      // A box's details: where it is, who called it.
      await node('leaf').click();
      const details = pane.getByRole('complementary', { name: 'Selected function' });
      await expect(details).toContainText('flow/app.mjs:1');
      await expect(details.locator('.flow-numbers')).toContainText('10');
      await expect(details.getByRole('button', { name: 'mid' })).toBeVisible();

      // The same as text.
      await pane.getByRole('tab', { name: 'Tree' }).click();
      // (The tree lists what the timeline sampled: main is always there, quick calls may not be.)
      await expect(pane.getByRole('tree', { name: 'Call tree' })).toContainText('Calls');
      await expect(pane.getByRole('treeitem').filter({ hasText: 'main' }).first()).toBeVisible();
      await pane.getByRole('tab', { name: 'Graph' }).click();

      // Open goes to the code; the Flow tab stays.
      await details.getByRole('button', { name: 'Open' }).click();
      await expect(page.locator('.editor-pane .crumbs')).toHaveText('flow/app.mjs');
      await expect(page.locator('.cm-activeLine')).toContainText('function leaf');
      await expect(page.getByRole('tab', { name: /Flow/ })).toBeVisible();

      // The possible flow from main, from the code graph: nothing runs.
      await page.locator('.cm-content').getByText('function main()').click();
      await page.getByRole('button', { name: 'Show call flow' }).click();
      await expect(pane.locator('.flow-summary')).toContainText('Possible');
      await expect(node('mid')).toBeVisible();
      await expect(graph.locator('.flow-edge.possible').first()).toBeAttached();
      expect(await x('main')).toBeLessThan(await x('leaf'));

      // The recording is still in the list, and can be deleted.
      const show = pane.getByLabel('Flow to show');
      await show.selectOption({ label: await show.locator('optgroup option').first().innerText() });
      await expect(pane.locator('.flow-summary')).toContainText('Finished');
      await pane.getByRole('button', { name: 'Delete' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
      await expect(pane.getByLabel('Flow to show')).not.toContainText('node app.mjs');
    },
    false,
  );
});

test('function flow on a phone: the tree, no sideways scroll @phone', async ({ page }) => {
  await login(page);
  await withFlowTrust(page, async () => {
    await page.locator('.topbar').getByRole('button', { name: 'Function flow' }).tap();
    const pane = page.locator('.flow-pane');
    await expect(pane).toBeVisible();
    await pane.getByLabel('Command to record').fill('node app.mjs');
    await pane.getByLabel('Folder to run in').fill('flow');
    await expect(page.getByRole('status', { name: 'Recording needs trust' })).toHaveCount(0);
    await pane.getByRole('button', { name: '● Record' }).tap();
    // Narrow screens start on the tree.
    await expect(pane.getByRole('treeitem').filter({ hasText: 'main' }).first()).toBeVisible({
      timeout: 20_000,
    });
    await expect(pane.getByRole('tab', { name: 'Tree' })).toHaveAttribute('aria-selected', 'true');
    await pane.getByRole('treeitem').filter({ hasText: 'main' }).first().click();
    await expect(pane.getByRole('complementary', { name: 'Selected function' })).toBeVisible();
    const scroll = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      window.innerWidth,
    ]);
    expect(scroll[0]).toBeLessThanOrEqual(scroll[1]!);
    await pane.getByRole('tab', { name: 'Graph' }).tap();
    await expect(pane.locator('.flow-node[data-fn="main"]')).toBeVisible();
    const after = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(after).toBeLessThanOrEqual(scroll[1]!);
    // Clean up this recording.
    await pane.getByRole('button', { name: 'Delete' }).tap();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).tap();
  });
});
