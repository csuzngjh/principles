import { configDefaults, defineConfig } from 'vitest/config';
import shared from './vitest.config.js';
import { SCRIPT_TEST_GLOBS, LAB_TEST_GLOBS } from './test/script-suite-paths.mjs';

export default defineConfig({
  ...shared,
  test: {
    ...shared.test,
    include: SCRIPT_TEST_GLOBS,
    exclude: [...configDefaults.exclude, ...LAB_TEST_GLOBS],
  },
});
