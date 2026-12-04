import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const cwd = fileURLToPath(new URL('scripts/', root));
const vitest = fileURLToPath(new URL('node_modules/vitest/vitest.mjs', root));
const args = process.argv.slice(2);
// Preserve the original filtered/configurable local command. With no flags,
// run both disjoint suites in order against independent Vitest processes.
const batches = args.length ? [args] : [
  ['--config', 'vitest.core.config.ts'],
  ['--config', 'vitest.lab.config.ts'],
];
let failed = false;
for (const batch of batches) {
  const result = spawnSync(process.execPath, [vitest, 'run', ...batch], { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  if (result.status !== 0) failed = true;
}
if (failed) process.exitCode = 1;
