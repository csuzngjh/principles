import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { assignCueIdentities } from '../src/cue-state.js';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { ensureGovernanceAdmissionSchema } from '../src/governance-admission-storage.js';
import {
  applyCueVerdictToRecordedDetection, openClawBatchCueEvidenceRef,
  projectSettledVerdictsToCueFeedback, readCueFeedbackStats, readActiveCueFeedbackStats, recordCueFeedback,
  type CueVerdict,
} from '../src/cue-feedback.js';

let workspaceDir: string;
const domain = 'owner_correction';
const targetId = 'correction';
const now = '2026-12-27T00:00:00Z';
const dbPath = () => path.join(workspaceDir, '.state', 'trajectory.db');
const scope = () => ({ workspaceDir, domain, targetId });
const key = (n: number) => 'openclaw|fixture|user_turn:' + String(n);
const canonical = (n: number) => openClawBatchCueEvidenceRef(key(n));
const alias = (n: number) => 'openclaw-batch:' + String(n);
function useDb<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath());
  try { return fn(db); } finally { db.close(); }
}
function original(n: number) {
  expect(recordCueFeedback({
    ...scope(), target: { id: targetId, active: true },
    source: { kind: 'classifier', evidenceRef: 'openclaw-pending:' + String(n) },
    verdict: 'unknown',
    detection: {
      detectionKey: key(n), hostKind: 'openclaw', recalled: true, storeRevision: 1,
      attribution: [{ cueId: 'cue_' + String(n), start: 0, end: 1 }],
    },
  })).toMatchObject({ ok: true, outcome: 'unknown' });
}
function terminal(n: number, status: 'confirmed' | 'rejected' | 'abandoned', resolution: string, inboxProof: boolean) {
  // This object shape is written only by Trajectory.markSignalConfirmationInboxCandidate;
  // ordinary classifier completion stores the raw reason, not the Inbox snapshot.
  const snapshot = inboxProof ? { turns: [], verdict: { confidence: 0.74, reason: 'mid-confidence correction' } } : [];
  useDb(db => db.prepare(`INSERT INTO signal_confirmations
    (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type,
      status, resolution, created_at, resolved_at, recent_assistant_turns_json)
    VALUES (?, 'fixture', ?, ?, 'fixture', '[]', 'correction', ?, ?, ?, ?, ?)`)
    .run('queue-' + String(n), n, String(n), status, resolution, now, now, JSON.stringify(snapshot)));
}
function apply(n: number, evidenceRef: string, verdict: CueVerdict, kind: 'classifier' | 'owner_semantic' = 'classifier') {
  return applyCueVerdictToRecordedDetection({ ...scope(), detectionKey: key(n), source: { kind, evidenceRef }, verdict });
}
function sources(n: number) {
  const row = useDb(db => db.prepare('SELECT outcome, classifier_sources_json FROM governance_cue_feedback WHERE detection_key = ?').get(key(n))) as { outcome: string; classifier_sources_json: string };
  return { outcome: row.outcome, sources: JSON.parse(row.classifier_sources_json) as Record<string, CueVerdict> };
}

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-inbox-recovery-'));
  fs.mkdirSync(path.dirname(dbPath()), { recursive: true });
  useDb(applyTrajectorySchemaBase);
});
afterEach(() => { fs.rmSync(workspaceDir, { recursive: true, force: true }); });

