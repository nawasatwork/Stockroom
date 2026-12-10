import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Downloads the MongoDB binary once, before test files start in parallel.
    globalSetup: ['test/global-setup.ts'],
    // Starting an in-memory MongoDB replica set can take a while on the first run
    // (the binary is downloaded once and cached).
    hookTimeout: 120_000,
    // Some tests sign in 20+ times, and each sign-in runs a deliberately slow password
    // hash (about 140 ms locally, more on CI runners). Vitest's 5 s default is too tight.
    testTimeout: 30_000,
  },
});
