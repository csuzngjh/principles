import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Bounded budget, not a weakened assertion. The whole-repository scans in this
// file measured 3.8–5.4 s on Windows with 4 workers (the policy walks the real
// tree in a child process twice per case); against vitest's 5 s default four
// cases failed at exactly 5000 ms in one measured run, while the same cases
// take well under a second on Linux CI. 30 s still fails a genuine hang.
vi.setConfig({ testTimeout: 30_000 });

const script = fileURLToPath(new URL('../check-naming-policy.mjs', import.meta.url));

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf-8' });
}

const tempRoots = [];
function tempScanRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-naming-scan-'));
  tempRoots.push(dir);
  return dir;
}
function runRoot(root, ...flags) {
  return spawnSync(process.execPath, [script, '--scan-root', root, ...flags], { encoding: 'utf-8' });
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  }
});

/**
 * PR #2367 independent review finding M1: the strict verdict used to be
 * computed inside the human-readable output branch, so `--strict --json`
 * exited 0 even with 242 findings. These assertions pin the exit contract
 * across output formats — they must hold whatever the current inventory is.
 *
 * CodeRabbit follow-ups add CONTROLLED scan inputs (`--scan-root`) so the
 * verdict never depends on whatever happens to be in the PR tree.
 */
describe('check-naming-policy exit contract', () => {
  it('--strict verdict is identical with and without --json (no format bypass)', () => {
    const plain = run('--strict');
    const json = run('--strict', '--json');
    expect(plain.status).toBe(json.status);
    expect(JSON.parse(json.stdout).mode).toBe('strict');
  });

  it('the PR-3 tree is clean: strict exits 0 and no rule is gated-failing', () => {
    // PRI-1136 inverted this assertion: PR-1 pinned "strict fails while gated
    // findings remain"; after the rename the same invocation must pass. If it
    // ever fails again, a `runtime-v2` path came back.
    const plain = run('--strict');
    const json = run('--strict', '--json');
    expect(plain.status).toBe(0);
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.gatedFindings).toBe(0);
    expect(parsed.findings).toEqual([]);
  });

  it('warn mode never fails, in either output format', () => {
    expect(run().status).toBe(0);
    expect(run('--json').status).toBe(0);
  });

  it('--json emits exactly one parseable object with inventory and scan errors', () => {
    const result = run('--json');
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.mode).toBe('warn');
    expect(parsed.inventory).toBeTypeOf('object');
    expect(Array.isArray(parsed.scanErrors)).toBe(true);
    expect(Array.isArray(parsed.findings)).toBe(true);
    expect(parsed.gatedFindings).toBe(parsed.findings.length);
  });
});

describe('check-naming-policy rule gating is explicit (PRI-1136 / PR-6 boundary)', () => {
  it('the registry decides which rules can fail the build', () => {
    const parsed = JSON.parse(run('--json').stdout);
    expect(parsed.gatedRules).toContain('runtime-v2-import');
    expect(parsed.gatedRules).toContain('runtime-v2-identifier');
    expect(parsed.gatedRules).toContain('runtime-v2-config');
    // PRI-1139 (PR-6) flipped the write side: every production writer now
    // uses the version-neutral canonical key, so a versioned literal regresses.
    expect(parsed.gatedRules).toContain('versioned-output-ref');
  });

  it('PRI-1139: no pending rules remain — the PR-6 deliverable gated cleanly', () => {
    const parsed = JSON.parse(run('--strict', '--json').stdout);
    expect(parsed.pendingFindings).toBe(0);
    expect(parsed.pending).toEqual([]);
    // The whole tree, including every runner, writes the canonical keys.
    expect(parsed.inventory['versioned-output-ref']).toBe(0);
    expect(run('--strict').status).toBe(0);
  });
});

