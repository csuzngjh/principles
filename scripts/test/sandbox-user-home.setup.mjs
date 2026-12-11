/**
 * Sandboxed real-user-home pin (vitest `setupFiles`).
 *
 * Companion of production-pd-home.setup.mjs. That file opts a package out of
 * the injected PD_EXPERIMENT_ROOT so its suites see PRODUCTION-default home
 * resolution; on its own that leaves `resolvePdHome()` pointing at the real
 * user home, so any test that drives a production entry without pinning a home
 * (a gate dispatch, a hook, a CLI command) writes real `~/.pd` state — the
 * degraded-enforcement markers for `pd-rulehost-faults-*` temp workspaces that
 * accumulated in `~/.pd/enforcement-health` (spec rule-policy-precondition-
 * evidence, task 37).
 *
 * This file keeps production semantics and removes the real target: HOME and
 * USERPROFILE (the two sources `resolveRealUserHome()` / `os.homedir()` read on
 * POSIX and Windows) point at a sandbox directory inside the run's temp root,
 * which temp-lifecycle.mjs redirects through TMPDIR/TEMP/TMP and reclaims
 * after the run. Children spawned by tests inherit the pinned variables.
 *
 * Do NOT add this file to a suite whose own sentinel must observe the real
 * home (create-principles-disciple/tests/helpers/home-write-sentinel.setup.ts).
 * check-vitest-home-isolation.cjs names every package that is exempt and why.
 *
 * Usage (package vitest config, after production-pd-home.setup.mjs):
 *   setupFiles: ['../../scripts/test/production-pd-home.setup.mjs',
 *                '../../scripts/test/sandbox-user-home.setup.mjs'],
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.env.VITEST) {
  const sandboxHome = path.join(os.tmpdir(), 'pd-sandbox-user-home');
  fs.mkdirSync(sandboxHome, { recursive: true });
  // Windows resolves the shell known folders (LocalApplicationData, ...) from
  // USERPROFILE; when the profile lacks them, a spawned powershell.exe gets an
  // empty path and writes its module cache (Microsoft\Windows\PowerShell)
  // into the child's cwd. Pre-create them so sandboxed children stay quiet.
  if (process.platform === 'win32') {
    fs.mkdirSync(path.join(sandboxHome, 'AppData', 'Local'), { recursive: true });
    fs.mkdirSync(path.join(sandboxHome, 'AppData', 'Roaming'), { recursive: true });
  }
  process.env.HOME = sandboxHome;
  process.env.USERPROFILE = sandboxHome;
  // Host config-root overrides outrank the home in production-mode resolution
  // (resolvePdHome honors them), so an ambient value from the developer's shell
  // would still point a test at the real host config. Suites that need one set it
  // themselves per test.
  for (const name of ['OPENCLAW_STATE_DIR', 'OPENCLAW_HOME', 'CODEX_HOME', 'WORKBUDDY_CONFIG_DIR']) {
    delete process.env[name];
  }
}