describe('Inbox dispositions are governance, not correction labels', () => {
  it('projects genuine classifier decisions (even same-named reasons), not three proven Inbox operations or TTL', () => {
    for (const n of [1, 2, 3, 4, 5, 6]) original(n);
    terminal(1, 'confirmed', 'inbox_approved', true);
    terminal(2, 'rejected', 'acknowledged_observation', true);
    terminal(3, 'rejected', 'inbox_dismissed', true);
    terminal(4, 'confirmed', 'inbox_approved', false);
    terminal(5, 'rejected', 'inbox_dismissed', false);
    terminal(6, 'abandoned', 'inbox_ttl_expired', true);
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok: true, projected: 2 });
    expect(readCueFeedbackStats(scope())).toMatchObject({
      ok: true, stats: { counts: { tp: 1, fp: 1, unknown: 4, excluded: 0 } },
    });
    for (const n of [1, 2, 3, 6]) expect(sources(n).outcome).toBe('unknown');
    expect(sources(4).outcome).toBe('tp');
    expect(sources(5).outcome).toBe('fp');
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok: true, projected: 0 });
  });

  it('retracts historical bad canonical and exact alias only when the Inbox transition is attested', () => {
    for (const n of [7, 8, 9, 10]) original(n);
    // Write historical sources before the durable Inbox row (the former bug).
    apply(7, canonical(7), 'negative');
    apply(7, alias(7), 'negative');
    apply(7, 'genuine-independent-review', 'positive');
    expect(sources(7).outcome).toBe('excluded');
    terminal(7, 'rejected', 'inbox_dismissed', true);
    apply(8, canonical(8), 'positive');
    apply(8, 'explicit-owner-semantic', 'negative', 'owner_semantic');
    terminal(8, 'confirmed', 'inbox_approved', true);
    // A same-named terminal reason without actual Inbox provenance does not
    // authorize erasing a historical semantic result.
    apply(9, canonical(9), 'negative');
    terminal(9, 'rejected', 'inbox_dismissed', false);
    apply(10, alias(10), 'positive');
    terminal(10, 'confirmed', 'inbox_approved', true);
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok: true, projected: 3 });
    expect(sources(7)).toMatchObject({ outcome: 'tp', sources: {
      [canonical(7)]: 'unknown', 'genuine-independent-review': 'positive',
    } });
    expect(sources(7).sources[alias(7)]).toBeUndefined();
    expect(sources(8)).toMatchObject({ outcome: 'fp', sources: { [canonical(8)]: 'unknown' } });
    expect(sources(9)).toMatchObject({ outcome: 'fp', sources: { [canonical(9)]: 'negative' } });
    expect(sources(10).outcome).toBe('unknown');
    expect(sources(10).sources[alias(10)]).toBeUndefined();
    expect(apply(7, canonical(7), 'positive')).toMatchObject({ ok: true, changed: false, outcome: 'tp' });
    expect(apply(10, canonical(10), 'negative')).toMatchObject({ ok: true, changed: false, outcome: 'unknown' });
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok: true, projected: 0 });
  });

  it('uses the actual approval bridge as proof when the original verdict snapshot is unavailable', () => {
    original(11);
    original(12);
    // Older confirmed Inbox rows may lack the snapshot. The exact GSA bridge
    // proves the real approval; a bridge for a different session is not proof.
    apply(11, canonical(11), 'positive');
    terminal(11, 'confirmed', 'inbox_approved', false);
    terminal(12, 'confirmed', 'inbox_approved', false);
    useDb(db => {
      ensureGovernanceAdmissionSchema(db);
      const insert = db.prepare(`INSERT INTO governance_signal_admissions
        (logical_observation_key, host_kind, rollout_identity, root_session_id,
          signal_kind, decision, rule_version, created_at, updated_at)
        VALUES (?, 'openclaw', ?, ?, 'user_correction', 'inbox_approved', 'pain_inbox_v1', ?, ?)`);
      insert.run('openclaw:confirmation:queue-11', 'fixture', 'fixture', now, now);
      insert.run('openclaw:confirmation:queue-12', 'other', 'other', now, now);
    });
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok: true, projected: 2 });
    expect(sources(11)).toMatchObject({ outcome: 'unknown', sources: { [canonical(11)]: 'unknown' } });
    expect(sources(12).outcome).toBe('tp');
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok: true, projected: 0 });
  });
  it('keeps the authorized OpenClaw scoped counts unavailable until bounded proof-based repair drains', () => {
    for (const host of ['openclaw', 'codex'] as const) expect(recordConversationIngestionConsent(workspaceDir, host, {
      decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'test', evidenceRef: 'fixture',
    }).ok).toBe(true);
    expect(assignCueIdentities({ ...scope(), terms: ['fixture cue'] }).ok).toBe(true);
    const codexKey = 'codex|fixture|turn:1';
    expect(recordCueFeedback({
      ...scope(), target: { id: targetId, active: true },
      source: { kind: 'classifier', evidenceRef: 'pending-codex' }, verdict: 'unknown',
      detection: { detectionKey: codexKey, hostKind: 'codex', recalled: true, storeRevision: 1,
        attribution: [{ cueId: 'codex-cue', start: 0, end: 1 }] },
    }).ok).toBe(true);
    useDb(db => {
      ensureGovernanceAdmissionSchema(db);
      db.prepare(`INSERT INTO governance_signal_admissions
        (logical_observation_key, host_kind, rollout_identity, root_session_id,
          signal_kind, decision, rule_version, created_at, updated_at)
        VALUES (?, 'codex', 'fixture', 'fixture', 'user_correction', 'admitted', 1, ?, ?)`)
        .run(codexKey, now, now);
    });
    // 60 historical mislabeled Inbox actions, plus independent evidence and
    // actual classifier reasons that collide with the disposition strings.
    for (let n = 1; n <= 67; n++) original(n);
    for (let n = 1; n <= 60; n++) {
      const approved = n <= 20;
      apply(n, canonical(n), approved ? 'positive' : 'negative');
      terminal(n, approved ? 'confirmed' : 'rejected',
        approved ? 'inbox_approved' : n <= 40 ? 'acknowledged_observation' : 'inbox_dismissed', true);
    }
    apply(61, canonical(61), 'positive');
    apply(61, 'explicit-owner', 'negative', 'owner_semantic');
    terminal(61, 'confirmed', 'inbox_approved', true);
    apply(62, alias(62), 'negative');
    apply(62, 'independent-classifier', 'positive');
    terminal(62, 'rejected', 'inbox_dismissed', true);
    apply(63, canonical(63), 'negative'); terminal(63, 'rejected', 'inbox_dismissed', false);
    apply(64, canonical(64), 'positive'); terminal(64, 'confirmed', 'inbox_approved', false);
    apply(65, canonical(65), 'negative'); terminal(65, 'rejected', 'true negative', false);
    terminal(66, 'confirmed', 'inbox_approved', true);
    const oc = () => readActiveCueFeedbackStats({ ...scope(), hostKind: 'openclaw' });
    const codex = () => readActiveCueFeedbackStats({ ...scope(), hostKind: 'codex' });
    const repair = () => projectSettledVerdictsToCueFeedback({ ...scope(), openClawOnly: true });
    expect(oc()).toMatchObject({ ok: false, reason: 'cue_feedback_recovery_pending' });
    expect(codex()).toMatchObject({ ok: true, counts: { tp: 0, unknown: 1 } });
    expect(readActiveCueFeedbackStats({ ...scope(), targetId: 'other-target', hostKind: 'openclaw' }))
      .toMatchObject({ ok: true, counts: { tp: 0, fp: 0 } });
    expect(repair()).toEqual({ ok: true, projected: 50 });
    expect(oc()).toMatchObject({ ok: false, reason: 'cue_feedback_recovery_pending' });
    expect(codex()).toMatchObject({ ok: true, counts: { tp: 0, unknown: 1 } });
    expect(repair()).toEqual({ ok: true, projected: 12 });
    expect(oc()).toMatchObject({ ok: true, counts: { tp: 2, fp: 3, unknown: 62, excluded: 0 } });
    expect(sources(61).outcome).toBe('fp');
    expect(sources(62)).toMatchObject({ outcome: 'tp', sources: { 'independent-classifier': 'positive' } });
    expect(sources(62).sources[alias(62)]).toBeUndefined();
    expect(sources(63).sources[canonical(63)]).toBe('negative');
    expect(sources(64).sources[canonical(64)]).toBe('positive');
    for (let i = 0; i < 2; i++) {
      expect(repair()).toEqual({ ok: true, projected: 0 });
      expect(apply(62, canonical(62), 'negative')).toMatchObject({ ok: true, changed: false, outcome: 'tp' });
      expect(oc()).toMatchObject({ ok: true, counts: { tp: 2, fp: 3, unknown: 62 } });
    }
    // Default shared worker behavior still projects its original GSA marker.
    expect(projectSettledVerdictsToCueFeedback(scope())).toEqual({ ok: true, projected: 1 });
    expect(codex()).toMatchObject({ ok: true, counts: { tp: 1, unknown: 0 } });
  });

});
