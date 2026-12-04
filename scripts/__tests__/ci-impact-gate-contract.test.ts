// Contract test for the ci.yml impact scope gates (live since 2026-10-27).
//
// Pins the fail-open shape of every gated job's condition. Root cause this
// guards against (review catch 2026-10-27): GitHub Actions implicitly
// prepends `success()` to any job `if` that contains no status-check
// function — so a bare `needs.impact.result != 'success' || …` still SKIPS
// the job when the impact job fails, silently dropping its tests. Every
// gated condition must therefore start with an explicit status function
// (`!cancelled() &&`) and keep the fail-open disjunction inside it.

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { load } from 'js-yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CI_YML = path.resolve(HERE, '..', '..', '.github', 'workflows', 'ci.yml');

interface StepDef {
  name?: string;
  if?: string;
  run?: string;
  'continue-on-error'?: boolean;
}

interface JobDef {
  name?: string;
  needs?: string | string[];
  if?: string;
  outputs?: Record<string, unknown>;
  'continue-on-error'?: boolean;
  steps?: StepDef[];
}

function loadJobs(): Record<string, JobDef> {
  const doc = load(fs.readFileSync(CI_YML, 'utf8')) as { jobs: Record<string, JobDef> };
  return doc.jobs;
}

describe('ci.yml impact scope-gate contract', () => {
  const jobs = loadJobs();

  it('the impact job exposes the prediction as an output', () => {
    expect(jobs.impact).toBeDefined();
    expect(jobs.impact!.outputs).toHaveProperty('impact');
  });

  it('verify-merge never depends on the impact job (required check must always run)', () => {
    const needs = [].concat(jobs['verify-merge']?.needs ?? []);
    expect(needs).not.toContain('impact');
    expect(jobs['verify-merge']?.if).toBeUndefined();
  });

  it('the export-surface gate job is unconditional', () => {
    // `export-surface-gate` runs the merge-base comparison that used to live
    // inside `test-principles-core`. Gating it on `scopes.core` (or on the
    // impact job at all) would let a PR skip the gate by editing
    // scripts/ci/impact.mjs — and a skipped required check is reported as
    // success.
    const job = jobs['export-surface-gate'];
    expect(job, 'export-surface-gate job missing').toBeDefined();
    expect([].concat(job!.needs ?? [])).not.toContain('impact');
    expect(job!.if, 'export-surface-gate must not be conditionally skipped').toBeUndefined();
    expect(job!['continue-on-error'], 'job-level continue-on-error tolerates a red gate').toBeUndefined();
    const steps = job!.steps ?? [];
    expect(
      steps.filter((s) => s['continue-on-error'] === true).map((s) => s.name ?? s.run),
      'a step-level continue-on-error can hide a red gate',
    ).toEqual([]);
    // It must actually run the gate, not a stand-in.
    expect(
      steps.some((s) => typeof s.run === 'string' && /scripts\/check-core-export-surface\.mjs/.test(s.run)),
      'no step in export-surface-gate runs scripts/check-core-export-surface.mjs',
    ).toBe(true);
  });

  it('the core unit-test job is still unconditional and still runs the tests', () => {
    // The gate moved out of this job, but the job remains a required check:
    // it must stay unskippable and must still execute a test runner.
    const job = jobs['test-principles-core'];
    expect(job, 'test-principles-core job missing').toBeDefined();
    expect([].concat(job!.needs ?? [])).not.toContain('impact');
    expect(job!.if, 'test-principles-core must not be conditionally skipped').toBeUndefined();
    // Tolerating a failure keeps the check green without running the tests.
    expect(job!['continue-on-error'], 'job-level continue-on-error tolerates a red job').toBeUndefined();
    const steps = job!.steps ?? [];
    expect(
      steps.filter((s) => s['continue-on-error'] === true).map((s) => s.name ?? s.run),
      'a step-level continue-on-error can hide a red job',
    ).toEqual([]);
    // The job must actually execute a test runner somewhere in its steps.
    expect(
      steps.some((s) => typeof s.run === 'string' && (/npm run test\b/.test(s.run) || /\bvitest\b/.test(s.run))),
      'no step in test-principles-core runs the tests',
    ).toBe(true);
  });

  it('preserves the shared required context and waits for each parallel suite', () => {
    const gate = jobs['test-shared-runtime'];
    expect(gate.name).toBe('Test shared runtime & adapters');
    expect(gate.if).toBe('${{ always() }}');
    expect(gate.needs).toEqual(['test-scripts-core', 'test-scripts-lab', 'test-host-runtime', 'test-codex-adapter']);
    expect(gate['continue-on-error']).toBeUndefined();
    expect(gate.steps?.[1]).toMatchObject({ if: '${{ cancelled() }}', run: 'exit 1' });
    expect(jobs['test-scripts-lab'].if).toBe(
      "${{ !cancelled() && (needs.impact.result != 'success' || fromJSON(needs.impact.outputs.impact).scopes.lab) }}",
    );
  });

  it.each([
    ['success', 0],
    ['skipped', 0],
    ['failure', 1],
    ['cancelled', 1],
  ])('the shared context reports suite result %s', (result, expected) => {
    const command = jobs['test-shared-runtime'].steps?.[0]?.run;
    expect(command).toBeTruthy();
    const env = {
      ...process.env,
      JOB_RESULTS: JSON.stringify({ core: { result: 'success' }, lab: { result } }),
    };
    // Execute the actual workflow step on the same POSIX shell family as CI.
    const child = spawnSync('bash', ['-c', command!], { env, encoding: 'utf8' });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(expected);
    expect(child.stdout).toContain('lab: ' + result);
  });

  it('builds the MCP server before the Codex first-run package fixture runs', () => {
    const steps = jobs['test-codex-adapter'].steps ?? [];
    const mcpBuild = steps.findIndex((step) => step.run?.includes('npm run build --workspace=@principles/pd-mcp-server'));
    const codexTests = steps.findIndex((step) => step.run?.includes('npm test --workspace=@principles/codex-adapter'));
    expect(mcpBuild).toBeGreaterThanOrEqual(0);
    expect(codexTests).toBeGreaterThan(mcpBuild);
  });

  it('runs WorkBuddy consent lifecycle coverage when the WorkBuddy adapter changes', () => {
    expect(jobs['test-host-runtime'].if).toContain('fromJSON(needs.impact.outputs.impact).scopes.workbuddyAdapter');
  });

  it('every job gated on impact keeps the fail-open condition shape', () => {
    const gated = Object.entries(jobs).filter(([, j]) => [].concat(j.needs ?? []).includes('impact'));
    // The design currently gates 11 jobs (test-principles-core was removed from
    // the gate set: it is a required check that must always run); a shrinking
    // gate set is a design change that should show up in this test's diff.
    // (PRI-1071 added test-pd-mcp-server; PRI-1066 added test-workbuddy-adapter
    // after its impact scope had no consumer; the pd-skills single-source
    // renderer added skill-render-contract, whose installer-scope gate is the
    // same fail-open shape verified below.)
    // 2026-11-12 (CI slimming): 15 -> 11. `lint` and
    // `TypeScript Check (pd-console)` duplicated commands already inside the
    // required `verify:merge` gate; `Release Build Parity` folded into
    // `build-openclaw-plugin`; `Test release asset smoke` duplicated the
    // release-reproducibility Tier-1 smoke test.
    // 2026-11-18 (CI runtime): 11 -> 10. `build-openclaw-plugin` folded into
    // `test-openclaw-plugin-coverage` — identical scope gate (`scopes.plugin`),
    // identical install + `npm run build`, every step preserved.
    // 2026-11-21 (PRI-1279 round 5): 10 -> 11. `test-pd-cli-windows` runs the
    // real better-sqlite3 Service Host lock protocol on windows-latest under
    // the same `scopes.cli` gate — same fail-open shape, no new scope.
    expect(gated.length).toBe(16); // one grouped gate replaced by four fail-open suite gates
    for (const [id, job] of gated) {
      const expr = job.if ?? '';
      // The ${{ }} wrapper matters as much as the status function: a bare
      // `!cancelled()` starts with YAML's tag indicator and a bare
      // `needs.… || …` (no status function) gets an implicit success()
      // prepended by GitHub — both shapes silently break fail-open.
      const PREFIX = '${{ !cancelled() && (';
      expect(expr.startsWith(PREFIX), id + ': missing ' + PREFIX + ' prefix').toBe(true);
      expect(expr.endsWith(') }}'), id + ': unbalanced expression wrapper').toBe(true);
      expect(expr, id + ': missing fail-open disjunction').toContain("needs.impact.result != 'success' ||");
      expect(expr, id + ': missing scope consumption').toContain('fromJSON(needs.impact.outputs.impact).scopes.');
    }
  });
});
