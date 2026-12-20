/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.2 / §3.3 (phase 2B) — the shared feedback
 * write path.
 *
 * The synthetic second scenario offers two valid targets A / B. Their detection
 * facts come from the PRODUCTION matcher (collectSync with a target-specific
 * store), so no matching, attribution, storage or update logic is copied here.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  applyTrajectorySchemaBase,
  collectSync,
  type SignalCollectorConfig,
  type UnifiedKeywordStore,
} from '@principles/core/runtime';
import {
  readCueFeedbackStats,
  recordCueFeedback,
  removeCueFeedbackByEvidence,
  type CueDetectionFacts,
} from '../src/cue-feedback.js';

const SYNC_CONFIG: SignalCollectorConfig = {
  enableLlmStage: false,
  llmTimeoutMs: 0,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: 5,
};
const DETECTED_AT = '2026-12-19T00:00:00.000Z';
const SHARED_PHRASE = 'shared phrase';
const INPUT = 'a shared phrase here';

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-feedback-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  sqlite.close();
});

afterEach(() => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      return;
    } catch {
      // Windows handle release can lag briefly.
    }
  }
});

function storeOf(version: number, terms: readonly (readonly [string, 'high' | 'ambiguous'])[]): UnifiedKeywordStore {
  const entries: UnifiedKeywordStore['terms'] = {};
  for (const [term, precision] of terms) {
    entries[term] = { term, weight: precision === 'high' ? 0.9 : 0.5, precision, source: 'seed' };
  }
  return { version, terms: entries };
}

/** Detection facts exactly as the production matcher produced them for one target store. */
function detect(store: UnifiedKeywordStore, text: string, detectionKey: string, hostKind = 'synthetic'): CueDetectionFacts {
  const output = collectSync(text, 'sess-2b', store, SYNC_CONFIG, DETECTED_AT);
  const matches = output.candidates?.[0]?.matches ?? [];
  return { detectionKey, hostKind, recalled: matches.length > 0, storeRevision: output.storeRevision ?? 0, attribution: matches };
}

function classifier(evidenceRef: string) {
  return { kind: 'classifier' as const, evidenceRef };
}

