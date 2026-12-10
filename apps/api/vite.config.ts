// Builds the serverless entry into one ES module for Vercel Functions (ADR 0008).
//
// Why a build step at all: locally Node runs our .ts files directly (ADR 0006),
// but Vercel compiles only the function file itself. It leaves relative `.ts`
// imports untouched, so `/var/task/.../src/serverless.ts` is missing at runtime.
// Bundling our own code (and the workspace package @stockroom/shared, which
// ships .ts source) into dist/serverless.js removes the problem entirely.
//
// `build.ssr` keeps npm dependencies (express, mongoose, ...) external: they are
// installed by vercel.json's installCommand and traced into the function by
// Vercel. Only symlinked workspace packages and our own source are inlined.
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: 'src/serverless.ts',
    outDir: 'dist',
    target: 'node26',
    sourcemap: true,
    minify: false,
    emptyOutDir: true,
  },
  // public/ holds static files Vercel serves itself; keep them out of the bundle.
  publicDir: false,
});
