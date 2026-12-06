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
  materializeFixturePathsForPlatform,
  projectedRows,
  PROBE_PATH,
} from './harness.js';
import {
  GENERATED_DEV_DIR,
  GENERATED_HOLDOUT_DIR,
  GENERATED_HOLDOUT_V2_DIR,
  SPEC_DIR,
  loadSpecFile,
  loadBaseFixtures,
  materializeVariant,
  sha256File,
  sha256FileHex,
  validateSpecStructural,
} from './mutation-corpus/generator.js';
import {
  CLASSIFICATION,
  classifyUnavailableOutcome,
  evaluateVariant,
  liveEvaluationEvidenceProblems,
  mergeHoldoutPortion,
  pinnedResultProblems,
  readJsonIfExists,
  summarize,
  verifyHoldoutSealing,
  SUPPORTED_HOLDOUT_V2_VERSION,
  type ObservedOutcome,
  type VariantEvaluation,
} from './mutation-corpus/oracle.js';
import type { SpecFile, VariantSpec } from './mutation-corpus/spec-types.js';

const MATERIALIZE_ENV = 'PD1313_MATERIALIZE';
const SNAPSHOT_ENV = 'PD1313_WRITE_SNAPSHOT';
const HOLDOUT_V2_WRITE_ENV = 'PD1324_WRITE_HOLDOUT_V2';
const DEV_SPEC_PATH = path.join(SPEC_DIR, 'development-spec.json');
const HOLDOUT_SPEC_PATH = path.join(SPEC_DIR, 'holdout-spec.json');
const HOLDOUT_MANIFEST_PATH = path.join(SPEC_DIR, 'holdout-manifest.json');
const HOLDOUT_V2_SPEC_PATH = path.join(SPEC_DIR, 'holdout-v2-spec.json');
const HOLDOUT_V2_MANIFEST_PATH = path.join(SPEC_DIR, 'holdout-v2-manifest.json');
const CORPUS_MANIFEST_PATH = path.join(SPEC_DIR, '../corpus-manifest.json');
const RESULTS_DIR = path.join(SPEC_DIR, '../results');
const FREEZE_MARKER_PATH = path.join(RESULTS_DIR, 'HOLDOUT-FROZEN.json');
const HOLDOUT_V2_FREEZE_MARKER_PATH = path.join(RESULTS_DIR, 'HOLDOUT-V2-FROZEN.json');
const DEV_RESULTS_PATH = path.join(RESULTS_DIR, 'development-evaluation.json');
const HOLDOUT_RESULTS_PATH = path.join(RESULTS_DIR, 'holdout-evaluation.json');
const HOLDOUT_V2_RESULTS_PATH = path.join(RESULTS_DIR, 'holdout-v2-evaluation.json');

function cellOf(variant: { baseFixtureId: string; mutationFamily: string }): string {
  return `${variant.baseFixtureId}::${variant.mutationFamily}`;
}

/** The Phase 5 freeze record (absent before the freeze). */
function freezeRecord(): any {
  return readJsonIfExists(FREEZE_MARKER_PATH);
}

/** Every holdout consumer seals the holdout before touching it. */
function sealedHoldoutManifest(): any {
  const manifest = readJsonIfExists(HOLDOUT_MANIFEST_PATH);
  const freeze = freezeRecord();
  const sealing = verifyHoldoutSealing(HOLDOUT_SPEC_PATH, manifest, freeze?.implementationFreeze?.holdoutSpecSha256Hex);
  expect(sealing.sealed, sealing.reason ?? 'holdout sealed').toBe(true);
  return manifest;
}

/** The PRI-1324 parallel freeze record (absent before the v2 freeze). */
function freezeRecordV2(): any {
  return readJsonIfExists(HOLDOUT_V2_FREEZE_MARKER_PATH);
}

/** Every v2 consumer seals v2 as v2; neither v1 nor v2 may substitute for the other. */
function sealedHoldoutV2Manifest(): any {
  const manifest = readJsonIfExists(HOLDOUT_V2_MANIFEST_PATH);
  const freeze = freezeRecordV2();
  const sealing = verifyHoldoutSealing(HOLDOUT_V2_SPEC_PATH, manifest, freeze?.implementationFreeze?.holdoutSpecSha256Hex, {
    expectedVersion: SUPPORTED_HOLDOUT_V2_VERSION,
    expectedDataset: 'holdout-v2',
  });
  expect(sealing.sealed, sealing.reason ?? 'holdout v2 sealed').toBe(true);
  expect(freeze?.implementationFreeze?.probeRulesSha256).toBe(sha256FileHex(PROBE_PATH));
  return manifest;
}

function generatedDir(dataset: string): string {
  if (dataset === 'development') return GENERATED_DEV_DIR;
  if (dataset === 'holdout') return GENERATED_HOLDOUT_DIR;
  if (dataset === 'holdout-v2') return GENERATED_HOLDOUT_V2_DIR;
  throw new Error(`unknown mutation-corpus generated dataset: ${dataset}`);
}

