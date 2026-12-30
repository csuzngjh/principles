/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 phase 2A — production-entry characterization,
 * updated for the §6.2.2 switch (2C).
 *
 * The shared admission (`evaluateCorrectionSignal`, the entry behind Codex and
 * WorkBuddy admission) and the WorkBuddy pre-check must recognize the SAME
 * candidates. 2A locked the matcher output; the 2C switch then moved the
 * ROUTING to candidate-only (no direct STRONG), which these tests now encode:
 * every hit routes 'ambiguous', attribution and cue identities are unchanged,
 * and the WorkBuddy gateway still ends at the evidence gate. The comparison
 * oracle (`collectSync` output) stays in the tests.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  applyTrajectorySchemaBase,
  collectSync,
  getDefaultPdConfig,
  type SignalCollectorConfig,
  type SignalCollectorOutput,
  type UnifiedKeywordStore,
} from '@principles/core/runtime';
import {
  SHARED_CORRECTION_RULE_VERSION,
  admitTrustedWorkbuddyLiveCorrection,
  assessWorkbuddyCorrectionCandidate,
  evaluateCorrectionSignal,
  resolveSharedCorrectionKeywordStoreForDetection,
} from '../src/governance-signal-admission.js';

/** Same shape as the admission module's sync-only config (not exported). */
const SYNC_CONFIG: SignalCollectorConfig = {
  enableLlmStage: false,
  llmTimeoutMs: 0,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: 5,
};
const DETECTED_AT = '2026-12-19T00:00:00.000Z';
const UNUSED_WORKSPACE = path.join(os.tmpdir(), 'pd-2a-no-io');

type Precision = 'high' | 'ambiguous';

function makeStore(version: number, entries: readonly (readonly [string, Precision])[]): UnifiedKeywordStore {
  const terms: UnifiedKeywordStore['terms'] = {};
  for (const [term, precision] of entries) {
    terms[term] = { term, weight: precision === 'high' ? 0.9 : 0.5, precision, source: 'seed' };
  }
  return { version, terms };
}

const sharedStore = makeStore(2, [
  ['again', 'ambiguous'],
  ['try again', 'ambiguous'],
  ['please try again', 'high'],
  ['wrong file', 'ambiguous'],
  ['这是错的', 'high'],
  ['我说的是', 'ambiguous'],
]);

// §6.2.2：'strong' 分流类已消失——每个命中都路由为 'ambiguous'。
const CASES: readonly { text: string; matches: unknown[]; routing: 'ambiguous' | 'none' }[] = [
  { text: 'Please try again', matches: [{ cueId: 'please try again', start: 0, end: 16 }], routing: 'ambiguous' },
  { text: 'please try again, wrong file', matches: [{ cueId: 'please try again', start: 0, end: 16 }, { cueId: 'wrong file', start: 18, end: 28 }], routing: 'ambiguous' },
  { text: 'try again. again', matches: [{ cueId: 'try again', start: 0, end: 9 }, { cueId: 'again', start: 11, end: 16 }], routing: 'ambiguous' },
  { text: '他说“这是错的”，我说的是另一个文件', matches: [{ cueId: '我说的是', start: 9, end: 13 }], routing: 'ambiguous' },
  { text: '请帮我修复 PR', matches: [], routing: 'none' },
  { text: '', matches: [], routing: 'none' },
];

function routingOf(output: SignalCollectorOutput): 'strong' | 'ambiguous' | 'none' {
  if (output.isSignal && output.strength === 'STRONG' && output.matchedPrecision === 'high') return 'strong';
  if (output.matchedPrecision === 'ambiguous' && output.matchedTerms.length > 0) return 'ambiguous';
  return 'none';
}

describe('2A · shared admission entry (evaluateCorrectionSignal) yields candidates beside the §6.2.2 candidate-only routing', () => {
  it.each([
    ['不要再只完成一部分就结束', 'ambiguous'],
    ['我要求的是实际验收，你只给了测试结果', 'ambiguous'],
    ['你漏掉了我要求的验证', 'ambiguous'],
    ['为什么我看不到原则？', 'none'],
    ['请帮我评审一下代码', 'none'],
  ])('screens corrective feedback without promoting it to Pain: %s', (text, expected) => {
    const result = evaluateCorrectionSignal({workspaceDir:UNUSED_WORKSPACE,text,sessionId:'s',detectedAt:DETECTED_AT,store:resolveSharedCorrectionKeywordStoreForDetection(UNUSED_WORKSPACE)});
    expect(routingOf(result.output)).toBe(expected);
  });

  it('the whole output equals the collectSync output plus the attribution; every hit routes ambiguous; ruleVersion is untouched', () => {
    for (const testCase of CASES) {
      const detection = evaluateCorrectionSignal({
        workspaceDir: UNUSED_WORKSPACE,
        text: testCase.text,
        sessionId: 'sess-2a',
        detectedAt: DETECTED_AT,
        store: sharedStore,
      });
      // The oracle is the production matcher itself: admission adds nothing and removes nothing.
      expect(detection.output, testCase.text).toEqual(collectSync(testCase.text, 'sess-2a', sharedStore, SYNC_CONFIG, DETECTED_AT));
      expect(routingOf(detection.output), testCase.text).toBe(testCase.routing);
      expect(detection.output.candidates, testCase.text).toEqual([{ targetId: 'correction', matches: testCase.matches }]);
      expect(detection.output.storeRevision, testCase.text).toBe(2);
      // §5.2 (2B): the rule version is the constant admission rule version; the
      // snapshot revision travels separately.
      expect(detection.ruleVersion, testCase.text).toBe(SHARED_CORRECTION_RULE_VERSION);
      expect(detection.storeRevision, testCase.text).toBe(sharedStore.version);
    }
  });

  it('a later snapshot revision never changes the rule version (§5.2)', () => {
    const later = makeStore(3, [['这是错的', 'high']]);
    const a = evaluateCorrectionSignal({ workspaceDir: UNUSED_WORKSPACE, text: '这是错的', sessionId: 's', detectedAt: DETECTED_AT, store: sharedStore });
    const b = evaluateCorrectionSignal({ workspaceDir: UNUSED_WORKSPACE, text: '这是错的', sessionId: 's', detectedAt: DETECTED_AT, store: later });
    expect(a.output.candidates).toEqual(b.output.candidates);
    expect(a.output.storeRevision).toBe(2);
    expect(b.output.storeRevision).toBe(3);
    expect(a.ruleVersion).toBe(2);
    expect(b.ruleVersion).toBe(SHARED_CORRECTION_RULE_VERSION);
    expect(a.storeRevision).toBe(2);
    expect(b.storeRevision).toBe(3);
  });
});

