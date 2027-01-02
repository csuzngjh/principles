import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { CorrectionCueLearner, _resetCorrectionCueCache, _resetCorrectionCueLearnerInstance } from '../src/correction-cue-learner.js';
import { readCueFeedbackStats, recordCueFeedback } from '../src/cue-feedback.js';
import { KeywordOptimizationService } from '../src/keyword-optimization-service.js';

let workspaceDir: string | undefined;
afterEach(() => {
  _resetCorrectionCueCache();
  _resetCorrectionCueLearnerInstance();
  KeywordOptimizationService.reset();
  if (workspaceDir) fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('Observer aggregate FP evidence boundary (SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1)', () => {
  it('leaves previously learned values unchanged on ambiguous aggregate verdict replay, without blocking valid feedback or ADD', async () => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-observer-fp-'));
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir);
    const db = new Database(path.join(stateDir, 'trajectory.db'));
    try {
      applyTrajectorySchemaBase(db);
      const now = '2026-12-26T00:00:00.000Z';
      db.prepare('INSERT INTO sessions(session_id, started_at, updated_at) VALUES(?,?,?)').run('session-1', now, now);
      db.prepare('INSERT INTO user_turns(session_id,turn_index,raw_excerpt,correction_detected,correction_cue,created_at) VALUES(?,?,?,?,?,?)')
        .run('session-1', 1, 'the wrong road is closed', 1, 'wrong road', now);
    } finally {
      db.close();
    }

    const learner = CorrectionCueLearner.get(stateDir);
    learner.add({ term: 'wrong road', weight: 0.4, source: 'llm', truePositiveCount: 1, falsePositiveCount: 1 });
    learner.add({ term: 'invented cue', weight: 0.5, source: 'llm' });
    learner.add({ term: 'owner term', weight: 0.9, source: 'user' });
    // Existing historical JSON counters and static weight are not new feedback.
    const tracked = ['wrong road', 'invented cue', 'owner term'];
    const before = tracked.map(term => structuredClone(learner.find(term)));
    expect(before[0]).toMatchObject({ weight: 0.4, truePositiveCount: 1, falsePositiveCount: 1 });

    const audit: string[] = [];
    const service = new KeywordOptimizationService(stateDir, workspaceDir, { audit: detail => audit.push(detail) });
    const history = await service.buildTrajectoryHistory(['session-1']);
    expect(history).toHaveLength(1);
    expect(history[0]?.term).toBe('wrong road');

    const result = { updated: false, fpTerms: tracked, fpAnalysisStatus: 'completed' as const, summary: 'aggregate review' };
    const filename = path.join(stateDir, 'correction_keywords.json');
    const durableBefore = fs.readFileSync(filename, 'utf8');
    service.applyResult(result);
    service.applyResult(result);
    expect(tracked.map(term => learner.find(term))).toEqual(before);
    expect(fs.readFileSync(filename, 'utf8')).toBe(durableBefore);
    expect(audit).not.toEqual(expect.arrayContaining([expect.stringContaining('FP_RECORDED')]));

    // Aggregate hints alone are not independent positive evidence. Even a
    // literal training excerpt cannot authorize a new term without holdout gain.
    const proposal = {
      ...result,
      updated: true,
      updates: { 'new correction': { action: 'add' as const, weight: 0.5, reasoning: 'new reusable fragment' } },
    };
    const sources = ['please address my new correction to the draft'];
    const heldout = [
      { excerpt: 'the new correction remains unaddressed', positive: true },
      { excerpt: 'consider the new correction concerning the answer', positive: true },
      { excerpt: 'weather is sunny today', positive: false },
      { excerpt: 'schedule the meeting tomorrow', positive: false },
    ];
    expect(service.applyResult(proposal)).toEqual({ applied: 0, rejected: 1, failed: 0 });
    expect(service.applyResult(proposal, sources)).toEqual({ applied: 0, rejected: 1, failed: 0 });
    expect(learner.find('new correction')).toBeUndefined();
    expect(fs.readFileSync(filename, 'utf8')).toBe(durableBefore);
    // Independently qualifying positive/neutral holdout permits the real ADD.
    expect(service.applyResult(proposal, sources, heldout)).toEqual({ applied: 1, rejected: 0, failed: 0 });
    expect(learner.find('new correction')).toMatchObject({ weight: 0.5, source: 'llm' });
    const afterAdd = fs.readFileSync(filename, 'utf8');
    expect(service.applyResult(proposal, sources, heldout)).toMatchObject({ applied: 0, failed: 0 });
    expect(fs.readFileSync(filename, 'utf8')).toBe(afterAdd);
    expect(audit.filter(entry => entry.startsWith('ADD applied'))).toHaveLength(1);
    expect(tracked.map(term => learner.find(term))).toEqual(before);

    // Restart cannot resurrect skipped aggregate evidence; a real subsequent
    // per-event feedback call remains independent of the observer hint.
    _resetCorrectionCueCache();
    _resetCorrectionCueLearnerInstance();
    const reopened = CorrectionCueLearner.get(stateDir);
    new KeywordOptimizationService(stateDir, workspaceDir).applyResult(result);
    expect(tracked.map(term => reopened.find(term))).toEqual(before);
    expect(reopened.find('new correction')).toMatchObject({weight:0.5,source:'llm'});
    const beforeEvent = fs.readFileSync(filename, 'utf8');
    const event = {
      workspaceDir,
      domain: 'owner_correction',
      target: { id: 'correction', active: true },
      source: { kind: 'classifier' as const, evidenceRef: 'marker:real-event-1' },
      verdict: 'negative' as const,
      detection: { detectionKey: 'real-event-1', hostKind: 'openclaw', recalled: true, storeRevision: 1, attribution: [{ cueId: 'wrong road', start: 4, end: 14 }] },
    };
    expect(recordCueFeedback(event)).toMatchObject({ ok: true, changed: true, outcome: 'fp' });
    expect(recordCueFeedback(event)).toMatchObject({ ok: true, changed: false });
    const stats = readCueFeedbackStats({ workspaceDir, domain: 'owner_correction', targetId: 'correction' });
    expect(stats.ok && stats.stats.counts).toMatchObject({ tp: 0, fp: 1 });
    expect(stats.ok && stats.stats.cues['wrong road']).toEqual({ tp: 0, fp: 1, exposure: 1 });
    expect(fs.readFileSync(filename, 'utf8')).toBe(beforeEvent);
    expect(reopened.find('wrong road')).toEqual(before[0]);
  });
});
