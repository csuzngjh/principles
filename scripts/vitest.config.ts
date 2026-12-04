import { defineConfig } from 'vitest/config';
import { SCRIPT_TEST_GLOBS, LAB_TEST_GLOBS } from './test/script-suite-paths.mjs';

// Used by the aggregate local entry (including ordinary Vitest file filters).
// The CI configs share this setup and partition discovery, not test logic.
export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['test/temp-lifecycle.mjs'],
    include: [...new Set([...SCRIPT_TEST_GLOBS, ...LAB_TEST_GLOBS])],
    // Real git and quarantine subprocesses contend beyond this stable limit.
    maxWorkers: 2,
  },
});
