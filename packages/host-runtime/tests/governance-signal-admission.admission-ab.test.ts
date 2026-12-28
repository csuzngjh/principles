/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 phase 2C — post-switch admission verification
 * on a frozen lexicon (§6.2.2, §9 phase 2C).
 *
 * Before the switch this suite compared the legacy admission (A) with the
 * candidate-only strategy (B) on two projections of ONE frozen term set. The
 * switch is now implemented (§6.2.2, Owner-approved 2026-12-19): every hit is
 * a candidate, Stage 2 / batch confirmation is the only verdict path, and the
 * store's precision no longer routes anything. The suite keeps the same two
 * projections and asserts the SWITCH contract:
 *
 *   A-store  = `buildSharedSeedKeywordStore()` — production's seed store
 *              (6 + 22 overlay terms + 16 base seeds; 10 legacy high-precision).
 *   B-store  = the same terms with every precision projected to `ambiguous`.
 *
 * Core assertions: the two projections produce IDENTICAL behaviour (precision
 * is metadata now — the switch's core equivalence), every legacy high-precision
 * word waits for Stage 2 instead of admitting offline, the §6.2.5 context
 * sentences end on the judge's verdict, quote protection survives, explicit
 * Owner entries stay independent, and the durable failure paths (no model,
 * queue full, timeout, TTL, rate limit, crash recovery) stay visible and never
 * count a negative sample. The pre-switch comparison history lives in PR #3158.
 *
 * What this file does NOT prove (must not be quoted as proof):
 *   - the verdict of a REAL model — the classifier here is a scripted stand-in;
 *     the §6.2.5 real-model evidence (local endpoint down on 2026-12-19) is a
 *     separate, BLOCKED item tracked in the PR and the checkpoint file;
 *   - real end-to-end latency and live abandonment rates;
 *   - WorkBuddy Stage-2 mechanics: no production entry can produce a WorkBuddy
 *     pending row (the live path terminates at the evidence gate), so the
 *     WorkBuddy coverage is the declared "verified safe skip" gap of §6.1.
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
  invalidatePainSignalBridge,
  SqliteConnection,
  PENDING_CANDIDATE_TTL_MS,
  STAGE2_MAX_ATTEMPTS,
  type LlmClassificationResult,
  type SignalCollectorConfig,
  type SignalCollectorOutput,
  type UnifiedKeywordStore,
} from '@principles/core/runtime';
import {
  CORRECTION_CUE_DOMAIN_ID,
  CORRECTION_CUE_TARGET_ID,
  GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  GOVERNANCE_RATE_LIMIT_WINDOW_MS,
  SHARED_CORRECTION_RULE_VERSION,
  admitGovernanceSignals,
  admitTrustedWorkbuddyLiveCorrection,
  assessWorkbuddyCorrectionCandidate,
  buildSharedSeedKeywordStore,
  claimPendingCorrectionCandidates,
  evaluateCorrectionSignal,
  recordPendingCorrectionReview,
  resolveSharedCorrectionKeywordStoreForDetection,
  type GovernanceCorrectionCandidate,
} from '../src/governance-signal-admission.js';
import { runStage2CorrectionCycle } from '../src/signal-stage2-cycle.js';
import { readCueFeedbackStats } from '../src/cue-feedback.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CODEX_INGESTION_DISCLOSURE_VERSION } from '../src/codex-disclosure.js';

const NOW = new Date('2026-12-19T00:00:00.000Z');

/** Same shape as the admission module's sync-only config (not exported). */
const SYNC_CONFIG: SignalCollectorConfig = {
  enableLlmStage: false,
  llmTimeoutMs: 0,
  promptTemplate: '',
  strongPainScore: 70,
  strongRateLimitPerHour: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
};

/** CR-07: explicit Owner statements carry their own rate-limit bucket. */
const EXPLICIT_OWNER_STATEMENT_RULE_VERSION = 9001;

const FROZEN_A: UnifiedKeywordStore = buildSharedSeedKeywordStore();

function projectAllAmbiguous(store: UnifiedKeywordStore): UnifiedKeywordStore {
  const terms: UnifiedKeywordStore['terms'] = {};
  for (const term of Object.keys(store.terms)) {
    if (!Object.hasOwn(store.terms, term)) continue;  // rc-5
    const keyword = store.terms[term];
    if (!keyword) continue;
    terms[term] = { ...keyword, precision: 'ambiguous' };
  }
  return { version: store.version, terms };
}

const FROZEN_B = projectAllAmbiguous(FROZEN_A);

function routingOf(output: SignalCollectorOutput): 'strong' | 'ambiguous' | 'none' {
  if (output.isSignal && output.strength === 'STRONG' && output.matchedPrecision === 'high') return 'strong';
  if (output.matchedPrecision === 'ambiguous' && output.matchedTerms.length > 0) return 'ambiguous';
  return 'none';
}

interface Scenario {
  readonly id: string;
  readonly text: string;
  /**
   * Post-switch Stage-1 routing — IDENTICAL under both projections (§6.2.2:
   * precision no longer routes; every hit is a candidate). The pre-switch
   * comparison history lives in PR #3158 and the checkpoint file.
   */
  readonly routing: 'ambiguous' | 'none';
  /** Scripted independent verdict (a stand-in, NOT real-model evidence). */
  readonly verdict: 'correction' | 'none';
}

