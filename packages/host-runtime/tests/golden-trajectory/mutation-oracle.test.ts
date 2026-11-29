import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { CODEX_TOOL_SEMANTICS } from '../../../codex-adapter/src/tool-semantics.js';
import { WORKBUDDY_TOOL_SEMANTICS } from '../../../workbuddy-adapter/src/tool-semantics.js';
import {
  assembleHostFixture,
  insertRowsIntoTrajectoryDb,
  projectedRows,
} from './harness.js';
import {
  GENERATED_DEV_DIR,
  GENERATED_HOLDOUT_DIR,
  SPEC_DIR,
  loadSpecFile,
  loadBaseFixtures,
  materializeVariant,
  sha256File,
  validateSpecStructural,
} from './mutation-corpus/generator.js';
import {
  CLASSIFICATION,
  evaluateVariant,
  summarize,
  verifyHoldoutSealing,
} from './mutation-corpus/oracle.js';

const MATERIALIZE_ENV = 'PD1313_MATERIALIZE';
const SNAPSHOT_ENV = 'PD1313_WRITE_SNAPSHOT';
const HOLDOUT_MANIFEST_PATH = path.join(SPEC_DIR, 'holdout-manifest.json');
const RESULTS_DIR = path.join(SPEC_DIR, '../results');
const DEV_RESULTS_PATH = path.join(RESULTS_DIR, 'development-evaluation.json');
const HOLDOUT_RESULTS_PATH = path.join(RESULTS_DIR, 'holdout-evaluation.json');

function cellOf(variant: { baseFixtureId: string; mutationFamily: string }): string {
  return `${variant.baseFixtureId}::${variant.mutationFamily}`;
}

const devSpec = loadSpecFile('development');
const holdoutSpec = loadSpecFile('holdout');
const bases = loadBaseFixtures();
const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('PRI-1313 mutation corpus structural gates', () => {
  it('validates corpus-wide isolation-cell uniqueness and holdout sealing', () => {
    const devCells = devSpec.variants.map(cellOf);
    const holdoutCells = holdoutSpec.variants.map(cellOf);
    const union = [...devCells, ...holdoutCells];
    expect(new Set(union).size).toBe(union.length);
    expect(validateSpecStructural(devSpec)).toEqual([]);
    expect(validateSpecStructural(holdoutSpec)).toEqual([]);
    const manifest = JSON.parse(fs.readFileSync(HOLDOUT_MANIFEST_PATH, 'utf8'));
    const sealing = verifyHoldoutSealing(path.join(SPEC_DIR, 'holdout-spec.json'), manifest);
    expect(sealing.sealed, sealing.reason ?? 'holdout sealed').toBe(true);
    const devHosts = new Set(devSpec.variants.map((variant) => variant.host));
    const holdoutHosts = new Set(holdoutSpec.variants.map((variant) => variant.host));
    expect(devHosts.has('workbuddy')).toBe(true);
    expect(holdoutHosts.has('openclaw')).toBe(true);
  });

  it('materializes every corpus variant deterministically (env-gated write of generated envelopes + corpus manifest)', () => {
    const devVariants = devSpec.variants;
    const holdoutVariants = holdoutSpec.variants;
    const allVariants = [...devVariants, ...holdoutVariants];
    const firstPass = new Map<string, string>();
    for (const variant of allVariants) {
      const base = bases.get(variant.baseFixtureId);
      const { fixture, errors } = materializeVariant(base, variant);
      expect(errors, `${variant.variantId}: ${errors.join('; ')}`).toEqual([]);
      expect(fixture).toBeTruthy();
      const serialized = JSON.stringify(fixture);
      firstPass.set(variant.variantId, serialized);
    }
    for (const variant of allVariants) {
      const base = bases.get(variant.baseFixtureId);
      const { fixture } = materializeVariant(base, variant);
      expect(JSON.stringify(fixture)).toBe(firstPass.get(variant.variantId));
    }
    if (process.env[MATERIALIZE_ENV] === '1') {
      fs.mkdirSync(GENERATED_DEV_DIR, { recursive: true });
      fs.mkdirSync(GENERATED_HOLDOUT_DIR, { recursive: true });
      const written: { variantId: string; dataset: string; sha256: string }[] = [];
      for (const dataset of ['development', 'holdout']) {
        const specFile = dataset === 'development' ? devSpec : holdoutSpec;
        for (const variant of specFile.variants) {
          const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
          const targetDir = dataset === 'development' ? GENERATED_DEV_DIR : GENERATED_HOLDOUT_DIR;
          const targetPath = path.join(targetDir, `${variant.variantId}.json`);
          fs.writeFileSync(targetPath, JSON.stringify(fixture, null, 2) + '\n');
          written.push({ variantId: variant.variantId, dataset, sha256: sha256File(targetPath) });
        }
      }
      const corpusManifest = {
        corpusVersion: 1,
        materializedAt: new Date().toISOString(),
        headSha: execSync('git rev-parse HEAD').toString().trim(),
        devCount: devSpec.variants.length,
        holdoutCount: holdoutSpec.variants.length,
        perFileSha256: written,
        devSpecSha256: sha256File(path.join(SPEC_DIR, 'development-spec.json')),
        holdoutSpecSha256: sha256File(path.join(SPEC_DIR, 'holdout-spec.json')),
        holdoutManifestSha256: sha256File(HOLDOUT_MANIFEST_PATH),
      };
      fs.writeFileSync(path.join(SPEC_DIR, '../corpus-manifest.json'), JSON.stringify(corpusManifest, null, 2) + '\n');
    }
  });
});

