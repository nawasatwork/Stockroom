import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    // Starting an in-memory MongoDB replica set can take a while on the first run
    // (the binary is downloaded once and cached).
    hookTimeout: 120_000,
  },
});