const SCENARIOS: readonly Scenario[] = [
  // The legacy high-precision words: pre-switch they admitted offline; post-switch
  // they wait for Stage 2 like every other hit.
  { id: 'legacy-high-overlay-zh', text: '这是错的', routing: 'ambiguous', verdict: 'correction' },
  { id: 'legacy-high-overlay-zh-mid', text: '我早说了，这是错的', routing: 'ambiguous', verdict: 'correction' },
  { id: 'legacy-high-overlay-zh-who', text: '谁让你改的', routing: 'ambiguous', verdict: 'correction' },
  { id: 'legacy-high-seed-zh', text: '你理解错了', routing: 'ambiguous', verdict: 'correction' },
  { id: 'legacy-high-seed-en', text: 'you are wrong', routing: 'ambiguous', verdict: 'correction' },
  // The three context sentences §6.2.5 demands: the grammar guards are gone, so
  // the final verdict comes from the judge in every case.
  { id: 'hypothetical', text: '如果这是错的', routing: 'ambiguous', verdict: 'none' },
  { id: 'third-person', text: '客户说这是错的', routing: 'ambiguous', verdict: 'none' },
  { id: 'negation', text: '我不是让你直接提交的', routing: 'ambiguous', verdict: 'none' },
  // Quote protection is format protection: it survives the switch.
  { id: 'quoted', text: '文档里写着“这是错的”', routing: 'none', verdict: 'none' },
  { id: 'ambiguous-overlay', text: '我说的是另一个文件', routing: 'ambiguous', verdict: 'correction' },
  { id: 'ordinary', text: '请帮我修复 PR', routing: 'none', verdict: 'none' },
];

const BASELINE_DDL = [
  `CREATE TABLE IF NOT EXISTS governance_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rollout_row_id INTEGER NOT NULL,
    host_kind TEXT NOT NULL,
    rollout_identity TEXT NOT NULL,
    root_session_id TEXT NOT NULL,
    host_turn_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    logical_key TEXT NOT NULL,
    transcript_record_key TEXT,
    source_order INTEGER,
    source_ordinal INTEGER,
    assistant_item_id TEXT,
    phase TEXT,
    tool_use_id TEXT,
    transcript_tool_call_id TEXT,
    visible_text TEXT,
    sanitized_tool_facts_json TEXT,
    source TEXT NOT NULL,
    completeness TEXT NOT NULL,
    retention_class TEXT NOT NULL DEFAULT 'operational',
    observed_at TEXT NOT NULL,
    promoted_at TEXT,
    promotion_ref TEXT,
    expired_at TEXT,
    UNIQUE(logical_key)
  )`,
];

let workspaceDir: string;
const extraDirs: string[] = [];

function writeBFrozenStoreFile(dir: string): void {
  // The workspace vehicle of B: every frozen term, projected to ambiguous
  // through `source: 'llm'` (the production projection maps llm → ambiguous).
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const keywords = Object.entries(FROZEN_A.terms).map(([term, keyword]) => ({
    term,
    weight: keyword.weight,
    source: 'llm',
    truePositiveCount: 0,
    falsePositiveCount: 0,
  }));
  fs.writeFileSync(path.join(dir, '.state', 'correction_keywords.json'), JSON.stringify({ keywords }));
}

function makeCodexWorkspace(withBFrozenStore: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-2c-ab-codex-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const consent = recordConversationIngestionConsent(dir, 'codex', {
    decision: 'granted',
    decidedVia: 'pd_codex_setup',
    decidedAt: NOW.toISOString(),
    disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
  });
  if (!consent.ok) throw new Error(`codex consent setup failed: ${consent.reason}`);
  const sqlite = new Database(path.join(dir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  for (const statement of BASELINE_DDL) sqlite.prepare(statement).run();
  sqlite.close();
  const config = getDefaultPdConfig();
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'stage2-prov', model: 'stage2-model',
    apiKeyEnv: 'STAGE2_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  config.features = { ...config.features, automatic_pain_submission: { category: 'quiet', enabled: true } };
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  const state = new SqliteConnection(dir);
  state.getDb();
  state.close();
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), JSON.stringify(config));
  if (withBFrozenStore) writeBFrozenStoreFile(dir);
  process.env.STAGE2_KEY = 'test-key';
  return dir;
}

function makeWorkbuddyWorkspace(withBFrozenStore: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-2c-ab-workbuddy-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const sqlite = new Database(path.join(dir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  sqlite.close();
  // 双 flag 开启（quiet、生产默认 OFF——测试显式打开）。
  const config = getDefaultPdConfig();
  if (config.features['host.workbuddy']) config.features['host.workbuddy'].enabled = true;
  config.features['workbuddy_live_keyword_pain'] = { enabled: true, category: 'quiet' };
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), JSON.stringify(config));
  if (withBFrozenStore) writeBFrozenStoreFile(dir);
  return dir;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codexCandidate(text: string, index: number, rootSessionId = 'session-2c'): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: `codex|rollout-2c|turn-${index}|user`,
    rolloutIdentity: 'rollout-2c',
    rootSessionId,
    hostTurnId: `turn-${index}`,
    text,
    observedAt: NOW.toISOString(),
  };
}

function explicitCandidate(text: string, suffix = 'ex'): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: `codex|rollout-2c-${suffix}|turn-${suffix}|user`,
    rolloutIdentity: `rollout-2c-${suffix}`,
    rootSessionId: `session-2c-${suffix}`,
    hostTurnId: `turn-${suffix}`,
    text,
    observedAt: NOW.toISOString(),
    explicitOwnerStatement: true,
    explicitChannel: 'codex_explicit_prefix',
  };
}

