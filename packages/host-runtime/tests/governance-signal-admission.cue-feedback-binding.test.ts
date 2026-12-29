/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 phase 2B — wiring the shared Stage-2 path
 * (Codex / WorkBuddy) to the cue-feedback write path (§4.1, §6.1).
 *
 * Detection facts are recorded when a candidate becomes pending; a durable
 * Stage-2 verdict is then applied to exactly that record. A verdict without a
 * record is skipped as source_unlinked, and a bounded projection completes
 * whatever a crash left behind.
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
  CORRECTION_CUE_DOMAIN_ID,
  CORRECTION_CUE_TARGET_ID,
  GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR,
  admitGovernanceSignals,
  admitTrustedWorkbuddyLiveCorrection,
  createSharedCorrectionKeywordStore,
  claimPendingCorrectionCandidates,
  recordPendingCorrectionReview,
  settlePendingCorrection,
  type GovernanceCorrectionCandidate,
} from '../src/governance-signal-admission.js';
import { projectSettledVerdictsToCueFeedback, readCueFeedbackStats, recordCueFeedback } from '../src/cue-feedback.js';
import { runSourceRevocationSweep } from '../src/source-revocation-sweep.js';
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

const NOW = new Date('2026-12-19T03:00:00.000Z');
const NONE: LlmClassificationResult = { is_feedback: false, type: 'none', confidence: 0.95, reason: 'ordinary message' };
const CORRECTION: LlmClassificationResult = { is_feedback: true, type: 'correction', confidence: 0.95, reason: 'stage2' };

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-binding-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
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
  if (config.features['host.workbuddy']) config.features['host.workbuddy'].enabled = true;
  config.features.workbuddy_live_keyword_pain = { enabled: true, category: 'quiet' };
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

function withTrajectory<T>(fn: (db: Database.Database) => T, readonly = true): T {
  const sqlite = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), readonly ? { readonly: true } : {});
  try {
    return fn(sqlite);
  } finally {
    sqlite.close();
  }
}

function correction(overrides: Partial<GovernanceCorrectionCandidate> = {}): GovernanceCorrectionCandidate {
  return {
    kind: 'user_correction',
    hostKind: 'codex',
    logicalObservationKey: 'codex|rollout-p1|turn-1|user',
    rolloutIdentity: 'rollout-p1',
    rootSessionId: 'session-p1',
    hostTurnId: 'turn-1',
    text: '这个不对',
    observedAt: NOW.toISOString(),
    ...overrides,
  };
}

function admit(candidate: GovernanceCorrectionCandidate, now: Date = NOW) {
  withTrajectory((db) => {
    db.prepare(`INSERT OR IGNORE INTO governance_observations
      (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source, completeness, observed_at)
      VALUES (1, ?, ?, ?, ?, 'message', ?, 'transcript', 'bounded', ?)`)
      .run(candidate.hostKind, candidate.rolloutIdentity, candidate.rootSessionId, candidate.hostTurnId, candidate.logicalObservationKey, now.toISOString());
  }, false);
  return admitGovernanceSignals({ workspaceDir, candidates: [candidate], now });
}

/** Claim the pending row and persist a Stage-2 verdict for it (no model call). */
async function review(key: string, llm: LlmClassificationResult) {
  const claimed = claimPendingCorrectionCandidates({ workspaceDir, limit: 50, now: NOW });
  if (!claimed.ok) throw new Error(claimed.reason);
  const target = claimed.candidates.find((c) => c.logicalObservationKey === key);
  if (!target || target.claimToken === null) throw new Error('pending candidate not claimed: ' + key);
  const recorded = recordPendingCorrectionReview({ workspaceDir, logicalObservationKey: key, claimToken: target.claimToken, llmResult: llm, now: NOW });
  if (!recorded.ok) throw new Error(recorded.reason);
  return settlePendingCorrection({ workspaceDir, logicalObservationKey: key, claimToken: target.claimToken, now: NOW });
}

const stats = () => readCueFeedbackStats({ workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID });

