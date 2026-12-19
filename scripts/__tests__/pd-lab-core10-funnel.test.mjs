// CORE-10 WP1 — the nine-level data funnel and admission account
// (SPEC-PD-LAB-CORE-10 v0.3 §4.4). Synthetic admission report, source groups,
// expectations and authorizations in the exact shapes admission-probe produces
// and consumes; the event ledger carries opaque keys only. No model, no
// network, no real data, no clock (the CLI spawn uses none of them either).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  computeFunnel, assertFunnelClosure, writeFeasibilityReport, parseInstant, FUNNEL_VERSION,
  FUNNEL_LEVELS, REASON_CODES, LANES,
} from '../dev/pd-lab/core10-funnel.mjs';

const STUDY_PURPOSE = 'core10-feasibility-study';

let tmpRoot = null;
let admissionReport = null;
let expectations = null;
let authorizations = null;
let sourceGroups = null;

beforeAll(() => {
  let base = os.tmpdir();
  try { base = fs.realpathSync.native(base); } catch { /* lexical fallback */ }
  tmpRoot = fs.mkdtempSync(path.join(base, 'pd-lab-core10-funnel-'));

  admissionReport = {
    schema: 'pd-lab-admission-report.v1',
    ok: false,
    executionStatus: 'COMPLETED',
    admissionStatus: 'BLOCKED',
    reportGenerated: true,
    pathResults: {},
    perSample: [
      { caseId: 'case-a', completeness: 'COMPLETE_FOR_ANALYSIS' },
      { caseId: 'case-b', completeness: 'COMPLETE_FOR_ANALYSIS' },
      { caseId: 'case-c', completeness: 'INCOMPLETE' },
      { caseId: 'case-d', completeness: 'COMPLETE_FOR_ANALYSIS' },
      { caseId: 'case-e', completeness: 'COMPLETE_FOR_ANALYSIS' },
    ],
    counts: { painCount: 5, caseCount: 5, completeness: { COMPLETE_FOR_ANALYSIS: 4, INCOMPLETE: 1 } },
    dataset: { file: 'synthetic-dataset.json', sampleCount: 5, frozenAt: '2026-01-01T00:00:00Z' },
    sourceGroups: { groupCount: 4, independentSourceGroupCount: 3, crossSessionMergeCount: 0 },
    realDataProbe: { status: 'NOT_RUN_WITHOUT_D6' },
    inputs: { studyPurpose: STUDY_PURPOSE },
  };
  expectations = {
    'case-a': { basis: 'EXPLICIT_AT_TIME', visibleAt: '2025-12-01T00:00:00Z', resolved: true },
    'case-b': { basis: 'LATER_CLARIFICATION', visibleAt: '2026-02-01T00:00:00Z' },
    'case-c': { basis: 'RESEARCH_INFERENCE' },
    // claims contemporaneous visibility without visibleAt -> reported limitation
    'case-d': { basis: 'EXPLICIT_AT_TIME' },
    'case-e': { basis: 'LATER_CLARIFICATION', visibleAt: '2026-02-01T00:00:00Z' },
  };
  authorizations = Object.fromEntries(
    ['case-a', 'case-b', 'case-c', 'case-d', 'case-e'].map((caseId) => [caseId, { status: 'granted', scope: 'full_fidelity' }]),
  );
  sourceGroups = {
    schema: 'pd-lab-source-groups.v1',
    datasetSha256: 'a'.repeat(64),
    groups: { 'case-a': 'G-1', 'case-b': 'G-1', 'case-c': 'G-2', 'case-d': 'G-3', 'case-e': 'G-4' },
    rationales: { 'G-1': 'mechanical: same session', 'G-2': 'mechanical: no session anchor', 'G-3': 'mechanical: same session', 'G-4': 'mechanical: same session' },
    sessionIndex: {},
    crossSessionMerges: [],
    // lineage-audit extension: per-group independence verdicts
    independent: { 'G-1': true, 'G-2': true, 'G-3': true, 'G-4': false },
    digest: `sha256:${'b'.repeat(64)}`,
  };
});

