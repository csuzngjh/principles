import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Shared temp lifecycle: redirects TMPDIR and injects a run-scoped
    // PD_EXPERIMENT_ROOT so no test can write the real user ~/.pd
    // (enforced by scripts/check-vitest-home-isolation.cjs).
    globalSetup: ['../../scripts/test/temp-lifecycle.mjs'],
  },
});