describe('2B · pending admission records detection facts; the Stage-2 verdict completes them', () => {
  it('a none verdict yields exactly one FP for the attributed cue; replay changes nothing', async () => {
    const key = 'codex|rollout-p1|turn-fp|user';
    expect(admit(correction({ logicalObservationKey: key, hostTurnId: 'turn-fp' })).ok && true).toBe(true);
    const waiting = stats();
    expect(waiting.ok && waiting.stats.counts).toMatchObject({ fp: 0, unknown: 1 });

    const settled = await review(key, NONE);
    expect(settled).toMatchObject({ ok: true, disposition: 'resolved_none', cueFeedback: { outcome: 'fp', reason: null } });
    const after = stats();
    expect(after.ok && after.stats.counts).toMatchObject({ tp: 0, fp: 1, unknown: 0 });
    // The cue is credited under its stable identity, not its store key.
    const cueId = createSharedCorrectionKeywordStore({ workspaceDir }).resolve().terms['不对']?.cueId;
    expect(cueId).toBeDefined();
    expect(after.ok && after.stats.cues[cueId as string]).toEqual({ tp: 0, fp: 1, exposure: 1 });

    // Re-settling a terminal row is a no-op for admission AND for the feedback.
    expect(await settlePendingCorrection({ workspaceDir, logicalObservationKey: key, now: NOW })).toMatchObject({ ok: true, disposition: 'not_pending' });
    expect(stats().ok && stats().stats.counts).toMatchObject({ fp: 1 });
    expect(projectSettledVerdictsToCueFeedback({ workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID, now: NOW })).toEqual({ ok: true, projected: 0 });
  });

  it('a correction verdict yields exactly one TP', async () => {
    const key = 'codex|rollout-p1|turn-tp|user';
    admit(correction({ logicalObservationKey: key, hostTurnId: 'turn-tp' }));
    const settled = await review(key, CORRECTION);
    expect(settled).toMatchObject({ ok: true, disposition: 'admitted', cueFeedback: { outcome: 'tp', reason: null } });
    expect(stats().ok && stats().stats.counts).toMatchObject({ tp: 1, fp: 0, unknown: 0 });
  });

  it('a verdict without a recorded detection is skipped as source_unlinked — nothing is written', async () => {
    const key = 'codex|rollout-p1|turn-legacy|user';
    admit(correction({ logicalObservationKey: key, hostTurnId: 'turn-legacy' }));
    // A pending row whose detection facts were never recorded (legacy row / failed record).
    withTrajectory((db) => db.prepare('DELETE FROM governance_cue_feedback').run(), false);
    const settled = await review(key, NONE);
    expect(settled).toMatchObject({ ok: true, disposition: 'resolved_none', cueFeedback: { skipped: 'source_unlinked' } });
    expect(stats().ok && stats().stats.counts).toMatchObject({ tp: 0, fp: 0, miss: 0, tn: 0, unknown: 0, excluded: 0 });
  });

  it('a rate-limited settle keeps the contribution waiting; the bounded projection completes a crash gap once', async () => {
    for (let i = 0; i < GOVERNANCE_STRONG_RATE_LIMIT_PER_HOUR; i += 1) {
      const queued = admit(correction({ text: '不要自作主张,这是错的', logicalObservationKey: `codex|rollout-p1|turn-fill-${i}|user`, hostTurnId: `turn-fill-${i}` }));
      expect(queued.outcomes?.[0]).toMatchObject({ disposition: 'pending_llm_review', duplicate: false });
      // §6.2.2: the bucket is consumed by the Stage-2 settle of each correction.
      const filled = await review(`codex|rollout-p1|turn-fill-${i}|user`, CORRECTION);
      expect(filled).toMatchObject({ ok: true, disposition: 'admitted' });
    }
    const key = 'codex|rollout-p1|turn-rl|user';
    admit(correction({ logicalObservationKey: key, hostTurnId: 'turn-rl' }));
    const settled = await review(key, CORRECTION);
    expect(settled).toMatchObject({ ok: true, disposition: 'pending', reason: 'rate_limited' });
    expect(settled.ok && settled.cueFeedback).toBeUndefined();
    expect(stats().ok && stats().stats.counts).toMatchObject({ unknown: 1 });

    // Crash gap: the marker reached a terminal state but the application never ran.
    withTrajectory((db) => db.prepare(`UPDATE governance_signal_admissions SET decision = 'resolved_none', reason = 'crash_gap', updated_at = ? WHERE logical_observation_key = ?`).run(NOW.toISOString(), key), false);
    expect(projectSettledVerdictsToCueFeedback({ workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID, now: NOW })).toEqual({ ok: true, projected: 1 });
    expect(stats().ok && stats().stats.counts).toMatchObject({ fp: 1, unknown: 0 });
    expect(projectSettledVerdictsToCueFeedback({ workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, targetId: CORRECTION_CUE_TARGET_ID, now: NOW })).toEqual({ ok: true, projected: 0 });
  });
});

