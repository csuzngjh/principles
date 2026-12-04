import { defineConfig } from 'vitest/config';
import shared from './vitest.config.js';
import { LAB_TEST_GLOBS } from './test/script-suite-paths.mjs';

export default defineConfig({ ...shared, test: { ...shared.test, include: LAB_TEST_GLOBS } });
