import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExecResult, TerminalInfo } from '@mindxyz/shared';
import { OutputCapture, cleanTerminalOutput } from '../src/exec';
import { connectWs, startServer, type TestServer } from './helpers';

describe('terminal output cleanup', () => {
  it('removes colors and keeps what a redrawn line ended as', () => {
    expect(cleanTerminalOutput('\x1b[31mred\x1b[0m\r\nok\r\n')).toBe('red\nok\n');
    expect(cleanTerminalOutput('10%\r50%\r100%\r\ndone')).toBe('100%\ndone');
    expect(cleanTerminalOutput('\x1b]0;title\x07plain')).toBe('plain');
  });

  it('keeps the start and the end of long output', () => {
    const cap = new OutputCapture(100);
    cap.push('START\n');
    for (let i = 0; i < 100; i++) cap.push(`line ${i}\n`);
    cap.push('END\n');
    const { output, truncated } = cap.result();
    expect(truncated).toBe(true);
    expect(output.startsWith('START\n')).toBe(true);
    expect(output).toContain('[… output cut …]');
    expect(output.endsWith('END\n')).toBe(true);
    expect(output.length).toBeLessThan(140);
  });

  it('does not mark short output as cut', () => {
    const cap = new OutputCapture(1000);
    cap.push('hello\r\n');
    expect(cap.result()).toEqual({ output: 'hello\n', truncated: false });
  });
});

for (const split of [false, true]) {
  describe(`POST /api/exec (${split ? 'separate workspace host' : 'single process'})`, () => {
    let s: TestServer;
    beforeAll(async () => {
      s = await startServer({ split });
    });
    afterAll(() => s.close());

    const exec = async (body: Record<string, unknown>) => {
      const res = await s.call({ method: 'POST', url: '/api/exec', payload: body });
      return { status: res.statusCode, body: res.json() as ExecResult };
    };

    it('returns the exit code and the output without colors', async () => {
      const { status, body } = await exec({
        command: "printf '\\033[32mgreen\\033[0m\\n'; echo to-stderr >&2; exit 3",
      });
      expect(status).toBe(200);
      expect(body.exitCode).toBe(3);
      expect(body.timedOut).toBe(false);
      expect(body.killed).toBe(false);
      expect(body.output).toContain('green\n');
      expect(body.output).toContain('to-stderr');
      expect(body.output).not.toContain('\x1b');
      expect(body.terminalId).toMatch(/^[0-9a-f]{12}$/);
    });

    it('runs in the requested folder, inside the workspace only', async () => {
      await s.call({
        method: 'POST',
        url: '/api/fs/create',
        payload: { path: 'sub', type: 'dir' },
      });
      const { body } = await exec({ command: 'pwd', cwd: 'sub' });
      expect(body.output.trim().endsWith('/sub')).toBe(true);
      expect((await exec({ command: 'pwd', cwd: '../..' })).status).toBe(403);
    });

    it('stops a command that runs too long', async () => {
      const started = Date.now();
      const { body } = await exec({ command: 'echo started; sleep 30', timeoutSec: 1 });
      expect(body.timedOut).toBe(true);
      expect(body.exitCode).toBeNull();
      expect(body.output).toContain('started');
      expect(Date.now() - started).toBeLessThan(8000);
    });

    it('shows the command as a terminal every client sees, which can be stopped', async () => {
      const ws = await connectWs(s);
      try {
        const pending = exec({ command: 'echo waiting; sleep 30' });
        const isOurs = (t: TerminalInfo) => t.title.startsWith('▶ echo waiting');
        const listed = await ws.next(
          (m) => m.type === 'term:sessions' && (m.sessions as TerminalInfo[]).some(isOurs),
          5000,
        );
        const term = (listed.sessions as TerminalInfo[]).find(isOurs)!;
        ws.send({ type: 'term:kill', id: term.id });
        const { body } = await pending;
        expect(body).toMatchObject({ terminalId: term.id, killed: true, exitCode: null });
      } finally {
        ws.close();
      }
    });

    it('is recorded in the audit log with its command and exit code', async () => {
      await exec({ command: 'exit 7' });
      const res = await s.call({ method: 'GET', url: '/api/audit?limit=5' });
      const entry = (res.json() as { entries: { path: string; detail?: unknown }[] }).entries.find(
        (e) => e.path === '/api/exec',
      );
      expect(entry?.detail).toEqual({ command: 'exit 7', cwd: '', exitCode: 7 });
    });

    it('rejects a missing command', async () => {
      expect((await exec({})).status).toBe(400);
    });
  });
}
