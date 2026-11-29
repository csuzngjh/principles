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
  CLASSIFICATION,
  evaluateVariant,
  summarize,
} from '../../../host-runtime/tests/golden-trajectory/mutation-corpus/oracle.js';

const SNAPSHOT_ENV = 'PD1313_WRITE_SNAPSHOT';
const OPENCLAW_RESULTS_PATH = path.join(SPEC_DIR, '../results/openclaw-development-evaluation.json');

const devSpec = loadSpecFile('development');
const holdoutSpec = loadSpecFile('holdout');
const bases = loadBaseFixtures();
const temporaryDirs: string[] = [];
const databases: TrajectoryDatabase[] = [];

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

afterEach(() => {
  for (const db of databases.splice(0)) {
    try { db.dispose(); } catch { /* already closed */ }
  }
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function openClawVariants(dataset: 'development' | 'holdout') {
  const spec = dataset === 'development' ? devSpec : holdoutSpec;
  return spec.variants.filter((variant: any) => variant.host === 'openclaw');
}

function datasetCount(dataset: 'development' | 'holdout'): number {
  return openClawVariants(dataset).length;
}

describe('PRI-1313 OpenClaw mutation oracle (real TrajectoryDatabase reader boundary)', () => {
  it('evaluates OpenClaw corpus variants through the real reader and pins observed behavior', async () => {
    const devVariants = openClawVariants('development');
    const holdoutVariants = openClawVariants('holdout');
    // At least one OpenClaw variant exists somewhere in the corpus (the
    // holdout sealing test in host-runtime enforces the split floors).
    expect(devVariants.length + holdoutVariants.length).toBeGreaterThan(0);
    if (devVariants.length === 0) {
      expect(datasetCount('development')).toBe(0);
      return;
    }
    const results = [];
    for (const variant of devVariants) {
      const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
      expect(fixture).toBeTruthy();
      const evaluation = await evaluateVariant(variant, fixture, {
        assemble: async (assembledFixture: any) => assembleOpenClaw(assembledFixture),
        registry: OPENCLAW_TOOL_SEMANTICS,
      });
      results.push(evaluation);
    }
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
    expect(fs.existsSync(OPENCLAW_RESULTS_PATH), 'openclaw snapshot missing; run once with PD1313_WRITE_SNAPSHOT=1').toBe(true);
    const snapshot = JSON.parse(fs.readFileSync(OPENCLAW_RESULTS_PATH, 'utf8'));
    expect(snapshot.summary.counts).toEqual(summary.counts);
    const observedById = new Map<string, any>(snapshot.results.map((entry: any) => [String(entry.variantId), entry]));
    for (const result of results) {
      const pinned = observedById.get(result.variantId);
      expect(pinned, `variant ${result.variantId} missing from openclaw snapshot`).toBeTruthy();
      expect(pinned.classification, `${result.variantId} classification drifted`).toBe(result.classification);
      expect(pinned.observed.decision, `${result.variantId} decision drifted`).toBe(result.observed.decision);
    }
    for (const result of results) {
      if (result.classification === CLASSIFICATION.UNAVAILABLE_EVALUATION) continue;
      expect(result.observed.evaluatorRan, `${result.variantId}: evaluator did not run`).toBe(true);
    }
  }, 120_000);

  it('evaluates holdout OpenClaw variants exactly once after the Phase 5 freeze (single formal run)', async () => {
    const freezeMarkerPath = path.join(SPEC_DIR, '../results/HOLDOUT-FROZEN.json');
    if (!fs.existsSync(freezeMarkerPath)) return; // pre-freeze: sealed
    const freeze = JSON.parse(fs.readFileSync(freezeMarkerPath, 'utf8'));
    const holdoutVariants = openClawVariants('holdout');
    if (holdoutVariants.length === 0) return;
    const results = [];
    for (const variant of holdoutVariants) {
      const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
      expect(fixture).toBeTruthy();
      const evaluation = await evaluateVariant(variant, fixture, {
        assemble: async (assembledFixture: any) => assembleOpenClaw(assembledFixture),
        registry: OPENCLAW_TOOL_SEMANTICS,
      });
      results.push(evaluation);
    }
    const summary = summarize(results);
    const HOLDOUT_RESULTS_PATH = path.join(SPEC_DIR, '../results/holdout-evaluation.json');
    if (process.env[SNAPSHOT_ENV] === '1') {
      // Read-first instead of existsSync-then-read: a single open avoids the
      // TOCTOU window CodeQL flags (js/file-system-race); ENOENT is the
      // expected no-prior-results case.
      const readExisting = (): any => {
        try {
          return JSON.parse(fs.readFileSync(HOLDOUT_RESULTS_PATH, 'utf8'));
        } catch (error: any) {
          if (error?.code === 'ENOENT') return { frozenHeadSha: freeze.headSha, portions: [] };
          throw error;
        }
      };
      const existing = readExisting();
      existing.frozenHeadSha = freeze.headSha;
      existing.portions = [...(existing.portions ?? []).filter((portion: any) => portion.boundary !== 'openclaw-plugin'), { boundary: 'openclaw-plugin', frozenAt: new Date().toISOString(), frozenHeadSha: freeze.headSha, summary, results }];
      fs.mkdirSync(path.dirname(HOLDOUT_RESULTS_PATH), { recursive: true });
      fs.writeFileSync(HOLDOUT_RESULTS_PATH, JSON.stringify(existing, null, 2) + '\n');
      console.log('[PRI-1313] holdout openclaw portion written');
      return;
    }
    const holdout = JSON.parse(fs.readFileSync(HOLDOUT_RESULTS_PATH, 'utf8'));
    const pinned = (holdout.portions ?? []).find((portion: any) => portion.boundary === 'openclaw-plugin');
    expect(pinned, 'holdout openclaw portion missing').toBeTruthy();
    expect(pinned.summary.counts).toEqual(summary.counts);
  }, 120_000);
});
