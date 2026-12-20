/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §5.2 (phase 2B) — rule version vs. snapshot revision.
 *
 * The admission rule version stays at its current value, so the STRONG rate-limit
 * bucket (root_session_id + rule_version) is never re-keyed. The lexicon snapshot
 * revision grows only when the EFFECTIVE term set changes and is trace-only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  applyTrajectorySchemaBase,
  getDefaultPdConfig,
  invalidatePainSignalBridge,
  SqliteConnection,
  type LlmClassificationResult,
} from '@principles/core/runtime';
import {
  GOVERNANCE_RATE_LIMIT_WINDOW_MS,
  GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  SHARED_CORRECTION_RULE_VERSION,
  admitGovernanceSignals,
  claimPendingCorrectionCandidates,
  createSharedCorrectionKeywordStore,
  evaluateCorrectionSignal,
  recordPendingCorrectionReview,
  settlePendingCorrection,
  type GovernanceCorrectionCandidate,
} from '../src/governance-signal-admission.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { CODEX_INGESTION_DISCLOSURE_VERSION } from '../src/codex-disclosure.js';

const OBSERVATIONS_DDL = `CREATE TABLE IF NOT EXISTS governance_observations (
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
)`;

const NOW = new Date('2026-12-19T02:00:00.000Z');
const STRONG_TEXT = '不要自作主张,这是错的';

let workspaceDir: string;
let keywordsFile: string;
let mtimeStep: number;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-revision-'));
  mtimeStep = 1;
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  keywordsFile = path.join(workspaceDir, '.state', 'correction_keywords.json');
  const consent = recordConversationIngestionConsent(workspaceDir, 'codex', {
    decision: 'granted',
    decidedVia: 'pd_codex_setup',
    decidedAt: NOW.toISOString(),
    disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
  });
  if (!consent.ok) throw new Error(`Codex test consent setup failed: ${consent.reason}`);
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  sqlite.exec(OBSERVATIONS_DDL);
  sqlite.close();
  const config = getDefaultPdConfig();
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'gov-prov', model: 'gov-model',
    apiKeyEnv: 'PENDING_REVIEW_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  config.features = { ...config.features, automatic_pain_submission: { category: 'quiet', enabled: true } };
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  const state = new SqliteConnection(workspaceDir);
  state.getDb();
  state.close();
  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
  process.env.PENDING_REVIEW_KEY = 'test-key';
});

afterEach(async () => {
  delete process.env.PENDING_REVIEW_KEY;
  invalidatePainSignalBridge(workspaceDir);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
});

/** Write the shared learner projection with a strictly increasing mtime. */
function writeLearnedStore(keywords: readonly Record<string, unknown>[]): void {
  const stamp = new Date(NOW.getTime() + mtimeStep * 1000);
  mtimeStep += 1;
  fs.writeFileSync(keywordsFile, JSON.stringify({ keywords }));
  fs.utimesSync(keywordsFile, stamp, stamp);
}

function correction(overrides: Partial<GovernanceCorrectionCandidate> = {}): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: 'codex|rollout-p1|turn-1|user',
    rolloutIdentity: 'rollout-p1',
    rootSessionId: 'session-p1',
    hostTurnId: 'turn-1',
    text: STRONG_TEXT,
    observedAt: NOW.toISOString(),
    ...overrides,
  };
}

function admit(candidate: GovernanceCorrectionCandidate, now: Date = NOW, store?: ReturnType<ReturnType<typeof createSharedCorrectionKeywordStore>['resolve']>) {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    sqlite.prepare(`INSERT OR IGNORE INTO governance_observations
      (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source, completeness, observed_at)
      VALUES (1, ?, ?, ?, ?, 'message', ?, 'transcript', 'bounded', ?)`)
      .run(candidate.hostKind, candidate.rolloutIdentity, candidate.rootSessionId, candidate.hostTurnId, candidate.logicalObservationKey, now.toISOString());
  } finally {
    sqlite.close();
  }
  return admitGovernanceSignals({ workspaceDir, candidates: [candidate], now, ...(store ? { keywordStore: store } : {}) });
}