describe('§3.3 · 2B contract on the synthetic two-target domain', () => {
  it('A positive / B negative, each redelivered: exactly one TP for A, one FP for B; the correction domain is untouched', () => {
    const targetA = storeOf(1, [[SHARED_PHRASE, 'high']]);
    const targetB = storeOf(1, [[SHARED_PHRASE, 'high']]);
    const detectionA = detect(targetA, INPUT, 'det-1');
    const detectionB = detect(targetB, INPUT, 'det-1');
    expect(detectionA.recalled).toBe(true);
    expect(detectionB.recalled).toBe(true);
    expect(detectionA.attribution).toEqual([{ cueId: SHARED_PHRASE, start: 2, end: 15 }]);

    // A real correction-domain contribution exists before the synthetic traffic.
    const correctionStore = storeOf(2, [['这是错的', 'high']]);
    const correctionDetection = detect(correctionStore, '这是错的', 'correction-det-1', 'codex');
    expect(recordCueFeedback({
      workspaceDir, domain: 'owner_correction', target: { id: 'correction', active: true },
      source: classifier('marker:correction-det-1'), verdict: 'negative', detection: correctionDetection,
    })).toMatchObject({ ok: true, changed: true, outcome: 'fp' });

    for (let i = 0; i < 3; i += 1) {
      expect(recordCueFeedback({
        workspaceDir, domain: 'synthetic', target: { id: 'A', active: true },
        source: classifier('verdict:A:1'), verdict: 'positive', detection: detectionA,
      }), 'A delivery ' + String(i)).toMatchObject({ ok: true, outcome: 'tp', changed: i === 0 });
      expect(recordCueFeedback({
        workspaceDir, domain: 'synthetic', target: { id: 'B', active: true },
        source: classifier('verdict:B:1'), verdict: 'negative', detection: detectionB,
      }), 'B delivery ' + String(i)).toMatchObject({ ok: true, outcome: 'fp', changed: i === 0 });
    }

    const statsA = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    const statsB = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'B' });
    expect(statsA.ok && statsA.stats.counts).toMatchObject({ tp: 1, fp: 0, miss: 0, tn: 0, unknown: 0, excluded: 0 });
    expect(statsA.ok && statsA.stats.cues[SHARED_PHRASE]).toEqual({ tp: 1, fp: 0, exposure: 1 });
    expect(statsB.ok && statsB.stats.counts).toMatchObject({ tp: 0, fp: 1, miss: 0, tn: 0, unknown: 0, excluded: 0 });
    expect(statsB.ok && statsB.stats.cues[SHARED_PHRASE]).toEqual({ tp: 0, fp: 1, exposure: 1 });

    const correction = readCueFeedbackStats({ workspaceDir, domain: 'owner_correction', targetId: 'correction' });
    expect(correction.ok && correction.stats.counts).toMatchObject({ tp: 0, fp: 1, miss: 0, tn: 0, unknown: 0, excluded: 0 });
  });

  it('a target that is no longer active is not revived by late feedback', () => {
    const detection = detect(storeOf(1, [[SHARED_PHRASE, 'high']]), INPUT, 'det-2');
    expect(recordCueFeedback({
      workspaceDir, domain: 'synthetic', target: { id: 'A', active: false },
      source: classifier('verdict:A:2'), verdict: 'positive', detection,
    })).toEqual({ ok: true, changed: false, outcome: 'excluded', reason: 'target_inactive' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 0, fp: 0, unknown: 0, excluded: 0 });
  });

  it('removing valid target A leaves only B (detection side of the contract, same matcher)', () => {
    const onlyB = detect(storeOf(1, [[SHARED_PHRASE, 'high']]), INPUT, 'det-3');
    expect(onlyB.recalled).toBe(true);
    expect(detect(storeOf(1, []), INPUT, 'det-3').recalled).toBe(false);
  });
});

