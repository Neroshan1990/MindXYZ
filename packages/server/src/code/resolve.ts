import path from 'node:path';
import type { CodeLanguage } from '@mindxyz/shared';

/**
 * Where an import points in the workspace: a file, or for Go a package folder. Only what can be
 * found from the paths and the projects' own manifests (package.json names, go.mod modules,
 * Cargo.toml crates); libraries outside the workspace resolve to null.
 */

export interface ResolveContext {
  files: ReadonlySet<string>;
  /** Folders holding at least one file. */
  dirs: ReadonlySet<string>;
  /** package.json "name" → its folder ('' for the root). */
  packages: ReadonlyMap<string, string>;
  /** go.mod "module" → its folder. */
  goModules: ReadonlyMap<string, string>;
  /** Folders with a Cargo.toml. */
  crates: readonly string[];
}

export function buildContext(
  files: readonly string[],
  manifests: { packages: Map<string, string>; goModules: Map<string, string> },
): ResolveContext {
  const dirs = new Set<string>();
  const crates: string[] = [];
  for (const f of files) {
    let d = path.posix.dirname(f);
    while (d !== '.' && !dirs.has(d)) {
      dirs.add(d);
      d = path.posix.dirname(d);
    }
    if (f === 'Cargo.toml') crates.push('');
    else if (f.endsWith('/Cargo.toml')) crates.push(path.posix.dirname(f));
  }
  return { files: new Set(files), dirs, ...manifests, crates };
}

/** Manifests to read for resolving: package.json and go.mod files. */
export const isManifest = (f: string) =>
  f === 'package.json' || f.endsWith('/package.json') || f === 'go.mod' || f.endsWith('/go.mod');

/** Reads the names a manifest declares. */
export function readManifest(
  file: string,
  text: string,
  into: { packages: Map<string, string>; goModules: Map<string, string> },
) {
  const dir = path.posix.dirname(file) === '.' ? '' : path.posix.dirname(file);
  if (file.endsWith('package.json')) {
    try {
      const name = (JSON.parse(text) as { name?: unknown }).name;
      if (typeof name === 'string' && name) into.packages.set(name, dir);
    } catch {
      // not JSON: ignore
    }
  } else {
    const m = /^\s*module\s+(\S+)/m.exec(text);
    if (m) into.goModules.set(m[1]!, dir);
  }
}

const join = (...parts: string[]) => {
  const p = path.posix.normalize(path.posix.join(...parts));
  return p === '.' ? '' : p.replace(/^\.\//, '');
};
const inside = (p: string) => !p.startsWith('../') && p !== '..';

const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];
const JS_SWAP: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

function jsFile(ctx: ResolveContext, base: string): string | null {
  if (!inside(base)) return null;
  if (ctx.files.has(base)) return base;
  const ext = path.posix.extname(base);
  for (const swap of JS_SWAP[ext] ?? []) {
    const p = base.slice(0, -ext.length) + swap;
    if (ctx.files.has(p)) return p;
  }
  for (const e of JS_EXTS) if (ctx.files.has(base + e)) return base + e;
  for (const e of JS_EXTS)
    if (ctx.files.has(join(base, `index${e}`))) return join(base, `index${e}`);
  return null;
}

/** The only file ending with this path, or null when none or several do. */
function bySuffix(ctx: ResolveContext, suffix: string): string | null {
  let found: string | null = null;
  for (const f of ctx.files) {
    if (f === suffix || f.endsWith(`/${suffix}`)) {
      if (found) return null;
      found = f;
    }
  }
  return found;
}

export function resolveImport(
  from: string,
  spec: string,
  language: CodeLanguage,
  ctx: ResolveContext,
): string | null {
  const dir = path.posix.dirname(from) === '.' ? '' : path.posix.dirname(from);
  switch (language) {
    case 'typescript':
    case 'javascript': {
      if (spec.startsWith('.')) return jsFile(ctx, join(dir, spec));
      // A workspace package by name: "@scope/pkg" or "@scope/pkg/sub".
      const parts = spec.split('/');
      const nameLen = spec.startsWith('@') ? 2 : 1;
      const pkgDir = ctx.packages.get(parts.slice(0, nameLen).join('/'));
      if (pkgDir === undefined) return null;
      const sub = parts.slice(nameLen).join('/');
      if (sub) return jsFile(ctx, join(pkgDir, sub)) ?? jsFile(ctx, join(pkgDir, 'src', sub));
      return jsFile(ctx, join(pkgDir, 'src/index')) ?? jsFile(ctx, join(pkgDir, 'index'));
    }
    case 'python': {
      const dots = /^\.*/.exec(spec)![0].length;
      const mod = spec.slice(dots).split('.').filter(Boolean).join('/');
      const candidates = (base: string) =>
        mod
          ? [`${join(base, mod)}.py`, join(base, mod, '__init__.py')]
          : [join(base, '__init__.py')];
      if (dots) {
        let base = dir;
        for (let i = 1; i < dots; i++)
          base = path.posix.dirname(base) === '.' ? '' : path.posix.dirname(base);
        return candidates(base).find((c) => inside(c) && ctx.files.has(c)) ?? null;
      }
      if (!mod) return null;
      return bySuffix(ctx, `${mod}.py`) ?? bySuffix(ctx, `${mod}/__init__.py`);
    }
    case 'go': {
      for (const [module, modDir] of ctx.goModules) {
        if (spec === module || spec.startsWith(`${module}/`)) {
          const p = join(modDir, spec.slice(module.length).replace(/^\//, ''));
          return ctx.dirs.has(p) || p === modDir ? p : null;
        }
      }
      return null;
    }
    case 'rust': {
      const rsFile = (base: string) =>
        [`${base}.rs`, join(base, 'mod.rs')].find((c) => inside(c) && ctx.files.has(c)) ?? null;
      const stem = path.posix.basename(from, '.rs');
      // A file's own module folder: lib.rs, main.rs and mod.rs own their folder; a.rs owns a/.
      const moduleDir = ['lib', 'main', 'mod'].includes(stem) ? dir : join(dir, stem);
      if (spec.startsWith('mod ')) return rsFile(join(moduleDir, spec.slice(4)));
      const parts = spec.split('::').filter(Boolean);
      let base: string;
      if (parts[0] === 'crate') {
        const crate = ctx.crates
          .filter((c) => c === '' || from.startsWith(`${c}/`))
          .sort((a, b) => b.length - a.length)[0];
        base = join(crate ?? '', 'src');
      } else if (parts[0] === 'self') base = moduleDir;
      else if (parts[0] === 'super') base = path.posix.dirname(moduleDir);
      else return null; // another crate
      const rest = parts.slice(1);
      // Longest module path first: crate::a::b::Item may be a/b.rs (b a module) or a.rs (b an item).
      for (let n = rest.length; n > 0; n--) {
        const hit = rsFile(join(base, ...rest.slice(0, n)));
        if (hit) return hit;
      }
      // Only an item: it is in the module's own file.
      if (parts[0] === 'self') return from;
      if (parts[0] === 'super') return rsFile(base);
      return [join(base, 'lib.rs'), join(base, 'main.rs')].find((c) => ctx.files.has(c)) ?? null;
    }
    case 'java': {
      if (spec.endsWith('.*')) return null;
      return bySuffix(ctx, `${spec.replaceAll('.', '/')}.java`);
    }
    case 'cpp': {
      const local = join(dir, spec);
      if (inside(local) && ctx.files.has(local)) return local;
      return bySuffix(ctx, spec);
    }
    default:
      return null;
  }
}