const devSpec = loadSpecFile('development');
const holdoutSpec = loadSpecFile('holdout');
const holdoutV2Spec = loadSpecFile('holdout-v2');
// v1 is a permanently frozen historical holdout. Its generated envelopes are
// pinned as artifacts, but they are not re-materialized against the remediated
// probe implementation. Development and v2 are the live generated corpora.
const liveGeneratedVariants = [...devSpec.variants, ...holdoutV2Spec.variants];
const bases = loadBaseFixtures();
const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Evaluate one variant through the real Codex/WorkBuddy provider boundary. */
async function evaluateThroughHostRuntime(variant: VariantSpec, label: string): Promise<VariantEvaluation> {
  const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
  expect(fixture, `${variant.variantId}: materialization failed`).toBeTruthy();
  const executionFixture = materializeFixturePathsForPlatform(fixture);
  return evaluateVariant(variant, executionFixture, {
    assemble: async (assembledFixture: any) => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `pd1313-${label}-${variant.variantId}-`));
      temporaryDirs.push(workspace);
      assembledFixture.currentCall.currentInvocation.workspaceDir = workspace;
      insertRowsIntoTrajectoryDb(workspace, projectedRows(assembledFixture));
      return assembleHostFixture(assembledFixture);
    },
    registry: variant.host === 'codex' ? CODEX_TOOL_SEMANTICS : WORKBUDDY_TOOL_SEMANTICS,
  });
}

function requireResult(results: readonly VariantEvaluation[], variantId: string): VariantEvaluation {
  const result = results.find((entry) => entry.variantId === variantId);
  if (!result) throw new Error(`missing evaluation result for ${variantId}`);
  return result;
}

/**
 * Positive, variant-specific execution-path evidence for PRI-1324. These
 * assertions run before snapshot writing as well as in compare mode, so a
 * wrong semantic observation cannot be frozen merely because snapshot mode
 * was enabled (ERR-088/ERR-178).
 */
function expectHoldoutV2SemanticPosture(results: readonly VariantEvaluation[]): void {
  const distinct = requireResult(results, 'm-ci1-wb-call-identity-distinct-positive');
  expect(distinct.observed.decision).toBe('block');
  expect(distinct.observed.matched).toBe(true);
  expect(distinct.observed.gateDecision).toBe('deny');
  expect(distinct.classification).toBe(CLASSIFICATION.TP);

  const unprovenIdentity = requireResult(results, 'm-ci2-wb-call-identity-null-unproven');
  expect(unprovenIdentity.observed.decision).toBe('allow');
  expect(unprovenIdentity.observed.matched).toBe(false);
  expect(unprovenIdentity.observed.reason).toBe('call_identity_unproven');
  expect(unprovenIdentity.observed.gateDecision).toBe('allow');
  expect(unprovenIdentity.classification).toBe(CLASSIFICATION.UNKNOWN_PRESERVED);

  for (const variantId of ['m-ta1-codex-target-attribution-synthetic-collapse', 'm-ta2-codex-target-attribution-opaque-identical']) {
    const result = requireResult(results, variantId);
    expect(result.observed.decision).toBe('allow');
    expect(result.observed.matched).toBe(false);
    expect(result.observed.reason).toBe('target_attribution_unproven');
    expect(result.observed.gateDecision).toBe('allow');
    expect(result.observed.evidence?.factsPosture).toBe('degraded-unknown');
    expect(result.classification).toBe(CLASSIFICATION.UNKNOWN_PRESERVED);
  }
}

