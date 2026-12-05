// MindXYZ function flow: the Node tracer. Loaded into every Node process of a recording through
// NODE_OPTIONS="--import=<this file>". It profiles the process with the V8 profiler (a sampled
// timeline) and precise coverage (exact call counts), and writes both to MINDXYZ_FLOW_DIR when the
// process ends. Only function names, files, lines, counts and times are written: never arguments,
// return values or variables. It prints nothing and changes nothing else about the process.
import { readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { findSourceMap } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const dir = process.env.MINDXYZ_FLOW_DIR;
const root = process.env.MINDXYZ_FLOW_ROOT;
const intervalUs = Number(process.env.MINDXYZ_FLOW_INTERVAL_US) || 200;

if (dir && root && isMainThread) start();

function start() {
  const session = new Session();
  session.connect();
  // In-thread inspector sessions answer synchronously, so every post below has finished when it
  // returns, and the exit handler can collect results.
  const post = (method, params) => {
    let out = null;
    session.post(method, params, (err, res) => {
      if (!err) out = res;
    });
    return out;
  };
  post('Profiler.enable');
  post('Profiler.setSamplingInterval', { interval: intervalUs });
  post('Profiler.start');
  post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  const startEpochMs = Date.now();

  let written = false;
  const finish = (ended) => {
    if (written) return;
    written = true;
    try {
      const profile = post('Profiler.stop')?.profile ?? null;
      const coverage = post('Profiler.takePreciseCoverage')?.result ?? [];
      post('Profiler.stopPreciseCoverage');
      session.disconnect();
      write(profile, coverage, startEpochMs, ended);
    } catch {
      // Never let the tracer change how the app ends.
    }
  };

  process.on('exit', () => finish('exit'));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const onSignal = () => {
      // The app handles this signal itself: it decides when to exit, and the exit handler writes.
      if (process.listenerCount(sig) > 1) return;
      finish(sig);
      process.removeListener(sig, onSignal);
      process.kill(process.pid, sig); // the default action, as if we were never here
    };
    process.on(sig, onSignal);
  }
}

const insideRoot = (file) =>
  file.startsWith(root + path.sep) && !file.includes(`${path.sep}node_modules${path.sep}`);

/** A profiler URL as a path, or the URL itself for node: and other built-in scripts. */
function fileOf(url) {
  if (!url) return '';
  if (url.startsWith('file:')) {
    try {
      return fileURLToPath(url);
    } catch {
      return url;
    }
  }
  return url;
}

/** Maps generated positions back to the original source when the file has a source map. */
function original(file, line0, col0) {
  if (!file.startsWith('/')) return { file, line: line0 + 1, col: col0 };
  let map;
  try {
    map = findSourceMap(file);
  } catch {
    map = undefined;
  }
  if (!map) return { file, line: line0 + 1, col: col0 };
  const e = map.findEntry(line0, col0);
  if (!e || typeof e.originalLine !== 'number' || !e.originalSource) {
    return { file, line: line0 + 1, col: col0 };
  }
  const src = fileOf(e.originalSource);
  return {
    file: path.isAbsolute(src) ? src : path.resolve(path.dirname(file), src),
    line: e.originalLine + 1,
    col: e.originalColumn,
  };
}

function write(profile, coverage, startEpochMs, ended) {
  const frames = [];
  const frameIndex = new Map();
  const frameOf = (name, file, line, col) => {
    const key = `${name}\0${file}\0${line}\0${col}`;
    let i = frameIndex.get(key);
    if (i === undefined) {
      i = frames.length;
      frames.push([name, file, line, col]);
      frameIndex.set(key, i);
    }
    return i;
  };

  // The profile's call tree: each node's parent and frame, by position.
  const nodeFrame = [];
  const nodeParent = [];
  const position = new Map();
  for (const n of profile?.nodes ?? []) position.set(n.id, position.size);
  for (const n of profile?.nodes ?? []) {
    const cf = n.callFrame;
    const file = fileOf(cf.url);
    const at = insideRoot(file)
      ? original(file, cf.lineNumber, cf.columnNumber)
      : { file, line: cf.lineNumber + 1, col: cf.columnNumber };
    nodeFrame[position.get(n.id)] = frameOf(cf.functionName, at.file, at.line, at.col);
    nodeParent[position.get(n.id)] ??= -1;
    for (const c of n.children ?? []) nodeParent[position.get(c)] = position.get(n.id);
  }

  // Samples, run-length encoded: [node, microseconds, node, microseconds, ...]. An idle server
  // gives long runs of the same sample.
  const samples = [];
  const ids = profile?.samples ?? [];
  const deltas = profile?.timeDeltas ?? [];
  let clock = profile?.startTime ?? 0;
  for (let i = 0; i < ids.length; i++) {
    const node = position.get(ids[i]);
    clock += deltas[i] ?? 0;
    // A sample's delta is the time since the previous one; a sample lasts until the next one.
    const next = i + 1 < ids.length ? clock + (deltas[i + 1] ?? 0) : (profile?.endTime ?? clock);
    const dt = Math.max(0, next - clock);
    const last = samples.length - 2;
    if (last >= 0 && samples[last] === node) samples[last + 1] += dt;
    else samples.push(node, dt);
  }

  // Exact call counts, for functions in the workspace's own files.
  const counts = [];
  const sources = new Map();
  for (const script of coverage) {
    const file = fileOf(script.url);
    if (!insideRoot(file)) continue;
    let text = sources.get(file);
    if (text === undefined) {
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        text = null;
      }
      sources.set(file, text);
    }
    if (text === null || text.length > 8_000_000) continue;
    const lineStarts = [0];
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1))
      lineStarts.push(i + 1);
    for (const fn of script.functions) {
      const range = fn.ranges[0];
      if (!range || range.count === 0) continue;
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= range.startOffset) lo = mid;
        else hi = mid - 1;
      }
      const at = original(file, lo, range.startOffset - lineStarts[lo]);
      counts.push(frameOf(fn.functionName, at.file, at.line, at.col), range.count);
    }
  }

  const durationUs = profile ? Math.max(0, profile.endTime - profile.startTime) : 0;
  const out = {
    v: 1,
    runtime: 'node',
    pid: process.pid,
    ppid: process.ppid,
    main: process.argv[1] ?? '',
    startEpochMs,
    durationMs: durationUs / 1000,
    ended,
    intervalUs,
    frames,
    nodeFrame,
    nodeParent,
    samples,
    counts,
  };
  writeFileSync(path.join(dir, `node-${process.pid}.json`), JSON.stringify(out));
}