/** Production lineage: the observation exists before admission (ingress evidence). */
function persistObservation(candidate: GovernanceCorrectionCandidate, dir: string): void {
  const sqlite = new Database(path.join(dir, '.state', 'trajectory.db'));
  try {
    sqlite.prepare(`INSERT OR IGNORE INTO governance_observations
      (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source, completeness, observed_at)
      VALUES (1, ?, ?, ?, ?, 'message', ?, 'transcript', 'bounded', ?)`)
      .run(candidate.hostKind, candidate.rolloutIdentity, candidate.rootSessionId, candidate.hostTurnId, candidate.logicalObservationKey, NOW.toISOString());
  } finally {
    sqlite.close();
  }
}

function admitCodex(dir: string, text: string, index: number): string {
  const candidate = codexCandidate(text, index);
  persistObservation(candidate, dir);
  const result = admitGovernanceSignals({ workspaceDir: dir, candidates: [candidate], now: NOW });
  if (!result.ok) throw new Error(result.reason);
  const outcome = result.outcomes[0];
  if (!outcome || !('disposition' in outcome)) throw new Error('admission outcome missing');
  return outcome.disposition;
}

function count(dir: string, sql: string): number {
  const db = new Database(path.join(dir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const row: unknown = db.prepare(sql).get();
    if (!isRecord(row) || typeof row.n !== 'number') return -1;
    return row.n;
  } finally {
    db.close();
  }
}

function markerOf(dir: string, key: string): { decision: string | null; reason: string | null } {
  const db = new Database(path.join(dir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const row: unknown = db.prepare('SELECT decision, reason FROM governance_signal_admissions WHERE logical_observation_key = ?').get(key);
    if (!isRecord(row)) return { decision: null, reason: null };
    return {
      decision: typeof row.decision === 'string' ? row.decision : null,
      reason: typeof row.reason === 'string' ? row.reason : null,
    };
  } finally {
    db.close();
  }
}

/** The persisted attempt count of a pending row (review.attempts). */
function attemptsOf(dir: string, key: string): number {
  const db = new Database(path.join(dir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const row: unknown = db.prepare('SELECT task_payload_json FROM governance_signal_admissions WHERE logical_observation_key = ?').get(key);
    if (!isRecord(row) || typeof row.task_payload_json !== 'string') return -1;
    const parsed: unknown = JSON.parse(row.task_payload_json);
    if (!isRecord(parsed)) return -1;
    const review: unknown = parsed.review;
    if (!isRecord(review) || typeof review.attempts !== 'number') return -1;
    return review.attempts;
  } finally {
    db.close();
  }
}

function rateLimitRows(dir: string): Array<{ ruleVersion: number; count: number }> {
  const db = new Database(path.join(dir, '.state', 'trajectory.db'), { readonly: true });
  try {
    const rows = db.prepare('SELECT rule_version, count FROM governance_correction_rate_limits ORDER BY rule_version').all();
    const out: Array<{ ruleVersion: number; count: number }> = [];
    for (const raw of rows) {
      if (!isRecord(raw) || typeof raw.rule_version !== 'number' || typeof raw.count !== 'number') continue;
      out.push({ ruleVersion: raw.rule_version, count: raw.count });
    }
    return out;
  } finally {
    db.close();
  }
}

const EMPTY_COUNTS = { tp: 0, fp: 0, miss: 0, tn: 0, unknown: 0, excluded: 0 };

function cueCounts(dir: string): { tp: number; fp: number; miss: number; tn: number; unknown: number; excluded: number } {
  const read = readCueFeedbackStats({ workspaceDir: dir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID });
  if (!read.ok) throw new Error(read.reason);
  return read.stats.counts;
}

function correctionResult(): LlmClassificationResult {
  return { is_feedback: true, type: 'correction', confidence: 0.95, reason: 'scripted: real correction' };
}

function noneResult(): LlmClassificationResult {
  return { is_feedback: false, type: 'none', confidence: 0.95, reason: 'scripted: not a correction' };
}

/**
 * The scripted independent judge. It encodes the EXPECTED answer per scenario —
 * a stand-in for the Stage-2 classifier's mechanics only. Real-model verdicts
 * are a separate evidence item (§6.2.5 / §9.1), never proven by this file.
 */
function scriptedClassifier(verdictOf: (text: string) => 'correction' | 'none'): {
  classifier: (text: string) => Promise<LlmClassificationResult | null>;
  calls: string[];
} {
  const calls: string[] = [];
  const classifier = async (text: string): Promise<LlmClassificationResult | null> => {
    calls.push(text);
    return verdictOf(text) === 'correction' ? correctionResult() : noneResult();
  };
  return { classifier, calls };
}

function removeWorkspace(dir: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Windows handle release can lag briefly.
    }
  }
}

beforeEach(() => {
  workspaceDir = makeCodexWorkspace(false);
});

afterEach(async () => {
  delete process.env.STAGE2_KEY;
  invalidatePainSignalBridge(workspaceDir);
  removeWorkspace(workspaceDir);
  for (const dir of extraDirs.splice(0)) removeWorkspace(dir);
});

describe('2C · frozen lexicon and the two projections', () => {
  it('A and B hold the SAME effective term set; only precision differs', () => {
    const aTerms = Object.keys(FROZEN_A.terms).sort();
    const bTerms = Object.keys(FROZEN_B.terms).sort();
    expect(bTerms).toEqual(aTerms);
    const high = aTerms.filter((term) => FROZEN_A.terms[term]?.precision === 'high');
    // The legacy high-precision set: 6 overlay + 4 base seeds (weight >= 0.7).
    expect(high).toEqual(['you are wrong', '不是让你', '谁让你', '又搞错', '你理解错了', '这是错的', '搞错了', '理解错了', '不应该这么做', '不要自作主张'].sort());
    for (const term of high) expect(FROZEN_B.terms[term]?.precision).toBe('ambiguous');
    for (const term of aTerms.filter((t) => !high.includes(t))) {
      expect(FROZEN_B.terms[term]?.precision).toBe(FROZEN_A.terms[term]?.precision);
    }
  });

  it('§6.2.2 switch: every legacy high-precision term is a plain candidate under BOTH projections — precision no longer routes', () => {
    for (const term of Object.keys(FROZEN_A.terms).filter((t) => FROZEN_A.terms[t]?.precision === 'high')) {
      const a = collectSync(term, 's-ab', FROZEN_A, SYNC_CONFIG, NOW.toISOString());
      const b = collectSync(term, 's-ab', FROZEN_B, SYNC_CONFIG, NOW.toISOString());
      // The switch's core equivalence: the two projections of the frozen lexicon
      // produce byte-identical scan output — precision is metadata now.
      expect(b, term).toEqual(a);
      expect(routingOf(a), term).toBe('ambiguous');
      expect(a.isSignal, term).toBe(false);
      expect(a.matchedPrecision, term).toBe('ambiguous');
      expect(a.matchedTerms.length, term).toBeGreaterThanOrEqual(1);
      // The attributed candidate set is unchanged (non-overlap, longest-first).
      expect(a.candidates?.[0]?.matches.length, term).toBe(1);
      expect(a.candidates?.[0]?.matches[0]?.start, term).toBe(0);
    }
  });

  it('§6.2.2 switch observation: the judge now sees EVERY hit under both projections — a bare legacy-high term that contains another frozen term reports them all (pre-switch, A reported only the high term)', () => {
    // '搞错了' contains the frozen seed '错了'. Post-switch both projections
    // report both hits to the judge; the attributed candidate set is unchanged
    // (one non-overlapping hit — the longest term wins the range).
    const a = collectSync('搞错了', 's-ab', FROZEN_A, SYNC_CONFIG, NOW.toISOString());
    const b = collectSync('搞错了', 's-ab', FROZEN_B, SYNC_CONFIG, NOW.toISOString());
    expect(b).toEqual(a); // precision-invariance
    // Insertion order of the frozen lexicon: 错了 (seed) precedes 搞错了 (seed).
    expect(a.matchedTerms).toEqual(['错了', '搞错了']);
    expect(a.candidates?.[0]?.matches.length).toBe(1);
    expect(a.candidates?.[0]?.matches[0]?.cueId).toBe('搞错了');
  });

  it('the workspace-file vehicle of B resolves to the same projection as the in-memory B-store', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-2c-file-vehicle-'));
    try {
      // No learned file: the production store IS the frozen A projection.
      const aResolved = resolveSharedCorrectionKeywordStoreForDetection(dir);
      expect(Object.keys(aResolved.terms).sort()).toEqual(Object.keys(FROZEN_A.terms).sort());
      // B file: every frozen term, projected to ambiguous through `source: 'llm'`.
      writeBFrozenStoreFile(dir);
      const bResolved = resolveSharedCorrectionKeywordStoreForDetection(dir);
      expect(Object.keys(bResolved.terms).sort()).toEqual(Object.keys(FROZEN_A.terms).sort());
      for (const term of Object.keys(bResolved.terms)) expect(bResolved.terms[term]?.precision).toBe('ambiguous');
      // The in-memory projection and the file vehicle agree term by term.
      for (const term of Object.keys(bResolved.terms)) {
        expect(bResolved.terms[term]?.weight).toBe(FROZEN_B.terms[term]?.weight);
      }
    } finally {
      removeWorkspace(dir);
    }
  });

  it('the scenario table: the same frozen lexicon routes each input IDENTICALLY under both projections (§6.2.2)', () => {
    const UNUSED_WORKSPACE = path.join(os.tmpdir(), 'pd-2c-no-io');
    for (const scenario of SCENARIOS) {
      const base = {
        workspaceDir: UNUSED_WORKSPACE, text: scenario.text, sessionId: 's-ab',
        detectedAt: NOW.toISOString(),
      };
      const aOut = evaluateCorrectionSignal({ ...base, store: FROZEN_A }).output;
      const bOut = evaluateCorrectionSignal({ ...base, store: FROZEN_B }).output;
      expect(routingOf(aOut), scenario.id).toBe(scenario.routing);
      expect(routingOf(bOut), scenario.id).toBe(scenario.routing);
      // Precision-invariance: byte-identical scan output under both projections.
      expect(bOut, scenario.id).toEqual(aOut);
      // Candidate attribution is projection-independent: same hits, same ranges.
      const rangesOf = (output: SignalCollectorOutput): string[] =>
        (output.candidates?.[0]?.matches ?? []).map((match) => `${match.start}-${match.end}`);
      expect(rangesOf(bOut), scenario.id).toEqual(rangesOf(aOut));
      // Nothing can be a direct signal post-switch: every candidate demands
      // confirmation, and the pending decision rides on matchedPrecision /
      // matchedTerms — exactly what the shared admission reads.
      if (scenario.routing !== 'none') {
        expect(aOut.isSignal, scenario.id).toBe(false);
        expect(aOut.matchedPrecision, scenario.id).toBe('ambiguous');
        expect(aOut.matchedTerms.length, scenario.id).toBeGreaterThan(0);
      }
    }
  });
});