describe('§4.1 · one observation contributes once', () => {
  const detection = () => detect(storeOf(3, [[SHARED_PHRASE, 'high']]), INPUT, 'det-replay');
  const record = (verdict: 'positive' | 'negative' | 'unknown', evidenceRef: string, det = detection()) => recordCueFeedback({
    workspaceDir, domain: 'synthetic', target: { id: 'A', active: true },
    source: classifier(evidenceRef), verdict, detection: det,
  });

  it('a corrected verdict from the SAME record replaces the earlier contribution', () => {
    expect(record('negative', 'marker:1')).toMatchObject({ ok: true, changed: true, outcome: 'fp' });
    expect(record('positive', 'marker:1')).toMatchObject({ ok: true, changed: true, outcome: 'tp' });
    expect(record('positive', 'marker:1')).toMatchObject({ ok: true, changed: false, outcome: 'tp' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 1, fp: 0 });
  });

  it('an unknown delivery never erases a valid verdict; unknown without a verdict stays unknown', () => {
    expect(record('unknown', 'attempt:1')).toMatchObject({ ok: true, changed: true, outcome: 'unknown', reason: 'no_valid_verdict' });
    expect(record('unknown', 'attempt:2')).toMatchObject({ ok: true, changed: true, outcome: 'unknown' });
    expect(record('positive', 'attempt:3')).toMatchObject({ ok: true, outcome: 'tp' });
    expect(record('unknown', 'attempt:4')).toMatchObject({ ok: true, outcome: 'tp' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 1, unknown: 0 });
  });

  it('two independent classifier records that disagree exclude the sample with a recorded reason', () => {
    expect(record('negative', 'realtime:1')).toMatchObject({ ok: true, outcome: 'fp' });
    expect(record('positive', 'batch:1')).toMatchObject({ ok: true, changed: true, outcome: 'excluded', reason: 'conflicting_classifier_verdicts' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 0, fp: 0, excluded: 1 });
  });

  it('an explicit relatable Owner semantic answer prevails over the classifier', () => {
    expect(record('negative', 'realtime:1')).toMatchObject({ ok: true, outcome: 'fp' });
    expect(recordCueFeedback({
      workspaceDir, domain: 'synthetic', target: { id: 'A', active: true },
      source: { kind: 'owner_semantic', evidenceRef: 'inbox:1' }, verdict: 'positive', detection: detection(),
    })).toMatchObject({ ok: true, changed: true, outcome: 'tp' });
    // The classifier may still disagree afterwards; the Owner answer stands.
    expect(record('negative', 'batch:1')).toMatchObject({ ok: true, outcome: 'tp' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 1, fp: 0, excluded: 0 });
  });

  const deliver = (det: CueDetectionFacts, source: { kind: 'classifier' | 'owner_semantic'; evidenceRef: string }, verdict: 'positive' | 'negative' | 'unknown') => recordCueFeedback({
    workspaceDir, domain: 'synthetic', target: { id: 'A', active: true }, source, verdict, detection: det,
  });
  const statsOf = () => readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });

  it('a corrected classifier record recomputes the conflict from the CURRENT verdicts (review finding)', () => {
    const det = detect(storeOf(3, [[SHARED_PHRASE, 'high']]), INPUT, 'det-recompute');
    expect(deliver(det, classifier('A'), 'positive')).toMatchObject({ ok: true, outcome: 'tp' });
    expect(deliver(det, classifier('B'), 'positive')).toMatchObject({ ok: true, outcome: 'tp' });
    // B corrects itself: A and B now disagree — excluded, not the last writer's verdict.
    expect(deliver(det, classifier('B'), 'negative')).toMatchObject({ ok: true, outcome: 'excluded', reason: 'conflicting_classifier_verdicts' });
    // B corrects itself again: the two agree again — the old conflict must not linger.
    expect(deliver(det, classifier('B'), 'positive')).toMatchObject({ ok: true, outcome: 'tp', reason: null });
  });

  it('a MISS reference names the verdict that actually supports the MISS', () => {
    const missed = detect(storeOf(1, [['unrelated cue', 'high']]), INPUT, 'det-miss-ref');
    expect(deliver(missed, { kind: 'owner_semantic', evidenceRef: 'inbox:pending' }, 'unknown')).toMatchObject({ ok: true, outcome: 'unknown' });
    expect(deliver(missed, classifier('verdict:miss'), 'positive')).toMatchObject({ ok: true, outcome: 'miss' });
    const missStats = statsOf();
    expect(missStats.ok && missStats.stats.missRefs).toEqual(['verdict:miss']);
  });

  it('an attribution above the kept capacity is refused, never silently truncated', () => {
    const overflow: CueDetectionFacts = {
      detectionKey: 'det-overflow', hostKind: 'synthetic', recalled: true, storeRevision: 1,
      attribution: Array.from({ length: 33 }, (_, i) => ({ cueId: 'cue' + String(i), start: i * 4, end: i * 4 + 3 })),
    };
    expect(deliver(overflow, classifier('verdict:overflow'), 'positive')).toEqual({
      ok: false, reason: 'cue_feedback_attribution_overflow', nextAction: expect.any(String),
    });
    const overflowStats = statsOf();
    expect(overflowStats.ok && overflowStats.stats.counts.tp).toBe(0);
  });

  it('revoking one record keeps the support that other valid sources still give', () => {
    const det = detect(storeOf(3, [[SHARED_PHRASE, 'high']]), INPUT, 'det-revoke');
    expect(deliver(det, classifier('realtime:1'), 'negative')).toMatchObject({ ok: true, outcome: 'fp' });
    expect(deliver(det, { kind: 'owner_semantic', evidenceRef: 'inbox:1' }, 'positive')).toMatchObject({ ok: true, outcome: 'tp' });
    // Revoking the classifier record must not delete the Owner's valid answer.
    expect(removeCueFeedbackByEvidence({ workspaceDir, evidenceRefs: ['realtime:1'] })).toEqual({ ok: true, removed: 0 });
    const revokeStats = statsOf();
    expect(revokeStats.ok && revokeStats.stats.counts).toMatchObject({ tp: 1, fp: 0 });

    const conflicting = detect(storeOf(3, [[SHARED_PHRASE, 'high']]), INPUT, 'det-revoke-conflict');
    expect(deliver(conflicting, classifier('realtime:a'), 'positive')).toMatchObject({ ok: true, outcome: 'tp' });
    expect(deliver(conflicting, classifier('batch:b'), 'negative')).toMatchObject({ ok: true, outcome: 'excluded' });
    // A is only reachable through the conflict: revoking it resolves the conflict in B's favour.
    expect(removeCueFeedbackByEvidence({ workspaceDir, evidenceRefs: ['realtime:a'] })).toEqual({ ok: true, removed: 0 });
    const after = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(after.ok && after.stats.counts).toMatchObject({ tp: 1, fp: 1, excluded: 0 });
  });

  it('a stored row whose outcome is not a known value is skipped by the statistics read', () => {
    expect(deliver(detect(storeOf(3, [[SHARED_PHRASE, 'high']]), INPUT, 'det-corrupt'), classifier('verdict:corrupt'), 'positive')).toMatchObject({ ok: true, outcome: 'tp' });
    const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    try {
      sqlite.prepare("UPDATE governance_cue_feedback SET outcome = 'not-a-known-outcome' WHERE detection_key = ?").run('det-corrupt');
    } finally {
      sqlite.close();
    }
    expect(statsOf()).toMatchObject({ ok: true, stats: { counts: { tp: 0, fp: 0, miss: 0, tn: 0, unknown: 0, excluded: 0 } } });
  });

  it('the same detection key delivered with different detection facts is rejected and nothing is written', () => {
    expect(record('positive', 'marker:1')).toMatchObject({ ok: true, outcome: 'tp' });
    const tampered = detect(storeOf(9, [[SHARED_PHRASE, 'high']]), INPUT, 'det-replay');
    expect(record('positive', 'marker:2', tampered)).toMatchObject({ ok: false, reason: 'cue_feedback_detection_facts_mismatch' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 1 });
  });

  it('without the original detection record the sample is unknown — never a manufactured MISS', () => {
    expect(recordCueFeedback({
      workspaceDir, domain: 'synthetic', target: { id: 'A', active: true },
      source: classifier('history:1'), verdict: 'positive', detection: null,
    })).toEqual({ ok: true, changed: false, outcome: 'unknown', reason: 'no_original_detection' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ miss: 0, unknown: 0 });
  });
});

