import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Heavy smoke tests (release-asset-smoke, smoke-packaged-install) drive
    // bundle-plugin.mjs and mutate the packaged component trees inside this
    // package; running test files in parallel lets them corrupt each other's
    // fixtures (observed: before/after node_modules snapshots and packaged
    // console dist racing). Serializing files keeps every assertion intact.
    fileParallelism: false,
    // The real-home sentinel must snapshot before sandbox-user-home rewrites
    // HOME/USERPROFILE; make the ordering contract explicit instead of relying
    // on Vitest's current default.
    sequence: { setupFiles: 'list' },
    globalSetup: ['../../scripts/test/temp-lifecycle.mjs'],
    setupFiles: [
      // This suite builds installed-layout fixtures under explicit fake homes
      // and exercises the PRODUCTION-default home resolution; the shared
      // globalSetup's injected run-scoped PD_EXPERIMENT_ROOT would route every
      // layout derivation into the lab root where no fixture exists.
      '../../scripts/test/production-pd-home.setup.mjs',
      // Real-home zero-write sentinel for every installer/update test file. It
      // must run while HOME/USERPROFILE still name the real profile so its
      // snapshot is meaningful; it is detection, not prevention.
      'tests/helpers/home-write-sentinel.setup.ts',
      // Prevention layer: after the sentinel snapshot, pin HOME/USERPROFILE and
      // clear host/workspace overrides for every file. A test that forgets its
      // own pin can no longer reach the real OpenClaw/PD/WorkBuddy config.
      '../../scripts/test/sandbox-user-home.setup.mjs',
    ],
    include: ['tests/**/*.test.ts', 'tests/bdd/**/*.steps.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/plugin/templates/**',
      '**/pd-cli/**',
      '**/console/**',
      '**/core/**',
    ],
  },
});
