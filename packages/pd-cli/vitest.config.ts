import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['../../scripts/test/temp-lifecycle.mjs'],
    setupFiles: [
      '../../scripts/test/production-pd-home.setup.mjs',
      // Production-default home semantics, but HOME/USERPROFILE point at a per-run sandbox
      // so no test can write the real ~/.pd (task 37).
      '../../scripts/test/sandbox-user-home.setup.mjs',
    ],
    include: ['tests/bdd/**/*.{test,steps}.ts', 'tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
