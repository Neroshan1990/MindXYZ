// Shared by the test server (serve.mjs) and the tests: where the workspace is, and how to log in.
import os from 'node:os';
import path from 'node:path';

export const PORT = Number(process.env.MX_E2E_PORT ?? 3123);
export const E2E_DIR = process.env.MX_E2E_DIR ?? path.join(os.tmpdir(), 'mindxyz-e2e');
export const WORKSPACE = path.join(E2E_DIR, 'workspace');
/** A throwaway password for the throwaway test server. */
export const PASSWORD = 'e2e-only-password';
/** Long enough that a change near the top and one at the end are separate changes in a diff. */
export const CONFLICT_FILE = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n';
