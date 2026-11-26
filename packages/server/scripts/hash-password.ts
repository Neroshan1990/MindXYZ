/**
 * Prints an argon2id hash for AUTH_PASSWORD_HASH.
 *   pnpm hash-password                  (dev; prompts twice, input hidden)
 *   node dist/hash-password.js          (production build)
 *   echo -n 'secret' | node dist/hash-password.js --raw   (hash only, for scripts)
 */
import { createInterface } from 'node:readline';
import { hash } from '@node-rs/argon2';

async function readHidden(prompt: string): Promise<string> {
  process.stderr.write(prompt);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stderr.write('\n');
          return resolve(value);
        }
        if (c === '\u0003') {
          stdin.setRawMode(false);
          return reject(new Error('Cancelled'));
        }
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function readPiped(): Promise<string> {
  const rl = createInterface({ input: process.stdin });
  let all = '';
  for await (const line of rl) all += (all ? '\n' : '') + line;
  return all;
}

async function main() {
  let password: string;
  if (process.stdin.isTTY) {
    // Prompts go to stderr, so `--raw` output can be captured on its own.
    password = await readHidden('Password: ');
    const again = await readHidden('Repeat:   ');
    if (password !== again) throw new Error('Passwords do not match');
  } else {
    password = await readPiped();
  }
  if (password.length < 8) throw new Error('Use at least 8 characters');
  const h = await hash(password);
  // --raw prints only the hash (used by deploy/install.sh).
  if (process.argv.includes('--raw')) console.log(h);
  else
    console.log(
      '\nAdd this line to your settings file (keep the single quotes), e.g.' +
        ` ~/.config/mindxyz/dev.env:\nAUTH_PASSWORD_HASH='${h}'`,
    );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
