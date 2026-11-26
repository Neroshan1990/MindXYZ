import fs from 'node:fs/promises';
import path from 'node:path';
import type { Task, TaskSource } from '@mindxyz/shared';

/** Folders never scanned for project files. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.gradle',
  '.idea',
  'coverage',
]);

const MAX_DIRS = 40;
const MAX_DEPTH = 2;

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );
const readText = (p: string) => fs.readFile(p, 'utf8').catch(() => null);

/** Folders to inspect: the root plus subfolders up to MAX_DEPTH (monorepo packages, apps/*, ...). */
async function candidateDirs(root: string): Promise<string[]> {
  const out = [root];
  let frontier = [root];
  for (let depth = 0; depth < MAX_DEPTH && out.length < MAX_DIRS; depth++) {
    const next: string[] = [];
    for (const dir of frontier) {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        next.push(path.join(dir, e.name));
      }
    }
    for (const d of next.sort()) {
      if (out.length >= MAX_DIRS) break;
      out.push(d);
    }
    frontier = next;
  }
  return out;
}

/** Walk up from `dir` to `root` looking for a lockfile to pick the package manager. */
async function nodeRunner(dir: string, root: string): Promise<string> {
  for (let d = dir; ; d = path.dirname(d)) {
    if (await exists(path.join(d, 'pnpm-lock.yaml'))) return 'pnpm';
    if (await exists(path.join(d, 'yarn.lock'))) return 'yarn';
    if ((await exists(path.join(d, 'bun.lockb'))) || (await exists(path.join(d, 'bun.lock'))))
      return 'bun';
    if (await exists(path.join(d, 'package-lock.json'))) return 'npm';
    if (d === root || path.dirname(d) === d) return 'npm';
  }
}

/** Targets defined in a Makefile (skips special, pattern and variable-assignment lines). */
export function parseMakeTargets(text: string): string[] {
  const targets = new Set<string>();
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9][A-Za-z0-9_.\-/]*)\s*:(?![=:])/.exec(line);
    if (m && !m[1]!.includes('%')) targets.add(m[1]!);
  }
  return [...targets];
}

export async function detectTasks(root: string): Promise<Task[]> {
  const tasks: Task[] = [];
  const dirs = await candidateDirs(root);

  for (const dir of dirs) {
    const rel = path.relative(root, dir).split(path.sep).join('/');
    const add = (source: TaskSource, label: string, command: string, detail?: string) =>
      tasks.push({ id: `${rel}:${source}:${label}`, label, command, cwd: rel, source, detail });

    // npm / pnpm / yarn / bun scripts
    const pkgText = await readText(path.join(dir, 'package.json'));
    if (pkgText) {
      try {
        const pkg = JSON.parse(pkgText) as { scripts?: Record<string, string> };
        const runner = await nodeRunner(dir, root);
        for (const [name, body] of Object.entries(pkg.scripts ?? {})) {
          add('npm', name, `${runner} run ${name}`, body);
        }
      } catch {
        /* invalid package.json */
      }
    }

    // make
    for (const name of ['Makefile', 'makefile', 'GNUmakefile']) {
      const text = await readText(path.join(dir, name));
      if (text === null) continue;
      for (const t of parseMakeTargets(text)) add('make', t, `make ${t}`);
      break;
    }

    // Gradle
    if (
      (await exists(path.join(dir, 'build.gradle'))) ||
      (await exists(path.join(dir, 'build.gradle.kts'))) ||
      (await exists(path.join(dir, 'settings.gradle'))) ||
      (await exists(path.join(dir, 'settings.gradle.kts')))
    ) {
      const g = (await exists(path.join(dir, 'gradlew'))) ? './gradlew' : 'gradle';
      for (const t of ['build', 'test', 'clean', 'tasks']) add('gradle', t, `${g} ${t}`);
    }

    // Maven
    if (await exists(path.join(dir, 'pom.xml'))) {
      const m = (await exists(path.join(dir, 'mvnw'))) ? './mvnw' : 'mvn';
      for (const t of ['package', 'test', 'clean install']) add('maven', t, `${m} ${t}`);
    }

    // Cargo
    if (await exists(path.join(dir, 'Cargo.toml'))) {
      for (const t of ['build', 'test', 'run', 'clippy']) add('cargo', t, `cargo ${t}`);
    }

    // Go
    if (await exists(path.join(dir, 'go.mod'))) {
      add('go', 'build', 'go build ./...');
      add('go', 'test', 'go test ./...');
      add('go', 'run', 'go run .');
    }

    // Python
    const pyproject = await readText(path.join(dir, 'pyproject.toml'));
    if (pyproject !== null) {
      if (await exists(path.join(dir, 'uv.lock'))) {
        add('python', 'sync', 'uv sync');
        add('python', 'test', 'uv run pytest');
      } else if (/^\[tool\.poetry\]/m.test(pyproject)) {
        add('python', 'install', 'poetry install');
        add('python', 'test', 'poetry run pytest');
      } else {
        add('python', 'install', 'pip install -e .');
        add('python', 'test', 'python -m pytest');
      }
    }

    // Docker Compose
    for (const name of [
      'compose.yaml',
      'compose.yml',
      'docker-compose.yml',
      'docker-compose.yaml',
    ]) {
      if (!(await exists(path.join(dir, name)))) continue;
      add('compose', 'up', 'docker compose up -d');
      add('compose', 'down', 'docker compose down');
      add('compose', 'logs', 'docker compose logs -f --tail=100');
      break;
    }

    // CMake
    if (await exists(path.join(dir, 'CMakeLists.txt'))) {
      add('cmake', 'configure', 'cmake -S . -B build');
      add('cmake', 'build', 'cmake --build build');
    }
  }
  return tasks;
}
