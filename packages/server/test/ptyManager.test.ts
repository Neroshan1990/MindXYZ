import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '@mindxyz/shared';
import { PtyManager, shellEnv, type Subscriber } from '../src/terminal/ptyManager';
import { tempDir } from './helpers';

/** Collects messages and lets a test wait for output matching a pattern. */
function collector(): Subscriber & {
  msgs: ServerMessage[];
  output: () => string;
  waitFor: (re: RegExp, ms?: number) => Promise<string>;
} {
  const msgs: ServerMessage[] = [];
  const output = () => msgs.map((m) => (m.type === 'term:data' ? m.data : '')).join('');
  return {
    msgs,
    backlog: 0,
    send: (m) => msgs.push(m),
    output,
    waitFor: async (re, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (re.test(output())) return output();
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for ${re}; got: ${JSON.stringify(output().slice(-300))}`);
    },
  };
}

let manager: PtyManager | undefined;
afterEach(() => manager?.dispose());

const root = tempDir();
const make = (extra: Partial<ConstructorParameters<typeof PtyManager>[0]> = {}) =>
  (manager = new PtyManager({ shell: '/bin/bash', ...extra }));
const open = (m: PtyManager, command?: string) =>
  m.create({ cols: 80, rows: 24, cwdAbs: root, cwdRel: '', command });

describe('PtyManager', () => {
  it('runs a shell in the requested folder and streams output', async () => {
    const m = make();
    const id = open(m);
    const c = collector();
    m.attach(id, c);
    m.input(id, 'echo "sum=$((20+22))"; pwd\r');
    const out = await c.waitFor(/sum=42[\s\S]*mindxyz-test-/);
    expect(out).toContain(root);
  });

  it('types the initial command for task terminals', async () => {
    const m = make();
    const id = open(m, 'echo from-command');
    const c = collector();
    m.attach(id, c);
    await c.waitFor(/from-command\r?\n[\s\S]*from-command/); // echoed, then printed
    expect(m.list()[0]).toMatchObject({ id, title: 'echo from-command', exited: false });
  });

  it('replays scrollback to a client that attaches later', async () => {
    const m = make();
    const id = open(m);
    const first = collector();
    m.attach(id, first);
    m.input(id, 'echo replay-me\r');
    await first.waitFor(/replay-me\r?\n/);

    const late = collector();
    m.attach(id, late);
    const replay = late.msgs[0];
    expect(replay).toMatchObject({ type: 'term:data', id, replay: true });
    expect(replay?.type === 'term:data' && replay.data).toContain('replay-me');
  });

  it('caps scrollback at the configured size', async () => {
    const m = make({ scrollbackChars: 2000 });
    const id = open(m);
    const c = collector();
    m.attach(id, c);
    // "DO""NE" prints DONE, so the regex cannot match the echoed command line.
    m.input(id, 'for i in $(seq 1 400); do echo "line-$i"; done; echo "DO""NE"\r');
    await c.waitFor(/\nDONE\r?\n/);
    const late = collector();
    m.attach(id, late);
    const replay = late.msgs[0];
    const data = replay?.type === 'term:data' ? replay.data : '';
    expect(data.length).toBeLessThanOrEqual(2000);
    // Close to the cap: trimming must not throw away whole large chunks.
    expect(data.length).toBeGreaterThan(1000);
    expect(data).toContain('line-400');
    expect(data).not.toContain('line-1\r');
  });

  it('reports exit to subscribers and keeps the exited terminal listed', async () => {
    let changes = 0;
    const m = make({ onChange: () => changes++ });
    const id = open(m);
    const c = collector();
    m.attach(id, c);
    m.input(id, 'exit 3\r');
    await expect.poll(() => c.msgs.find((x) => x.type === 'term:exit')).toMatchObject({ code: 3 });
    expect(m.list()[0]).toMatchObject({ exited: true, exitCode: 3 });
    expect(changes).toBe(1);

    m.kill(id); // removes the exited entry
    expect(m.list()).toEqual([]);
  });

  it('kills a running terminal', async () => {
    const m = make();
    const id = open(m);
    m.kill(id);
    expect(m.size).toBe(0);
  });

  it('kills terminals that stayed unattached past the idle TTL', () => {
    const m = make({ idleTtlMs: 1000 });
    const idle = open(m);
    const watched = open(m);
    m.attach(watched, collector());
    m.sweep(Date.now() + 5000);
    expect(m.list().map((t) => t.id)).toEqual([watched]);
    expect(m.list().some((t) => t.id === idle)).toBe(false);
  });

  it('enforces the maximum number of terminals', () => {
    const m = make({ maxSessions: 2 });
    open(m);
    open(m);
    expect(() => open(m)).toThrow(/Too many terminals/);
  });
});

describe('shellEnv', () => {
  it('drops the server secrets and pnpm variables, and sets TERM', () => {
    const env = shellEnv({
      PATH: '/usr/bin',
      HOME: '/home/x',
      SESSION_SECRET: 's',
      AUTH_PASSWORD_HASH: 'h',
      npm_lifecycle_event: 'dev',
      INIT_CWD: '/x',
      NODE_ENV: 'production',
    });
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/x', TERM: 'xterm-256color' });
    expect(Object.keys(env)).not.toEqual(
      expect.arrayContaining([
        'SESSION_SECRET',
        'AUTH_PASSWORD_HASH',
        'npm_lifecycle_event',
        'INIT_CWD',
        'NODE_ENV',
      ]),
    );
    for (const k of [
      'SESSION_SECRET',
      'AUTH_PASSWORD_HASH',
      'npm_lifecycle_event',
      'INIT_CWD',
      'NODE_ENV',
    ]) {
      expect(env[k]).toBeUndefined();
    }
  });

  it('really hides secrets from the shell', async () => {
    const m = make({ env: { ...process.env, SESSION_SECRET: 'top-secret-value' } });
    const id = open(m);
    const c = collector();
    m.attach(id, c);
    m.input(id, 'echo "secret=[$SESSION_SECRET]"\r');
    const out = await c.waitFor(/secret=\[[^\]]*\]\r?\n/);
    expect(out).toMatch(/secret=\[\]/);
    expect(out).not.toContain('top-secret-value');
  });
});
