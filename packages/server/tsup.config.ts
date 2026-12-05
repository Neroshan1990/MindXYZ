import { cpSync, rmSync } from 'node:fs';
import { defineConfig } from 'tsup';

// Both builds write to dist/; clear it once here instead of racing two clean steps.
rmSync('dist', { recursive: true, force: true });

export default defineConfig([
  {
    // index = the server (login, secrets, web app); host = the workspace host (files, terminals)
    // that deployments run as a separate user. hash-password ships so servers need no dev tools.
    entry: {
      index: 'src/index.ts',
      host: 'src/host.ts',
      'hash-password': 'scripts/hash-password.ts',
    },
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    outDir: 'dist',
    clean: false,
    sourcemap: true,
    // Shared exports raw TypeScript, so it must be bundled rather than left as an import.
    noExternal: ['@mindxyz/shared'],
    // Keep "node:" on built-in imports: node:sqlite (the code index) has no bare name.
    removeNodeProtocol: false,
    // The function-flow tracers are loaded into the user's programs as they are, not bundled.
    onSuccess: async () => {
      cpSync('trace', 'dist/trace', {
        recursive: true,
        filter: (src) => !src.includes('__pycache__'),
      });
    },
  },
  {
    // The MCP stdio bridge runs on the user's own computer: one self-contained file that needs
    // only Node, so everything is bundled in. CommonJS, so it runs whatever it is renamed to.
    entry: { 'mcp-stdio': 'scripts/mcp-stdio.ts' },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    platform: 'node',
    target: 'node20',
    outDir: 'dist',
    clean: false,
    noExternal: [/.*/],
    minify: true,
    banner: { js: '#!/usr/bin/env node' },
  },
]);