describe('2C · Codex/shared admission on the frozen lexicon', () => {
  it('§6.2.2 switch: a legacy high-precision hit waits for Stage 2 under BOTH projections — admitted only after the judge confirms (the offline immediacy §6.2.5 flagged is gone)', async () => {
    for (const scenario of SCENARIOS.filter((s) => s.id.startsWith('legacy-high'))) {
      // A fresh workspace per projection: each run is its own controlled test.
      const aDir = makeCodexWorkspace(false);
      const bDir = makeCodexWorkspace(true);
      extraDirs.push(aDir, bDir);
      expect(admitCodex(aDir, scenario.text, 1), scenario.id).toBe('pending_llm_review');
      expect(admitCodex(bDir, scenario.text, 1), scenario.id).toBe('pending_llm_review');
      expect(count(aDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
      expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
      expect(rateLimitRows(aDir)).toEqual([]);
      expect(rateLimitRows(bDir)).toEqual([]);
      expect(cueCounts(aDir), scenario.id).toEqual({ ...EMPTY_COUNTS, unknown: 1 });
      expect(cueCounts(bDir), scenario.id).toEqual({ ...EMPTY_COUNTS, unknown: 1 });

      const judgeA = scriptedClassifier(() => scenario.verdict);
      const judgeB = scriptedClassifier(() => scenario.verdict);
      const reportA = await runStage2CorrectionCycle({ workspaceDir: aDir, classifier: judgeA.classifier, now: NOW });
      const reportB = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: judgeB.classifier, now: NOW });
      expect(reportA.admitted, scenario.id).toBe(scenario.verdict === 'correction' ? 1 : 0);
      expect(reportB.admitted, scenario.id).toBe(reportA.admitted);
      // Exactly one model call per projection, on the ORIGINAL text.
      expect(judgeA.calls, scenario.id).toEqual([scenario.text]);
      expect(judgeB.calls, scenario.id).toEqual(judgeA.calls);
      expect(count(aDir, 'SELECT COUNT(*) AS n FROM pain_events'), scenario.id).toBe(scenario.verdict === 'correction' ? 1 : 0);
      expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events'), scenario.id).toBe(count(aDir, 'SELECT COUNT(*) AS n FROM pain_events'));
      expect(markerOf(aDir, 'codex|rollout-2c|turn-1|user').decision, scenario.id).toBe(scenario.verdict === 'correction' ? 'admitted' : 'resolved_none');
      expect(markerOf(bDir, 'codex|rollout-2c|turn-1|user').decision, scenario.id).toBe(markerOf(aDir, 'codex|rollout-2c|turn-1|user').decision);
      if (scenario.verdict === 'correction') {
        // One single attributed hit → the cue earns exactly one TP, in both.
        expect(rateLimitRows(aDir)).toEqual([{ ruleVersion: SHARED_CORRECTION_RULE_VERSION, count: 1 }]);
        expect(rateLimitRows(bDir)).toEqual([{ ruleVersion: SHARED_CORRECTION_RULE_VERSION, count: 1 }]);
        expect(cueCounts(aDir), scenario.id).toEqual({ ...EMPTY_COUNTS, tp: 1 });
        expect(cueCounts(bDir), scenario.id).toEqual({ ...EMPTY_COUNTS, tp: 1 });
      } else {
        expect(cueCounts(aDir), scenario.id).toEqual({ ...EMPTY_COUNTS, tn: 1 });
        expect(cueCounts(bDir), scenario.id).toEqual({ ...EMPTY_COUNTS, tn: 1 });
      }
    }
  }, 30_000);

  it('the three context sentences reach Stage 2 in BOTH columns and end as resolved_none, never as a direct admission', async () => {
    for (const scenario of SCENARIOS.filter((s) => ['hypothetical', 'third-person', 'negation'].includes(s.id))) {
      // §6.2.2: the grammar guards are gone — every hit is a candidate under
      // both projections. A fresh workspace per scenario: each run is isolated.
      const aDir = makeCodexWorkspace(false);
      extraDirs.push(aDir);
      const aDisposition = admitCodex(aDir, scenario.text, 1);
      expect(aDisposition, scenario.id).toBe('pending_llm_review');
      // B column: no guard is needed — every hit is a candidate.
      const bDir = makeCodexWorkspace(true);
      extraDirs.push(bDir);
      const bDisposition = admitCodex(bDir, scenario.text, 1);
      expect(bDisposition, scenario.id).toBe('pending_llm_review');

      const aJudge = scriptedClassifier(() => scenario.verdict);
      const bJudge = scriptedClassifier(() => scenario.verdict);
      const aReport = await runStage2CorrectionCycle({ workspaceDir: aDir, classifier: aJudge.classifier, now: NOW });
      const bReport = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: bJudge.classifier, now: NOW });
      expect(aReport.resolvedNone, scenario.id).toBe(1);
      expect(bReport.resolvedNone, scenario.id).toBe(1);
      expect(markerOf(aDir, 'codex|rollout-2c|turn-1|user').decision, scenario.id).toBe('resolved_none');
      expect(markerOf(bDir, 'codex|rollout-2c|turn-1|user').decision, scenario.id).toBe('resolved_none');
      expect(count(aDir, 'SELECT COUNT(*) AS n FROM pain_events'), scenario.id).toBe(0);
      expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events'), scenario.id).toBe(0);
      // In production the REAL model must return `none` for these sentences;
      // here the scripted stand-in only proves the pipeline mechanics.
      expect(aJudge.calls, scenario.id).toEqual([scenario.text]);
      expect(bJudge.calls, scenario.id).toEqual([scenario.text]);
    }
  }, 20_000);

  it('quote-only and ordinary inputs produce no candidate and no marker in either column', () => {
    for (const scenario of SCENARIOS.filter((s) => s.routing === 'none')) {
      const aDisposition = admitCodex(workspaceDir, scenario.text, 1);
      expect(aDisposition, scenario.id).toBe('not_a_signal');
      const bDir = makeCodexWorkspace(true);
      extraDirs.push(bDir);
      const bDisposition = admitCodex(bDir, scenario.text, 1);
      expect(bDisposition, scenario.id).toBe('not_a_signal');
      expect(count(workspaceDir, 'SELECT COUNT(*) AS n FROM governance_signal_admissions'), scenario.id).toBe(0);
      expect(count(bDir, 'SELECT COUNT(*) AS n FROM governance_signal_admissions'), scenario.id).toBe(0);
      expect(cueCounts(workspaceDir), scenario.id).toEqual(EMPTY_COUNTS);
      expect(cueCounts(bDir), scenario.id).toEqual(EMPTY_COUNTS);
    }
  });

  it('§6.2.2 switch: without a model, candidates wait durably under BOTH projections (no verdict, no attempt, no Pain, no negative sample); recovery settles exactly once', async () => {
    const scenario = SCENARIOS.find((s) => s.id === 'legacy-high-overlay-zh');
    if (!scenario) throw new Error('scenario missing');
    const bDir = makeCodexWorkspace(true);
    extraDirs.push(bDir);
    const dirs = [workspaceDir, bDir];
    for (const dir of dirs) {
      expect(admitCodex(dir, scenario.text, 1)).toBe('pending_llm_review');
      expect(count(dir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
      expect(count(dir, 'SELECT COUNT(*) AS n FROM governance_correction_rate_limits')).toBe(0);
    }
    // A cycle without a classifier consumes nothing — the rows stay durable.
    for (const dir of dirs) {
      const offline = await runStage2CorrectionCycle({ workspaceDir: dir, classifier: null, now: NOW });
      expect(offline.classifier).toBe('unavailable');
      expect(offline.claimed).toBe(1);
      expect(offline.skipped).toBe(1);
      expect(offline.admitted).toBe(0);
      expect(markerOf(dir, 'codex|rollout-2c|turn-1|user').decision).toBe('pending_llm_review');
      expect(attemptsOf(dir, 'codex|rollout-2c|turn-1|user')).toBe(0);
      expect(cueCounts(dir)).toEqual({ ...EMPTY_COUNTS, unknown: 1 });
    }
    // Recovery: the model comes back → the SAME row settles, exactly once per projection.
    for (const dir of dirs) {
      const judge = scriptedClassifier(() => 'correction');
      const online = await runStage2CorrectionCycle({ workspaceDir: dir, classifier: judge.classifier, now: NOW });
      expect(online.admitted).toBe(1);
      expect(judge.calls).toEqual([scenario.text]);
      expect(count(dir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(1);
    }
  }, 20_000);

  it('queue full: candidates beyond the per-cycle bound stay pending and visible — never dropped, never negative', async () => {
    const bDir = makeCodexWorkspace(true);
    extraDirs.push(bDir);
    for (let index = 1; index <= 3; index += 1) admitCodex(bDir, '这是错的，重做', index);
    const judge = scriptedClassifier(() => 'correction');
    const first = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: judge.classifier, now: NOW });
    expect(first.claimed).toBe(2); // DEFAULT_MAX_CANDIDATES
    expect(first.admitted).toBe(2);
    expect(markerOf(bDir, 'codex|rollout-2c|turn-3|user').decision).toBe('pending_llm_review');
    expect(attemptsOf(bDir, 'codex|rollout-2c|turn-3|user')).toBe(0); // untouched, not dropped
    const second = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: judge.classifier, now: NOW });
    expect(second.claimed).toBe(1);
    expect(second.admitted).toBe(1);
    expect(markerOf(bDir, 'codex|rollout-2c|turn-3|user').decision).toBe('admitted');
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(3);
    expect(judge.calls).toHaveLength(3);
  });

  it('timeout: a candidate is pending WITH an attempt, never NONE; at the attempt bound it is abandoned visibly and leaves no negative sample', async () => {
    const bDir = makeCodexWorkspace(true);
    extraDirs.push(bDir);
    admitCodex(bDir, '这是错的', 1);
    const broken = async (): Promise<LlmClassificationResult | null> => null; // timeout / unusable verdict
    const first = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: broken, now: NOW });
    expect(first.stillPending).toBe(1);
    expect(markerOf(bDir, 'codex|rollout-2c|turn-1|user').decision).toBe('pending_llm_review');
    expect(attemptsOf(bDir, 'codex|rollout-2c|turn-1|user')).toBe(1);
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
    let last: Awaited<ReturnType<typeof runStage2CorrectionCycle>> | null = null;
    for (let i = 1; i < STAGE2_MAX_ATTEMPTS; i += 1) {
      last = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: broken, now: NOW });
    }
    expect(last?.abandoned).toBe(1);
    const marker = markerOf(bDir, 'codex|rollout-2c|turn-1|user');
    expect(marker.decision).toBe('abandoned');
    expect(marker.reason).toBe('llm_error'); // visible final abandonment — never a negative sample
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
    expect(cueCounts(bDir)).toEqual({ ...EMPTY_COUNTS, unknown: 1 }); // stays unknown, never fp
  });

  it('recovery: a durable verdict settles without a second model call and admits exactly once', async () => {
    const bDir = makeCodexWorkspace(true);
    extraDirs.push(bDir);
    admitCodex(bDir, '这是错的', 1);
    const claimed = claimPendingCorrectionCandidates({ workspaceDir: bDir, limit: 1, now: NOW });
    if (!claimed.ok) throw new Error(claimed.reason);
    const claimToken = claimed.candidates[0]?.claimToken;
    if (claimToken === null || claimToken === undefined) throw new Error('claim token missing');
    recordPendingCorrectionReview({
      workspaceDir: bDir,
      logicalObservationKey: 'codex|rollout-2c|turn-1|user',
      claimToken,
      llmResult: correctionResult(),
      now: NOW,
    });
    // "Crash": the verdict is durable, the settle never happened, the model is gone.
    const judge = scriptedClassifier(() => 'correction');
    const recovered = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: judge.classifier, now: NOW });
    expect(recovered.admitted).toBe(1);
    expect(judge.calls).toEqual([]); // the durable verdict settles WITHOUT a model call
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(1);
    const again = await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: judge.classifier, now: NOW });
    expect(again.claimed).toBe(0);
    expect(again.admitted).toBe(0);
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(1);
    expect(judge.calls).toEqual([]);
  });

  it('past TTL the pending row is abandoned visibly and leaves no negative sample', () => {
    const bDir = makeCodexWorkspace(true);
    extraDirs.push(bDir);
    admitCodex(bDir, '这是错的', 1);
    const expired = claimPendingCorrectionCandidates({
      workspaceDir: bDir,
      limit: 1,
      now: new Date(NOW.getTime() + PENDING_CANDIDATE_TTL_MS + 1),
    });
    if (!expired.ok) throw new Error(expired.reason);
    expect(expired.expired).toBe(1);
    expect(expired.candidates).toHaveLength(0);
    const marker = markerOf(bDir, 'codex|rollout-2c|turn-1|user');
    expect(marker.decision).toBe('abandoned');
    expect(marker.reason).toBe('ttl_expired');
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
    expect(cueCounts(bDir)).toEqual({ ...EMPTY_COUNTS, unknown: 1 }); // never counted as negative
  });

  it('rate limit: B gets no extra quota — the sixth confirmed correction in one window stays pending, never negative, and recovers after the window', async () => {
    const bDir = makeCodexWorkspace(true);
    extraDirs.push(bDir);
    for (let index = 1; index <= GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR + 1; index += 1) {
      admitCodex(bDir, '这是错的', index);
    }
    const judge = scriptedClassifier(() => 'correction');
    for (let i = 0; i < 3; i += 1) {
      await runStage2CorrectionCycle({ workspaceDir: bDir, classifier: judge.classifier, now: NOW });
    }
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR);
    expect(rateLimitRows(bDir)).toEqual([{ ruleVersion: SHARED_CORRECTION_RULE_VERSION, count: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR }]);
    const sixth = markerOf(bDir, 'codex|rollout-2c|turn-6|user');
    expect(sixth.decision).toBe('pending_llm_review'); // refused quota leaves the row pending
    expect(attemptsOf(bDir, 'codex|rollout-2c|turn-6|user')).toBe(1); // the verdict was recorded
    expect(cueCounts(bDir).fp).toBe(0); // a rate-limit refusal is never a negative sample
    // The same record still recovers once the window resets.
    const later = await runStage2CorrectionCycle({
      workspaceDir: bDir,
      classifier: judge.classifier,
      now: new Date(NOW.getTime() + GOVERNANCE_RATE_LIMIT_WINDOW_MS),
    });
    expect(later.admitted).toBe(1);
    expect(judge.calls).toHaveLength(GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR + 1); // no new model call for the durable verdict
    expect(count(bDir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR + 1);
  });

  it('the explicit Owner entry stays independent in both columns: admitted without keyword detection, own rule-version bucket, and no keyword proof', () => {
    const bDir = makeCodexWorkspace(true);
    extraDirs.push(bDir);
    for (const dir of [workspaceDir, bDir]) {
      const candidate = explicitCandidate('PD记录痛苦：这是错的');
      persistObservation(candidate, dir);
      const result = admitGovernanceSignals({ workspaceDir: dir, candidates: [candidate], now: NOW });
      if (!result.ok) throw new Error(result.reason);
      const outcome = result.outcomes[0];
      if (!outcome || !('disposition' in outcome) || outcome.disposition !== 'admitted') throw new Error('explicit admission failed');
      expect(count(dir, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(1);
      // CR-07: the explicit bucket is its own; no keyword rule version is involved.
      expect(rateLimitRows(dir)).toEqual([{ ruleVersion: EXPLICIT_OWNER_STATEMENT_RULE_VERSION, count: 1 }]);
      // An explicit submission is NOT a proof that any keyword is correct.
      expect(cueCounts(dir)).toEqual(EMPTY_COUNTS);
    }
    // Without a correction word the explicit request is still the signal.
    const noKeyword = explicitCandidate('PD记录痛苦：请帮我修复 PR', 'ex2');
    persistObservation(noKeyword, workspaceDir);
    const result = admitGovernanceSignals({ workspaceDir, candidates: [noKeyword], now: NOW });
    if (!result.ok) throw new Error(result.reason);
    const outcome = result.outcomes[0];
    if (!outcome || !('disposition' in outcome) || outcome.disposition !== 'admitted') throw new Error('explicit admission without keyword failed');
  });
});

