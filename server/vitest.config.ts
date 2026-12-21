import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000,
    // Each file starts its own Postgres containers; more than 3 at once runs an 8 GB Docker VM out of memory.
    maxWorkers: 3,
  },
});