describe('§3.2 / §4.1 · outcome table and per-cue attribution', () => {
  const record = (det: CueDetectionFacts, verdict: 'positive' | 'negative', evidenceRef: string, targetId = 'A') => recordCueFeedback({
    workspaceDir, domain: 'synthetic', target: { id: targetId, active: true },
    source: classifier(evidenceRef), verdict, detection: det,
  });

  it('not recalled + positive = MISS (bounded refs); not recalled + negative = TN', () => {
    const missed = detect(storeOf(1, [['unrelated cue', 'high']]), INPUT, 'det-miss');
    const cleared = detect(storeOf(1, [['unrelated cue', 'high']]), INPUT, 'det-tn');
    expect(missed.recalled).toBe(false);
    expect(record(missed, 'positive', 'verdict:miss')).toMatchObject({ ok: true, outcome: 'miss' });
    expect(record(cleared, 'negative', 'verdict:tn')).toMatchObject({ ok: true, outcome: 'tn' });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ miss: 1, tn: 1 });
    expect(stats.ok && stats.stats.missRefs).toEqual(['verdict:miss']);
  });

  it('a sentence-level verdict credits a cue only when exactly one hit was attributed; several hits are exposure only', () => {
    const twoCues = storeOf(1, [[SHARED_PHRASE, 'ambiguous'], ['here', 'ambiguous']]);
    const multi = detect(twoCues, INPUT, 'det-multi');
    expect(multi.attribution.map((m) => m.cueId)).toEqual([SHARED_PHRASE, 'here']);
    expect(record(multi, 'positive', 'verdict:multi')).toMatchObject({ ok: true, outcome: 'tp' });
    const single = detect(storeOf(1, [[SHARED_PHRASE, 'ambiguous']]), INPUT, 'det-single');
    expect(record(single, 'positive', 'verdict:single')).toMatchObject({ ok: true, outcome: 'tp' });

    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.cues).toEqual({
      [SHARED_PHRASE]: { tp: 1, fp: 0, exposure: 2 },
      here: { tp: 0, fp: 0, exposure: 1 },
    });
  });

  it('revoking the source record removes its contributions; the derived statistics follow', () => {
    expect(record(detect(storeOf(1, [[SHARED_PHRASE, 'high']]), INPUT, 'det-r1'), 'positive', 'marker:r1')).toMatchObject({ ok: true });
    expect(record(detect(storeOf(1, [[SHARED_PHRASE, 'high']]), INPUT, 'det-r2'), 'positive', 'marker:r2')).toMatchObject({ ok: true });
    expect(removeCueFeedbackByEvidence({ workspaceDir, evidenceRefs: ['marker:r1'] })).toEqual({ ok: true, removed: 1 });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 1 });
  });

  it('a workspace without a trajectory database degrades with a structured reason instead of throwing', () => {
    const result = recordCueFeedback({
      workspaceDir: path.join(workspaceDir, 'missing'), domain: 'synthetic', target: { id: 'A', active: true },
      source: classifier('marker:1'), verdict: 'positive', detection: detect(storeOf(1, [[SHARED_PHRASE, 'high']]), INPUT, 'det-x'),
    });
    expect(result).toMatchObject({ ok: false, reason: 'trajectory_db_not_found' });
  });
});

