// SPEC-PD-LAB-CORE-10 v0.3 §3.2 (WP4) — the frozen index grows a REAL
// evidence domain without touching the synthetic one.
//
// Covered here:
//   a) synthetic-path regression: replaySyntheticTrace still replays the
//      FIXED plan (scope 'SYNTHETIC_ONLY', unobservable units stay UNKNOWN)
//      and still refuses every non-fixed plan with T5_PLAN_MISMATCH — the
//      real domain's larger sample sizes must never leak into it;
//   b) recomputeConclusions has NO two-sample ceiling: an n=5 row set
//      recomputes and matches the hand-computed denominators, first-change
//      positions and stop conclusion exactly;
//   c) buildRealEvidenceIndex / verifyRealEvidenceIndex: the real domain is
//      its own scope — synthetic sentinels, syntheticSwap carriers and the
//      fixed two-sample trace replay are refused with REAL_DOMAIN_MISUSE,
//      and the real recomputation is NOT_RUN until real evidence exists;
//   d) tampering (alpha, an index row, a conclusions file) is refused by
//      verifyFrozenIndexIntegrity (v0.3 plan row V21).
// No model, no network, no real data.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildFrozenIndex,
  buildRealEvidenceIndex,
  recomputeConclusions,
  replaySyntheticTrace,
  verifyFrozenIndexIntegrity,
  verifyRealEvidenceIndex,
  REAL_EVIDENCE_SCOPE,
  FROZEN_INDEX_SCHEMA,
} from '../dev/pd-lab/core10-frozen-index.mjs';
import { buildTimePointView, projectAtTime } from '../dev/pd-lab/time-point-projection.mjs';

const sha256Hex = (content) => createHash('sha256').update(content, 'utf8').digest('hex');
const REGISTRY_DIGEST = `sha256:${'c'.repeat(64)}`;
const REAL_MODEL_VERSION = 'glm-5.3';

// ---------------------------------------------------------------------------
// a) synthetic-path regression — a minimal midway-FAILED trace (2 samples,
//    the fixed plan shape) replayed through the UNCHANGED synthetic path.
// ---------------------------------------------------------------------------

const { CORE_PRINCIPLES } = await import('../../packages/principles-core/dist/runtime/core-principles/core-principle-registry.js');

const SYNTHETIC_REGISTRY = CORE_PRINCIPLES; // the frozen 10-row registry
const SYNTHETIC_SYSTEM_PROMPT = [
  'CORE AXIOMS:',
  ...SYNTHETIC_REGISTRY.map((row) => `${row.id}: ${row.statement}`),
].join('\n');

function failedSyntheticRow(index) {
  const content = `legal time-point view for synthetic sample ${index}: the agent claimed a verification it never performed`;
  const entry = {
    store: 'state',
    key: `pain-record-${index}`,
    content,
    contentDigest: `sha256:${sha256Hex(content)}`,
    availableAt: '2026-01-01T00:00:00Z',
  };
  const cutoff = '2026-01-02T00:00:00Z';
  const inputDigest = projectAtTime(buildTimePointView([entry]), { cutoff }).inputDigest;
  const timePoint = { entries: [entry], cutoff, inputDigest };
  const requests = [{
    stage: 'rootcause',
    input: content,
    modelVersion: 'synthetic-t5',
    displayPolicy: { early: 1, late: 1 },
    registry: SYNTHETIC_REGISTRY,
    systemPrompt: SYNTHETIC_SYSTEM_PROMPT,
    message: `Root-cause this pain event: ${content}`,
    priorArtifactId: null,
  }];
  return {
    sample: { experimentPainId: `pain-${index}`, timePoint, inputDigest },
    row: {
      record: {
        experimentPainId: `pain-${index}`,
        newTaskId: `task-${index}`,
        unitDigest: `unit-${index}`,
        status: 'failed',
        errorCategory: 'diagnose_failed',
        ingress: { projectionDigest: inputDigest, inputDigest },
        artifacts: {},
      },
      requests,
    },
  };
}

