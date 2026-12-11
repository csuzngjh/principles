import { defineConfig } from 'vitest/config';

/**
 * Vitest configuration with test layering
 *
 * LAYERS:
 * - unit: Mock-based tests, no real DB (fast, parallel)
 * - integration: Tests using real SQLite DB (requires threads pool)
 *
 * USAGE:
 * - npm test              → run all tests
 * - npm run test:unit     → run unit tests only (fast)
 * - npm run test:integration → run integration tests only
 *
 * WHY threads pool?
 * better-sqlite3 native handles don't clean up properly in fork subprocesses,
 * causing teardown hangs. Threads pool handles this correctly.
 */

// Integration tests: use real SQLite database
// These tests require better-sqlite3 to be compiled
export const integrationTests = [
  // Core DB tests
  'tests/core/control-ui-db.test.ts',
  'tests/core/trajectory.test.ts',
  'tests/core/workspace-context.test.ts',
  // Service tests with DB dependencies
  'tests/service/keyword-optimization-service.test.ts',
  // Hook tests with DB dependencies
  'tests/hooks/gate-rule-host-pipeline.test.ts',
  // Integration test directory
  'tests/integration/**/*.test.ts',
  'tests/integration/**/*.test.tsx',
];

export default defineConfig({
  test: {
    environment: 'node',
    // Keep workspace modules in Vitest's graph so existing filesystem and
    // scheduler mocks also reach the code moved behind the shared package.
    server: { deps: { inline: [/@principles\/host-runtime/] } },
    globalSetup: ['../../scripts/test/temp-lifecycle.mjs'],
    setupFiles: [
      '../../scripts/test/production-pd-home.setup.mjs',
      // Production-default home semantics, but HOME/USERPROFILE point at a per-run sandbox
      // so no test can write the real ~/.pd (task 37).
      '../../scripts/test/sandbox-user-home.setup.mjs',
    ],
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    // Use forks pool to avoid threads pool issues
    pool: 'forks',
    teardownTimeout: 30000,
    // Matches codex-adapter/workbuddy-adapter: the first scenario in a suite
    // pays the transform of a large module graph, which exceeds the 5s default
    // when many forks run in parallel on Windows.
    testTimeout: 30000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'lcov', 'html'],
      exclude: ['tests/**'],
      thresholds: {
        lines: 58,
        functions: 65,
        branches: 45,
        statements: 57,
      },
    },
  },
});