describe('multi-process concurrent writes', () => {
  it('independent processes converge on one contribution per key', () => {
    const moduleUrl = new URL('../src/cue-feedback.ts', import.meta.url).href;
    const child = [
      'const m = await import(process.argv[1]);',
      'const [workspaceDir, worker] = process.argv.slice(2);',
      'const detection = { detectionKey: "shared", hostKind: "synthetic", recalled: true, storeRevision: 1,',
      '  attribution: [{ cueId: "shared phrase", start: 2, end: 15 }] };',
      'for (let i = 0; i < 5; i += 1) {',
      '  const r = m.recordCueFeedback({ workspaceDir, domain: "synthetic", target: { id: "A", active: true },',
      '    source: { kind: "classifier", evidenceRef: "verdict:shared" }, verdict: "positive", detection });',
      '  if (!r.ok) { console.error(JSON.stringify(r)); process.exit(2); }',
      '}',
      'for (let i = 0; i < 3; i += 1) {',
      '  const own = { ...detection, detectionKey: worker + "-" + i };',
      '  const r = m.recordCueFeedback({ workspaceDir, domain: "synthetic", target: { id: "A", active: true },',
      '    source: { kind: "classifier", evidenceRef: "verdict:" + own.detectionKey }, verdict: "positive", detection: own });',
      '  if (!r.ok) { console.error(JSON.stringify(r)); process.exit(2); }',
      '}',
    ].join('\n');
    const runs = ['w1', 'w2', 'w3', 'w4'].map((worker) => spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', child, moduleUrl, workspaceDir, worker],
      { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 60_000 },
    ));
    for (const run of runs) {
      expect(run.status, run.stderr || run.stdout).toBe(0);
    }
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'synthetic', targetId: 'A' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 13, fp: 0, excluded: 0 });
    expect(stats.ok && stats.stats.cues[SHARED_PHRASE]).toEqual({ tp: 13, fp: 0, exposure: 13 });
  }, 120_000);
});