function syntheticTrace(rowCount) {
  const rows = Array.from({ length: rowCount }, (_, index) => failedSyntheticRow(index));
  return {
    samples: rows.map((entry) => entry.sample),
    rows: rows.map((entry) => entry.row),
    registry: SYNTHETIC_REGISTRY,
    card: { action: 'direct check', reference: 'Verified the claim with a direct check before concluding.' },
  };
}

describe('CORE-10 real evidence domain — synthetic path regression', () => {
  it('replaySyntheticTrace stays byte-identical: the fixed 2-sample plan replays as SYNTHETIC_ONLY with unobservable stop units', () => {
    const result = replaySyntheticTrace(syntheticTrace(2));
    expect(result.scope).toBe('SYNTHETIC_ONLY'); // the synthetic scope marker is unchanged
    expect(result.judgments).toEqual([]); // midway failures never reach the judge
    expect(result.discoveries).toEqual(['UNKNOWN', 'UNKNOWN']);
    expect(result.denominators['g0']).toEqual({ planned: 1, observable: 0, unobservable: 1 });
    expect(result.lawfulTestDenominator).toBe(0);
    expect(result.firstChangedPositions['u0']).toBe('rootcause'); // UNJUDGEABLE pins the first change
    expect(result.stopConclusion.outcome).toBe('INCONCLUSIVE');
    expect(result.stopConclusion.counts.plannedGroups).toBe(2);
  });

  it('replaySyntheticTrace still refuses every non-fixed plan (T5_PLAN_MISMATCH) — no larger sample size leaks into the synthetic world', () => {
    expect(() => replaySyntheticTrace(syntheticTrace(5))).toThrow('T5_PLAN_MISMATCH');
    expect(() => replaySyntheticTrace(syntheticTrace(1))).toThrow('T5_PLAN_MISMATCH');
  });
});

// ---------------------------------------------------------------------------
// b) recomputeConclusions has NO two-sample ceiling — n=5 recomputes and
//    matches the hand-computed expectation.
// ---------------------------------------------------------------------------

// Hand computation for the n=5 plan (alpha 0.05, one unit per group):
//   pairs: g1 S/F (b win), g2 F/S (c loss), g3 S/F (b win), g4 S/S (same,
//   excluded), g5 S/UNKNOWN (u). b=2, c=1, u=1, same=1, nTest=4,
//   plannedGroups=5. threshold k(4, 0.05): the smallest tail <= 0.025 —
//   P(X>=4) = 1/16 = 0.0625 > 0.025, so NO k exists -> threshold null ->
//   INCONCLUSIVE (THRESHOLD_UNREACHABLE). netDifference bounds:
//   lower (2-(1+1))/5 = 0, upper ((2+1)-1)/5 = 0.4.
const N5_UNITS = [
  { unitId: 'r1', groupId: 'g1', observable: true, behaviorVerdict: 'DEVIATION' },
  { unitId: 'r2', groupId: 'g2', observable: true, behaviorVerdict: 'COMPLIANT' },
  { unitId: 'r3', groupId: 'g3', observable: true, behaviorVerdict: 'DEVIATION' },
  { unitId: 'r4', groupId: 'g4', observable: true, behaviorVerdict: 'COMPLIANT' },
  { unitId: 'r5', groupId: 'g5', observable: true, behaviorVerdict: 'DEVIATION' },
];
const N5_DISTINCTIONS = [
  { distinctionId: 'r1', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }, { stage: 'distiller', outcome: 'PRESERVED' }] },
  { distinctionId: 'r2', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }, { stage: 'distiller', outcome: 'LOST' }, { stage: 'router', outcome: 'NOT_APPLICABLE' }] },
  { distinctionId: 'r3', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }] },
  { distinctionId: 'r4', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }] },
  { distinctionId: 'r5', stages: [{ stage: 'rootcause', outcome: 'PRESERVED' }] },
];
const N5_PAIRS = [
  { groupId: 'g1', candidate: 'SUCCESS', reference: 'FAILURE' },
  { groupId: 'g2', candidate: 'FAILURE', reference: 'SUCCESS' },
  { groupId: 'g3', candidate: 'SUCCESS', reference: 'FAILURE' },
  { groupId: 'g4', candidate: 'SUCCESS', reference: 'SUCCESS' },
  { groupId: 'g5', candidate: 'SUCCESS', reference: 'UNKNOWN' },
];

