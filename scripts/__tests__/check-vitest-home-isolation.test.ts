// Spec rule-policy-precondition-evidence task 37: the vitest home isolation gate.
//
// A gate that cannot fail is decoration, so every negative case builds a small
// fixture tree that breaks exactly one rule and requires the gate to name the
// offending package.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GATE = path.join(REPO_ROOT, 'scripts', 'check-vitest-home-isolation.cjs');

const ISOLATED_CONFIG = `export default { test: { globalSetup: ['../../scripts/test/temp-lifecycle.mjs'] } };\n`;

const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeFixture(packages: Record<string, { config?: string; script?: string }>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-vitest-gate-'));
  fixtures.push(root);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture-root', scripts: {} }));
  for (const [name, spec] of Object.entries(packages)) {
    const dir = path.join(root, 'packages', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name, scripts: spec.script === undefined ? {} : { test: spec.script } }),
    );
    if (spec.config !== undefined) fs.writeFileSync(path.join(dir, 'vitest.config.ts'), spec.config);
  }
  return root;
}

function runGate(root: string) {
  const result = spawnSync(process.execPath, [GATE, '--root', root], { encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('vitest home isolation gate', () => {
  it('passes on the real repository', () => {
    const result = runGate(REPO_ROOT);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Vitest home isolation gate passed');
    expect(result.code).toBe(0);
  });

  it('passes for an isolated package and a derived config', () => {
    const root = makeFixture({ good: { config: ISOLATED_CONFIG, script: 'vitest run' } });
    fs.writeFileSync(
      path.join(root, 'packages', 'good', 'vitest.unit.config.ts'),
      `import base from './vitest.config.js';\nexport default base;\n`,
    );
    expect(runGate(root).code).toBe(0);
  });

  it('fails and names a package that runs vitest without any config', () => {
    const root = makeFixture({ unconfigured: { script: 'npm run build && vitest run' } });
    const result = runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[unconfigured]');
    expect(result.stderr).toContain('no vitest config');
  });

  it('fails and names a config that lacks the temp lifecycle globalSetup', () => {
    const root = makeFixture({ bare: { config: `export default { test: { environment: 'node' } };\n`, script: 'vitest run' } });
    const result = runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[bare]');
    expect(result.stderr).toContain('temp lifecycle globalSetup');
  });

  it('does not accept the globalSetup only mentioned in a comment', () => {
    const root = makeFixture({ commented: { config: `// scripts/test/temp-lifecycle.mjs\nexport default {};\n`, script: 'vitest run' } });
    const result = runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[commented]');
  });

  it('fails and names an opt-out config that does not pin the sandboxed user home', () => {
    const optOut = `export default { test: { globalSetup: ['../../scripts/test/temp-lifecycle.mjs'], setupFiles: ['../../scripts/test/production-pd-home.setup.mjs'] } };\n`;
    const root = makeFixture({ optout: { config: optOut, script: 'vitest run' } });
    const result = runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[optout]');
    expect(result.stderr).toContain('sandbox-user-home.setup.mjs');
  });

  it('accepts an opt-out config that pins the sandboxed user home', () => {
    const sandboxed = `export default { test: { globalSetup: ['../../scripts/test/temp-lifecycle.mjs'], setupFiles: ['../../scripts/test/production-pd-home.setup.mjs', '../../scripts/test/sandbox-user-home.setup.mjs'] } };\n`;
    const root = makeFixture({ sandboxed: { config: sandboxed, script: 'vitest run' } });
    expect(runGate(root).code).toBe(0);
  });

  it('does not exempt the installer package from the sandboxed user home', () => {
    const sentinelOnly = `export default { test: { globalSetup: ['../../scripts/test/temp-lifecycle.mjs'], setupFiles: ['../../scripts/test/production-pd-home.setup.mjs', 'tests/helpers/home-write-sentinel.setup.ts'] } };\n`;
    const result = runGate(makeFixture({ 'create-principles-disciple': { config: sentinelOnly, script: 'vitest run' } }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[create-principles-disciple]');
    expect(result.stderr).toContain('sandbox-user-home.setup.mjs');

    const sandboxed = sentinelOnly.replace(
      "'tests/helpers/home-write-sentinel.setup.ts'",
      "'tests/helpers/home-write-sentinel.setup.ts', '../../scripts/test/sandbox-user-home.setup.mjs'",
    );
    expect(runGate(makeFixture({ 'create-principles-disciple': { config: sandboxed, script: 'vitest run' } })).code).toBe(0);
  });

  it('requires the real-home sentinel to snapshot before the sandboxed user home is installed', () => {
    const sandboxBeforeSentinel = `export default { test: { globalSetup: ['../../scripts/test/temp-lifecycle.mjs'], setupFiles: ['../../scripts/test/production-pd-home.setup.mjs', '../../scripts/test/sandbox-user-home.setup.mjs', 'tests/helpers/home-write-sentinel.setup.ts'] } };\n`;
    const result = runGate(makeFixture({ 'create-principles-disciple': { config: sandboxBeforeSentinel, script: 'vitest run' } }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[create-principles-disciple]');
    expect(result.stderr).toContain('before the sandboxed user home');
  });

  it('requires the installer package to keep the real-home sentinel as a detection layer', () => {
    const noSentinel = `export default { test: { globalSetup: ['../../scripts/test/temp-lifecycle.mjs'], setupFiles: ['../../scripts/test/production-pd-home.setup.mjs', '../../scripts/test/sandbox-user-home.setup.mjs'] } };\n`;
    const result = runGate(makeFixture({ 'create-principles-disciple': { config: noSentinel, script: 'vitest run' } }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[create-principles-disciple]');
    expect(result.stderr).toContain('home-write-sentinel.setup.ts');
  });

  it('rejects parallel setup files when sentinel ordering matters', () => {
    const parallel = `export default { test: { sequence: { setupFiles: 'parallel' }, globalSetup: ['../../scripts/test/temp-lifecycle.mjs'], setupFiles: ['../../scripts/test/production-pd-home.setup.mjs', 'tests/helpers/home-write-sentinel.setup.ts', '../../scripts/test/sandbox-user-home.setup.mjs'] } };\n`;
    const result = runGate(makeFixture({ 'create-principles-disciple': { config: parallel, script: 'vitest run' } }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[create-principles-disciple]');
    expect(result.stderr).toContain('parallel');
  });

  it('requires the repository root config to pin the sandboxed user home for documented root-level invocation', () => {
    const root = makeFixture({ good: { config: ISOLATED_CONFIG, script: 'vitest run' } });
    fs.writeFileSync(
      path.join(root, 'vitest.config.mjs'),
      `export default { test: { globalSetup: ['scripts/test/temp-lifecycle.mjs'] } };\n`,
    );
    const result = runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('[(repository root)]');
    expect(result.stderr).toContain('root-level vitest invocation');

    fs.writeFileSync(
      path.join(root, 'vitest.config.mjs'),
      `export default { test: { globalSetup: ['scripts/test/temp-lifecycle.mjs'], setupFiles: ['scripts/test/sandbox-user-home.setup.mjs'] } };\n`,
    );
    expect(runGate(root).code).toBe(0);
  });
});
