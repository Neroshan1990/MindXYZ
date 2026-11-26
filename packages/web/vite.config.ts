import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { serviceWorker } from './pwa/plugin';

const serverUrl = process.env.MINDXYZ_SERVER ?? 'http://127.0.0.1:3000';

/** Matches modules of the given packages (also inside pnpm's nested node_modules). */
const pkg = (names: string) => new RegExp(`[\\\\/]node_modules[\\\\/](?:${names})[\\\\/]`);

export default defineConfig({
  plugins: [react(), serviceWorker()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // changeOrigin stays false so the Host header matches the browser's Origin
    // (the server's WebSocket same-origin check relies on it).
    proxy: {
      '/api': { target: serverUrl },
      '/ws': { target: serverUrl.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    rolldownOptions: {
      output: {
        // Libraries change less often than app code, so separate chunks stay cached across
        // deploys. Language packages are not listed and remain lazy-loaded chunks of their own.
        codeSplitting: {
          groups: [
            { name: 'react', test: pkg('react|react-dom|scheduler|zustand') },
            { name: 'xterm', test: pkg('@xterm[\\\\/][^\\\\/]+') },
            {
              name: 'codemirror',
              test: pkg(
                '@codemirror[\\\\/](?:state|view|commands|language|search|autocomplete|lint|theme-one-dark)|@lezer[\\\\/](?:common|highlight|lr)|codemirror|crelt|style-mod|w3c-keyname|@marijn[\\\\/][^\\\\/]+',
              ),
            },
          ],
        },
      },
    },
  },
});
