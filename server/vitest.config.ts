import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Without Docker (test/helpers/native-pg.ts): Postgres runs from this folder, and Testcontainers is stood in for.
const native = process.env.BASALT_TEST_PG_HOME !== undefined;

export default defineConfig({
  test: {
    ...(native ? {
      alias: { testcontainers: fileURLToPath(new URL('./test/helpers/native-containers.ts', import.meta.url)) },
      globalSetup: ['./test/helpers/native-setup.ts'],
    } : {}),
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000,
    // Each file starts its own Postgres containers; more than 3 at once runs an 8 GB Docker VM out of memory.
    maxWorkers: 3,
  },
});
