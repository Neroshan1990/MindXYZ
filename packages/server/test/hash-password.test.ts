import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verify } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';

// The bundled script servers use to set a password (deploy/install.sh, the Docker image).
const script = fileURLToPath(new URL('../dist/hash-password.js', import.meta.url));

function run(input: string, args: string[] = []) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, [script, ...args], (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin?.end(input);
  });
}

describe.skipIf(!existsSync(script))('dist/hash-password.js (run `pnpm build` first)', () => {
  it('--raw prints only an argon2id hash that verifies', async () => {
    const res = await run('correct horse battery', ['--raw']);
    expect(res.code).toBe(0);
    const hash = res.stdout.trim();
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(hash.split('\n')).toHaveLength(1);
    expect(await verify(hash, 'correct horse battery')).toBe(true);
  });

  it('prints a ready-to-paste .env line by default', async () => {
    const res = await run('correct horse battery');
    expect(res.stdout).toMatch(/^AUTH_PASSWORD_HASH='\$argon2id\$[^']+'$/m);
  });

  it('rejects passwords shorter than 8 characters', async () => {
    const res = await run('short', ['--raw']);
    expect(res.code).not.toBe(0);
    expect(res.stdout).toBe('');
    expect(res.stderr).toMatch(/at least 8/);
  });
});