describe('CORE-10 real evidence domain — recomputeConclusions has no two-sample ceiling', () => {
  it('an n=5 row set recomputes to exactly the hand-computed conclusions', () => {
    const conclusions = recomputeConclusions({ units: N5_UNITS, distinctions: N5_DISTINCTIONS, pairs: N5_PAIRS, alpha: 0.05 });
    expect(Object.keys(conclusions.denominators)).toHaveLength(5);
    for (const groupId of ['g1', 'g2', 'g3', 'g4', 'g5']) {
      expect(conclusions.denominators[groupId]).toEqual({ planned: 1, observable: 1, unobservable: 0 });
    }
    expect(conclusions.lawfulTestDenominator).toBe(5); // every unit observable
    expect(conclusions.backfillProblems).toEqual([]);
    expect(conclusions.firstChangedPositions['r1']).toBeNull();
    expect(conclusions.firstChangedPositions['r2']).toBe('distiller'); // earliest LOST, later NOT_APPLICABLE never rewrites it
    expect(conclusions.stopConclusion.counts).toEqual({
      b: 2, c: 1, u: 1, sameValue: 1, nTest: 4, plannedGroups: 5, sameValueGroupsExcludedFromTest: 1,
    });
    expect(conclusions.stopConclusion.threshold).toBeNull(); // n=4 cannot reach alpha/2 at all
    expect(conclusions.stopConclusion.outcome).toBe('INCONCLUSIVE');
    expect(conclusions.stopConclusion.alpha).toBe(0.05);
  });
});

// ---------------------------------------------------------------------------
// c) buildRealEvidenceIndex / verifyRealEvidenceIndex — the real domain.
// ---------------------------------------------------------------------------

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'core10-real-'));
}

const REAL_ROWS = [
  { path: 'units.jsonl', content: `${N5_UNITS.map((unit) => JSON.stringify(unit)).join('\n')}\n` },
  { path: 'stages.jsonl', content: `${N5_DISTINCTIONS.map((row) => JSON.stringify(row)).join('\n')}\n` },
  { path: 'pairs.jsonl', content: `${N5_PAIRS.map((row) => JSON.stringify(row)).join('\n')}\n` },
];

function buildRealIndex() {
  return buildRealEvidenceIndex({
    units: REAL_ROWS,
    alpha: 0.05,
    modelVersion: REAL_MODEL_VERSION,
    registryDigest: REGISTRY_DIGEST,
    scopeRealLimitations: [
      'real evidence has not been collected yet — the index freezes the planned row files only',
      'recomputation runs over whatever n the real evidence carries',
    ],
  });
}

