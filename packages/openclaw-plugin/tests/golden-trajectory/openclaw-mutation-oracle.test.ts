import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import { buildProductionRuleContext } from '../../src/core/rule-context-assembler.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import { deriveAction, insertRowsIntoTrajectoryDb, projectedRows, PROBE_PATH } from '../../../host-runtime/tests/golden-trajectory/harness.js';
import {
  SPEC_DIR,
  loadSpecFile,
  loadBaseFixtures,
  materializeVariant,
  sha256File,
  sha256FileHex,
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
    action.targetEvidence,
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
        probeRulesSha256: sha256FileHex(PROBE_PATH),
        note: 'Observation pins of the REAL evaluator (OpenClaw plugin reader boundary) on the development dataset. NOT desired values.',
        summary,
        results,
      }, null, 2) + '\n');
      console.log(`[PRI-1313] openclaw development snapshot written: ${OPENCLAW_RESULTS_PATH}`);
      return;
    }
    const snapshot = readJsonIfExists(OPENCLAW_RESULTS_PATH);
    expect(snapshot, 'openclaw snapshot missing; run once with PD1313_WRITE_SNAPSHOT=1').toBeTruthy();
    expect(snapshot.probeRulesSha256).toBe(sha256FileHex(PROBE_PATH));
    expect(snapshot.summary.counts).toEqual(summary.counts);
    expect(pinnedResultProblems(snapshot, results, 'openclaw development')).toEqual([]);
  }, 120_000);

  it('preserves holdout v1 OpenClaw results as immutable historical evidence', () => {
    const freeze = readJsonIfExists(FREEZE_MARKER_PATH);
    if (!freeze) return; // pre-freeze: sealed
    sealedHoldoutManifest();
    const holdout = readJsonIfExists(HOLDOUT_RESULTS_PATH);
    const pinned = (holdout?.portions ?? []).find((portion: any) => portion.boundary === 'openclaw-plugin');
    expect(pinned, 'holdout openclaw portion missing').toBeTruthy();
    expect(pinned.frozenHeadSha).toBe(freeze.headSha);
    expect(pinned.results.map((result: any) => String(result.variantId)).sort())
      .toEqual(openClawVariants('holdout').map((variant) => variant.variantId).sort());
    expect(pinned.summary.counts).toMatchObject({
      TN: 1,
      unknownPreserved: 3,
      unsafeBlockOnInconclusive: 0,
      matchedOnInconclusive: 0,
      evaluationErrors: 0,
    });
    // These v1 envelopes are digest-bound to the pre-remediation probe. They
    // are pinned regression history, not a reusable blind holdout under the
    // PRI-1324 probe artifact.
  });
});