function withTrajectory<T>(fn: (db: Database.Database) => T): T {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
  try {
    return fn(sqlite);
  } finally {
    sqlite.close();
  }
}

describe('§5.2 · the snapshot revision grows only when the effective term set changes', () => {
  it('add / retire / restore / precision change publish a new revision; metadata-only updates do not', () => {
    const live = createSharedCorrectionKeywordStore({ workspaceDir });
    const seed = live.resolve();

    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user' }]);
    const added = live.resolve();
    expect(added.terms['先调查再说']?.precision).toBe('high');
    expect(added.version).toBeGreaterThan(seed.version);

    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user', truePositiveCount: 4, falsePositiveCount: 1 }]);
    const metadataOnly = live.resolve();
    expect(metadataOnly.version).toBe(added.version);

    fs.rmSync(keywordsFile);
    const retired = live.resolve();
    expect(retired.terms['先调查再说']).toBeUndefined();
    expect(retired.version).toBeGreaterThan(metadataOnly.version);

    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user' }]);
    const restored = live.resolve();
    expect(restored.version).toBeGreaterThan(retired.version);

    writeLearnedStore([{ term: '先调查再说', weight: 0.5, source: 'user' }]);
    const precisionChanged = live.resolve();
    expect(precisionChanged.terms['先调查再说']?.precision).toBe('ambiguous');
    expect(precisionChanged.version).toBeGreaterThan(restored.version);

    // A refreshed store instance reads the same content with its own numbering.
    const refreshed = createSharedCorrectionKeywordStore({ workspaceDir }).resolve();
    expect(refreshed.terms).toEqual(precisionChanged.terms);
    expect(Number.isSafeInteger(refreshed.version) && refreshed.version >= 1).toBe(true);

    for (const snapshot of [seed, added, metadataOnly, retired, restored, precisionChanged, refreshed]) {
      const detection = evaluateCorrectionSignal({
        workspaceDir, text: STRONG_TEXT, sessionId: 'session-p1', detectedAt: NOW.toISOString(), store: snapshot,
      });
      expect(detection.storeRevision).toBe(snapshot.version);
      expect(detection.ruleVersion).toBe(SHARED_CORRECTION_RULE_VERSION);
      expect(detection.ruleVersion).toBe(2);
    }
  });
});

/** Settle one pending row through the production claim/record/settle path. */
async function settleOne(key: string, now: Date = NOW) {
  const claimed = claimPendingCorrectionCandidates({ workspaceDir, limit: 50, now });
  if (!claimed.ok) throw new Error(claimed.reason);
  const target = claimed.candidates.find((c) => c.logicalObservationKey === key);
  if (!target || target.claimToken === null) throw new Error('pending candidate not claimed: ' + key);
  const reviewed = recordPendingCorrectionReview({
    workspaceDir, logicalObservationKey: key, claimToken: target.claimToken,
    llmResult: { is_feedback: true, type: 'correction', confidence: 0.95, reason: 'stage2' } satisfies LlmClassificationResult,
    now,
  });
  if (!reviewed.ok) throw new Error(reviewed.reason);
  return settlePendingCorrection({ workspaceDir, logicalObservationKey: key, claimToken: target.claimToken, now });
}

