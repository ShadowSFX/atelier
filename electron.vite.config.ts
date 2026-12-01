import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

const shared = { '@shared': resolve(__dirname, 'src/shared') };

export default defineConfig({
  main: {
    resolve: { alias: shared },
    build: {
      rollupOptions: {
        // Electron's built-in fs without asar support (not one of Node's builtins, so not externalized by default).
        external: ['original-fs'],
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          // Run by Claude Code with ELECTRON_RUN_AS_NODE=1 (Atelier's own executable acts as node).
          'agent-mcp': resolve(__dirname, 'src/agent/mcp.ts'),
          'agent-hook': resolve(__dirname, 'src/agent/hook.ts'),
          'agent-status': resolve(__dirname, 'src/agent/statusLine.ts'),
          'agent-browser': resolve(__dirname, 'src/agent/browser.ts'),
          // The Linux server (atelier-server): the host without a window, also run as node.
          server: resolve(__dirname, 'src/server/index.ts'),
        },
      },
    },
  },
  preload: {
    resolve: { alias: shared },
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } } },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: { alias: { ...shared, '@renderer': resolve(__dirname, 'src/renderer') } },
    plugins: [react()],
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } } },
  },
});
