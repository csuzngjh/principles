import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Never let project-scope fixtures select or mutate the real owner's PD
    // workspace. Isolation comes from the shared temp lifecycle globalSetup:
    // it injects a run-scoped PD_EXPERIMENT_ROOT, so every production
    // resolution (including `<root>/.codex`) lands inside the run's disposable
    // lab root. A CODEX_HOME env pin here would defeat that isolation — an
    // experiment-mode PD home refuses host overrides outside the root.
    globalSetup: ['../../scripts/test/temp-lifecycle.mjs'],
    // pd-hook.production.test.ts drives real hook processes via spawnSync
    // (~2.5s locally, >5s vitest default on shared CI runners now that the
    // bundle includes host-runtime). Give process-spawning suites an explicit
    // ceiling instead of relying on the default.
    testTimeout: 30000,
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
