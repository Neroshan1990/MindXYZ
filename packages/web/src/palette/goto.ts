/** "src/app.ts:42" or "src/app.ts:42:7" -> path + 1-based line + 0-based column. */
export function parseGoTo(q: string): { path: string; line: number; col: number } | null {
  const m = /^(.+?):(\d+)(?::(\d+))?$/.exec(q.trim());
  return m ? { path: m[1]!, line: Number(m[2]), col: Math.max(0, Number(m[3] ?? 1) - 1) } : null;
}
