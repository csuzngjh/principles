import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyTrajectorySchemaBase,
  evaluateStage2ConfidenceGate,
  getDefaultPdConfig,
  invalidatePainSignalBridge,
  SqliteConnection,
} from '@principles/core/runtime';
import { migrateTrajectorySchemaV3ToV4 } from '@principles/core/runtime/trajectory-schema';
import { TRAJECTORY_V3_BASELINE_SCHEMA_SQL } from '../../principles-core/src/runtime/trajectory-schema-v3-baseline.js';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import {
  admitOwnerApprovedInboxCandidate,
  dismissPainInboxCandidate,
  expireStalePainInboxItems,
  listPainInboxItems,
  openClawFeedback,
  snoozePainInboxCandidate,
  unsnoozePainInboxCandidate,
} from '../src/pain-inbox.js';
import { runSourceRevocationSweep } from '../src/source-revocation-sweep.js';
import { ingestGovernanceObservations } from '../src/governance-observation-store.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-inbox-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(dir));
  applyTrajectorySchemaBase(db);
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
      rule_version INTEGER,
      reason TEXT,
      task_payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.close();

  // Diagnostician continuation is part of canonical admission. Use the real
  // runtime state store and a ready, explicitly authorized workspace config
  // rather than a simplified fixture that cannot execute the production path.
  const config = getDefaultPdConfig();
  (config.runtimeProfiles as Record<string, unknown>)['pd.default'] = {
    type: 'pi-ai', provider: 'inbox-prov', model: 'inbox-model',
    apiKeyEnv: 'PAIN_INBOX_TEST_KEY', baseUrl: 'http://127.0.0.1:8080/v1',
  };
  config.internalAgents.defaultRuntime = 'pd.default';
  config.features = { ...config.features, automatic_pain_submission: { category: 'quiet', enabled: true } };
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  const state = new SqliteConnection(dir);
  state.getDb();
  state.close();
  fs.writeFileSync(path.join(dir, '.pd', 'config.yaml'), JSON.stringify(config));
  process.env.PAIN_INBOX_TEST_KEY = 'test-key';

  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.PAIN_INBOX_TEST_KEY;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      invalidatePainSignalBridge(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

  // F3: fixtures are the EXACT envelope strings OpenClaw 2026.12.17 emits —
  // leading auto-reply media notes (get-reply-run-context.ts:683 prepends
  // [mediaNote, body]), numbered multi-file notes (media-note.ts:44,161), the
  // trailing gateway line (chat-attachments.ts:164), and the embedded-runner
  // appendix (backend.ts:54 `${prompt}\n\n${attachmentNote}`). The retired
  // `[Replying to A]…[/Replying]` and "To send an image back…" shapes do not
  // exist in OpenClaw and are no longer recognized here.
  it('strips only real OpenClaw attachment envelopes from feedback', () => {
    // Leading single-file note (auto-reply prepends the media note).
    expect(openClawFeedback('[media attached: /home/u/Pictures/a.jpg (image/jpeg)]\n这个不对')).toBe('这个不对');
    // Multi-file note: header + numbered lines, then the Owner body.
    expect(openClawFeedback('[media attached: 2 files]\n[media attached 1/2: /tmp/a.png (image/png)]\n[media attached 2/2: /tmp/b.png (image/png)]\n不对，这里改错了')).toBe('不对，这里改错了');
    // Trailing note line (gateway/embedded runner append after the prompt).
    expect(openClawFeedback('这个不对\n[media attached: /tmp/a.jpg]')).toBe('这个不对');
    expect(openClawFeedback('这个不对\n\n[media attached: /tmp/a.jpg (image/jpeg)]')).toBe('这个不对');
    // Trailing multi-line note strips every standalone envelope line.
    expect(openClawFeedback('这个不对\n[media attached: 2 files]\n[media attached 1/2: /tmp/a.png]\n[media attached 2/2: /tmp/b.png]')).toBe('这个不对');
    // Ordinary in-body mentions are Owner content and stay intact.
    expect(openClawFeedback('Mention [media attached: a.jpg] here')).toBe('Mention [media attached: a.jpg] here');
    expect(openClawFeedback('See [media attached: a.jpg] below\n[media attached: /tmp/b.jpg]')).toBe('See [media attached: a.jpg] below');
    // Owner text after the closing bracket on the SAME line is not a
    // standalone envelope line: nothing on that line is removed.
    expect(openClawFeedback('请保留\n[media attached: /tmp/a.jpg] 这里不对 [请修正]')).toBe('请保留\n[media attached: /tmp/a.jpg] 这里不对 [请修正]');
    // A path that itself contains `]` does not read as a closed envelope; the
    // line is kept rather than risk deleting what follows it.
    expect(openClawFeedback('这个不对\n[media attached: /tmp/a]b.jpg] 补充说明')).toBe('这个不对\n[media attached: /tmp/a]b.jpg] 补充说明');
    // An excerpt truncated mid-envelope carries no recoverable Owner body.
    expect(openClawFeedback('[media attached: ' + 'x'.repeat(400))).toBe('');
    // The REAL Telegram reply-quote block (inbound-meta.current-message.ts:28)
    // is carried in the conversation-data channel and is NOT this function's
    // contract; the string stays untouched until proven to reach PD's text.
    expect(openClawFeedback('Current message:\n[Replying to: "hello"]\n#12: 这个不对')).toBe('Current message:\n[Replying to: "hello"]\n#12: 这个不对');
    // Already-clean feedback passes through unchanged.
    expect(openClawFeedback('这个不对')).toBe('这个不对');
  });

  it('recovers only matching OpenClaw feedback before truncation and keeps the verdict separate', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-02T12:00:00Z');
    const db = new Database(resolveTrajectoryDbPath(ws));
    const prefix = '[media attached: ' + 'x'.repeat(550) + ']\n';
    for (const id of [1, 2]) {
      db.prepare('INSERT INTO user_turns (id,session_id,turn_index,raw_text,created_at) VALUES (?,?,?,?,?)')
        .run(id, id === 1 ? 's' : 'other', id, prefix + (id === 1 ? 'Please correct this' : 'PRIVATE'), now.toISOString());
      db.prepare(`INSERT INTO signal_confirmations (id,session_id,user_turn_rowid,occurrence_id,excerpt,terms_json,suggested_type,status,resolution,created_at,recent_assistant_turns_json)
        VALUES (?, 's', ?, ?, ?, '[]','correction','pending','inbox_candidate',?,?)`)
        .run(String(id), id, 'occ' + id, prefix.slice(0,400), now.toISOString(),
          JSON.stringify({ turns: [{ summary: 'Previous answer', referenced: true }], verdict: { confidence: 0.61, reason: 'Explicit correction' } }));
    }
    db.close();
    expect(JSON.stringify(listPainInboxItems({ workspaceDir: ws, now }))).not.toMatch(/Please correct this|Previous answer|Explicit correction/);
    recordConversationIngestionConsent(ws, 'openclaw', { decision: 'granted', decidedVia: 'install_default', disclosureVersion: 'g2b-2026-11-12' });
    const result = listPainInboxItems({ workspaceDir: ws, now });
    expect(result.items.find(i => i.id === 'oc:1')).toMatchObject({
      excerpt: 'Please correct this', confidence: 0.61, reasoning: 'Explicit correction', assistantContext: 'Previous answer',
      // Snapshot written before the anchor kind was recorded → the weaker,
      // honest "inferred" label instead of claiming a reference that cannot
      // be proven (F5).
      assistantContextKind: 'inferred',
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(JSON.stringify(result)).not.toContain('[media attached');
    const approved = await admitOwnerApprovedInboxCandidate({ workspaceDir: ws, itemId: 'oc:1', now });
    expect(approved.ok).toBe(true);
    const check = new Database(resolveTrajectoryDbPath(ws));
    const payload = check.prepare('SELECT task_payload_json FROM governance_signal_admissions').get();
    check.close();
    expect(JSON.stringify(payload)).toContain('Please correct this');
    expect(JSON.stringify(payload)).not.toContain('[media attached');
  });

  it('labels an explicitly anchored referenced reply as explicit (F5)', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-02T12:00:00Z');
    const db = new Database(resolveTrajectoryDbPath(ws));
    recordConversationIngestionConsent(ws, 'openclaw', { decision: 'granted', decidedVia: 'install_default', disclosureVersion: 'g2b-2026-11-12' });
    db.prepare(`INSERT INTO signal_confirmations (id,session_id,user_turn_rowid,occurrence_id,excerpt,terms_json,suggested_type,status,resolution,created_at,recent_assistant_turns_json)
      VALUES ('sq-kind', 's', 1, 'occ-kind', '刚才那步不对', '[]','correction','pending','inbox_candidate',?,?)`)
      .run(now.toISOString(),
        JSON.stringify({
          turns: [
            { summary: 'Older turn', referenced: false },
            { summary: 'The turn the Owner pointed back at', referenced: true, anchorReason: 'back_reference_tool_evidence' },
          ],
          verdict: { confidence: 0.6, reason: 'Explicit correction' },
        }));
    db.close();
    const result = listPainInboxItems({ workspaceDir: ws, now });
    expect(result.items.find(i => i.id === 'oc:sq-kind')).toMatchObject({
      excerpt: '刚才那步不对',
      assistantContext: 'The turn the Owner pointed back at',
      assistantContextKind: 'explicit',
    });
  });

  it('returns an already-clean stored excerpt as-is in the list and the admission payload (F6)', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-02T12:00:00Z');
    const db = new Database(resolveTrajectoryDbPath(ws));
    recordConversationIngestionConsent(ws, 'openclaw', { decision: 'granted', decidedVia: 'install_default', disclosureVersion: 'g2b-2026-11-12' });
    // New-style queue rows store the ALREADY CLEANED feedback (the realtime
    // writer excerpts pending.text, not the raw message). The recovery path
    // must leave such an excerpt untouched — cleaning it again must be a
    // no-op, not a mutation.
    db.prepare('INSERT INTO user_turns (id,session_id,turn_index,raw_text,created_at) VALUES (1,\'s\',1,\'这个不对\',?)')
      .run(now.toISOString());
    db.prepare(`INSERT INTO signal_confirmations (id,session_id,user_turn_rowid,occurrence_id,excerpt,terms_json,suggested_type,status,resolution,created_at)
      VALUES ('sq-clean', 's', 1, 'occ-clean', '这个不对', '[]','correction','pending','inbox_candidate',?)`)
      .run(now.toISOString());
    db.close();
    const result = listPainInboxItems({ workspaceDir: ws, now });
    expect(result.items.find(i => i.id === 'oc:sq-clean')).toMatchObject({ excerpt: '这个不对' });
    const approved = await admitOwnerApprovedInboxCandidate({ workspaceDir: ws, itemId: 'oc:sq-clean', now });
    expect(approved.ok).toBe(true);
    const check = new Database(resolveTrajectoryDbPath(ws));
    const payload: unknown = check.prepare('SELECT task_payload_json FROM governance_signal_admissions').get();
    check.close();
    expect(JSON.stringify(payload)).toContain('这个不对');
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
      INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, created_at)
      VALUES ('oc-conf-1', 's-oc', 1, 'occ-1', '这次回复太啰嗦了', '[]', 'correction', 'pending', 'inbox_candidate', '2026-12-02T11:30:00.000Z')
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
      expect(approved.diagnosticianTaskId).toBeTruthy();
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

  it('admits a GSA inbox candidate through canonical ingress and creates its Diagnostician task', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-02T12:00:00.000Z');
    recordConversationIngestionConsent(ws, 'codex', {
      decision: 'granted',
      decidedVia: 'pd_codex_setup',
      disclosureVersion: 'g2b-2026-11-12',
    });
    ingestGovernanceObservations({
      workspaceDir: ws,
      rollout: { hostKind: 'codex', rolloutIdentity: 'r1', rootSessionId: 's-codex' },
      observations: [{
        hostKind: 'codex',
        rolloutIdentity: 'r1',
        rootSessionId: 's-codex',
        hostTurnId: 'u1',
        kind: 'user_turn',
        logicalObservationKey: 'codex|r1|u1',
        visibleText: '别擅自改配置',
        source: 'live_hook',
        completeness: 'complete',
        observedAt: '2026-12-02T11:00:00.000Z',
      }],
      now,
    });

    const db = new Database(resolveTrajectoryDbPath(ws));
    db.prepare(`
      INSERT INTO governance_signal_admissions (
        logical_observation_key, host_kind, rollout_identity, root_session_id,
        signal_kind, decision, reason, task_payload_json, created_at, updated_at
      ) VALUES (?, 'codex', 'r1', 's-codex', 'user_correction', 'inbox_candidate', 'mid_conf', ?, ?, ?)
    `).run(
      'codex|r1|u1',
      JSON.stringify({
        trigger: { text: '别擅自改配置', hostTurnId: 'u1' },
        inbox: { confidence: 0.62, signalKind: 'mid_confidence_correction' },
      }),
      '2026-12-02T11:00:00.000Z',
      '2026-12-02T11:00:00.000Z',
    );
    db.close();

    const approved = await admitOwnerApprovedInboxCandidate({
      workspaceDir: ws,
      itemId: 'gsa:codex|r1|u1',
      ownerNote: 'confirmed frustration',
      now,
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.disposition).toBe('inbox_approved');
      expect(approved.canonicalPainId).toMatch(/^pain_codex_inbox_/);
      expect(approved.diagnosticianTaskId).toBeTruthy();
    }

    const verifyDb = new Database(resolveTrajectoryDbPath(ws), { readonly: true });
    const pain = verifyDb
      .prepare("SELECT source, host_kind, canonical_pain_id FROM pain_events WHERE host_kind = 'codex'")
      .get() as { source: string; host_kind: string; canonical_pain_id: string } | undefined;
    const marker = verifyDb
      .prepare("SELECT decision, diagnostician_task_id FROM governance_signal_admissions WHERE logical_observation_key = 'codex|r1|u1'")
      .get() as { decision: string; diagnostician_task_id: string | null };
    verifyDb.close();
    expect(pain?.source).toBe('mid_confidence_correction');
    expect(marker.decision).toBe('inbox_approved');
    expect(marker.diagnostician_task_id).toBeTruthy();
  });

  it('recovers a stale OpenClaw inbox_approving claim after the canonical pain landed', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-02T12:00:00.000Z');
    const claimedAt = '2026-12-02T11:45:00.000Z';
    const painId = 'pain_openclaw_inbox_crash_resume';
    const taskPayload = {
      canonicalPainId: painId,
      sessionId: 's-oc-crash',
      painType: 'user_frustration',
      source: 'mid_confidence_correction',
      reason: 'owner_approved_inbox:confirmed frustration',
      score: 75,
      hostKind: 'openclaw',
      evidence: [{ sourceRef: 'signal_confirmation:oc-crash-1', note: '这次回复太啰嗦了' }],
      ownerApproval: { claimToken: 'crash-token', claimedAt, confirmationId: 'oc-crash-1' },
    };

    const db = new Database(resolveTrajectoryDbPath(ws));
    db.prepare(`
      INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, created_at)
      VALUES ('oc-crash-1', 's-oc-crash', 11, 'occ-crash-1', '这次回复太啰嗦了', '[]', 'correction', 'pending', 'inbox_approving', '2026-12-02T11:30:00.000Z')
    `).run();
    db.prepare(`
      INSERT INTO governance_signal_admissions (
        logical_observation_key, host_kind, rollout_identity, root_session_id,
        signal_kind, decision, canonical_pain_id, reason, task_payload_json, created_at, updated_at
      ) VALUES ('openclaw:confirmation:oc-crash-1', 'openclaw', 's-oc-crash', 's-oc-crash', 'user_correction', 'inbox_approving', ?, 'inbox_claimed', ?, ?, ?)
    `).run(painId, JSON.stringify(taskPayload), claimedAt, claimedAt);
    db.prepare(`
      INSERT INTO pain_events (session_id, source, score, reason, severity, origin, canonical_pain_id, host_kind, created_at)
      VALUES ('s-oc-crash', 'mid_confidence_correction', 75, 'owner_approved_inbox:confirmed frustration', 'severe', 'host_context_bound', ?, 'openclaw', ?)
    `).run(painId, claimedAt);
    db.close();

    const recovered = await admitOwnerApprovedInboxCandidate({
      workspaceDir: ws,
      itemId: 'oc:oc-crash-1',
      now,
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.disposition).toBe('inbox_approved');
      expect(recovered.canonicalPainId).toBe(painId);
      expect(recovered.diagnosticianTaskId).toBeTruthy();
    }

    const verifyDb = new Database(resolveTrajectoryDbPath(ws), { readonly: true });
    const confirmation = verifyDb
      .prepare("SELECT status, resolution FROM signal_confirmations WHERE id = 'oc-crash-1'")
      .get() as { status: string; resolution: string };
    const marker = verifyDb
      .prepare("SELECT decision, diagnostician_task_id FROM governance_signal_admissions WHERE logical_observation_key = 'openclaw:confirmation:oc-crash-1'")
      .get() as { decision: string; diagnostician_task_id: string | null };
    verifyDb.close();
    expect(confirmation).toEqual({ status: 'confirmed', resolution: 'inbox_approved' });
    expect(marker.decision).toBe('inbox_approved');
    expect(marker.diagnostician_task_id).toBeTruthy();
  });

  it('reverts a stale OpenClaw inbox_approving claim when no canonical pain landed, then re-admits it', async () => {
    const ws = makeWorkspace();
    const now = new Date('2026-12-02T12:00:00.000Z');
    const claimedAt = '2026-12-02T11:45:00.000Z';
    const claimPayload = {
      signalKind: 'mid_confidence_correction',
      excerpt: '这次回复太啰嗦了',
      ownerApproval: { claimToken: 'lost-token', claimedAt, confirmationId: 'oc-crash-2' },
    };

    const db = new Database(resolveTrajectoryDbPath(ws));
    db.prepare(`
      INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, created_at)
      VALUES ('oc-crash-2', 's-oc-crash-2', 12, 'occ-crash-2', '这次回复太啰嗦了', '[]', 'correction', 'pending', 'inbox_approving', '2026-12-02T11:30:00.000Z')
    `).run();
    db.prepare(`
      INSERT INTO governance_signal_admissions (
        logical_observation_key, host_kind, rollout_identity, root_session_id,
        signal_kind, decision, canonical_pain_id, reason, task_payload_json, created_at, updated_at
      ) VALUES ('openclaw:confirmation:oc-crash-2', 'openclaw', 's-oc-crash-2', 's-oc-crash-2', 'user_correction', 'inbox_approving', NULL, 'inbox_claimed', ?, ?, ?)
    `).run(JSON.stringify(claimPayload), claimedAt, claimedAt);
    db.close();

    const admitted = await admitOwnerApprovedInboxCandidate({
      workspaceDir: ws,
      itemId: 'oc:oc-crash-2',
      ownerNote: 'confirmed frustration',
      now,
    });
    expect(admitted.ok).toBe(true);
    if (admitted.ok) {
      expect(admitted.disposition).toBe('inbox_approved');
      expect(admitted.canonicalPainId).toMatch(/^pain_openclaw_inbox_/);
      expect(admitted.diagnosticianTaskId).toBeTruthy();
    }

    const verifyDb = new Database(resolveTrajectoryDbPath(ws), { readonly: true });
    const painCount = verifyDb
      .prepare("SELECT COUNT(*) AS count FROM pain_events WHERE host_kind = 'openclaw'")
      .get() as { count: number };
    verifyDb.close();
    expect(painCount.count).toBe(1);
  });

  it('fails closed instead of trusting a malformed SQLite inbox row', async () => {
    const ws = makeWorkspace();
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
      ) VALUES (?, 'codex', 'r1', 's-codex', 'user_correction', 'inbox_candidate', ?, ?, '2026-12-02T11:00:00.000Z', '2026-12-02T11:00:00.000Z')
    `).run('codex|r1|malformed', Buffer.from('not-a-string'), JSON.stringify({ trigger: { text: 'x' } }));
    db.close();

    const result = await admitOwnerApprovedInboxCandidate({
      workspaceDir: ws,
      itemId: 'gsa:codex|r1|malformed',
      now: new Date('2026-12-02T12:00:00.000Z'),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('gsa_inbox_row_malformed');
      expect(result.nextAction).toContain('governance_signal_admissions');
    }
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
      INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, created_at)
      VALUES ('oc-rev-1', 's-oc', 2, 'occ-2', 'revoked excerpt', '[]', 'correction', 'pending', 'inbox_candidate', '2026-12-09T12:00:00.000Z')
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

describe('Pain Inbox snooze', () => {
  const nowIso = '2026-12-08T12:00:00.000Z';
  const createdAt = '2026-12-02T12:00:00.000Z';
  const snoozedUntil = '2026-12-15T12:00:00.000Z';

  function seedThreeHosts(workspaceDir: string): [string, string, string] {
    recordConversationIngestionConsent(workspaceDir, 'codex', {
      decision: 'granted', decidedVia: 'pd_codex_setup', disclosureVersion: 'g2b-2026-11-12',
    });
    recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
      decision: 'granted', decidedVia: 'pd_console', disclosureVersion: 'wb-v1-2026-12-02',
    });
    const db = new Database(resolveTrajectoryDbPath(workspaceDir));
    try {
      const insertGsa = db.prepare(`
        INSERT INTO governance_signal_admissions (
          logical_observation_key, host_kind, rollout_identity, root_session_id,
          signal_kind, decision, task_payload_json, created_at, updated_at
        ) VALUES (?, ?, 'rollout', 'session', 'user_correction', 'inbox_candidate', '{}', ?, ?)
      `);
      const gsaIds = ['codex', 'workbuddy'].map((host) => {
        const key = `${host}|rollout|turn`;
        insertGsa.run(key, host, createdAt, createdAt);
        return `gsa:${key}`;
      });
      db.prepare(`
        INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id,
          excerpt, terms_json, suggested_type, status, resolution, created_at)
        VALUES ('oc-snooze', 's-oc', 1, 'occ-snooze', 'Correction', '[]', 'correction', 'pending', 'inbox_candidate', ?)
      `).run(createdAt);
      return ['oc:oc-snooze', gsaIds[0]!, gsaIds[1]!];
    } finally {
      db.close();
    }
  }

  it('keeps legacy reads read-only and resurfaces all three sources at the exact due time, including after original TTL', () => {
    const workspaceDir = makeWorkspace();
    const ids = seedThreeHosts(workspaceDir);
    const list = (at: string, includeSnoozed = false) =>
      listPainInboxItems({ workspaceDir, now: new Date(at), includeSnoozed });
    expect(list(nowIso)).toMatchObject({ total: 3, snoozedCount: 0, items: Array.from({ length: 3 }, () => expect.objectContaining({ snoozedUntil: null })) });
    const db = new Database(resolveTrajectoryDbPath(workspaceDir), { readonly: true });
    try {
      const schema = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE name IN ('signal_confirmations', 'governance_signal_admissions') ORDER BY name").all();
      const originalSchema = schema();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='pain_inbox_snoozes'").get()).toBeUndefined();
      for (const itemId of ids) {
        expect(snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso: snoozedUntil }))
          .toEqual({ ok: true, disposition: 'snoozed', itemId, snoozedUntil });
      }
      expect(schema()).toEqual(originalSchema);
      expect(() => applyTrajectorySchemaBase(db)).not.toThrow();
    } finally {
      db.close();
    }
    expect(list(nowIso)).toMatchObject({ items: [], total: 0, snoozedCount: 3 });
    expect(list(nowIso, true)).toMatchObject({ total: 3, snoozedCount: 3 });
    expect(listPainInboxItems({ workspaceDir, now: new Date(nowIso), hostFilter: 'codex' })).toMatchObject({ total: 0, snoozedCount: 1 });

    for (const at of ['2026-12-10T12:00:00.000Z', snoozedUntil]) {
      expect(expireStalePainInboxItems({ workspaceDir, now: new Date(at) }))
        .toEqual({ ok: true, expiredGsa: 0, expiredOpenClaw: 0 });
    }
    expect(list(snoozedUntil)).toMatchObject({ total: 3, snoozedCount: 0, byHost: { openclaw: 1, codex: 1, workbuddy: 1 } });
    for (const item of list(snoozedUntil).items) {
      expect(item).toMatchObject({ snoozedUntil: null, createdAt, expiresAt: '2026-12-16T12:00:00.000Z' });
    }
    expect(expireStalePainInboxItems({ workspaceDir, now: new Date('2026-12-16T12:00:00.000Z') }))
      .toEqual({ ok: true, expiredGsa: 2, expiredOpenClaw: 1 });
    expect(list('2026-12-16T12:00:00.000Z', true)).toMatchObject({ items: [], snoozedCount: 0 });
  });

  it('keeps a genuine v3 inbox readable and preserves its official v4 migration', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-snooze-v3-'));
    tempDirs.push(workspaceDir);
    fs.mkdirSync(path.join(workspaceDir, '.state'));
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    const db = new Database(dbPath);
    const itemId = 'oc:oc-v3';
    try {
      db.exec(TRAJECTORY_V3_BASELINE_SCHEMA_SQL);
      db.prepare('INSERT INTO schema_version(version) VALUES (3)').run();
      db.prepare(`INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id,
        excerpt, terms_json, suggested_type, status, resolution, created_at)
        VALUES ('oc-v3', 's-oc', 1, 'occ-v3', 'Correction', '[]', 'correction', 'pending', 'inbox_candidate', ?)`)
        .run(createdAt);
      expect(listPainInboxItems({ workspaceDir, now: new Date(nowIso) }))
        .toMatchObject({ total: 1, items: [{ id: itemId, snoozedUntil: null }] });
      const bytesBefore = fs.readFileSync(dbPath);
      for (const result of [
        snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso: snoozedUntil }),
        unsnoozePainInboxCandidate({ workspaceDir, itemId, nowIso }),
      ]) {
        expect(result).toMatchObject({ ok: false, reason: 'inbox_snooze_schema_incompatible', nextAction: expect.any(String) });
      }
      expect(fs.readFileSync(dbPath)).toEqual(bytesBefore);
      const backupPath = path.join(workspaceDir, 'trajectory-v3-backup.db');
      fs.copyFileSync(dbPath, backupPath);
      const backupDb = new Database(backupPath, { readonly: true });
      try {
        expect(migrateTrajectorySchemaV3ToV4(db, { backupDb })).toEqual({ status: 'migrated', from: 3, to: 4 });
      } finally {
        backupDb.close();
      }
      expect(snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso: snoozedUntil }))
        .toMatchObject({ ok: true, disposition: 'snoozed' });
    } finally {
      db.close();
    }
  });

  it('prunes old reminder metadata on an owner write but retains active and recently due reminders', () => {
    const workspaceDir = makeWorkspace();
    const [openclaw, codex, workbuddy] = seedThreeHosts(workspaceDir);
    const soon = '2026-12-08T13:00:00.000Z';
    const later = '2026-12-09T12:00:00.000Z';
    for (const [itemId, snoozedUntilIso] of [[openclaw, soon], [codex, later], [workbuddy, snoozedUntil]] as const) {
      expect(snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso }))
        .toMatchObject({ ok: true, disposition: 'snoozed' });
    }
    // OpenClaw is past its reminder review window, Codex is due but still
    // in its review window, and WorkBuddy is actively deferred.
    const writeAt = '2026-12-09T13:00:00.000Z';
    expect(unsnoozePainInboxCandidate({ workspaceDir, itemId: codex, nowIso: writeAt }))
      .toMatchObject({ ok: true, disposition: 'unsnoozed' });
    const db = new Database(resolveTrajectoryDbPath(workspaceDir), { readonly: true });
    try {
      expect(db.prepare('SELECT item_id AS id, snoozed_until AS until FROM pain_inbox_snoozes ORDER BY id').all())
        .toEqual([{ id: codex, until: null }, { id: workbuddy, until: snoozedUntil }]);
      expect(db.prepare("SELECT status, resolution FROM signal_confirmations WHERE id = 'oc-snooze'").get())
        .toEqual({ status: 'pending', resolution: 'inbox_candidate' });
    } finally {
      db.close();
    }
  });

  it('restores immediately after original TTL and does not move the deadline on a repeat unsnooze', () => {
    const workspaceDir = makeWorkspace();
    const [itemId] = seedThreeHosts(workspaceDir);
    snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso: snoozedUntil });
    const resumeAt = '2026-12-12T12:00:00.000Z';
    expect(unsnoozePainInboxCandidate({ workspaceDir, itemId, nowIso: resumeAt }))
      .toEqual({ ok: true, disposition: 'unsnoozed', itemId });
    expect(unsnoozePainInboxCandidate({ workspaceDir, itemId, nowIso: '2026-12-12T18:00:00.000Z' }))
      .toEqual({ ok: true, disposition: 'unsnoozed', itemId });
    expect(listPainInboxItems({ workspaceDir, now: new Date(resumeAt) })).toMatchObject({
      snoozedCount: 0, items: [expect.objectContaining({ id: itemId, snoozedUntil: null, expiresAt: '2026-12-13T12:00:00.000Z' })],
    });
  });

  it('allows real approval and dismissal during snooze, then refuses further snooze or restore', async () => {
    const workspaceDir = makeWorkspace();
    const [approveId, dismissId] = seedThreeHosts(workspaceDir);
    for (const itemId of [approveId, dismissId]) {
      expect(snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso: snoozedUntil }))
        .toMatchObject({ disposition: 'snoozed' });
    }
    const now = new Date('2026-12-10T12:00:00.000Z');
    expect(await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: approveId, now }))
      .toMatchObject({ disposition: 'inbox_approved', canonicalPainId: expect.any(String), diagnosticianTaskId: expect.any(String) });
    expect(dismissPainInboxCandidate({ workspaceDir, itemId: dismissId, now }))
      .toMatchObject({ disposition: 'inbox_dismissed' });
    for (const itemId of [approveId, dismissId]) {
      expect(snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso: snoozedUntil }))
        .toEqual({ ok: true, disposition: 'already_resolved', itemId });
      expect(unsnoozePainInboxCandidate({ workspaceDir, itemId, nowIso }))
        .toEqual({ ok: true, disposition: 'already_resolved', itemId });
    }
    expect(listPainInboxItems({ workspaceDir, now, includeSnoozed: true })).toMatchObject({ items: [], snoozedCount: 0 });
  });

  it('does not expose snoozed data after consent is revoked', () => {
    const workspaceDir = makeWorkspace();
    seedThreeHosts(workspaceDir);
    const itemId = 'gsa:workbuddy|rollout|turn';
    expect(snoozePainInboxCandidate({ workspaceDir, itemId, nowIso, snoozedUntilIso: snoozedUntil }))
      .toMatchObject({ disposition: 'snoozed' });
    recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
      decision: 'revoked', decidedVia: 'pd_console', disclosureVersion: 'wb-v1-2026-12-02',
    });
    expect(listPainInboxItems({ workspaceDir, hostFilter: 'workbuddy', now: new Date(nowIso), includeSnoozed: true }))
      .toMatchObject({ total: 0, items: [], snoozedCount: 0 });
    expect(unsnoozePainInboxCandidate({ workspaceDir, itemId, nowIso })).toMatchObject({ disposition: 'not_found' });
  });

  it.each(['2026-12-08', '2026-12-08T12:59:59Z', '2026-12-01T12:00:00Z', '2027-01-08T12:00:00Z', '2026-12-32T12:00:00Z'])
    ('rejects an invalid or out-of-range deadline (%s)', (snoozedUntilIso) => {
      expect(snoozePainInboxCandidate({ workspaceDir: makeWorkspace(), itemId: 'oc:missing', nowIso, snoozedUntilIso }))
        .toMatchObject({ ok: false, reason: 'invalid_snooze_time' });
    });
});