describe('check-naming-policy controlled scan roots (PR #2367 CodeRabbit #3/#4/#6/#9)', () => {
  it('empty tree: strict exits 0 in both output formats (no findings, no errors)', () => {
    const root = tempScanRoot();
    expect(runRoot(root, '--strict').status).toBe(0);
    expect(runRoot(root, '--strict', '--json').status).toBe(0);
  });

  it('unreadable tree: strict exits 1 in both output formats from scan errors alone', () => {
    const missing = path.join(tempScanRoot(), 'does-not-exist');
    const plain = runRoot(missing, '--strict');
    const json = runRoot(missing, '--strict', '--json');
    expect(plain.status).toBe(1);
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout).scanErrors.length).toBeGreaterThan(0);
  });

  it('excludes .test.tsx files from the production scan (#3)', () => {
    const root = tempScanRoot();
    fs.writeFileSync(path.join(root, 'fixture.test.tsx'), "export const ref = 'outputSchemaRef: foo-v1';\n");
    const result = runRoot(root, '--strict', '--json');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).inventory['versioned-output-ref']).toBe(0);
  });

  it('scans nested package manifests for stale runtime-v2 export paths', () => {
    const root = tempScanRoot();
    const nestedPackage = path.join(root, 'bundled', 'core');
    fs.mkdirSync(nestedPackage, { recursive: true });
    fs.writeFileSync(
      path.join(nestedPackage, 'package.json'),
      JSON.stringify({
        name: '@fixture/core',
        exports: { './runtime-v2': './dist/runtime.js' },
      }),
    );

    const result = runRoot(root, '--strict', '--json');
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.inventory['runtime-v2-config']).toBe(1);
    expect(parsed.findings.some(
      (finding) => finding.rule === 'runtime-v2-config' && finding.file.endsWith('package.json'),
    )).toBe(true);
  });

  it('counts a bare ./runtime-v2 directory-entry import (#4) and fails on it', () => {
    const root = tempScanRoot();
    fs.writeFileSync(path.join(root, 'entry.ts'), "export * from './runtime-v2';\n");
    const result = runRoot(root, '--strict', '--json');
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.inventory['runtime-v2-import']).toBeGreaterThan(0);
    expect(parsed.findings.some((f) => f.rule === 'runtime-v2-import')).toBe(true);
  });

  it('counts an outputSchemaRef whose value is on the next line (#6) and gates it (PRI-1139)', () => {
    const root = tempScanRoot();
    fs.writeFileSync(path.join(root, 'runner.ts'), "const input = {\n  outputSchemaRef:\n    'foo-output-v1',\n};\n");
    const result = runRoot(root, '--strict', '--json');
    // PRI-1139: the write-side cutover is complete, so a versioned literal
    // ANYWHERE in production source is now a fatal regression.
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.inventory['versioned-output-ref']).toBeGreaterThan(0);
    expect(parsed.findings.some((f) => f.rule === 'versioned-output-ref')).toBe(true);
  });
  it('gates a future -v3 spelling too — version digits are not capped at 1-2', () => {
    const root = tempScanRoot();
    fs.writeFileSync(path.join(root, 'runner.ts'), "const input = { outputSchemaRef: 'foo-output-v3' };\n");
    const result = runRoot(root, '--strict', '--json');
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.findings.some((f) => f.rule === 'versioned-output-ref')).toBe(true);
  });
});

describe('check-naming-policy config surface (PRI-1136 scan redesign)', () => {
  it('does not flag the policy registry own rule ids or prose', () => {
    // A plain text sweep would match `runtime-v2-import` / `runtime-v2-config`
    // inside namingPolicy itself; the field-aware pass must not.
    const parsed = JSON.parse(run('--strict', '--json').stdout);
    expect(parsed.inventory['runtime-v2-config']).toBe(0);
  });

  it('the registry keeps its gated rules and clean seam paths', () => {
    const registryPath = fileURLToPath(
      new URL('../../packages/principles-core/io-seam-registry.json', import.meta.url),
    );
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(Array.isArray(registry.seams)).toBe(true);
    expect(registry.seams.flatMap((s) => s.files ?? []).every((f) => !f.includes('runtime-v2'))).toBe(true);
    expect(registry.namingPolicy.gatedRules).toEqual([
      'runtime-v2-import',
      'runtime-v2-identifier',
      'runtime-v2-config',
      'versioned-output-ref',
    ]);
    expect(registry.namingPolicy.pendingRules).toEqual([]);
  });
});