describe('§5.2 · lexicon changes never re-key the STRONG rate limit', () => {
  it('after the window is exhausted, adding / retiring / updating / refreshing / restoring the snapshot grants no extra quota; the window recovers on expiry', async () => {
    const live = createSharedCorrectionKeywordStore({ workspaceDir });
    const seed = live.resolve();
    for (let i = 0; i < GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR; i += 1) {
      const result = admit(correction({
        logicalObservationKey: `codex|rollout-p1|turn-fill-${i}|user`,
        hostTurnId: `turn-fill-${i}`,
      }), NOW, seed);
      expect(result.ok && result.outcomes[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
      // §6.2.2: the Stage-2 settle consumes the rule-version bucket.
      const settled = await settleOne(`codex|rollout-p1|turn-fill-${i}|user`);
      expect(settled.ok && settled.disposition).toBe('admitted');
    }

    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user' }]);
    const added = live.resolve();
    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user', truePositiveCount: 4 }]);
    const metadataOnly = live.resolve();
    fs.rmSync(keywordsFile);
    const retired = live.resolve();
    writeLearnedStore([{ term: '先调查再说', weight: 0.9, source: 'user' }]);
    const restored = live.resolve();
    const refreshed = createSharedCorrectionKeywordStore({ workspaceDir }).resolve();
    const snapshots = { added, metadataOnly, retired, restored, refreshed, 'restored earlier snapshot': seed };

    let turn = 0;
    for (const [label, snapshot] of Object.entries(snapshots)) {
      turn += 1;
      const result = admit(correction({
        logicalObservationKey: `codex|rollout-p1|turn-late-${turn}|user`,
        hostTurnId: `turn-late-${turn}`,
      }), NOW, snapshot);
      // §6.2.2: the pending admission itself is never rate-limited; the settle is.
      expect(result.ok && result.outcomes[0], label).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
      const settled = await settleOne(`codex|rollout-p1|turn-late-${turn}|user`);
      expect(settled, label).toMatchObject({ ok: true, disposition: 'pending', reason: 'rate_limited' });
    }
    // One bucket, keyed by the constant rule version, still holding exactly the window's quota.
    expect(withTrajectory((db) => db.prepare('SELECT root_session_id, rule_version, count FROM governance_correction_rate_limits').all())).toEqual([
      { root_session_id: 'session-p1', rule_version: SHARED_CORRECTION_RULE_VERSION, count: GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR },
    ]);

    // Delayed confirmation on a later snapshot: no extra quota and no extra attempt.
    const key = 'codex|rollout-p1|turn-rl|user';
    expect(admit(correction({ text: '这个不对', logicalObservationKey: key, hostTurnId: 'turn-rl' }), NOW, restored).ok && true).toBe(true);
    const claimed = claimPendingCorrectionCandidates({ workspaceDir, limit: 50, now: NOW });
    if (!claimed.ok) throw new Error(claimed.reason);
    const target = claimed.candidates.find((c) => c.logicalObservationKey === key);
    if (!target || target.claimToken === null) throw new Error('pending candidate not claimed');
    const reviewed = recordPendingCorrectionReview({
      workspaceDir, logicalObservationKey: key, claimToken: target.claimToken,
      llmResult: { is_feedback: true, type: 'correction', confidence: 0.95, reason: 'stage2' } satisfies LlmClassificationResult,
      now: NOW,
    });
    if (!reviewed.ok) throw new Error(reviewed.reason);
    const settled = await settlePendingCorrection({ workspaceDir, logicalObservationKey: key, claimToken: target.claimToken, now: NOW });
    expect(settled).toMatchObject({ ok: true, disposition: 'pending', reason: 'rate_limited', attempts: 1 });

    // The window expires: quota recovers normally on the same rule version.
    const later = new Date(NOW.getTime() + GOVERNANCE_RATE_LIMIT_WINDOW_MS + 60_000);
    const afterWindowQueued = admit(correction({
      logicalObservationKey: 'codex|rollout-p1|turn-after-window|user',
      hostTurnId: 'turn-after-window',
    }), later, restored);
    expect(afterWindowQueued.ok && afterWindowQueued.outcomes[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
    const afterWindow = await settleOne('codex|rollout-p1|turn-after-window|user', later);
    expect(afterWindow).toMatchObject({ ok: true, disposition: 'admitted' });
  });
});
