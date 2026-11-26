import { defineConfig } from 'tsup';

export default defineConfig({
  // index = the server (login, secrets, web app); host = the workspace host (files, terminals) that
  // deployments run as a separate user. hash-password ships so servers need no dev tools.
  entry: {
    index: 'src/index.ts',
    host: 'src/host.ts',
    'hash-password': 'scripts/hash-password.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // Shared exports raw TypeScript, so it must be bundled rather than left as an import.
  noExternal: ['@mindxyz/shared'],
});
