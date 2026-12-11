import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Shared temp lifecycle: per-run TMPDIR. These suites assert PRODUCTION-default
    // home resolution (an injected PD_EXPERIMENT_ROOT changes the answers), so they
    // opt out of the experiment root and pin HOME/USERPROFILE to a per-run sandbox
    // instead, which keeps the real ~/.pd untouched
    // (enforced by scripts/check-vitest-home-isolation.cjs).
    globalSetup: ['../../scripts/test/temp-lifecycle.mjs'],
    setupFiles: [
      '../../scripts/test/production-pd-home.setup.mjs',
      '../../scripts/test/sandbox-user-home.setup.mjs',
    ],
  },
});
