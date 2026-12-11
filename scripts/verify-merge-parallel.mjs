#!/usr/bin/env node
/**
 * Layered parallel runner for `npm run verify:merge`.
 *
 * Preserves every check from the canonical merge gate while parallelizing
 * independent pre-build checks, workspace builds, post-build checks, and
 * typecheck/lint jobs to cut wall-clock CI time without changing semantics.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';

const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';
const nodeCmd = process.execPath;

const cpuCount = Math.max(1, os.cpus().length);
const lightConcurrency = Math.min(cpuCount, 4);
const heavyConcurrency = Math.min(cpuCount, 2);

const PRE_BUILD_TASKS = [
  { name: 'check-pr-release-intent', cmd: nodeCmd, args: ['scripts/release/check-pr-release-intent.mjs'] },
  { name: 'check-generated-artifacts', cmd: nodeCmd, args: ['scripts/check-generated-artifacts.cjs'] },
  { name: 'check-error-handbook', cmd: nodeCmd, args: ['scripts/check-error-handbook.cjs'] },
  { name: 'check-telemetry-events', cmd: nodeCmd, args: ['scripts/check-telemetry-events.cjs', '--strict'] },
  { name: 'check-repo-hygiene', cmd: nodeCmd, args: ['scripts/check-repo-hygiene.js', 'all'] },
  { name: 'check-runtime-contract', cmd: nodeCmd, args: ['scripts/check-runtime-contract.js'] },
  { name: 'check-docs-structure', cmd: nodeCmd, args: ['scripts/check-docs-structure.cjs'] },
  { name: 'check-security-baseline', cmd: nodeCmd, args: ['scripts/check-security-baseline.js'] },
  { name: 'test:guard-contracts', cmd: npmCmd, args: ['run', 'test:guard-contracts'] },
  { name: 'release-target-matrix', cmd: npmCmd, args: ['test', '--workspace=create-principles-disciple', '--', '--run', 'tests/release-target-matrix.test.ts'] },
  { name: 'check-runtime-writers', cmd: nodeCmd, args: ['scripts/check-runtime-writers.mjs'] },
  { name: 'check-naming-policy', cmd: nodeCmd, args: ['scripts/check-naming-policy.mjs', '--strict'] },
  { name: 'check-tool-semantics-authority', cmd: nodeCmd, args: ['scripts/check-tool-semantics-authority.mjs'] },
  { name: 'check-vitest-home-isolation', cmd: nodeCmd, args: ['scripts/check-vitest-home-isolation.cjs'] },
];

const POST_BUILD_LIGHT_TASKS = [
  // Stage 2 already built @principles/install-layout; run vitest directly so
  // `npm run clean` does not wipe packages/install-layout/dist while sibling
  // post-build tests (e.g. pd-mcp-server) import from it.
  { name: 'test:install-layout', cmd: npmCmd, args: ['exec', '--workspace=@principles/install-layout', '--', 'vitest', 'run'] },
  { name: 'test:website', cmd: npmCmd, args: ['run', 'test:website'] },
  { name: 'test:pd-mcp-server', cmd: npmCmd, args: ['run', 'test:unit', '--workspace=@principles/pd-mcp-server'] },
  { name: 'check-pipeline-contract', cmd: nodeCmd, args: ['scripts/check-pipeline-contract.mjs'] },
  { name: 'check-workspace-artifacts', cmd: nodeCmd, args: ['scripts/build/check-workspace-artifacts.mjs'] },
  { name: 'check-release-artifact-hygiene', cmd: nodeCmd, args: ['scripts/check-release-artifact-hygiene.mjs'] },
  { name: 'check:installer-lock-specs', cmd: npmCmd, args: ['run', 'check:installer-lock-specs', '--workspace=create-principles-disciple'] },
];

const POST_BUILD_HEAVY_TASKS = [
  { name: 'lint-by-package', cmd: nodeCmd, args: ['scripts/lint-by-package.mjs'], env: { PD_LINT_CONCURRENCY: String(heavyConcurrency) } },
  { name: 'typecheck:core', cmd: npmCmd, args: ['run', 'typecheck', '--workspace=@principles/core'] },
  { name: 'typecheck:pd-cli', cmd: npmCmd, args: ['run', 'typecheck', '--workspace=@principles/pd-cli'] },
  { name: 'typecheck:pd-lab-tests', cmd: npmCmd, args: ['run', 'typecheck:pd-lab-tests'] },
  { name: 'typecheck:install-layout', cmd: npmCmd, args: ['run', 'typecheck', '--workspace=@principles/install-layout'] },
  { name: 'typecheck:openclaw-plugin', cmd: npmCmd, args: ['run', 'typecheck:openclaw-plugin'] },
  { name: 'typecheck:pd-console', cmd: npmCmd, args: ['run', 'typecheck:pd-console'] },
  { name: 'typecheck:pd-companion', cmd: npmCmd, args: ['run', 'typecheck:pd-companion'] },
];

function runTask(task) {
  return new Promise((resolve) => {
    const start = Date.now();
    const chunks = [];
    const child = spawn(task.cmd, task.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: task.env ? { ...process.env, ...task.env } : process.env,
      // Windows: since the CVE-2024-27980 Node fix, spawning a .cmd without a
      // shell throws EINVAL. Only npm.cmd tasks need shell: true; node tasks
      // invoke process.execPath directly.
      shell: isWin && task.cmd === npmCmd,
    });
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    child.on('error', (err) => {
      resolve({ name: task.name, code: 1, ms: Date.now() - start, output: String(err) });
    });
    child.on('close', (code) => {
      resolve({
        name: task.name,
        code: code ?? 1,
        ms: Date.now() - start,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

async function runPool(stageName, tasks, concurrency) {
  const stageStart = Date.now();
  const queue = [...tasks];
  const results = [];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const task = queue.shift();
      results.push(await runTask(task));
    }
  });
  await Promise.all(workers);
  const failed = results.filter((r) => r.code !== 0);
  const stageSec = ((Date.now() - stageStart) / 1000).toFixed(1);
  console.log(`[verify:merge:${stageName}] ${results.length - failed.length}/${results.length} passed in ${stageSec}s`);
  for (const r of results.sort((a, b) => b.ms - a.ms)) {
    if (r.code !== 0 || r.ms >= 5000) {
      console.log(`  - ${r.name}: ${r.code === 0 ? 'OK' : `FAIL(${r.code})`} (${(r.ms / 1000).toFixed(1)}s)`);
    }
  }
  if (failed.length > 0) {
    for (const f of failed) {
      console.error(`\n=== FAILED: ${f.name} (exit ${f.code}) ===\n${f.output}`);
    }
    process.exit(1);
  }
}

const totalStart = Date.now();
await runPool('pre-build', PRE_BUILD_TASKS, lightConcurrency);
await runPool('build', [{ name: 'npm run build', cmd: npmCmd, args: ['run', 'build'] }], 1);
await runPool('post-build-light', POST_BUILD_LIGHT_TASKS, lightConcurrency);
await runPool('post-build-heavy', POST_BUILD_HEAVY_TASKS, heavyConcurrency);
console.log(`[verify:merge] All stages passed in ${((Date.now() - totalStart) / 1000).toFixed(1)}s`);
