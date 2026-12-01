#!/usr/bin/env node
// Removes the bundled language servers from a deployed server (`pnpm deploy --prod` output):
// the servers themselves and every package only they need. MindXYZ then uses servers found on
// PATH, or none. Used by deploy/Dockerfile (LANGUAGE_SERVERS=none) and deploy/install.sh
// (--no-language-servers).
//
//   node deploy/prune-language-servers.mjs <app folder with node_modules> [--dry-run]
//
// pnpm's layout: node_modules/<name> links to node_modules/.pnpm/<id>/node_modules/<name>, and a
// package's dependencies are the other entries of its node_modules/.pnpm/<id>/node_modules.
import { lstatSync, readdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

/** The language server packages (see packages/server/src/lsp/servers.ts). */
const SERVERS = [
  'typescript-language-server',
  'typescript',
  'pyright',
  'vscode-langservers-extracted',
  'yaml-language-server',
  'bash-language-server',
  'dockerfile-language-server-nodejs',
];

const [appDir, flag] = process.argv.slice(2);
if (!appDir) {
  process.stderr.write('usage: prune-language-servers.mjs <app folder> [--dry-run]\n');
  process.exit(2);
}
const dryRun = flag === '--dry-run';
const top = path.resolve(appDir, 'node_modules');
const store = path.join(top, '.pnpm');

/** Entries of a node_modules folder, scoped packages included: [name, path]. */
function entries(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === '.pnpm' || name === '.bin' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (name.startsWith('@')) {
      for (const sub of readdirSync(p)) out.push([`${name}/${sub}`, path.join(p, sub)]);
    } else out.push([name, p]);
  }
  return out;
}

/** The store id (".pnpm/<id>") a package folder or link belongs to. */
function idOf(p) {
  let real;
  try {
    real = realpathSync(p);
  } catch {
    return null;
  }
  const rel = path.relative(store, real);
  return rel.startsWith('..') ? null : rel.split(path.sep)[0];
}

/** Store id -> the ids it depends on. */
const graph = new Map();
for (const id of readdirSync(store)) {
  const nm = path.join(store, id, 'node_modules');
  let deps = [];
  try {
    deps = entries(nm)
      .map(([, p]) => idOf(p))
      .filter((d) => d && d !== id);
  } catch {
    /* not a package folder */
  }
  graph.set(id, deps);
}

const reach = (roots) => {
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const id = stack.pop();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    stack.push(...(graph.get(id) ?? []));
  }
  return seen;
};

const roots = entries(top);
const serverRoots = roots.filter(([name]) => SERVERS.includes(name));
const keep = reach(roots.filter(([name]) => !SERVERS.includes(name)).map(([, p]) => idOf(p)));
const remove = [...reach(serverRoots.map(([, p]) => idOf(p)))].filter((id) => !keep.has(id));

const size = (p) => {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  return readdirSync(p).reduce((n, e) => n + size(path.join(p, e)), 0);
};
let bytes = 0;
for (const id of remove) {
  const p = path.join(store, id);
  bytes += size(p);
  if (!dryRun) rmSync(p, { recursive: true, force: true });
}
for (const [name, p] of serverRoots) {
  if (!dryRun) rmSync(p, { recursive: true, force: true });
  // Their command-line links, if any.
  const bin = path.join(top, '.bin');
  try {
    for (const b of readdirSync(bin)) {
      const target = path.join(bin, b);
      try {
        if (readlinkSync(target).includes(name) && !dryRun) rmSync(target, { force: true });
      } catch {
        /* not a link */
      }
    }
  } catch {
    /* no .bin */
  }
}
process.stdout.write(
  `${dryRun ? 'Would remove' : 'Removed'} ${serverRoots.length} language servers and ` +
    `${remove.length} packages only they use: ${Math.round(bytes / 1024 / 1024)} MB.\n`,
);