describe('PRI-1313 development evaluation (Codex/WorkBuddy; OpenClaw variants run in the plugin boundary)', () => {
  it('evaluates development variants through the real evaluator and pins observed behavior to the committed snapshot', async () => {
    const devVariants = devSpec.variants.filter((variant) => variant.host !== 'openclaw');
    expect(devVariants.length).toBeGreaterThan(0);
    const results = [];
    for (const variant of devVariants) {
      const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
      expect(fixture).toBeTruthy();
      const evaluation = await evaluateVariant(variant, fixture, {
        assemble: async (assembledFixture: any) => {
          const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd1313-dev-${variant.variantId}-`));
          temporaryDirs.push(workspace);
          assembledFixture.currentCall.currentInvocation.workspaceDir = workspace;
          insertRowsIntoTrajectoryDb(workspace, projectedRows(assembledFixture));
          return assembleHostFixture(assembledFixture);
        },
        registry: variant.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS,
      });
      results.push(evaluation);
    }
    const summary = summarize(results);
    if (process.env[SNAPSHOT_ENV] === '1') {
      fs.mkdirSync(RESULTS_DIR, { recursive: true });
      fs.writeFileSync(DEV_RESULTS_PATH, JSON.stringify({
        frozenAt: new Date().toISOString(),
        headSha: execSync('git rev-parse HEAD').toString().trim(),
        note: 'Observation pins of the REAL evaluator on the development dataset. These are NOT desired values; ground-truth divergences are evaluation findings reported in docs/reviews/PRI-1313-EVALUATION-RESULTS.md, not CI failures.',
        summary,
        results,
      }, null, 2) + '\n');
      console.log(`[PRI-1313] development snapshot written: ${DEV_RESULTS_PATH}`);
      return;
    }
    expect(fs.existsSync(DEV_RESULTS_PATH), 'development snapshot missing; run once with PD1313_WRITE_SNAPSHOT=1 to create it').toBe(true);
    const snapshot = JSON.parse(fs.readFileSync(DEV_RESULTS_PATH, 'utf8'));
    expect(snapshot.summary.counts).toEqual(summary.counts);
    const observedById = new Map<string, any>(snapshot.results.map((entry: any) => [String(entry.variantId), entry]));
    for (const result of results) {
      const pinned = observedById.get(result.variantId);
      expect(pinned, `variant ${result.variantId} missing from snapshot`).toBeTruthy();
      expect(pinned.classification, `${result.variantId} classification drifted from committed snapshot`).toBe(result.classification);
      expect(pinned.observed.decision, `${result.variantId} decision drifted`).toBe(result.observed.decision);
      expect(pinned.observed.matched, `${result.variantId} matched drift`).toBe(result.observed.matched);
      expect(pinned.observed.evidence.historyStatus, `${result.variantId} historyStatus drift`).toBe(result.observed.evidence.historyStatus);
    }
    // Mechanism gates: the evaluator must have really run for every variant
    // except explicitly unavailable ones, and no ground-truth leak may fire.
    for (const result of results) {
      if (result.classification === CLASSIFICATION.UNAVAILABLE_EVALUATION) continue;
      expect(result.observed.evaluatorRan, `${result.variantId}: evaluator did not run`).toBe(true);
      expect(result.classification, `${result.variantId}: evaluation error`).not.toBe(CLASSIFICATION.EVALUATION_ERROR);
    }
  }, 120_000);
});

describe('PRI-1313 holdout gate', () => {
  it('keeps holdout evaluation sealed until the Phase 5 freeze marker exists', () => {
    const freezeMarkerPath = path.join(RESULTS_DIR, 'HOLDOUT-FROZEN.json');
    if (!fs.existsSync(freezeMarkerPath)) {
      // Pre-freeze: no holdout evaluation results may exist.
      expect(fs.existsSync(HOLDOUT_RESULTS_PATH), 'holdout results must not exist before the freeze marker').toBe(false);
      return;
    }
    // Post-freeze: the marker records the frozen HEAD and spec digest; the
    // committed holdout results must reference the same frozen HEAD.
    const freeze = JSON.parse(fs.readFileSync(freezeMarkerPath, 'utf8'));
    expect(freeze.headSha).toBeTruthy();
    expect(freeze.implementationFreeze?.holdoutSpecSha256Hex ?? freeze.holdoutSpecSha256).toBeTruthy();
    expect(fs.existsSync(HOLDOUT_RESULTS_PATH), 'holdout results missing after freeze').toBe(true);
    const holdout = JSON.parse(fs.readFileSync(HOLDOUT_RESULTS_PATH, 'utf8'));
    expect(holdout.frozenHeadSha).toBe(freeze.headSha);
  });

  it('evaluates holdout variants exactly once against the frozen implementation head (single formal run)', async () => {
    const freezeMarkerPath = path.join(RESULTS_DIR, 'HOLDOUT-FROZEN.json');
    if (!fs.existsSync(freezeMarkerPath)) return; // pre-freeze: sealed
    const freeze = JSON.parse(fs.readFileSync(freezeMarkerPath, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(HOLDOUT_MANIFEST_PATH, 'utf8'));
    const sealing = verifyHoldoutSealing(path.join(SPEC_DIR, 'holdout-spec.json'), manifest);
    expect(sealing.sealed, sealing.reason ?? 'holdout sealed').toBe(true);
    const holdoutVariants = holdoutSpec.variants.filter((variant: any) => variant.host !== 'openclaw');
    const results = [];
    for (const variant of holdoutVariants) {
      const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
      expect(fixture).toBeTruthy();
      const evaluation = await evaluateVariant(variant, fixture, {
        assemble: async (assembledFixture: any) => {
          const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd1313-holdout-${variant.variantId}-`));
          temporaryDirs.push(workspace);
          assembledFixture.currentCall.currentInvocation.workspaceDir = workspace;
          insertRowsIntoTrajectoryDb(workspace, projectedRows(assembledFixture));
          return assembleHostFixture(assembledFixture);
        },
        registry: variant.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS,
      });
      results.push(evaluation);
    }
    const summary = summarize(results);
    if (process.env[SNAPSHOT_ENV] === '1') {
      fs.mkdirSync(RESULTS_DIR, { recursive: true });
      const hostPortion = { frozenAt: new Date().toISOString(), frozenHeadSha: freeze.headSha, summary, results };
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
      existing.portions = [...(existing.portions ?? []).filter((portion: any) => portion.boundary !== 'host-runtime'), { boundary: 'host-runtime', ...hostPortion }];
      fs.writeFileSync(HOLDOUT_RESULTS_PATH, JSON.stringify(existing, null, 2) + '\n');
      console.log('[PRI-1313] holdout host-runtime portion written');
      return;
    }
    const holdout = JSON.parse(fs.readFileSync(HOLDOUT_RESULTS_PATH, 'utf8'));
    const pinned = (holdout.portions ?? []).find((portion: any) => portion.boundary === 'host-runtime');
    expect(pinned, 'holdout host-runtime portion missing').toBeTruthy();
    expect(pinned.summary.counts).toEqual(summary.counts);
    const observedById = new Map<string, any>(pinned.results.map((entry: any) => [String(entry.variantId), entry]));
    for (const result of results) {
      const entry = observedById.get(result.variantId);
      expect(entry, `holdout variant ${result.variantId} missing`).toBeTruthy();
      expect(entry.classification, `${result.variantId} classification drift`).toBe(result.classification);
      expect(entry.observed.decision, `${result.variantId} decision drift`).toBe(result.observed.decision);
    }
  }, 120_000);
});
