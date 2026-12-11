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
//      otherwise lands on the real home. The only exemption is a package whose
//      own sentinel must observe the real home, named in EXEMPT_FROM_SANDBOX.
//
// `--root <dir>` lets the gate's own test run it against a broken fixture.
const fs = require('node:fs');
const path = require('node:path');

const rootArgIndex = process.argv.indexOf('--root');
const ROOT = rootArgIndex === -1 ? path.resolve(__dirname, '..') : path.resolve(process.argv[rootArgIndex + 1]);

const GLOBAL_SETUP = 'temp-lifecycle.mjs';
const OPT_OUT_SETUP = 'production-pd-home.setup.mjs';
const SANDBOX_SETUP = 'sandbox-user-home.setup.mjs';
const CONFIG_NAME = /^vitest(\.[\w-]+)*\.config\.(?:[cm]?[jt]s)$/;

// package dir name -> the file its suite must register instead.
const EXEMPT_FROM_SANDBOX = {
  'create-principles-disciple': 'home-write-sentinel.setup.ts',
};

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
      const sentinel = EXEMPT_FROM_SANDBOX[name];
      if (sentinel === undefined) {
        fail(
          name,
          `package "${name}" ${file} opts out of the injected PD_EXPERIMENT_ROOT (${OPT_OUT_SETUP}) without pinning ` +
            `the sandboxed user home, so production-default resolution writes the real ~/.pd. ` +
            `Add '../../scripts/test/${SANDBOX_SETUP}' to setupFiles after ${OPT_OUT_SETUP}.`,
        );
      } else if (!source.includes(sentinel)) {
        fail(
          name,
          `package "${name}" ${file} is exempt from the sandboxed user home only while its real-home sentinel ` +
            `(${sentinel}) is registered; it is not.`,
        );
      }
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
