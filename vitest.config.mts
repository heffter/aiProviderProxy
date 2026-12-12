import { defineConfig } from 'vitest/config';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ES module config: Vitest deprecates __dirname here; this works on Node 18.
const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@relayplane/learning-engine': resolve(
        here,
        '../learning-engine/src/index.ts',
      ),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['__tests__/**/*.test.ts', 'test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
    testTimeout: 10000,
    // Run tests sequentially to avoid port conflicts. `poolOptions` was removed
    // in Vitest 4 and its contents are now top-level, so the nested form is
    // silently ignored -- several suites bind real ports and would race.
    pool: 'forks',
    singleFork: true,
  },
});
