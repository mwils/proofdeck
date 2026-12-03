import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const daemon = `http://127.0.0.1:${process.env.PROOFDECK_PORT ?? 4317}`;

export default defineConfig({
  plugins: [react()],
  server: {
    // Same-origin in dev: the browser talks to Vite, Vite forwards to the daemon.
    proxy: {
      '/tasks': daemon,
      '/audit': daemon,
      '/changes': daemon,
      '/identity': daemon,
      '/apps': daemon,
      '/repos': daemon,
      '/events': { target: daemon, ws: true },
    },
  },
  test: {
    environment: 'node',
  },
});
