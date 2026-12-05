import { z } from 'zod';

/**
 * Function flow: a recording of which functions an app ran, in what order, how often and for how
 * long. The workspace host runs the command in a terminal with a tracer loaded (Node: a preload
 * using the V8 profiler; Python: sitecustomize with sys.monitoring or sys.setprofile) and turns
 * what the tracers write into the data below. Only function identity, order, counts and times are
 * recorded: never arguments, return values or variables.
 */

export const FLOW_RUNTIMES = ['node', 'python'] as const;
export type FlowRuntime = (typeof FLOW_RUNTIMES)[number];

export const FLOW_RUN_STATES = ['recording', 'done', 'stopped', 'timeout', 'failed'] as const;
export type FlowRunState = (typeof FLOW_RUN_STATES)[number];

/** Recordings kept; older ones are removed. */
export const FLOW_MAX_RUNS = 20;
/** Timeline bars kept per recording (the longest; the call tree still counts the rest). */
export const FLOW_MAX_SPANS = 50_000;
export const FLOW_MAX_MINUTES = 30;

export const FlowRunId = z.string().regex(/^[0-9a-f]{12}$/, 'Not a recording id');

export const FlowStartRequest = z.object({
  command: z
    .string()
    .trim()
    .min(1)
    .max(16 * 1024),
  /** Workspace folder to run in ('' = the workspace root). */
  cwd: z.string().max(4096).default(''),
  /** Stopped after this long (a server runs until stopped). */
  timeoutMin: z.number().int().min(1).max(FLOW_MAX_MINUTES).default(10),
});
export type FlowStartRequest = z.infer<typeof FlowStartRequest>;

/** One traced process (a command can start several: `pnpm run dev` → node). */
export interface FlowProcess {
  pid: number;
  runtime: FlowRuntime;
  /** The script it ran, workspace-relative when it is in the workspace. */
  main: string;
  /** Milliseconds from the start of the recording. */
  startMs: number;
  durationMs: number;
  /** Python: every call. Node: counts are exact, the timeline is sampled. */
  exact: boolean;
  /** Stopped recording calls after the cap (counts may be low). */
  truncated: boolean;
  /** How it ended: exit, or the signal it was stopped with. */
  ended: string;
}

export interface FlowRun {
  id: string;
  command: string;
  cwd: string;
  /** The project the trust check used (the folder with .git, or the top-level folder). */
  project: string;
  startedAt: number;
  durationMs: number | null;
  exitCode: number | null;
  state: FlowRunState;
  terminalId: string | null;
  processes: FlowProcess[];
  /** Distinct functions seen and calls counted (0 while recording). */
  functions: number;
  calls: number;
  error?: string;
}

export const FLOW_FUNCTION_KINDS = ['workspace', 'library', 'runtime'] as const;
export type FlowFunctionKind = (typeof FLOW_FUNCTION_KINDS)[number];

export interface FlowFunction {
  id: number;
  /** As the runtime names it: `area`, `Box.area`, `(top level)`; a package name for libraries. */
  name: string;
  /** Workspace-relative file; '' for libraries and the runtime. */
  path: string;
  /** 1-based line of the definition; 0 when unknown. */
  line: number;
  /** The code index's qualified name for the definition at that line, when it has one. */
  symbol: string | null;
  kind: FlowFunctionKind;
  /** Calls counted (exact for Python, and for Node functions that the profiler saw). */
  calls: number;
  /** Time spent in the function and everything it called; then in itself only. */
  totalMs: number;
  selfMs: number;
}

/** A call from one function to another; `from` -1 is the process starting. */
export interface FlowEdge {
  from: number;
  to: number;
  /**
   * Calls along this edge: exact for Python; for Node, the times the timeline saw it start, or
   * (inferred) the callee's exact count when it has one caller; 0 when not known.
   */
  count: number;
  /**
   * Node: a function too quick for the sampled timeline, whose caller comes from the code graph
   * (a call to it written in a function that also ran).
   */
  inferred?: boolean;
}

/** The call tree: one node per distinct call path. */
export interface FlowTreeNode {
  id: number;
  fn: number;
  parent: number | null;
  calls: number;
  totalMs: number;
  selfMs: number;
}

/** A timeline track: one per process, and per thread in Python. */
export interface FlowTrack {
  proc: number;
  label: string;
}

/** One call on the timeline, in milliseconds from the start of the recording. */
export interface FlowSpan {
  fn: number;
  start: number;
  end: number;
  depth: number;
  track: number;
}

export interface FlowData {
  run: FlowRun;
  functions: FlowFunction[];
  edges: FlowEdge[];
  tree: FlowTreeNode[];
  tracks: FlowTrack[];
  spans: FlowSpan[];
  /** Only the longest FLOW_MAX_SPANS calls are on the timeline. */
  spansTruncated: boolean;
}

/** The possible flow from a function: what the code graph says it calls, before any run. */
export const FlowStaticQuery = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().min(1).max(500),
  depth: z.coerce.number().int().min(1).max(6).default(4),
});
export type FlowStaticQuery = z.infer<typeof FlowStaticQuery>;

export interface FlowStaticResponse {
  /** functions[0] when found; null when the definition is not in the index. */
  entry: { path: string; symbol: string; line: number } | null;
  /** calls, totalMs and selfMs are 0: nothing ran. */
  functions: FlowFunction[];
  /** count 1: possible, not counted. */
  edges: FlowEdge[];
  /** Calls to names with no definition in the workspace (libraries, built-ins), left out. */
  external: number;
  truncated: boolean;
  complete: boolean;
}

export const FlowProjectQuery = z.object({ cwd: z.string().max(4096).default('') });

/** Whether recording can start in a folder: code execution on and its project trusted. */
export interface FlowProjectResponse {
  cwd: string;
  project: string;
  trusted: boolean;
  codeExecution: boolean;
}

export interface FlowRunsResponse {
  runs: FlowRun[];
  /** Whether recording is possible here: code execution on and the project trusted is per project. */
  codeExecution: boolean;
}