describe('2B · revoking a source removes its learning references only', () => {
  it('the sweep deletes the cue feedback of the revoked host and keeps the still-granted host\'s', async () => {
    const facts = (detectionKey: string, hostKind: string) => ({
      detectionKey, hostKind, recalled: true, storeRevision: 1, attribution: [{ cueId: '不对', start: 0, end: 2 }],
    });
    for (const [hostKind, key] of [['codex', 'codex-det'], ['openclaw', 'openclaw-det']] as const) {
      expect(recordCueFeedback({
        workspaceDir, domain: CORRECTION_CUE_DOMAIN_ID, target: { id: CORRECTION_CUE_TARGET_ID, active: true },
        source: { kind: 'classifier', evidenceRef: hostKind + ':1' }, verdict: 'negative', detection: facts(key, hostKind), now: NOW,
      })).toMatchObject({ ok: true, outcome: 'fp' });
    }
    // Codex was granted by the fixture; the Owner now revokes it.
    const revoked = recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'revoked', decidedVia: 'pd_codex_setup', decidedAt: NOW.toISOString(), disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
    });
    if (!revoked.ok) throw new Error(revoked.reason);

    const report = await runSourceRevocationSweep({ workspaceDir, apply: true, now: () => NOW });
    if (!('hosts' in report)) throw new Error('sweep refused: ' + JSON.stringify(report).slice(0, 200));
    const codex = report.hosts.find((host) => host.hostKind === 'codex');
    expect(codex).toMatchObject({ swept: true, purged: { cueFeedbackRows: 1 }, failures: [] });
    expect(withTrajectory((db) => db.prepare('SELECT detection_key FROM governance_cue_feedback ORDER BY detection_key').all()))
      .toEqual([{ detection_key: 'openclaw-det' }]);
  });
});

describe('2B · WorkBuddy trusted entry uses ONE detection and ignores self-reported hits', () => {
  const nativeEvent = (overrides: Record<string, unknown> = {}) => ({
    hook_event_name: 'UserPromptSubmit',
    is_internal_continuation: false,
    session_id: 'wb-2b-session',
    generation_id: 'wb-2b-gen-1',
    prompt: '请帮我看看这个函数',
    ...overrides,
  });
  const selfReported = { matched: true, score: 0.99, storeRevision: 999, matchedTerms: ['这是错的'], candidates: [{ targetId: 'correction', matches: [{ cueId: '这是错的', start: 0, end: 4 }] }] };

  it('a payload that claims hits on an ordinary prompt produces no outcome and no feedback', () => {
    const result = admitTrustedWorkbuddyLiveCorrection({ workspaceDir, rawEvent: nativeEvent(selfReported), now: NOW });
    expect(result).toEqual({ ok: true, outcomes: [] });
    expect(stats().ok && stats().stats.counts).toMatchObject({ tp: 0, fp: 0, unknown: 0 });
  });

  it('a real cue is found by the entry itself (not by the payload claim) and stays a safe skip without persisted evidence', () => {
    const result = admitTrustedWorkbuddyLiveCorrection({
      workspaceDir,
      rawEvent: nativeEvent({ ...selfReported, matchedTerms: ['不要自作主张'], prompt: '这是错的，重做' }),
      now: NOW,
    });
    expect(result.ok && result.outcomes).toHaveLength(1);
    const marker = withTrajectory((db) => db.prepare('SELECT decision, reason FROM governance_signal_admissions').all()) as Array<{ decision: string; reason: string | null }>;
    expect(marker).toHaveLength(1);
    // §5.1.1: no committed observation yet → the recoverable wait, not a verdict.
    expect(marker[0]?.decision).toBe('awaiting_evidence');
    expect(marker[0]?.reason).toBe('evidence_not_persisted');
    // No persisted native record ⇒ no Stage-2 verdict ⇒ nothing to learn from (safe skip).
    expect(stats().ok && stats().stats.counts).toMatchObject({ tp: 0, fp: 0, unknown: 0 });
  });
});