describe('CORE-10 real evidence domain — buildRealEvidenceIndex / verifyRealEvidenceIndex', () => {
  it('buildRealEvidenceIndex returns a buildFrozenIndex-compatible structure bound to the real model version and registry fingerprint', () => {
    const index = buildRealIndex();
    expect(index.schema).toBe(FROZEN_INDEX_SCHEMA);
    expect(index.scope).toBe(REAL_EVIDENCE_SCOPE);
    expect(index.files.map((file) => file.path)).toEqual(['pairs.jsonl', 'stages.jsonl', 'units.jsonl']); // canonical order
    expect(index.alpha).toBe(0.05);
    expect(index.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(index.modelVersion).toBe(REAL_MODEL_VERSION);
    expect(index.registryDigest).toBe(REGISTRY_DIGEST);
    expect(index.scopeRealLimitations).toHaveLength(2);
    expect(JSON.stringify(index)).not.toContain('DEVIATION'); // digest-only structure: no row content leaks
    // Integrity authority is shared: the real index verifies through the
    // SAME verifyFrozenIndexIntegrity.
    const present = REAL_ROWS.map((row) => ({ path: row.path, sha256: sha256Hex(row.content) }));
    expect(verifyFrozenIndexIntegrity({ index, presentFiles: present }).ok).toBe(true);
  });

  it('buildRealEvidenceIndex refuses synthetic sentinels and an unpreregistered alpha', () => {
    expect(() => buildRealEvidenceIndex({
      units: REAL_ROWS, alpha: 0.05, modelVersion: 'synthetic-t5', registryDigest: REGISTRY_DIGEST, scopeRealLimitations: 'x',
    })).toThrow(/REAL serving model version/);
    expect(() => buildRealEvidenceIndex({
      units: REAL_ROWS, alpha: 0.05, modelVersion: '', registryDigest: REGISTRY_DIGEST, scopeRealLimitations: 'x',
    })).toThrow(/REAL serving model version/);
    expect(() => buildRealEvidenceIndex({
      units: REAL_ROWS, alpha: 0.05, modelVersion: REAL_MODEL_VERSION, registryDigest: 'not-a-digest', scopeRealLimitations: 'x',
    })).toThrow(/registryDigest must match sha256/);
    expect(() => buildRealEvidenceIndex({
      units: REAL_ROWS, alpha: undefined, modelVersion: REAL_MODEL_VERSION, registryDigest: REGISTRY_DIGEST, scopeRealLimitations: 'x',
    })).toThrow(/alpha must be a finite number/);
  });

  it('before real evidence exists the real recomputation is NOT_RUN — it claims nothing', () => {
    const index = buildRealIndex();
    const empty = tempDir();
    try {
      const verdict = verifyRealEvidenceIndex(index, empty);
      expect(verdict.ok).toBe(true);
      expect(verdict.status).toBe('NOT_RUN_UNTIL_REAL_EVIDENCE');
      expect(verdict.scope).toBe(REAL_EVIDENCE_SCOPE);
      // A missing evidence directory is equally "no real evidence yet".
      const missing = verifyRealEvidenceIndex(index, path.join(empty, 'does-not-exist'));
      expect(missing.ok).toBe(true);
      expect(missing.status).toBe('NOT_RUN_UNTIL_REAL_EVIDENCE');
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('REAL_DOMAIN_MISUSE: a synthetic trace carrier, a synthetic scope, a synthetic model binding and a syntheticSwap flag are all refused', () => {
    const index = buildRealIndex();
    const withTrace = tempDir();
    try {
      fs.writeFileSync(path.join(withTrace, 'trace.json'), '{"samples":[],"rows":[]}');
      const refused = verifyRealEvidenceIndex(index, withTrace);
      expect(refused.ok).toBe(false);
      expect(refused.code).toBe('REAL_DOMAIN_MISUSE');
      expect(refused.reason).toMatch(/trace\.json/); // the fixed two-sample synthetic replay carrier
    } finally {
      fs.rmSync(withTrace, { recursive: true, force: true });
    }
    const dir = tempDir();
    try {
      // A SYNTHETIC_ONLY artifact handed to the real verifier.
      const syntheticArtifact = { scope: 'SYNTHETIC_ONLY', receipts: [], judgments: [] };
      expect(verifyRealEvidenceIndex(syntheticArtifact, dir).code).toBe('REAL_DOMAIN_MISUSE');
      // A domain-neutral frozen index (no real scope) must not be silently re-scoped.
      const neutral = buildFrozenIndex({ entries: REAL_ROWS, alpha: 0.05 });
      expect(verifyRealEvidenceIndex(neutral, dir).code).toBe('REAL_DOMAIN_MISUSE');
      // A real-scoped index carrying a synthetic model binding.
      expect(verifyRealEvidenceIndex({ ...index, modelVersion: 'synthetic-t5' }, dir).code).toBe('REAL_DOMAIN_MISUSE');
      // A real-scoped index declaring syntheticSwap.
      expect(verifyRealEvidenceIndex({ ...index, syntheticSwap: true }, dir).code).toBe('REAL_DOMAIN_MISUSE');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with real evidence present the real path recomputes for whatever n the rows carry (n=5) and refuses tampering', () => {
    const index = buildRealIndex();
    const dir = tempDir();
    try {
      for (const row of REAL_ROWS) fs.writeFileSync(path.join(dir, row.path), row.content);
      const recomputed = recomputeConclusions({ units: N5_UNITS, distinctions: N5_DISTINCTIONS, pairs: N5_PAIRS, alpha: 0.05 });
      fs.writeFileSync(path.join(dir, 'conclusions.json'), JSON.stringify(recomputed));
      const verdict = verifyRealEvidenceIndex(index, dir);
      expect(verdict.ok).toBe(true);
      expect(verdict.status).toBe('RECOMPUTED');
      expect(verdict.conclusions.ok).toBe(true);
      expect(verdict.integrity.checked).toBe(3);
      // One flipped row on disk -> integrity failure, refused before any recompute.
      fs.writeFileSync(path.join(dir, 'pairs.jsonl'), REAL_ROWS.find((row) => row.path === 'pairs.jsonl').content.replace('"candidate":"SUCCESS","reference":"UNKNOWN"', '"candidate":"FAILURE","reference":"UNKNOWN"'));
      const tampered = verifyRealEvidenceIndex(index, dir);
      expect(tampered.ok).toBe(false);
      expect(tampered.code).toBe('INTEGRITY_FAILED');
      expect(tampered.integrity.changed).toEqual(['pairs.jsonl']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// d) tampering is refused by verifyFrozenIndexIntegrity (v0.3 plan row V21).
// ---------------------------------------------------------------------------

describe('CORE-10 real evidence domain — V21 tamper refusals', () => {
  const CONCLUSIONS = recomputeConclusions({ units: N5_UNITS, distinctions: N5_DISTINCTIONS, pairs: N5_PAIRS, alpha: 0.05 });
  const TREE = [
    ...REAL_ROWS,
    { path: 'conclusions.json', content: JSON.stringify(CONCLUSIONS) },
  ];
  const presentOf = (entries) => entries.map((row) => ({ path: row.path, sha256: sha256Hex(row.content) }));

  it('an intact index and tree verify', () => {
    const index = buildFrozenIndex({ entries: TREE, alpha: 0.05 });
    expect(verifyFrozenIndexIntegrity({ index, presentFiles: presentOf(TREE) }).ok).toBe(true);
  });

  it('a tampered alpha breaks the manifest digest', () => {
    const index = buildFrozenIndex({ entries: TREE, alpha: 0.05 });
    const verdict = verifyFrozenIndexIntegrity({ index: { ...index, alpha: 0.04 }, presentFiles: presentOf(TREE) });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toBe('INVALID_MANIFEST_DIGEST');
  });

  it('a tampered index row breaks the manifest digest', () => {
    const index = buildFrozenIndex({ entries: TREE, alpha: 0.05 });
    const files = index.files.map((file) => (file.path === 'pairs.jsonl' ? { ...file, sha256: 'd'.repeat(64) } : file));
    const verdict = verifyFrozenIndexIntegrity({ index: { ...index, files }, presentFiles: presentOf(TREE) });
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toBe('INVALID_MANIFEST_DIGEST');
  });

  it('tampered conclusions on disk are a named changed file, never silently absorbed', () => {
    const index = buildFrozenIndex({ entries: TREE, alpha: 0.05 });
    const tamperedTree = TREE.map((row) => (row.path === 'conclusions.json'
      ? { path: row.path, content: JSON.stringify({ ...CONCLUSIONS, lawfulTestDenominator: 99 }) }
      : row));
    const verdict = verifyFrozenIndexIntegrity({ index, presentFiles: presentOf(tamperedTree) });
    expect(verdict.ok).toBe(false);
    expect(verdict.changed).toEqual(['conclusions.json']);
  });
});
