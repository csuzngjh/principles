import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Root-level vitest config — exists ONLY so root-level vitest invocations
 * (e.g. `npm run test:guard-contracts`, and the documented
 * `npx vitest run packages/<pkg>/tests/<file>` in WORKFLOW.md) pick up the
 * shared temp lifecycle globalSetup. It must not change which files any
 * invocation selects: no explicit include, so vitest's default discovery —
 * identical to the previous no-root-config behavior — stays in force.
 */
export default defineConfig({
  test: {
    environment: 'node',
    // tests/e2e-fixtures/** are trap fixtures consumed BY tests, not test files.
    // exclude REPLACES vitest's defaults, so configDefaults is spread in
    // rather than hand-restated (https://vitest.dev/config/#exclude).
    exclude: [...configDefaults.exclude, 'tests/e2e-fixtures/**'],
    globalSetup: ['scripts/test/temp-lifecycle.mjs'],
    // Root-level single-file invocation is documented in WORKFLOW.md. Without
    // this prevention layer it would bypass package-local setupFiles entirely;
    // pin the user home here too so the supported invocation cannot inherit a
    // real host config/workspace override.
    setupFiles: ['scripts/test/sandbox-user-home.setup.mjs'],
  },
});
