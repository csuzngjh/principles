#!/usr/bin/env node
/**
 * Dependency-ordered parallel workspace builder.
 *
 * Replaces the 11-step serial `npm run build --workspace=... && ...` chain
 * with 4 topological waves so independent packages compile concurrently while
 * strictly preserving inter-workspace build order.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';

const WAVES = [
  ['@principles/core', '@principles/install-layout', '@principles/pd-skills'],
  ['@principles/host-runtime', 'create-principles-disciple'],
  ['@principles/codex-adapter', '@principles/workbuddy-adapter', 'principles-disciple', '@principles/pd-mcp-server'],
  ['@principles/pd-cli', '@principles/pd-console'],
];

const envConcurrency = Number(process.env.PD_BUILD_CONCURRENCY ?? '');
const maxConcurrency = Number.isInteger(envConcurrency) && envConcurrency > 0
  ? envConcurrency
  : Math.max(1, Math.min(os.cpus().length, 4));

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function buildWorkspace(workspace) {
  return new Promise((resolve) => {
    const start = Date.now();
    const chunks = [];
    const child = spawn(npmCmd, ['run', 'build', `--workspace=${workspace}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      // Windows: since the CVE-2024-27980 Node fix, spawning a .cmd without a
      // shell throws EINVAL. npm is npm.cmd there, so the shell is required —
      // the args carry no spaces or shell metacharacters (`@scope/pkg` is inert
      // to cmd.exe), same precedent as scripts/setup-worktree.mjs.
      shell: process.platform === 'win32',
    });
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    child.on('error', (err) => {
      resolve({ workspace, code: 1, ms: Date.now() - start, output: String(err) });
    });
    child.on('close', (code) => {
      resolve({
        workspace,
        code: code ?? 1,
        ms: Date.now() - start,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

async function runWave(workspaces) {
  const queue = [...workspaces];
  const results = [];
  const workers = Array.from({ length: Math.min(maxConcurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const ws = queue.shift();
      results.push(await buildWorkspace(ws));
    }
  });
  await Promise.all(workers);
  return results;
}

const totalStart = Date.now();
for (let i = 0; i < WAVES.length; i += 1) {
  const wave = WAVES[i];
  const results = await runWave(wave);
  const failed = results.filter((r) => r.code !== 0);
  for (const r of results) {
    const sec = (r.ms / 1000).toFixed(1);
    const status = r.code === 0 ? 'OK' : `FAIL(${r.code})`;
    console.log(`[build wave ${i + 1}] ${r.workspace}: ${status} (${sec}s)`);
  }
  if (failed.length > 0) {
    for (const f of failed) {
      console.error(`\n--- Build output: ${f.workspace} ---\n${f.output}`);
    }
    process.exit(1);
  }
}
console.log(`[build] All ${WAVES.flat().length} workspaces built in ${((Date.now() - totalStart) / 1000).toFixed(1)}s (concurrency=${maxConcurrency})`);
