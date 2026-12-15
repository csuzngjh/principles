#!/usr/bin/env node
// Vitest real-home isolation gate (spec rule-policy-precondition-evidence task 37).
//
// Why: `resolvePdHome()` only honors PD_EXPERIMENT_ROOT; otherwise it resolves
// the real user home. A vitest run that drives a production entry (gate, hook,
// CLI) without an isolated home writes real `~/.pd` state — 26 degraded
// enforcement markers for temp workspaces accumulated that way, because the
// first fix (R3) only isolated some packages.
//
// Invariant, per vitest config (every package under packages/*, plus scripts/
// and the repository root):
//   1. the package that runs vitest has a vitest config;
//   2. the config registers the shared temp lifecycle globalSetup
//      (scripts/test/temp-lifecycle.mjs: per-run TMPDIR + PD_EXPERIMENT_ROOT),
//      or derives from a sibling vitest.config that does;
//   3. a config that opts out of the injected experiment root
//      (production-pd-home.setup.mjs) must also pin the sandboxed user home
//      (sandbox-user-home.setup.mjs), because production-default resolution
//      otherwise lands on the real home. A real-home sentinel may remain as a
//      second layer, but it is not a substitute for prevention: the 2026-12-15
//      OpenClaw incident escaped because the sentinel did not watch every host
//      file a fixture could overwrite. When both are present the sentinel must
//      be registered before the sandbox so its snapshot still observes the real
//      profile, and setup ordering must remain sequential;
//   4. the repository root config must pin the sandboxed user home because
//      WORKFLOW.md documents root-level single-file vitest invocation;
//   5. create-principles-disciple must keep its real-home sentinel: prevention
//      and detection are separate layers for the installer host files.
//
// `--root <dir>` lets the gate's own test run it against a broken fixture.
const fs = require('node:fs');
const path = require('node:path');

const rootArgIndex = process.argv.indexOf('--root');
const ROOT = rootArgIndex === -1 ? path.resolve(__dirname, '..') : path.resolve(process.argv[rootArgIndex + 1]);

const GLOBAL_SETUP = 'temp-lifecycle.mjs';
const OPT_OUT_SETUP = 'production-pd-home.setup.mjs';
const SANDBOX_SETUP = 'sandbox-user-home.setup.mjs';
const REAL_HOME_SENTINEL = 'home-write-sentinel.setup.ts';
const CONFIG_NAME = /^vitest(\.[\w-]+)*\.config\.(?:[cm]?[jt]s)$/;

const violations = [];
const fail = (pkg, detail) => violations.push({ pkg, detail });

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function listPackageDirs() {
  const dirs = [{ name: '(repository root)', dir: ROOT }];
  const scriptsDir = path.join(ROOT, 'scripts');
  if (fs.existsSync(scriptsDir)) dirs.push({ name: 'scripts', dir: scriptsDir });
  const packagesDir = path.join(ROOT, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push({ name: entry.name, dir: path.join(packagesDir, entry.name) });
    }
  }
  return dirs;
}

function runsVitest(dir) {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return false;
  }
  return Object.values(pkg.scripts ?? {}).some((cmd) => typeof cmd === 'string' && /\bvitest\b/.test(cmd));
}

for (const { name, dir } of listPackageDirs()) {
  const configs = fs.readdirSync(dir).filter((file) => CONFIG_NAME.test(file));
  if (configs.length === 0) {
    if (runsVitest(dir)) {
      fail(
        name,
        `package "${name}" runs vitest but has no vitest config, so its tests run without the shared temp lifecycle ` +
          `(PD_EXPERIMENT_ROOT is never injected). Add a vitest.config.ts with globalSetup: ['../../scripts/test/${GLOBAL_SETUP}'].`,
      );
    }
    continue;
  }
  for (const file of configs) {
    const source = stripComments(fs.readFileSync(path.join(dir, file), 'utf8'));
    const derivesFromBase = /from\s+['"]\.\/vitest(\.[\w-]+)*\.config(\.[cm]?[jt]s)?['"]/.test(source);
    if (!source.includes(GLOBAL_SETUP) && !derivesFromBase) {
      fail(
        name,
        `package "${name}" ${file} does not register the shared temp lifecycle globalSetup (${GLOBAL_SETUP}), ` +
          `so the run can resolve the real user PD home. Add globalSetup: ['<relative>/scripts/test/${GLOBAL_SETUP}'].`,
      );
    }
    if (source.includes(OPT_OUT_SETUP) && !source.includes(SANDBOX_SETUP)) {
      fail(
        name,
        `package "${name}" ${file} opts out of the injected PD_EXPERIMENT_ROOT (${OPT_OUT_SETUP}) without pinning ` +
          `the sandboxed user home, so production-default resolution can write real host/home state. ` +
          `Add '../../scripts/test/${SANDBOX_SETUP}' to setupFiles after ${OPT_OUT_SETUP}.`,
      );
    }
    if (source.includes(REAL_HOME_SENTINEL) && source.includes(SANDBOX_SETUP)) {
      const sentinelIndex = source.indexOf(REAL_HOME_SENTINEL);
      const sandboxIndex = source.indexOf(SANDBOX_SETUP);
      if (sentinelIndex > sandboxIndex) {
        fail(
          name,
          `package "${name}" ${file} registers ${REAL_HOME_SENTINEL} after ${SANDBOX_SETUP}; the sentinel ` +
            'must snapshot the real home before the sandboxed user home is installed.',
        );
      }
      if (/sequence\s*:\s*\{[^{}]*setupFiles\s*:\s*['"]parallel['"]/s.test(source)) {
        fail(
          name,
          `package "${name}" ${file} uses parallel setupFiles while ${REAL_HOME_SENTINEL} must snapshot before ` +
            `${SANDBOX_SETUP}; use sequential setup ordering.`,
        );
      }
    }
    if (name === 'create-principles-disciple' && source.includes(OPT_OUT_SETUP) && !source.includes(REAL_HOME_SENTINEL)) {
      fail(
        name,
        `package "${name}" ${file} opts into production-default installer resolution without ${REAL_HOME_SENTINEL}; ` +
          'the sandbox prevents writes but the sentinel is the detection layer for host-file regressions.',
      );
    }
    if (name === '(repository root)' && !source.includes(SANDBOX_SETUP)) {
      fail(
        name,
        `repository root ${file} does not register ${SANDBOX_SETUP}; WORKFLOW.md documents root-level vitest invocation, ` +
          'and that path must not bypass the sandboxed user-home prevention layer.',
      );
    }
  }
}

if (violations.length > 0) {
  console.error('Vitest home isolation gate failed:');
  for (const violation of violations) {
    console.error(`- [${violation.pkg}] ${violation.detail}`);
  }
  process.exit(1);
}
console.log('Vitest home isolation gate passed.');
