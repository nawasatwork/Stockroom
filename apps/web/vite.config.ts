import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  // Only STOCKROOM_* variables from the environment (no .env files). The end-to-end
  // tests set STOCKROOM_API_URL to run against their own API on another port.
  const env = loadEnv(mode, false, 'STOCKROOM_');
  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      // Same-origin API (ADR 0005): the browser calls /api on the dev server, which
      // forwards to the API. In production, a Vercel rewrite does the same job, so
      // cookies behave identically locally and in production.
      proxy: {
        '/api': {
          target: env.STOCKROOM_API_URL ?? 'http://localhost:3000',
          changeOrigin: false,
        },
      },
    },
  };
});
