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
  classifyUnavailableOutcome,
  evaluateVariant,
  liveEvaluationEvidenceProblems,
  mergeHoldoutPortion,
  pinnedResultProblems,
  readJsonIfExists,
  summarize,
  verifyHoldoutSealing,
  type ObservedOutcome,
  type VariantEvaluation,
} from './mutation-corpus/oracle.js';
import type { SpecFile, VariantSpec } from './mutation-corpus/spec-types.js';

const MATERIALIZE_ENV = 'PD1313_MATERIALIZE';
const SNAPSHOT_ENV = 'PD1313_WRITE_SNAPSHOT';
const DEV_SPEC_PATH = path.join(SPEC_DIR, 'development-spec.json');
const HOLDOUT_SPEC_PATH = path.join(SPEC_DIR, 'holdout-spec.json');
const HOLDOUT_MANIFEST_PATH = path.join(SPEC_DIR, 'holdout-manifest.json');
const CORPUS_MANIFEST_PATH = path.join(SPEC_DIR, '../corpus-manifest.json');
const RESULTS_DIR = path.join(SPEC_DIR, '../results');
const FREEZE_MARKER_PATH = path.join(RESULTS_DIR, 'HOLDOUT-FROZEN.json');
const DEV_RESULTS_PATH = path.join(RESULTS_DIR, 'development-evaluation.json');
const HOLDOUT_RESULTS_PATH = path.join(RESULTS_DIR, 'holdout-evaluation.json');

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

function generatedDir(dataset: string): string {
  return dataset === 'holdout' ? GENERATED_HOLDOUT_DIR : GENERATED_DEV_DIR;
}

const devSpec = loadSpecFile('development');
const holdoutSpec = loadSpecFile('holdout');
const bases = loadBaseFixtures();
const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Evaluate one variant through the real Codex/WorkBuddy provider boundary. */
async function evaluateThroughHostRuntime(variant: VariantSpec, label: string): Promise<VariantEvaluation> {
  const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
  expect(fixture, `${variant.variantId}: materialization failed`).toBeTruthy();
  return evaluateVariant(variant, fixture, {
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

describe('PRI-1313 mutation corpus structural gates', () => {
  it('validates corpus-wide isolation-cell uniqueness and the sealed holdout manifest', () => {
    const devCells = devSpec.variants.map(cellOf);
    const holdoutCells = holdoutSpec.variants.map(cellOf);
    const union = [...devCells, ...holdoutCells];
    expect(new Set(union).size).toBe(union.length);
    expect(validateSpecStructural(devSpec)).toEqual([]);
    expect(validateSpecStructural(holdoutSpec)).toEqual([]);
    sealedHoldoutManifest();
    const devHosts = new Set(devSpec.variants.map((variant) => variant.host));
    const holdoutHosts = new Set(holdoutSpec.variants.map((variant) => variant.host));
    expect(devHosts.has('workbuddy')).toBe(true);
    expect(holdoutHosts.has('openclaw')).toBe(true);
  });

  it('materializes every corpus variant deterministically and matches the committed derived envelopes', () => {
    const allVariants = [...devSpec.variants, ...holdoutSpec.variants];
    sealedHoldoutManifest();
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
        fs.writeFileSync(targetPath, JSON.stringify(fixture, null, 2) + '\n');
        written.push({ variantId: variant.variantId, dataset: variant.dataset, sha256: sha256File(targetPath) });
      }
      const corpusManifest = {
        corpusVersion: 1,
        materializedAt: new Date().toISOString(),
        // Informational only: the last commit at materialization time. The
        // per-file / spec digests below are the authority for "what was built".
        headSha: execSync('git rev-parse HEAD').toString().trim(),
        devCount: devSpec.variants.length,
        holdoutCount: holdoutSpec.variants.length,
        perFileSha256: written,
        devSpecSha256: sha256File(DEV_SPEC_PATH),
        holdoutSpecSha256: sha256File(HOLDOUT_SPEC_PATH),
        holdoutManifestSha256: sha256File(HOLDOUT_MANIFEST_PATH),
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
    expect(corpusManifest.devSpecSha256).toBe(sha256File(DEV_SPEC_PATH));
    expect(corpusManifest.holdoutSpecSha256).toBe(sha256File(HOLDOUT_SPEC_PATH));
    expect(corpusManifest.holdoutManifestSha256).toBe(sha256File(HOLDOUT_MANIFEST_PATH));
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
        note: 'Observation pins of the REAL evaluator on the development dataset. These are NOT desired values; ground-truth divergences are evaluation findings reported in docs/reviews/PRI-1313-EVALUATION-RESULTS.md, not CI failures.',
        summary,
        results,
      }, null, 2) + '\n');
      console.log(`[PRI-1313] development snapshot written: ${DEV_RESULTS_PATH}`);
      return;
    }
    const snapshot = readJsonIfExists(DEV_RESULTS_PATH);
    expect(snapshot, 'development snapshot missing; run once with PD1313_WRITE_SNAPSHOT=1 to create it').toBeTruthy();
    expect(snapshot.summary.counts).toEqual(summary.counts);
    expect(pinnedResultProblems(snapshot, results, 'development')).toEqual([]);
  }, 120_000);

  it('surfaces a production-gate execution failure as EVALUATION_ERROR instead of a success classification', async () => {
    const variant = devSpec.variants.find((entry: VariantSpec) => entry.variantId === 'm-t3-wb-history-write-to-edit-alias-block');
    if (!variant) throw new Error('m-t3 is missing from the development spec');
    const { fixture } = materializeVariant(bases.get(variant.baseFixtureId), variant);
    const evaluation = await evaluateVariant(variant, fixture, {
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

  it('evaluates holdout variants exactly once against the frozen implementation head (single formal run)', async () => {
    const freeze = freezeRecord();
    if (!freeze) return; // pre-freeze: sealed
    sealedHoldoutManifest();
    const holdoutVariants = holdoutSpec.variants.filter((variant: VariantSpec) => variant.host !== 'openclaw');
    const results: VariantEvaluation[] = [];
    for (const variant of holdoutVariants) results.push(await evaluateThroughHostRuntime(variant, 'holdout'));
    const summary = summarize(results);
    if (process.env[SNAPSHOT_ENV] === '1') {
      // Shared read-modify-write with the openclaw-plugin boundary: runs
      // under an exclusive lock so neither portion can overwrite the other.
      mergeHoldoutPortion({ resultsPath: HOLDOUT_RESULTS_PATH, boundary: 'host-runtime', frozenHeadSha: freeze.headSha, summary, results });
      console.log('[PRI-1313] holdout host-runtime portion written');
      return;
    }
    const holdout = readJsonIfExists(HOLDOUT_RESULTS_PATH);
    const pinned = (holdout?.portions ?? []).find((portion: any) => portion.boundary === 'host-runtime');
    expect(pinned, 'holdout host-runtime portion missing').toBeTruthy();
    expect(pinned.summary.counts).toEqual(summary.counts);
    expect(pinnedResultProblems(pinned, results, 'holdout')).toEqual([]);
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