afterAll(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

// A fully healthy candidate; each scenario mutates one account fact.
const entry = (overrides = {}) => ({
  opaqueEventKey: `evt-${Math.random().toString(36).slice(2, 10)}`,
  sourceGroupId: 'G-1',
  lane: 'FORM',
  purpose: STUDY_PURPOSE,
  timeEvidence: { t0: '2025-12-01T00:00:00Z', t1: '2025-12-01T01:00:00Z', t2: '2025-12-01T02:00:00Z', t3: '2026-06-01T00:00:00Z', t4: '2026-07-01T00:00:00Z' },
  expectationBasis: 'EXPLICIT_AT_TIME',
  authorizationRef: 'D6-test-1',
  integrity: 'INTEGRITY_OK',
  threeLanes: { PIPELINE_REPLAY: 'READY', EXPECTATION_LABELING: 'READY', BEHAVIOR_BRANCH: 'READY' },
  firstRejectionReason: null,
  allReasons: [],
  registeredFirstBatch: true,
  ...overrides,
});

// The main scenario: 12 candidates covering every loss stage.
const mainLedger = () => [
  entry({ opaqueEventKey: 'evt-1' }), // survivor (natural FORM)
  entry({ opaqueEventKey: 'evt-2' }), // survivor (natural FORM)
  entry({ opaqueEventKey: 'evt-3', lane: 'CHALLENGE' }), // survivor (natural CHALLENGE)
  entry({ opaqueEventKey: 'evt-4', lane: 'CHALLENGE', derivation: 'DERIVED', registeredFirstBatch: undefined }), // survivor of L1..L8, NOT registered
  entry({ opaqueEventKey: 'evt-5', sourceGroupId: 'G-2' }), // G-2 holds INCOMPLETE case-c -> lost at exploratoryEligible
  entry({
    opaqueEventKey: 'evt-6', lane: 'TRANSFER',
    firstRejectionReason: 'TRAJECTORY_UNRECOVERABLE', allReasons: ['TRAJECTORY_UNRECOVERABLE'],
  }), // lost at recoverableTrajectories
  entry({ opaqueEventKey: 'evt-7', lane: 'BOUNDARY', expectationBasis: null }), // lost at expectationJudgable
  entry({
    opaqueEventKey: 'evt-8', lane: 'FOLLOWUP',
    timeEvidence: { t0: '2025-12-01T00:00:00Z', t1: '2025-12-01T01:00:00Z', t2: '2025-12-01T02:00:00Z', t4: '2026-07-01T00:00:00Z' },
  }), // t3 anchor missing -> lost at isolatable
  entry({
    opaqueEventKey: 'evt-9', sourceGroupId: 'G-3',
    threeLanes: { PIPELINE_REPLAY: 'READY', EXPECTATION_LABELING: 'READY', BEHAVIOR_BRANCH: 'BLOCKED' },
  }), // lost at threeLaneReady
  entry({ opaqueEventKey: 'evt-10', sourceGroupId: 'G-3', lane: 'TRANSFER', authorizationRef: undefined }), // lost at threeLaneReady
  entry({ opaqueEventKey: 'evt-1' }), // duplicate key -> lost at uniqueEvents
  entry({ opaqueEventKey: 'evt-12', sourceGroupId: 'G-4' }), // G-4 verdict false -> lost at independentSourceGroups
];

const funnelOf = (ledger = mainLedger(), overrides = {}) => computeFunnel({
  admissionReport,
  expectations,
  authorizations,
  sourceGroups,
  tablePolicy: null,
  eventLedger: ledger,
  ...overrides,
});

// A sourceGroups artifact reduced to the groups the scenario's ledger covers
// (the mapping must match in BOTH directions, so a two-entry ledger needs a
// two-case mapping).
const minimalGroups = (independentVerdicts) => ({
  schema: 'pd-lab-source-groups.v1',
  datasetSha256: 'a'.repeat(64),
  groups: { 'case-a': 'G-1', 'case-b': 'G-1' },
  rationales: { 'G-1': 'mechanical: same session' },
  sessionIndex: {},
  crossSessionMerges: [],
  independent: independentVerdicts === undefined ? { 'G-1': true } : independentVerdicts,
  digest: `sha256:${'c'.repeat(64)}`,
});

describe('CORE-10 WP1 funnel — the nine levels close (V06 + funnel account)', () => {
  it('walks the twelve-candidate scenario through every level with exact counts and lostTo', () => {
    const funnel = funnelOf();
    expect(funnel.version).toBe(FUNNEL_VERSION);
    expect(funnel.levels.rawSignals).toEqual({ count: 12, unit: 'event-candidate', lostTo: {} });
    expect(funnel.levels.recoverableTrajectories).toEqual({ count: 11, unit: 'event-candidate', lostTo: { TRAJECTORY_UNRECOVERABLE: 1 } });
    expect(funnel.levels.uniqueEvents).toEqual({ count: 10, unit: 'event-candidate', lostTo: { DUPLICATE_EVENT: 1 } });
    expect(funnel.levels.expectationJudgable).toEqual({ count: 9, unit: 'event-candidate', lostTo: { EXPECTATION_BASIS_MISSING: 1 } });
    expect(funnel.levels.isolatable).toEqual({ count: 8, unit: 'event-candidate', lostTo: { TIME_POINT_ISOLATION_IMPOSSIBLE: 1 } });
    expect(funnel.levels.threeLaneReady).toEqual({ count: 6, unit: 'event-candidate', lostTo: { THREE_LANE_BLOCKED: 1, AUTHORIZATION_UNVERIFIED: 1 } });
    expect(funnel.levels.independentSourceGroups).toEqual({ count: 5, unit: 'event-candidate', lostTo: { SOURCE_GROUP_NOT_INDEPENDENT: 1 } });
    expect(funnel.levels.exploratoryEligible).toEqual({ count: 4, unit: 'event-candidate', lostTo: { GROUP_INCOMPLETE_FOR_ANALYSIS: 1 } });
    expect(funnel.levels.registeredFirstBatch).toEqual({ count: 3, unit: 'event-candidate', lostTo: { NOT_REGISTERED_FIRST_BATCH: 1 } });
    assertFunnelClosure({ levels: funnel.levels });
  });

  it('closes on every level: count + lostTo sum equals the previous count', () => {
    const funnel = funnelOf();
    expect(assertFunnelClosure({ levels: funnel.levels })).toEqual({ ok: true });
    let previous = null;
    for (const name of FUNNEL_LEVELS) {
      const level = funnel.levels[name];
      const lostSum = Object.values(level.lostTo).reduce((sum, n) => sum + n, 0);
      if (previous !== null) expect(level.count + lostSum).toBe(previous);
      previous = level.count;
    }
    expect(() => assertFunnelClosure({ levels: { ...funnel.levels, isolatable: { count: 99, unit: 'event-candidate', lostTo: { X: 1 } } } })).toThrow(/FUNNEL_CLOSURE_BROKEN/);
  });

  it('derives group eligibility from the probe artifacts and aggregates groups', () => {
    const funnel = funnelOf();
    // G-1 (case-a + case-b COMPLETE, all candidates three-lane READY, verdict
    // true) is the only eligible group; G-4 is independent-failed, G-2 has an
    // INCOMPLETE case, G-3 has a lane-blocked candidate
    expect(funnel.groups).toEqual({ candidate: 4, independent: 3, exploratoryEligible: 1, registeredFirstBatch: 1 });
    expect(funnel.levels.exploratoryEligible.lostTo.GROUP_INCOMPLETE_FOR_ANALYSIS).toBe(1);
  });

  it('never mixes units: the ledger row is the only unit and is declared on every level', () => {
    const funnel = funnelOf([entry({}), entry({ opaqueEventKey: 'evt-b' })], { sourceGroups: minimalGroups() });
    for (const name of FUNNEL_LEVELS) expect(funnel.levels[name].unit).toBe('event-candidate');
    expect(funnel.levels.rawSignals.count).toBe(2);
    expect(funnel.levels.registeredFirstBatch.count).toBe(2);
  });
});

describe('CORE-10 WP1 funnel — mapping reconciliation (FUNNEL_MAPPING_CONFLICT)', () => {
  it('rejects a ledger group the source-groups artifact does not know', () => {
    let caught = null;
    try {
      funnelOf([entry({ sourceGroupId: 'G-ZZ' })]);
    } catch (error) { caught = error; }
    expect(caught?.code).toBe('FUNNEL_MAPPING_CONFLICT');
    expect(caught?.details.ledgerGroupsNotInSourceGroups).toEqual(['G-ZZ']);
  });

  it('rejects a source-groups group the ledger never accounts for', () => {
    let caught = null;
    try {
      funnelOf([entry({})]); // only G-1 accounted; G-2..G-4 exist in sourceGroups
    } catch (error) { caught = error; }
    expect(caught?.code).toBe('FUNNEL_MAPPING_CONFLICT');
    expect(caught?.details.sourceGroupsWithoutLedgerEntries).toEqual(['G-2', 'G-3', 'G-4']);
    // and no feasibility report is produced from a conflicted mapping
    expect(caught.message).toContain('no feasibility report');
  });
});

describe('CORE-10 WP1 funnel — lane and natural-sample accounting', () => {
  it('keeps DERIVED/SYNTHETIC challenges out of the natural n and never auto-drops FORM', () => {
    const funnel = funnelOf();
    // registered batch: evt-1, evt-2 (natural FORM) + evt-3 (natural CHALLENGE)
    expect(funnel.lanes.registeredFirstBatch.FORM).toEqual({ total: 2, natural: 2, derived: 0, synthetic: 0 });
    expect(funnel.lanes.registeredFirstBatch.CHALLENGE).toEqual({ total: 1, natural: 1, derived: 0, synthetic: 0 });
    // evt-4 (derived CHALLENGE) was lost at registration, but even a REGISTERED
    // derived challenge must stay out of the natural n:
    const withRegisteredDerived = funnelOf([
      entry({ opaqueEventKey: 'evt-1' }),
      entry({ opaqueEventKey: 'evt-3', lane: 'CHALLENGE' }),
      entry({ opaqueEventKey: 'evt-4', lane: 'CHALLENGE', derivation: 'DERIVED' }),
      entry({ opaqueEventKey: 'evt-4b', lane: 'CHALLENGE', derivation: 'SYNTHETIC' }),
      entry({ opaqueEventKey: 'evt-2' }),
    ], { sourceGroups: minimalGroups() });
    expect(withRegisteredDerived.levels.registeredFirstBatch.count).toBe(5);
    expect(withRegisteredDerived.lanes.registeredFirstBatch.CHALLENGE).toEqual({ total: 3, natural: 1, derived: 1, synthetic: 1 });
    expect(withRegisteredDerived.naturalSampleN.registeredFirstBatch.CHALLENGE).toBe(1);
    expect(withRegisteredDerived.naturalSampleN.registeredFirstBatch.FORM).toBe(2);
    // all-candidate accounting sees the derived/synthetic rows
    expect(withRegisteredDerived.lanes.allCandidates.CHALLENGE).toEqual({ total: 3, natural: 1, derived: 1, synthetic: 1 });
  });

  it('lists lanes without natural candidates separately and leaves FORM eligibility intact', () => {
    const funnel = funnelOf();
    expect(funnel.missingNaturalLanes).toEqual(['TRANSFER', 'BOUNDARY', 'FOLLOWUP']);
    expect(funnel.missingNaturalLanes).not.toContain('FORM');
    expect(funnel.missingNaturalLanes).not.toContain('CHALLENGE');
    // FORM eligibility intact: the G-1 group with natural FORM survivors is
    // exploratoryEligible and its FORM candidates are registered
    expect(funnel.groups.exploratoryEligible).toBe(1);
    expect(funnel.lanes.registeredFirstBatch.FORM.natural).toBe(2);
    expect(funnel.naturalSampleN.note).toContain('never auto-resolved by dropping FORM');
  });
});

describe('CORE-10 WP1 funnel — fail-closed account discipline', () => {
  it('loses every candidate at independentSourceGroups when independence verdicts are absent', () => {
    const unverifiable = minimalGroups(undefined);
    delete unverifiable.independent;
    const funnel = computeFunnel({ admissionReport, expectations, authorizations, sourceGroups: unverifiable, tablePolicy: null, eventLedger: [entry({}), entry({ opaqueEventKey: 'evt-2' })] });
    expect(funnel.levels.independentSourceGroups).toEqual({ count: 0, unit: 'event-candidate', lostTo: { SOURCE_GROUP_INDEPENDENCE_UNVERIFIED: 2 } });
    expect(funnel.limitations.some((l) => l.startsWith('SOURCE_GROUP_INDEPENDENCE_UNVERIFIED'))).toBe(true);
    expect(funnel.groups.exploratoryEligible).toBe(0);
    expect(funnel.levels.exploratoryEligible.lostTo.GROUP_INCOMPLETE_FOR_ANALYSIS).toBeUndefined();
    // no L8 loss: the candidates were already lost upstream at L7, and the
    // eligible-group gate never applied to them
    expect(funnel.levels.exploratoryEligible.count).toBe(0);
  });

  it('throws FUNNEL_ACCOUNT_CONFLICT when the entry contradicts itself', () => {
    // all lanes READY while carrying a lane-blocking reason
    expect(() => funnelOf([entry({ allReasons: ['THREE_LANE_BLOCKED'], firstRejectionReason: 'THREE_LANE_BLOCKED' })])).toThrow(/FUNNEL_ACCOUNT_CONFLICT/);
    // INTEGRITY_OK while carrying DIGEST_MISMATCH
    expect(() => funnelOf([entry({ allReasons: ['DIGEST_MISMATCH'], firstRejectionReason: 'DIGEST_MISMATCH' })])).toThrow(/FUNNEL_ACCOUNT_CONFLICT/);
    // five parseable anchors while declaring isolation impossible
    expect(() => funnelOf([entry({ allReasons: ['TIME_POINT_ISOLATION_IMPOSSIBLE'], firstRejectionReason: 'TIME_POINT_ISOLATION_IMPOSSIBLE' })])).toThrow(/FUNNEL_ACCOUNT_CONFLICT/);
    // firstRejectionReason must be the EARLIEST staged reason
    let caught = null;
    try {
      funnelOf([entry({
        timeEvidence: { t0: '2025-12-01T00:00:00Z', t1: '2025-12-01T01:00:00Z', t2: '2025-12-01T02:00:00Z', t4: '2026-07-01T00:00:00Z' },
        firstRejectionReason: 'NOT_REGISTERED_FIRST_BATCH',
        allReasons: ['NOT_REGISTERED_FIRST_BATCH'],
      })], { sourceGroups: minimalGroups() });
    } catch (error) { caught = error; }
    // the missing t3 anchor IS the earliest blocker (level 5); declaring only
    // the level-9 reason is consistent as long as the mechanical gate agrees —
    // the mechanical gate wins and the account is NOT in conflict here.
    expect(caught).toBeNull();
    // ...but declaring a LATER reason as first while an EARLIER one is listed is a conflict
    expect(() => funnelOf([entry({
      firstRejectionReason: 'NOT_REGISTERED_FIRST_BATCH',
      allReasons: ['TRAJECTORY_UNRECOVERABLE', 'NOT_REGISTERED_FIRST_BATCH'],
    })])).toThrow(/firstRejectionReason is not the earliest-stage reason/);
    // allReasons without firstRejectionReason is a conflict
    expect(() => funnelOf([entry({ allReasons: ['TRAJECTORY_UNRECOVERABLE'] })])).toThrow(/carries allReasons but no firstRejectionReason/);
  });

  it('fails loudly on closed-set violations', () => {
    expect(() => funnelOf([entry({ allReasons: ['MADE_UP_REASON'] })])).toThrow(/closed reason-code set/);
    expect(() => funnelOf([entry({ lane: 'SIDEQUEST' })])).toThrow(/lane must be one of/);
    expect(() => funnelOf([entry({ integrity: 'PROBABLY_FINE' })])).toThrow(/integrity must be one of/);
    expect(() => funnelOf([entry({ threeLanes: { PIPELINE_REPLAY: 'MAYBE', EXPECTATION_LABELING: 'READY', BEHAVIOR_BRANCH: 'READY' } })])).toThrow(/threeLanes.PIPELINE_REPLAY/);
    expect(() => funnelOf([entry({ expectationBasis: 'GUT_FEELING' })])).toThrow(/expectationBasis must be one of/);
    expect(() => funnelOf([entry({ derivation: 'BORROWED' })])).toThrow(/derivation must be one of/);
    expect(() => funnelOf([entry({ timeEvidence: { ...entry().timeEvidence, t2: { nested: true } } })])).toThrow(/timeEvidence\.t2/);
    expect(() => funnelOf([])).toThrow(/non-empty array/);
    expect(() => funnelOf([entry({ purpose: '' })])).toThrow(/purpose must be a non-empty string/);
    expect(() => computeFunnel({ admissionReport: { schema: 'nope' }, expectations: {}, authorizations: {}, sourceGroups, tablePolicy: null, eventLedger: [entry()] })).toThrow(/admissionReport\.schema/);
    expect(() => computeFunnel({ admissionReport, expectations: { 'case-a': { basis: 'HINDSIGHT' } }, authorizations: {}, sourceGroups, tablePolicy: null, eventLedger: [entry()] })).toThrow(/expectations\.case-a\.basis/);
    expect(() => computeFunnel({ admissionReport, expectations: {}, authorizations: { 'case-a': { status: 'maybe', scope: 'full_fidelity' } }, sourceGroups, tablePolicy: null, eventLedger: [entry()] })).toThrow(/authorizations\.case-a\.status/);
    expect(() => computeFunnel({ admissionReport, expectations: {}, authorizations: {}, sourceGroups: { schema: 'other' }, tablePolicy: null, eventLedger: [entry()] })).toThrow(/sourceGroups\.schema/);
    expect(() => computeFunnel({ admissionReport, expectations: {}, authorizations: {}, sourceGroups, tablePolicy: { version: 'bogus' }, eventLedger: [entry()] })).toThrow(/tablePolicy/);
  });

  it('cross-checks the study purpose and reports a table policy with rejects as a limitation', () => {
    const mismatched = funnelOf([entry({ purpose: 'some-other-study' }), entry({ opaqueEventKey: 'evt-2' })], { sourceGroups: minimalGroups() });
    expect(mismatched.levels.threeLaneReady.lostTo.AUTHORIZATION_PURPOSE_MISMATCH).toBe(1);
    const policy = {
      version: 'pd-lab-core10-table-policy.v1',
      rows: [
        { decision: 'REJECT' }, { decision: 'REJECT' }, { decision: 'KEEP' },
      ],
      summary: { pendingOwnerRows: 1, rulePolicy: { status: 'VERIFIED' } },
    };
    const withPolicy = funnelOf([entry({}), entry({ opaqueEventKey: 'evt-2' })], { tablePolicy: policy, sourceGroups: minimalGroups() });
    expect(withPolicy.crossChecks.tablePolicy).toEqual({ tableCount: 3, rejects: 2, pendingOwner: 1, rulePolicyStatus: 'VERIFIED' });
    expect(withPolicy.limitations.some((l) => l.startsWith('TABLE_POLICY_REJECTS_PRESENT'))).toBe(true);
    expect(funnelOf().crossChecks.tablePolicy).toBeNull();
  });

  it('reports the synthetic-only state and the expectation visibility gap as limitations', () => {
    const funnel = funnelOf();
    expect(funnel.crossChecks.realDataProbe).toBe('NOT_RUN_WITHOUT_D6');
    expect(funnel.limitations.some((l) => l.startsWith('REAL_DATA_PROBE_NOT_POSITIVE'))).toBe(true);
    expect(funnel.limitations.some((l) => l.includes('EXPECTATION_VISIBILITY_UNPROVEN: 1'))).toBe(true);
    expect(funnel.crossChecks.mappingConflict).toBe(false);
    expect(funnel.crossChecks.sourceGroupsDigest).toBe(`sha256:${'b'.repeat(64)}`);
  });

  it('is deterministic: two computations over the same inputs are deeply equal', () => {
    expect(JSON.stringify(funnelOf())).toBe(JSON.stringify(funnelOf()));
  });

  it('pins parseInstant to the same time semantics as the workspace module', () => {
    expect(parseInstant('2026-01-01T00:00:00Z')).toBe(parseInstant('2026-01-01 00:00:00'));
    expect(parseInstant(1767225600)).toBe(parseInstant(1767225600000)); // seconds vs milliseconds
    expect(parseInstant('bogus')).toBeNull();
    expect(parseInstant('')).toBeNull();
    expect(parseInstant(null)).toBeNull();
    expect(typeof REASON_CODES).toBe('object');
    expect(LANES).toEqual(['FORM', 'TRANSFER', 'BOUNDARY', 'CHALLENGE', 'FOLLOWUP']);
  });
});

describe('CORE-10 WP1 funnel — desensitized feasibility report', () => {
  it('writes numbers, reason distribution and the recoverability placeholder, never keys or raw text', () => {
    const funnel = funnelOf();
    const outPath = path.join(tmpRoot, 'feasibility-report.md');
    writeFeasibilityReport(funnel, outPath);
    const text = fs.readFileSync(outPath, 'utf8');
    expect(text).toContain('# PD-Lab CORE-10 数据可行性报告（脱敏）');
    expect(text).toContain('registeredFirstBatch');
    expect(text).toContain('TRAJECTORY_UNRECOVERABLE | 1');
    expect(text).toContain('缺自然样本的 lane：TRANSFER, BOUNDARY, FOLLOWUP');
    expect(text).toContain('DERIVED/SYNTHETIC 的 CHALLENGE 不计入自然 n');
    expect(text).toContain('不阻塞 FORM 资格');
    expect(text).toContain('## 历史可恢复性偏差说明（填写位）');
    expect(text).toContain('FUNNEL_MAPPING_CONFLICT 时本报告不会生成');
    // desensitized: no opaque event keys, no case ids, no session ids, no purpose string
    expect(text).not.toMatch(/evt-[0-9a-z]+/);
    expect(text).not.toContain('case-a');
    expect(text).not.toContain('sess-');
    expect(text).not.toContain(STUDY_PURPOSE);
    expect(text).not.toContain('D6-test-1');
    expect(() => writeFeasibilityReport({ version: 'nope' }, outPath)).toThrow(TypeError);
  });
});

describe('CORE-10 WP1 funnel — CLI round trip', () => {
  const writeFixtures = (dir, ledger) => {
    fs.mkdirSync(dir, { recursive: true });
    const files = {
      'admission-report.json': admissionReport,
      'expectations.json': expectations,
      'authorizations.json': authorizations,
      'source-groups.json': sourceGroups,
      'event-ledger.json': ledger,
    };
    for (const [name, value] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2), 'utf8');
    return Object.fromEntries(Object.keys(files).map((name) => [name, path.join(dir, name)]));
  };
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dev', 'pd-lab', 'core10-funnel.mjs');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60_000 });

  it('writes funnel.json + feasibility-report.md and reproduces computeFunnel exactly', () => {
    const ledger = mainLedger();
    const files = writeFixtures(path.join(tmpRoot, 'cli-run'), ledger);
    const outDir = path.join(tmpRoot, 'cli-out');
    const result = run([
      '--admission-report', files['admission-report.json'],
      '--expectations', files['expectations.json'],
      '--authorizations', files['authorizations.json'],
      '--source-groups', files['source-groups.json'],
      '--event-ledger', files['event-ledger.json'],
      '--out', outDir,
    ]);
    expect(result.status).toBe(0);
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'funnel.json'), 'utf8'));
    const direct = computeFunnel({
      admissionReport, expectations, authorizations, sourceGroups, tablePolicy: null, eventLedger: ledger,
    });
    expect(written).toEqual(direct);
    expect(fs.readFileSync(path.join(outDir, 'feasibility-report.md'), 'utf8')).toContain('registeredFirstBatch');
    const summary = JSON.parse(result.stdout);
    expect(summary).toMatchObject({ ok: true, registeredFirstBatch: 3 });
    // idempotence: a second computation over the same inputs is identical
    const again = computeFunnel({ admissionReport, expectations, authorizations, sourceGroups, tablePolicy: null, eventLedger: ledger });
    expect(JSON.stringify(again)).toBe(JSON.stringify(direct));
  }, 120_000);

  it('fails with exit 2 on usage, exit 1 on a conflicted mapping or a used output dir', () => {
    expect(run([]).status).toBe(2);
    expect(run(['--unknown']).status).toBe(2);
    const files = writeFixtures(path.join(tmpRoot, 'cli-bad'), [entry({ sourceGroupId: 'G-ZZ' })]);
    const outDir = path.join(tmpRoot, 'cli-bad-out');
    const conflict = run([
      '--admission-report', files['admission-report.json'],
      '--expectations', files['expectations.json'],
      '--authorizations', files['authorizations.json'],
      '--source-groups', files['source-groups.json'],
      '--event-ledger', files['event-ledger.json'],
      '--out', outDir,
    ]);
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain('FUNNEL_MAPPING_CONFLICT');
    expect(fs.existsSync(path.join(outDir, 'funnel.json'))).toBe(false); // no report from a conflict
    // write-once: the same out dir again is a structural failure
    const again = run([
      '--admission-report', files['admission-report.json'],
      '--expectations', files['expectations.json'],
      '--authorizations', files['authorizations.json'],
      '--source-groups', files['source-groups.json'],
      '--event-ledger', files['event-ledger.json'],
      '--out', path.join(tmpRoot, 'cli-out'),
    ]);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain('out_already_exists');
  }, 120_000);
});
