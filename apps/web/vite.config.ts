import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    // Same-origin API (ADR 0005): the browser calls /api on the dev server, which
    // forwards to the API. In production, a Vercel rewrite does the same job, so
    // cookies behave identically locally and in production.
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: false },
    },
  },
});