describe('check-naming-policy inventory vs exemptions (PR #2367 CodeRabbit #5)', () => {
  it('exempt server/UI files still contribute their /api/v1 route literals', () => {
    const parsed = JSON.parse(run('--json').stdout);
    // PRI-1139: the client switched to canonical /api paths and the server
    // implements the deprecated alias with a single strip, so the inventory
    // collapsed from 130+ to the alias mechanism itself. The rule stays
    // inventory-only: the alias is a frozen wire literal kept >=2 releases.
    expect(parsed.inventory['api-v1-route']).toBeGreaterThanOrEqual(1);
    expect(parsed.inventory['api-v1-route']).toBeLessThanOrEqual(10);
  });

  it('the default scan surface has zero runtime-v2 imports and still scans plugins/** payloads', () => {
    // The overdue Core 4.x runtime-v2 plugin fallbacks were retired in Clean-Slate
    // Wave 1A, so the repo scan must now report zero runtime-v2 imports. We also
    // prove via --scan-root that a plugin .cjs payload importing @principles/core/runtime-v2
    // is still flagged under --strict.
    const parsed = JSON.parse(run('--strict', '--json').stdout);
    expect(parsed.findings).toEqual([]);
    // Only scripts/check-naming-policy.mjs's own exempt comment (`'./runtime-v2'`)
    // may remain in inventory (1); the two plugin scripts no longer contribute.
    expect(parsed.inventory['runtime-v2-import']).toBeLessThanOrEqual(1);

    const root = tempScanRoot();
    const pluginScriptDir = path.join(root, 'plugins', 'principles-disciple', 'scripts');
    fs.mkdirSync(pluginScriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginScriptDir, 'probe.cjs'),
      "const core = require('@principles/core/runtime-v2');\n",
    );
    const probe = runRoot(root, '--strict', '--json');
    expect(probe.status).toBe(1);
    const probeParsed = JSON.parse(probe.stdout);
    expect(probeParsed.inventory['runtime-v2-import']).toBe(1);
    expect(probeParsed.findings.some((f) => f.rule === 'runtime-v2-import')).toBe(true);
  });
});

describe('check-naming-policy identifier revival (PRI-1136 review P2)', () => {
  it('flags RuntimeV2 / runtimeV2 / RUNTIME_V2 identifiers and fails strict', () => {
    const root = tempScanRoot();
    fs.writeFileSync(
      path.join(root, 'identifiers.ts'),
      'export const RuntimeV2Thing = 1;\nexport const runtimeV2Thing = RuntimeV2Thing;\nexport const RUNTIME_V2_THING = 2;\n',
    );
    const result = runRoot(root, '--strict', '--json');
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.inventory['runtime-v2-identifier']).toBe(4);
    expect(parsed.findings.some((finding) => finding.rule === 'runtime-v2-identifier')).toBe(true);
  });

  it('no longer suppresses retired RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS or isRuntimeV2Exclusive aliases', () => {
    const root = tempScanRoot();
    fs.writeFileSync(
      path.join(root, 'alias.ts'),
      'export const RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS = 1; export const RuntimeV2Thing = 2; export const isRuntimeV2Exclusive = true;\n',
    );
    const result = runRoot(root, '--strict', '--json');
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.inventory['runtime-v2-identifier']).toBe(3);
    const identifierFindings = parsed.findings.filter((finding) => finding.rule === 'runtime-v2-identifier');
    expect(identifierFindings).toHaveLength(1);
    expect(identifierFindings[0].count).toBe(3);
  });

  it('the retired RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS alias alone fails strict', () => {
    const root = tempScanRoot();
    fs.writeFileSync(
      path.join(root, 'alias.ts'),
      'export const RUNTIME_V2_EVENT_LOG_CANDIDATE_DIRS = 1;\n',
    );
    const result = runRoot(root, '--strict', '--json');
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.inventory['runtime-v2-identifier']).toBe(1);
    expect(parsed.findings.some((finding) => finding.rule === 'runtime-v2-identifier')).toBe(true);
  });
});
