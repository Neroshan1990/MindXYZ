import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';

export interface ShellFile {
  name: string;
  content: string | Uint8Array;
}

/**
 * The precache list and version for a build. The version hashes every file's name and content,
 * so it changes exactly when something the browser caches changes.
 */
export function shellManifest(files: ShellFile[]): { version: string; precache: string[] } {
  const shell = files
    .filter((f) => !f.name.endsWith('.map') && f.name !== 'sw.js')
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const hash = createHash('sha256');
  for (const f of shell) hash.update(f.name).update('\0').update(f.content).update('\0');
  return {
    version: hash.digest('hex').slice(0, 16),
    precache: shell.map((f) => `/${f.name}`),
  };
}

export function renderServiceWorker(
  template: string,
  manifest: { version: string; precache: string[] },
) {
  return template
    .replace("'__VERSION__'", JSON.stringify(manifest.version))
    .replace('self.__PRECACHE__', JSON.stringify(manifest.precache));
}

/** Top-level files in public/ (copied as-is to the build output). */
function publicFiles(dir: string): ShellFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => ({ name: e.name, content: readFileSync(path.join(dir, e.name)) }));
}

/** Emits sw.js with the list of this build's files. Build only; dev runs without a worker. */
export function serviceWorker(): Plugin {
  let root = '';
  let publicDir = '';
  return {
    name: 'mindxyz-service-worker',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      root = config.root;
      publicDir = config.publicDir;
    },
    generateBundle(_options, bundle) {
      const files: ShellFile[] = Object.values(bundle).map((item) => ({
        name: item.fileName,
        content: item.type === 'chunk' ? item.code : item.source,
      }));
      if (!files.some((f) => f.name === 'index.html')) {
        this.error('index.html is not in the bundle; the service worker needs it.');
      }
      const manifest = shellManifest([...files, ...publicFiles(publicDir)]);
      const template = readFileSync(path.join(root, 'pwa/sw.js'), 'utf8');
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: renderServiceWorker(template, manifest),
      });
    },
  };
}
