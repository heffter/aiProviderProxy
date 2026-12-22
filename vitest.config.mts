import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
    testTimeout: 10000,
    // Test files run in parallel forks. Every suite that opens a socket binds
    // port 0, so there is nothing to serialize. (A former `singleFork: true`
    // here was not a Vitest 4 option and was silently ignored; Task 96.)
    pool: 'forks',
  },
});