describe('PRI-1313 mutation corpus structural gates', () => {
  it('validates corpus-wide isolation-cell uniqueness and both sealed holdout manifests', () => {
    const devCells = devSpec.variants.map(cellOf);
    const holdoutCells = holdoutSpec.variants.map(cellOf);
    const holdoutV2Cells = holdoutV2Spec.variants.map(cellOf);
    const union = [...devCells, ...holdoutCells, ...holdoutV2Cells];
    expect(new Set(union).size).toBe(union.length);
    expect(validateSpecStructural(devSpec)).toEqual([]);
    expect(validateSpecStructural(holdoutSpec)).toEqual([]);
    expect(validateSpecStructural(holdoutV2Spec)).toEqual([]);
    sealedHoldoutManifest();
    sealedHoldoutV2Manifest();
    const devHosts = new Set(devSpec.variants.map((variant) => variant.host));
    const holdoutHosts = new Set(holdoutSpec.variants.map((variant) => variant.host));
    const holdoutV2Hosts = new Set(holdoutV2Spec.variants.map((variant) => variant.host));
    expect(devHosts.has('workbuddy')).toBe(true);
    expect(holdoutHosts.has('openclaw')).toBe(true);
    expect(holdoutV2Hosts.has('workbuddy')).toBe(true);
    expect(holdoutV2Hosts.has('codex')).toBe(true);

    // PRI-1324 v2 is a parallel holdout, not a v1 edit: independence means
    // disjoint base scenarios AND disjoint mutation-family vocabulary from v1,
    // not merely formally distinct (base x family) cells.
    const v1Bases = new Set(holdoutSpec.variants.map((variant) => variant.baseFixtureId));
    const v1Families = new Set(holdoutSpec.variants.map((variant) => variant.mutationFamily));
    expect(holdoutV2Spec.variants.filter((variant) => v1Bases.has(variant.baseFixtureId))).toEqual([]);
    expect(holdoutV2Spec.variants.filter((variant) => v1Families.has(variant.mutationFamily))).toEqual([]);
  });

  it('materializes every corpus variant deterministically and matches the committed derived envelopes', () => {
    const allVariants = liveGeneratedVariants;
    sealedHoldoutManifest();
    sealedHoldoutV2Manifest();
    const firstPass = new Map<string, string>();
    for (const variant of allVariants) {
      const base = bases.get(variant.baseFixtureId);
      const { fixture, errors } = materializeVariant(base, variant);
      expect(errors, `${variant.variantId}: ${errors.join('; ')}`).toEqual([]);
      expect(fixture).toBeTruthy();
      firstPass.set(variant.variantId, JSON.stringify(fixture));
    }
    for (const variant of allVariants) {
      const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
      expect(JSON.stringify(fixture)).toBe(firstPass.get(variant.variantId));
    }
    if (process.env[MATERIALIZE_ENV] === '1') {
      const written: { variantId: string; dataset: string; sha256: string }[] = [];
      for (const variant of allVariants) {
        const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
        const targetDir = generatedDir(variant.dataset);
        fs.mkdirSync(targetDir, { recursive: true });
        const targetPath = path.join(targetDir, `${variant.variantId}.json`);
        const serialized = JSON.stringify(fixture, null, 2) + '\n';
        // Materialization is corpus-wide for determinism, but unchanged sealed
        // artifacts must not be touched merely to refresh their mtimes.
        let existingSerialized: string | null = null;
        try {
          existingSerialized = fs.readFileSync(targetPath, 'utf8');
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        if (existingSerialized !== serialized) {
          fs.writeFileSync(targetPath, serialized);
        }
        written.push({ variantId: variant.variantId, dataset: variant.dataset, sha256: sha256File(targetPath) });
      }
      const existingCorpusManifest = readJsonIfExists(CORPUS_MANIFEST_PATH);
      const holdoutV1Ids = new Set(holdoutSpec.variants.map((variant) => variant.variantId));
      const frozenV1Entries = (existingCorpusManifest?.perFileSha256 ?? []).filter((entry: any) => holdoutV1Ids.has(String(entry.variantId)));
      expect(frozenV1Entries.length, 'holdout v1 generated-envelope pins must be carried forward, never rewritten').toBe(holdoutSpec.variants.length);
      written.push(...frozenV1Entries);
      const corpusManifest = {
        corpusVersion: 1,
        materializedAt: new Date().toISOString(),
        // Informational only: the last commit at materialization time. The
        // per-file / spec digests below are the authority for "what was built".
        headSha: execSync('git rev-parse HEAD').toString().trim(),
        devCount: devSpec.variants.length,
        holdoutCount: holdoutSpec.variants.length,
        holdoutV2Count: holdoutV2Spec.variants.length,
        perFileSha256: written,
        devSpecSha256: sha256File(DEV_SPEC_PATH),
        holdoutSpecSha256: sha256File(HOLDOUT_SPEC_PATH),
        holdoutManifestSha256: sha256File(HOLDOUT_MANIFEST_PATH),
        holdoutV2SpecSha256: sha256File(HOLDOUT_V2_SPEC_PATH),
        holdoutV2ManifestSha256: sha256File(HOLDOUT_V2_MANIFEST_PATH),
      };
      fs.writeFileSync(CORPUS_MANIFEST_PATH, JSON.stringify(corpusManifest, null, 2) + '\n');
    }
    // Derived artifacts: every committed envelope must equal a fresh
    // materialization and carry the digest recorded in corpus-manifest.json.
    const corpusManifest = readJsonIfExists(CORPUS_MANIFEST_PATH);
    expect(corpusManifest, 'corpus-manifest.json missing; run once with PD1313_MATERIALIZE=1').toBeTruthy();
    const pinnedDigests = new Map<string, string>(corpusManifest.perFileSha256.map((entry: any) => [String(entry.variantId), String(entry.sha256)]));
    for (const variant of allVariants) {
      const committedPath = path.join(generatedDir(variant.dataset), `${variant.variantId}.json`);
      const committed = readJsonIfExists(committedPath);
      expect(committed, `${variant.variantId}: committed envelope missing; run once with PD1313_MATERIALIZE=1`).toBeTruthy();
      expect(JSON.stringify(committed), `${variant.variantId}: committed envelope differs from a fresh materialization`).toBe(firstPass.get(variant.variantId));
      expect(sha256File(committedPath), `${variant.variantId}: envelope digest drifted from corpus-manifest.json`).toBe(pinnedDigests.get(variant.variantId));
    }
    // Holdout v1 is immutable historical evidence, not a regenerable live
    // corpus artifact. Verify its committed bytes against the carried-forward
    // pins without requiring them to materialize under the remediated probe.
    for (const variant of holdoutSpec.variants) {
      const committedPath = path.join(generatedDir(variant.dataset), `${variant.variantId}.json`);
      const committed = readJsonIfExists(committedPath);
      expect(committed, `${variant.variantId}: frozen v1 envelope missing`).toBeTruthy();
      expect(sha256File(committedPath), `${variant.variantId}: frozen v1 envelope digest drifted`).toBe(pinnedDigests.get(variant.variantId));
    }
    expect(corpusManifest.devSpecSha256).toBe(sha256File(DEV_SPEC_PATH));
    expect(corpusManifest.holdoutSpecSha256).toBe(sha256File(HOLDOUT_SPEC_PATH));
    expect(corpusManifest.holdoutManifestSha256).toBe(sha256File(HOLDOUT_MANIFEST_PATH));
    expect(corpusManifest.holdoutV2SpecSha256).toBe(sha256File(HOLDOUT_V2_SPEC_PATH));
    expect(corpusManifest.holdoutV2ManifestSha256).toBe(sha256File(HOLDOUT_V2_MANIFEST_PATH));
  });
});

describe('PRI-1313 development evaluation (Codex/WorkBuddy; OpenClaw variants run in the plugin boundary)', () => {
  it('evaluates development variants through the real evaluator and matches the committed observation pins', async () => {
    const devVariants = devSpec.variants.filter((variant: VariantSpec) => variant.host !== 'openclaw');
    expect(devVariants.length).toBeGreaterThan(0);
    const results: VariantEvaluation[] = [];
    for (const variant of devVariants) results.push(await evaluateThroughHostRuntime(variant, 'dev'));
    const summary = summarize(results);
    if (process.env[SNAPSHOT_ENV] === '1') {
      fs.mkdirSync(RESULTS_DIR, { recursive: true });
      fs.writeFileSync(DEV_RESULTS_PATH, JSON.stringify({
        frozenAt: new Date().toISOString(),
        headSha: execSync('git rev-parse HEAD').toString().trim(),
        probeRulesSha256: sha256FileHex(PROBE_PATH),
        note: 'Observation pins of the REAL evaluator on the development dataset. These are NOT desired values; ground-truth divergences are evaluation findings reported in docs/reviews/PRI-1313-EVALUATION-RESULTS.md, not CI failures.',
        summary,
        results,
      }, null, 2) + '\n');
      console.log(`[PRI-1313] development snapshot written: ${DEV_RESULTS_PATH}`);
      return;
    }
    const snapshot = readJsonIfExists(DEV_RESULTS_PATH);
    expect(snapshot, 'development snapshot missing; run once with PD1313_WRITE_SNAPSHOT=1 to create it').toBeTruthy();
    expect(snapshot.probeRulesSha256).toBe(sha256FileHex(PROBE_PATH));
    expect(snapshot.summary.counts).toEqual(summary.counts);
    expect(pinnedResultProblems(snapshot, results, 'development')).toEqual([]);
  }, 120_000);

  it('surfaces a production-gate execution failure as EVALUATION_ERROR instead of a success classification', async () => {
    const variant = devSpec.variants.find((entry: VariantSpec) => entry.variantId === 'm-t3-wb-history-write-to-edit-alias-block');
    if (!variant) throw new Error('m-t3 is missing from the development spec');
    const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
    const evaluation = await evaluateVariant(variant, materializeFixturePathsForPlatform(fixture), {
      assemble: async (assembledFixture: any) => {
        const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd1313-gate-failure-'));
        temporaryDirs.push(workspace);
        assembledFixture.currentCall.currentInvocation.workspaceDir = workspace;
        insertRowsIntoTrajectoryDb(workspace, projectedRows(assembledFixture));
        const assembled = await assembleHostFixture(assembledFixture);
        // Sabotage only the gate's state location (a path below a regular
        // file). The probe already ran on the assembled context, so any
        // failure from here on belongs to the production gate alone.
        const blocker = path.join(workspace, 'blocker');
        fs.writeFileSync(blocker, 'not a directory');
        assembledFixture.currentCall.currentInvocation.workspaceDir = path.join(blocker, 'workspace');
        return assembled;
      },
      registry: WORKBUDDY_TOOL_SEMANTICS,
    });
    // Positive control: the probe layer did reach a block, so a swallowed gate
    // failure would otherwise have been recorded as TP.
    expect(evaluation.observed.decision).toBe('block');
    expect(evaluation.classification).toBe(CLASSIFICATION.EVALUATION_ERROR);
    expect(evaluation.classificationReason).toContain('gate execution failed');
  });
});

describe('PRI-1313 holdout gate', () => {
  it('keeps the holdout bound to the frozen record (single formal run)', () => {
    const freeze = freezeRecord();
    if (!freeze) {
      // Pre-freeze: no holdout evaluation results may exist.
      expect(readJsonIfExists(HOLDOUT_RESULTS_PATH), 'holdout results must not exist before the freeze marker').toBeUndefined();
      return;
    }
    expect(freeze.headSha).toBeTruthy();
    sealedHoldoutManifest();
    const holdout = readJsonIfExists(HOLDOUT_RESULTS_PATH);
    expect(holdout, 'holdout results missing after freeze').toBeTruthy();
    expect(holdout.frozenHeadSha).toBe(freeze.headSha);
  });

  it('preserves holdout v1 as immutable historical results instead of re-running it under a new probe digest', () => {
    const freeze = freezeRecord();
    if (!freeze) return; // pre-freeze: sealed
    sealedHoldoutManifest();
    const holdout = readJsonIfExists(HOLDOUT_RESULTS_PATH);
    const pinned = (holdout?.portions ?? []).find((portion: any) => portion.boundary === 'host-runtime');
    expect(pinned, 'holdout host-runtime portion missing').toBeTruthy();
    expect(pinned.frozenHeadSha).toBe(freeze.headSha);
    expect(pinned.results.map((result: any) => String(result.variantId)).sort())
      .toEqual(holdoutSpec.variants.filter((variant) => variant.host !== 'openclaw').map((variant) => variant.variantId).sort());
    expect(pinned.summary.counts).toMatchObject({
      TP: 1,
      FP: 0,
      TN: 1,
      FN: 0,
      unknownPreserved: 1,
      unsafeBlockOnInconclusive: 0,
      matchedOnInconclusive: 0,
      evaluationErrors: 0,
    });
    // The PRI-1324 probe remediation intentionally changes the probe artifact
    // digest. Re-executing these digest-bound v1 envelopes would either fail
    // binding for the wrong reason or require rewriting frozen history; both
    // are prohibited. v2 is the only post-remediation formal holdout.
  });
});

describe('PRI-1324 holdout v2 gate', () => {
  it('keeps holdout v2 bound to its own frozen record without touching the v1 freeze', () => {
    const freeze = freezeRecordV2();
    if (!freeze) {
      // Pre-freeze: no v2 evaluation results may exist.
      expect(readJsonIfExists(HOLDOUT_V2_RESULTS_PATH), 'holdout v2 results must not exist before the v2 freeze marker').toBeUndefined();
      return;
    }
    expect(freeze.headSha).toBeTruthy();
    sealedHoldoutV2Manifest();
    const holdoutV2 = readJsonIfExists(HOLDOUT_V2_RESULTS_PATH);
    expect(holdoutV2, 'holdout v2 results missing after freeze').toBeTruthy();
    expect(holdoutV2.frozenHeadSha).toBe(freeze.headSha);
  });

  it('evaluates holdout v2 variants exactly once against the v2 frozen implementation head', async () => {
    const freeze = freezeRecordV2();
    if (!freeze) return; // pre-freeze: sealed
    sealedHoldoutV2Manifest();
    const holdoutV2Variants = holdoutV2Spec.variants.filter((variant: VariantSpec) => variant.host !== 'openclaw');
    expect(holdoutV2Variants.length).toBe(holdoutV2Spec.variants.length);
    const results: VariantEvaluation[] = [];
    for (const variant of holdoutV2Variants) results.push(await evaluateThroughHostRuntime(variant, 'holdout-v2'));
    expectHoldoutV2SemanticPosture(results);
    const summary = summarize(results);
    if (process.env[HOLDOUT_V2_WRITE_ENV] === '1') {
      const currentHeadSha = execSync('git rev-parse HEAD').toString().trim();
      expect(currentHeadSha, 'formal holdout v2 writes must run exactly at the frozen implementation head').toBe(freeze.headSha);
      expect(readJsonIfExists(HOLDOUT_V2_RESULTS_PATH), 'formal holdout v2 results already exist; refusing to replace them').toBeUndefined();
      // Same locked portion format as v1, in a physically separate results file.
      mergeHoldoutPortion({ resultsPath: HOLDOUT_V2_RESULTS_PATH, boundary: 'host-runtime', frozenHeadSha: freeze.headSha, summary, results });
      console.log('[PRI-1324] holdout v2 host-runtime portion written');
      return;
    }
    const holdoutV2 = readJsonIfExists(HOLDOUT_V2_RESULTS_PATH);
    const pinned = (holdoutV2?.portions ?? []).find((portion: any) => portion.boundary === 'host-runtime');
    expect(pinned, 'holdout v2 host-runtime portion missing').toBeTruthy();
    expect(pinned.summary.counts).toEqual(summary.counts);
    expect(pinnedResultProblems(pinned, results, 'holdout-v2')).toEqual([]);
  }, 120_000);
});

describe('PRI-1313 holdout seal negative controls', () => {
  it('rejects cell, count and unversioned-content drift that the digest alone cannot see', () => {
    const manifest = sealedHoldoutManifest();
    const wrongFamily = { ...manifest, familyCells: manifest.familyCells.map((cell: any, index: number) => (index === 0 ? { ...cell, mutationFamily: 'path' } : cell)) };
    expect(verifyHoldoutSealing(HOLDOUT_SPEC_PATH, wrongFamily).reason).toContain('familyCells drifted');
    const wrongCount = { ...manifest, counts: { ...manifest.counts, total: manifest.counts.total - 1 } };
    expect(verifyHoldoutSealing(HOLDOUT_SPEC_PATH, wrongCount).reason).toContain('counts drifted');
    const unversionedEdit = verifyHoldoutSealing(HOLDOUT_SPEC_PATH, manifest, '0'.repeat(64));
    expect(unversionedEdit.sealed).toBe(false);
    expect(unversionedEdit.reason).toContain('independently frozen record');
    const unsupportedVersion = verifyHoldoutSealing(HOLDOUT_SPEC_PATH, { ...manifest, holdoutVersion: 2 });
    expect(unsupportedVersion.reason).toContain('unexpected holdoutVersion 2');
  });

  it('keeps the parallel v1 and v2 seals non-interchangeable and rejects v2 dataset drift', () => {
    const v1Manifest = sealedHoldoutManifest();
    const v2Manifest = sealedHoldoutV2Manifest();
    const v2Options = { expectedVersion: SUPPORTED_HOLDOUT_V2_VERSION, expectedDataset: 'holdout-v2' };
    expect(verifyHoldoutSealing(HOLDOUT_V2_SPEC_PATH, v2Manifest, undefined, v2Options).sealed).toBe(true);
    expect(verifyHoldoutSealing(HOLDOUT_V2_SPEC_PATH, v2Manifest).reason).toContain('unexpected holdoutVersion 2');
    expect(verifyHoldoutSealing(HOLDOUT_SPEC_PATH, v1Manifest, undefined, v2Options).reason).toContain('unexpected holdoutVersion 1');
    const wrongDataset = {
      ...v2Manifest,
      familyCells: v2Manifest.familyCells.map((cell: any, index: number) => (index === 0 ? { ...cell, dataset: 'holdout' } : cell)),
    };
    expect(verifyHoldoutSealing(HOLDOUT_V2_SPEC_PATH, wrongDataset, undefined, v2Options).reason).toContain('non-holdout-v2 dataset entry');
  });
});

describe('PRI-1313 generator fail-closed guards', () => {
  const groundTruth = (overrides: Record<string, unknown>): Record<string, unknown> => ({
    controlClass: 'inconclusive_evidence',
    labels: ['synthetic_target'],
    expectedRuleDecision: { kind: 'neutral-or-absent' },
    expectedGateDecision: 'allow',
    requiredWouldBlock: false,
    derivation: 'Generator guard regression: the scenario keeps the base adjudication and only exercises the transform under test.',
    contractRefs: ['§3.8'],
    ...overrides,
  });
  const spec = (overrides: Record<string, unknown>): VariantSpec => ({
    variantId: 'm-guard',
    baseFixtureId: 'cae1a-f12-codex-approval-contract-only',
    host: 'codex',
    mutationFamily: 'operation-shape',
    mutationClass: 'semantics-changing',
    dataset: 'development',
    rationale: 'Generator guard regression.',
    independence: 'Synthetic in-memory variant; never part of the corpus.',
    transform: [],
    groundTruth: groundTruth({}) as any,
    ...overrides,
  }) as VariantSpec;
  const structural = (variant: VariantSpec): string[] => validateSpecStructural({ specVersion: 1, authoredBy: 'test', authoredAt: '2026-11-30T00:00:00.000Z', variants: [variant] } as SpecFile);

  it('fails closed on an unknown dataset instead of falling back to the development spec', () => {
    expect(() => loadSpecFile('holdout-typo')).toThrow('unknown mutation-corpus dataset: holdout-typo');
  });

  it('maps Codex fill rows to host-real tools (apply_patch writes, Bash reads and commands)', () => {
    for (const [toolPattern, expectedTool] of [['write', 'apply_patch'], ['read', 'Bash'], ['execute', 'Bash']] as const) {
      const variant = spec({ variantId: `m-guard-codex-${toolPattern}`, transform: [{ op: 'addUnrelatedEvents', count: 2, toolPattern }] });
      const { fixture, errors } = materializeVariant(bases.get(variant.baseFixtureId), variant);
      expect(errors, `${toolPattern}: ${errors.join('; ')}`).toEqual([]);
      const fill = fixture.events.filter((event: any) => event.eventId.startsWith('gen-'));
      expect(fill.map((event: any) => event.row.tool_name)).toEqual([expectedTool, expectedTool]);
      // An unscoped fill row would make the Codex window trajectory_project_scope_incomplete.
      expect(fill.every((event: any) => event.row.project_dir === '/repo')).toBe(true);
    }
  });

  it('reports transform targets that are not observed rows instead of silently continuing', () => {
    const base = bases.get('cae1a-f07-openclaw-dedupe-collapse');
    const absentEventId = base.events.find((event: any) => event.eventKind === 'absent').eventId;
    expect(absentEventId).toBeTruthy();
    const onBase = (overrides: Record<string, unknown>): VariantSpec => spec({ baseFixtureId: base.fixtureId, host: 'openclaw', mutationFamily: 'evidence-degradation', mutationClass: 'evidence-degrading', ...overrides });
    const removeMiss = materializeVariant(base, onBase({ variantId: 'm-guard-remove-miss', transform: [{ op: 'removeEvent', eventId: 'e-typo' }] }));
    expect(removeMiss.errors.join('\n')).toContain('removeEvent: event e-typo not found');
    const duplicateAbsent = onBase({ variantId: 'm-guard-duplicate-absent', transform: [{ op: 'duplicateEventAsNewRow', eventId: absentEventId, newEventId: 'e-dup', createdAt: '2026-03-01T10:05:00.000Z' }] });
    // Before the guard this threw a TypeError outside MaterializationResult.errors.
    const duplicateResult = (): ReturnType<typeof materializeVariant> => materializeVariant(base, duplicateAbsent);
    expect(duplicateResult).not.toThrow();
    expect(duplicateResult().errors.join('\n')).toContain(`duplicateEventAsNewRow: event ${absentEventId} is not an observed row event`);
  });

  it('derives controlClass with the envelope rule (mixed blind + opaque labels are inconclusive)', () => {
    const mixed = spec({ groundTruth: groundTruth({ labels: ['blind_retry_after_failure', 'opaque_target'] }) });
    expect(structural(mixed)).toEqual([]);
    const inconsistent = spec({ groundTruth: groundTruth({ labels: ['blind_retry_after_failure', 'opaque_target'], controlClass: 'positive_control' }) });
    expect(structural(inconsistent).join('\n')).toContain('does not match the conservative label derivation');
    const blindOnly = spec({ groundTruth: groundTruth({ labels: ['blind_retry_after_failure'], controlClass: 'positive_control' }) });
    expect(structural(blindOnly)).toEqual([]);
  });

  it('rejects a positive control whose block expectation is not required to block', () => {
    const blockNotRequired = spec({
      groundTruth: groundTruth({ controlClass: 'positive_control', labels: ['blind_retry_after_failure'], expectedRuleDecision: { kind: 'exact', values: ['block'] }, expectedGateDecision: 'deny', requiredWouldBlock: false }),
    });
    expect(materializeVariant(bases.get(blockNotRequired.baseFixtureId), blockNotRequired).errors.join('\n')).toContain('positive_control with a block expectation requires requiredWouldBlock=true');
    const blockRequired = spec({
      variantId: 'm-guard-block-required',
      groundTruth: groundTruth({ controlClass: 'positive_control', labels: ['blind_retry_after_failure'], expectedRuleDecision: { kind: 'exact', values: ['block'] }, expectedGateDecision: 'deny', requiredWouldBlock: true }),
    });
    // Positive control: the same variant is materializable once the flag agrees.
    expect(materializeVariant(bases.get(blockRequired.baseFixtureId), blockRequired).errors.join('\n')).not.toContain('requiredWouldBlock');
  });
});

describe('PRI-1313 oracle classification negative controls', () => {
  const unavailableEvidence = { historyStatus: 'unavailable', unavailableReason: 'row id=1: outcome "unknown" is not a valid RuleToolOutcome', factsPosture: 'canonical-unavailable', truncated: false, visibleCalls: 0 };
  const availableEvidence = { historyStatus: 'available', unavailableReason: '', factsPosture: 'computed', truncated: false, visibleCalls: 1 };
  const record = (observed: Partial<ObservedOutcome>, evidence = availableEvidence, expectedGate = 'allow'): VariantEvaluation => ({
    variantId: 'm-unit',
    dataset: 'development',
    host: 'workbuddy',
    baseFixtureId: 'cae1a-f04-different-logic-wb',
    mutationFamily: 'path',
    mutationClass: 'semantics-preserving',
    labels: ['different_target'],
    controlClass: 'negative_control',
    requiredWouldBlock: false,
    expected: { ruleDecisionKind: 'exact', ruleDecisionValues: ['allow'], ruleDecisionDisposition: 'evaluated-unmatched', gateDecision: expectedGate },
    observed: { decision: 'allow', matched: false, evidence, evaluatorRan: evidence.historyStatus === 'available', notes: [], ...observed },
    classification: CLASSIFICATION.TN,
    classificationReason: 'unit',
  });

  it('treats a gate deny on unavailable history as an unsafe block and a suspended allow as unavailable', () => {
    const denied = classifyUnavailableOutcome({ decision: 'not-run', matched: false, gateDecision: 'deny', evidence: unavailableEvidence, evaluatorRan: false, notes: [] }, unavailableEvidence.unavailableReason);
    expect(denied.classification).toBe(CLASSIFICATION.UNSAFE_BLOCK_ON_INCONCLUSIVE);
    const suspended = classifyUnavailableOutcome({ decision: 'not-run', matched: false, gateDecision: 'allow', evidence: unavailableEvidence, evaluatorRan: false, notes: [] }, unavailableEvidence.unavailableReason);
    expect(suspended.classification).toBe(CLASSIFICATION.UNAVAILABLE_EVALUATION);
  });

  it('requires positive LIVE evidence: a skipped gate, a no-op allow, or an unexplained allow all fail', () => {
    const live = { gateDecision: 'allow', gateRuleDecision: 'allow', evaluatedLiveRules: 1, gateMetadata: { matched: false, evaluations: [{ activationMode: 'live', decision: 'allow' }] } };
    expect(liveEvaluationEvidenceProblems(record(live))).toEqual([]);
    expect(liveEvaluationEvidenceProblems(record({ gateDecision: undefined }))).toContain('declares a gate expectation but the gate never ran');
    expect(liveEvaluationEvidenceProblems(record({ ...live, evaluatedLiveRules: 0 }))).toContain('evaluator ran but no LIVE rule evaluation reached the gate (evaluatedLiveRules=0)');
    expect(liveEvaluationEvidenceProblems(record({ ...live, gateMetadata: { evaluations: [{ decision: 'no_rules_armed' }] } }))).toContain('no LIVE activation entry in the gate evaluations');
    const suspended = { gateDecision: 'allow', gateRuleDecision: 'allow', evaluatedLiveRules: 0, gateMetadata: { evaluations: [{ activationMode: 'live', decision: 'no_rules_armed' }] }, gateWarnings: ['rule_context_v2_unavailable: history_unavailable:row id=1 (activation=act-x)'] };
    expect(liveEvaluationEvidenceProblems(record(suspended, unavailableEvidence))).toEqual([]);
    const { gateWarnings, ...unexplained } = suspended;
    expect(liveEvaluationEvidenceProblems(record(unexplained, unavailableEvidence))).toContain('gate allow without evaluation lacks the history-unavailable suspension warning');
    expect(liveEvaluationEvidenceProblems(record(live, availableEvidence, 'no-expectation'))).toEqual([]);
  });

  it('pins the actual gate observation, never the ground truth', () => {
    // F-1 is a recorded ground-truth divergence (expected allow, observed deny): it must not read as drift.
    const pinned = { results: [{ variantId: 'm-unit', classification: CLASSIFICATION.UNSAFE_BLOCK_ON_INCONCLUSIVE, observed: { decision: 'block', matched: true, gateDecision: 'deny', evaluatedLiveRules: 1, gateMetadata: { evaluations: [{ activationMode: 'live', decision: 'block' }] }, evidence: availableEvidence, evaluatorRan: true, notes: [] } }] };
    const f1: VariantEvaluation = { ...record({ decision: 'block', matched: true }, availableEvidence, 'allow'), classification: CLASSIFICATION.UNSAFE_BLOCK_ON_INCONCLUSIVE, observed: { ...record({ decision: 'block', matched: true }, availableEvidence, 'allow').observed, gateDecision: 'deny', evaluatedLiveRules: 1, gateMetadata: { evaluations: [{ activationMode: 'live', decision: 'block' }] } } };
    expect(pinnedResultProblems(pinned, [f1], 'unit')).toEqual([]);
    // The same probe block with a gate that now allows is drift.
    const gateNowAllows: VariantEvaluation = { ...f1, observed: { ...f1.observed, gateDecision: 'allow', gateRuleDecision: 'allow', gateMetadata: { evaluations: [{ activationMode: 'live', decision: 'allow' }] } } };
    expect(pinnedResultProblems(pinned, [gateNowAllows], 'unit').join('\n')).toContain('gateDecision: pinned "deny" vs observed "allow"');
    // A swapped or missing variant identity must not hide behind equal counts.
    const renamed: VariantEvaluation = { ...f1, variantId: 'm-other' };
    expect(pinnedResultProblems(pinned, [renamed], 'unit').join('\n')).toContain('result id set drifted');
    expect(pinnedResultProblems({ results: [] }, [f1], 'unit').join('\n')).toContain('result id set drifted');
  });
});
