import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import { buildProductionRuleContext } from '../../src/core/rule-context-assembler.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import { deriveAction, insertRowsIntoTrajectoryDb, projectedRows } from '../../../host-runtime/tests/golden-trajectory/harness.js';
import {
  SPEC_DIR,
  loadSpecFile,
  loadBaseFixtures,
  materializeVariant,
} from '../../../host-runtime/tests/golden-trajectory/mutation-corpus/generator.js';
import {
  evaluateVariant,
  mergeHoldoutPortion,
  pinnedResultProblems,
  readJsonIfExists,
  summarize,
  verifyHoldoutSealing,
  type VariantEvaluation,
} from '../../../host-runtime/tests/golden-trajectory/mutation-corpus/oracle.js';
import type { VariantSpec } from '../../../host-runtime/tests/golden-trajectory/mutation-corpus/spec-types.js';

const SNAPSHOT_ENV = 'PD1313_WRITE_SNAPSHOT';
const HOLDOUT_SPEC_PATH = path.join(SPEC_DIR, 'holdout-spec.json');
const HOLDOUT_MANIFEST_PATH = path.join(SPEC_DIR, 'holdout-manifest.json');
const FREEZE_MARKER_PATH = path.join(SPEC_DIR, '../results/HOLDOUT-FROZEN.json');
const OPENCLAW_RESULTS_PATH = path.join(SPEC_DIR, '../results/openclaw-development-evaluation.json');
const HOLDOUT_RESULTS_PATH = path.join(SPEC_DIR, '../results/holdout-evaluation.json');

const devSpec = loadSpecFile('development');
const holdoutSpec = loadSpecFile('holdout');
const bases = loadBaseFixtures();
const temporaryDirs: string[] = [];
const databases: TrajectoryDatabase[] = [];

/** Every holdout consumer seals the holdout before touching it. */
function sealedHoldoutManifest(): any {
  const manifest = readJsonIfExists(HOLDOUT_MANIFEST_PATH);
  const freeze = readJsonIfExists(FREEZE_MARKER_PATH);
  const sealing = verifyHoldoutSealing(HOLDOUT_SPEC_PATH, manifest, freeze?.implementationFreeze?.holdoutSpecSha256Hex);
  expect(sealing.sealed, sealing.reason ?? 'holdout sealed').toBe(true);
  return manifest;
}

function assembleOpenClaw(fixture: any) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd1313-oc-${fixture.fixtureId}-`));
  temporaryDirs.push(workspace);
  fixture.currentCall.currentInvocation.workspaceDir = workspace;
  insertRowsIntoTrajectoryDb(workspace, projectedRows(fixture));
  const db = new TrajectoryDatabase({ workspaceDir: workspace });
  databases.push(db);
  const invocation = fixture.currentCall.invocationInput;
  const action = deriveAction(invocation, OPENCLAW_TOOL_SEMANTICS);
  const context = buildProductionRuleContext(
    invocation.sessionId ?? 's1',
    action.normalizedPath,
    db,
    '/repo',
    fixture.hostShape.windowSize,
  );
  return { action, context, unavailableReason: context.history?.status === 'unavailable' ? context.history.unavailableReason ?? null : null };
}

/** Evaluate one variant through the real OpenClaw TrajectoryDatabase reader boundary. */
async function evaluateThroughOpenClaw(variant: VariantSpec): Promise<VariantEvaluation> {
  const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
  expect(fixture, `${variant.variantId}: materialization failed`).toBeTruthy();
  return evaluateVariant(variant, fixture, {
    assemble: async (assembledFixture: any) => assembleOpenClaw(assembledFixture),
    registry: OPENCLAW_TOOL_SEMANTICS,
  });
}

afterEach(() => {
  for (const db of databases.splice(0)) {
    try { db.dispose(); } catch { /* already closed */ }
  }
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function openClawVariants(dataset: 'development' | 'holdout'): VariantSpec[] {
  const spec = dataset === 'development' ? devSpec : holdoutSpec;
  return spec.variants.filter((variant: VariantSpec) => variant.host === 'openclaw');
}

describe('PRI-1313 OpenClaw mutation oracle (real TrajectoryDatabase reader boundary)', () => {
  it('evaluates OpenClaw development variants through the real reader and matches the committed observation pins', async () => {
    const devVariants = openClawVariants('development');
    expect(devVariants.length).toBeGreaterThan(0);
    const results: VariantEvaluation[] = [];
    for (const variant of devVariants) results.push(await evaluateThroughOpenClaw(variant));
    const summary = summarize(results);
    if (process.env[SNAPSHOT_ENV] === '1') {
      fs.mkdirSync(path.dirname(OPENCLAW_RESULTS_PATH), { recursive: true });
      fs.writeFileSync(OPENCLAW_RESULTS_PATH, JSON.stringify({
        frozenAt: new Date().toISOString(),
        headSha: execSync('git rev-parse HEAD').toString().trim(),
        note: 'Observation pins of the REAL evaluator (OpenClaw plugin reader boundary) on the development dataset. NOT desired values.',
        summary,
        results,
      }, null, 2) + '\n');
      console.log(`[PRI-1313] openclaw development snapshot written: ${OPENCLAW_RESULTS_PATH}`);
      return;
    }
    const snapshot = readJsonIfExists(OPENCLAW_RESULTS_PATH);
    expect(snapshot, 'openclaw snapshot missing; run once with PD1313_WRITE_SNAPSHOT=1').toBeTruthy();
    expect(snapshot.summary.counts).toEqual(summary.counts);
    expect(pinnedResultProblems(snapshot, results, 'openclaw development')).toEqual([]);
  }, 120_000);

  it('evaluates holdout OpenClaw variants exactly once after the Phase 5 freeze (single formal run)', async () => {
    const freeze = readJsonIfExists(FREEZE_MARKER_PATH);
    if (!freeze) return; // pre-freeze: sealed
    // The seal is verified (in normal AND snapshot mode) before any holdout
    // variant is materialized: this file can run on its own, so the
    // host-runtime structural gate is not guaranteed to have executed.
    sealedHoldoutManifest();
    const holdoutVariants = openClawVariants('holdout');
    expect(holdoutVariants.length).toBeGreaterThan(0);
    const results: VariantEvaluation[] = [];
    for (const variant of holdoutVariants) results.push(await evaluateThroughOpenClaw(variant));
    const summary = summarize(results);
    if (process.env[SNAPSHOT_ENV] === '1') {
      // Shared read-modify-write with the host-runtime boundary: runs under an
      // exclusive lock so neither portion can overwrite the other.
      mergeHoldoutPortion({ resultsPath: HOLDOUT_RESULTS_PATH, boundary: 'openclaw-plugin', frozenHeadSha: freeze.headSha, summary, results });
      console.log('[PRI-1313] holdout openclaw portion written');
      return;
    }
    const holdout = readJsonIfExists(HOLDOUT_RESULTS_PATH);
    const pinned = (holdout?.portions ?? []).find((portion: any) => portion.boundary === 'openclaw-plugin');
    expect(pinned, 'holdout openclaw portion missing').toBeTruthy();
    expect(pinned.summary.counts).toEqual(summary.counts);
    // Per-variant identity check: equal counts must not hide a missing,
    // renamed or swapped holdout result.
    expect(pinnedResultProblems(pinned, results, 'openclaw holdout')).toEqual([]);
  }, 120_000);
});