describe('2C · WorkBuddy live path: A and B terminate identically at the evidence gate', () => {
  let wbDirA: string;
  let wbDirB: string;

  beforeEach(() => {
    wbDirA = makeWorkbuddyWorkspace(false);
    wbDirB = makeWorkbuddyWorkspace(true);
  });

  afterEach(() => {
    removeWorkspace(wbDirA);
    removeWorkspace(wbDirB);
  });

  function nativeEvent(prompt: string, generation: string): Record<string, unknown> {
    return {
      hook_event_name: 'UserPromptSubmit',
      is_internal_continuation: false,
      session_id: 'wb-2c-session',
      generation_id: generation,
      prompt,
    };
  }

  it('every frozen term — legacy high or not — WAITS for evidence: zero Pain, zero model call, zero pending row, in BOTH columns', () => {
    let index = 0;
    for (const term of Object.keys(FROZEN_A.terms)) {
      index += 1;
      const generation = `wb-2c-gen-${index}`;
      const aResult = admitTrustedWorkbuddyLiveCorrection({ workspaceDir: wbDirA, rawEvent: nativeEvent(term, generation) });
      const bResult = admitTrustedWorkbuddyLiveCorrection({ workspaceDir: wbDirB, rawEvent: nativeEvent(term, generation) });
      expect(aResult.ok).toBe(true);
      expect(bResult.ok).toBe(true);
      const aOutcome = aResult.ok ? aResult.outcomes[0] : undefined;
      const bOutcome = bResult.ok ? bResult.outcomes[0] : undefined;
      // The two columns are IDENTICAL on this host today: the evidence gate
      // holds every candidate before any precision distinction matters.
      expect(bOutcome).toEqual(aOutcome);
      if (aOutcome !== undefined) {
        if (!('disposition' in aOutcome)) throw new Error('unexpected degraded outcome');
        // SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1 / WB-1: without a
        // committed observation the candidate enters the RECOVERABLE wait.
        expect(aOutcome.disposition).toBe('awaiting_evidence');
        if (aOutcome.disposition === 'awaiting_evidence') {
          expect(aOutcome.reason).toBe('evidence_not_persisted');
        }
      }
    }
    // The sweep invariant: no Pain, no pending row, no cue contribution, in either column.
    expect(count(wbDirA, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
    expect(count(wbDirB, 'SELECT COUNT(*) AS n FROM pain_events')).toBe(0);
    expect(count(wbDirA, "SELECT COUNT(*) AS n FROM governance_signal_admissions WHERE decision = 'pending_llm_review'")).toBe(0);
    expect(count(wbDirB, "SELECT COUNT(*) AS n FROM governance_signal_admissions WHERE decision = 'pending_llm_review'")).toBe(0);
    // The positive continuation (wait → Stop proof → pending → Stage-2 → one
    // Pain, one task) is covered through the REAL hook entry in
    // workbuddy-adapter/tests/live-keyword-evidence-wait.test.ts.
  }, 30_000);

  it('§6.2.2 switch: the pre-check label is IDENTICAL under both projections — every hit is an ambiguous candidate, none is a direct signal', () => {
    for (const scenario of SCENARIOS) {
      const aKind = assessWorkbuddyCorrectionCandidate(scenario.text, 's-wb', FROZEN_A);
      const bKind = assessWorkbuddyCorrectionCandidate(scenario.text, 's-wb', FROZEN_B);
      expect(aKind, scenario.id).toEqual(bKind);
      expect(aKind.kind, scenario.id).toBe(scenario.routing === 'none' ? 'none' : 'ambiguous');
      expect(aKind.reason, scenario.id).toBe(scenario.routing === 'none' ? 'not_a_signal' : 'matched');
    }
  });

  it('the explicit prefix stays reserved for the Owner intake in both columns', () => {
    // Both workspaces: wbDirB carries the frozen lexicon file, so this also
    // proves the prefix check runs BEFORE any lexicon load (the production
    // order) and is column-independent.
    for (const dir of [wbDirA, wbDirB]) {
      const result = admitTrustedWorkbuddyLiveCorrection({
        workspaceDir: dir,
        rawEvent: nativeEvent('PD记录痛苦：这是错的', 'wb-2c-gen-explicit'),
      });
      if (result.ok) throw new Error('expected the explicit prefix to be refused');
      expect(result.reason).toBe('explicit_owner_statement_reserved');
    }
  });
});
