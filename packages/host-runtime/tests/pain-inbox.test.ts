import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateStage2ConfidenceGate } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import {
  admitOwnerApprovedInboxCandidate,
  dismissPainInboxCandidate,
  expireStalePainInboxItems,
  listPainInboxItems,
} from '../src/pain-inbox.js';
import { runSourceRevocationSweep } from '../src/source-revocation-sweep.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-inbox-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(dir));
  db.exec(`
    CREATE TABLE IF NOT EXISTS governance_signal_admissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      logical_observation_key TEXT NOT NULL UNIQUE,
      host_kind TEXT NOT NULL,
      rollout_identity TEXT NOT NULL,
      root_session_id TEXT NOT NULL,
      signal_kind TEXT NOT NULL,
      decision TEXT NOT NULL,
      canonical_pain_id TEXT,
      diagnostician_task_id TEXT,
      rule_version TEXT,
      reason TEXT,
      task_payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS signal_confirmations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_turn_rowid INTEGER,
      occurrence_id TEXT,
      excerpt TEXT NOT NULL DEFAULT '',
      terms_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      resolution TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      recent_assistant_turns_json TEXT
    );
    CREATE TABLE IF NOT EXISTS pain_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL,
      score INTEGER NOT NULL,
      reason TEXT,
      severity TEXT,
      origin TEXT,
      canonical_pain_id TEXT UNIQUE,
      host_kind TEXT,
      created_at TEXT NOT NULL
    );
  `);
  db.close();
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('R2 Pain Inbox: confidence gate, unified listing, W3 CAS & W4 source_revoked', () => {
  it('routes mid-confidence positive corrections to inbox_candidate while preserving 0.9 Gate 3 and none semantics', () => {
    const mid = evaluateStage2ConfidenceGate({
      type: 'correction',
      is_feedback: true,
      confidence: 0.62,
      reason: 'mild correction',
    });
    expect(mid.verdict).toBe('inbox_candidate');

    const gate3Mid = evaluateStage2ConfidenceGate(
      { type: 'correction', is_feedback: true, confidence: 0.85, reason: 'no prior turn' },
      undefined,
      { priorAssistantTurnCount: 0 },
    );
    expect(gate3Mid.verdict).toBe('inbox_candidate');

    const low = evaluateStage2ConfidenceGate({
      type: 'correction',
      is_feedback: true,
      confidence: 0.4,
      reason: 'too weak',
    });
    expect(low.verdict).toBe('pending_low_confidence');

    const none = evaluateStage2ConfidenceGate({
      type: 'none',
      is_feedback: false,
      confidence: 0.8,
      reason: 'normal question',
    });
    expect(none.verdict).toBe('none');
  });

  it('lists unified GSA + OpenClaw inbox items and bridges OpenClaw approval onto a GSA marker (W3)', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-02T12:00:00.000Z');
    recordConversationIngestionConsent(ws, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'g2b-2026-11-12',
    });

    const db = new Database(resolveTrajectoryDbPath(ws));
    db.prepare(`
      INSERT INTO governance_signal_admissions (
        logical_observation_key, host_kind, rollout_identity, root_session_id,
        signal_kind, decision, reason, task_payload_json, created_at, updated_at
      ) VALUES (?, 'codex', 'r1', 's-codex', 'user_correction', 'inbox_candidate', 'mid_conf', ?, ?, ?)
    `).run(
      'codex|r1|u1',
      JSON.stringify({ trigger: { text: '别擅自改配置' }, inbox: { confidence: 0.62, signalKind: 'mid_confidence_correction' } }),
      '2026-12-02T11:00:00.000Z',
      '2026-12-02T11:00:00.000Z',
    );
    db.prepare(`
      INSERT INTO signal_confirmations (id, session_id, excerpt, status, resolution, created_at)
      VALUES ('oc-conf-1', 's-oc', '这次回复太啰嗦了', 'pending', 'inbox_candidate', '2026-12-02T11:30:00.000Z')
    `).run();
    db.close();

    const listed = listPainInboxItems({ workspaceDir: ws, now });
    expect(listed.total).toBe(2);
    expect(listed.byHost).toEqual({ openclaw: 1, codex: 1, workbuddy: 0 });

    // W3: Approve OpenClaw item -> creates unified GSA marker + pain_events row
    const approved = await admitOwnerApprovedInboxCandidate({
      workspaceDir: ws,
      itemId: 'oc:oc-conf-1',
      ownerNote: 'confirmed frustration',
      now,
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.disposition).toBe('inbox_approved');
      expect(approved.canonicalPainId).toMatch(/^pain_openclaw_inbox_/);
    }

    // Idempotent repeat click -> already_approved with same canonicalPainId
    const repeat = await admitOwnerApprovedInboxCandidate({
      workspaceDir: ws,
      itemId: 'oc:oc-conf-1',
      now,
    });
    expect(repeat.ok && repeat.disposition).toBe('already_approved');

    // Verify GSA bridge marker exists
    const verifyDb = new Database(resolveTrajectoryDbPath(ws), { readonly: true });
    const bridge = verifyDb
      .prepare("SELECT decision, canonical_pain_id FROM governance_signal_admissions WHERE logical_observation_key = 'openclaw:confirmation:oc-conf-1'")
      .get() as { decision: string; canonical_pain_id: string } | undefined;
    expect(bridge?.decision).toBe('inbox_approved');
    expect(bridge?.canonical_pain_id).toMatch(/^pain_openclaw_inbox_/);
    verifyDb.close();

    // P2-1: Acknowledge neutral correction without escalating to Pain
    const ack = await admitOwnerApprovedInboxCandidate({
      workspaceDir: ws,
      itemId: 'gsa:codex|r1|u1',
      acknowledgeOnly: true,
      now,
    });
    expect(ack.ok && ack.disposition).toBe('acknowledged_observation');
  });

  it('terminates GSA and OpenClaw inbox items to explicit source_revoked on sweep (W4) and expires >7d items', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-10T12:00:00.000Z');
    // Codex stays granted while OpenClaw + WorkBuddy are revoked
    recordConversationIngestionConsent(ws, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'g2b-2026-11-12',
    });
    recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'revoked',
      decidedVia: 'pd_console',
      disclosureVersion: 'wb-v1-2026-12-02',
    });
    recordConversationIngestionConsent(ws, 'openclaw', {
      decision: 'revoked',
      decidedVia: 'pd_console',
      disclosureVersion: 'oc-v1-2026-12-02',
    });

    const db = new Database(resolveTrajectoryDbPath(ws));
    db.prepare(`
      INSERT INTO governance_signal_admissions (
        logical_observation_key, host_kind, rollout_identity, root_session_id,
        signal_kind, decision, reason, task_payload_json, created_at, updated_at
      ) VALUES ('wb|r1|u1', 'workbuddy', 'r1', 's-wb', 'user_correction', 'inbox_candidate', 'mid', '{}', '2026-12-09T12:00:00.000Z', '2026-12-09T12:00:00.000Z')
    `).run();
    db.prepare(`
      INSERT INTO governance_signal_admissions (
        logical_observation_key, host_kind, rollout_identity, root_session_id,
        signal_kind, decision, reason, task_payload_json, created_at, updated_at
      ) VALUES ('codex|r1|old', 'codex', 'r1', 's-c', 'user_correction', 'inbox_candidate', 'old', '{}', '2026-12-01T12:00:00.000Z', '2026-12-01T12:00:00.000Z')
    `).run();
    db.prepare(`
      INSERT INTO signal_confirmations (id, session_id, excerpt, status, resolution, created_at)
      VALUES ('oc-rev-1', 's-oc', 'revoked excerpt', 'pending', 'inbox_candidate', '2026-12-09T12:00:00.000Z')
    `).run();
    db.close();

    await runSourceRevocationSweep({ workspaceDir: ws, apply: true, now: () => now });

    const verifyDb = new Database(resolveTrajectoryDbPath(ws), { readonly: true });
    const wbRow = verifyDb
      .prepare("SELECT decision FROM governance_signal_admissions WHERE logical_observation_key = 'wb|r1|u1'")
      .get() as { decision: string };
    const ocRow = verifyDb
      .prepare("SELECT status, resolution, excerpt FROM signal_confirmations WHERE id = 'oc-rev-1'")
      .get() as { status: string; resolution: string; excerpt: string };
    verifyDb.close();

    expect(wbRow.decision).toBe('source_revoked');
    expect(ocRow.status).toBe('abandoned');
    expect(ocRow.resolution).toBe('source_revoked');
    expect(ocRow.excerpt).toBe('');

    // Re-granting WorkBuddy must NEVER resurrect source_revoked candidates
    recordConversationIngestionConsent(ws, 'workbuddy', {
      decision: 'granted',
      decidedVia: 'pd_console',
      disclosureVersion: 'wb-v1-2026-12-02',
    });
    const afterRegrant = listPainInboxItems({ workspaceDir: ws, now });
    expect(afterRegrant.items.find((i) => i.id === 'gsa:wb|r1|u1')).toBeUndefined();

    // Expire >7d stale Codex inbox item
    const expired = expireStalePainInboxItems({ workspaceDir: ws, now });
    expect(expired.ok).toBe(true);
    expect(expired.expiredGsa).toBe(1);

    // Dismiss helper sanity
    const dismissed = dismissPainInboxCandidate({ workspaceDir: ws, itemId: 'gsa:missing', now });
    expect(dismissed.ok).toBe(true);
  });
});