describe('2A · WorkBuddy pre-check and shared admission recognize the same candidates', () => {
  it('the pre-check reports a candidate exactly when the shared detection attributes one', () => {
    for (const testCase of CASES) {
      const detection = evaluateCorrectionSignal({
        workspaceDir: UNUSED_WORKSPACE,
        text: testCase.text,
        sessionId: 'sess-wb',
        detectedAt: DETECTED_AT,
        store: sharedStore,
      });
      const attributed = (detection.output.candidates?.[0]?.matches.length ?? 0) > 0;
      const assessment = assessWorkbuddyCorrectionCandidate(testCase.text, 'sess-wb', sharedStore);
      expect(assessment.reason, testCase.text).toBe(attributed ? 'matched' : 'not_a_signal');
      // §6.2.2：每个归因命中都是歧义候选——'strong' kind 已不存在。
      expect(assessment.kind, testCase.text).toBe(attributed ? 'ambiguous' : 'none');
    }
  });

  it('an oversized prompt is still refused before any detection', () => {
    expect(assessWorkbuddyCorrectionCandidate('这是错的' + 'x'.repeat(17 * 1024), 's', sharedStore)).toEqual({
      kind: 'none',
      reason: 'prompt_too_large',
    });
  });
});

describe('2A · native WorkBuddy gateway carries the candidate-bearing detection unchanged', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-wb-2a-cues-'));
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
    applyTrajectorySchemaBase(sqlite);
    sqlite.close();
    const config = getDefaultPdConfig();
    if (config.features['host.workbuddy']) config.features['host.workbuddy'].enabled = true;
    config.features['workbuddy_live_keyword_pain'] = { enabled: true, category: 'quiet' };
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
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

  it('the workspace store feeds both the pre-check and admission; outcome, Pain and marker are unchanged', () => {
    fs.writeFileSync(
      path.join(workspaceDir, '.state', 'correction_keywords.json'),
      JSON.stringify({ keywords: [{ term: 'wrong file', weight: 0.6, source: 'llm', truePositiveCount: 0, falsePositiveCount: 0 }] }),
    );
    const store = resolveSharedCorrectionKeywordStoreForDetection(workspaceDir);
    expect(store.terms['wrong file']?.precision).toBe('ambiguous');
    expect(store.terms['这是错的']?.precision).toBe('high');

    // Same store, same text: the pre-check and the shared entry attribute the same candidates.
    const text = '这是错的，wrong file';
    const detection = evaluateCorrectionSignal({ workspaceDir, text, sessionId: 'wb-2a', detectedAt: DETECTED_AT, store });
    // Matches carry the stable cue identities of the workspace snapshot (§5.2),
    // so they are read from the same store the detection used.
    const zhId = store.terms['这是错的']?.cueId;
    const enId = store.terms['wrong file']?.cueId;
    expect(zhId?.startsWith('cue_') && enId?.startsWith('cue_')).toBe(true);
    expect(detection.output.candidates?.[0]?.matches).toEqual([
      { cueId: zhId, start: 0, end: 4 },
      { cueId: enId, start: 5, end: 15 },
    ]);
    // §6.2.2：命中是歧义候选（直达 strong 标签已消失）。
    expect(assessWorkbuddyCorrectionCandidate(text, 'wb-2a', store)).toEqual({ kind: 'ambiguous', reason: 'matched' });

    // Production gateway: the candidate-bearing detection flows into admission; a WorkBuddy live
    // keyword hit still has no persisted behavior evidence, so nothing is admitted (unchanged).
    const result = admitTrustedWorkbuddyLiveCorrection({
      workspaceDir,
      rawEvent: {
        hook_event_name: 'UserPromptSubmit',
        is_internal_continuation: false,
        session_id: 'wb-2a',
        generation_id: 'wb-2a-gen-1',
        prompt: text,
      },
    });
    expect(result.ok).toBe(true);
    const outcomes = result.ok ? result.outcomes : [];
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ disposition: 'awaiting_evidence', kind: 'user_correction' });

    const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      expect((db.prepare('SELECT COUNT(*) AS n FROM pain_events').get() as { n: number }).n).toBe(0);
      expect((db.prepare('SELECT COUNT(*) AS n FROM governance_signal_admissions').get() as { n: number }).n).toBe(1);
      expect((db.prepare('SELECT COUNT(*) AS n FROM governance_correction_rate_limits').get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
  });
});
