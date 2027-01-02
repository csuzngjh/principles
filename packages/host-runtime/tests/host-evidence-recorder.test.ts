import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '@principles/core/runtime';
import {
  resolveHostEvidenceOccurredAt,
  recordHostPromptDeliveryEvidence,
  recordHostEnforcementEvidence,
  type HostEvidenceAdapterProfile,
} from '../src/host-evidence-recorder.js';

const dirs: string[] = [];
function mkWorkspace(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-host-ev-'));
  dirs.push(root);
  return root;
}

function seedActivation(root: string): void {
  const conn = new SqliteConnection(root);
  try {
    const db = conn.getDb();
    const now = '2026-10-01T00:00:00Z';
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id,
                validation_status, content_json, created_at, updated_at)
                VALUES ('art-hr', 'principle', 'task-hr', 'princ-hr', 'validated', ?, ?, ?)`)
      .run(JSON.stringify({ principleId: 'princ-hr', text: '删除类操作必须先确认目标' }), now, now);
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at)
                VALUES ('act-hr', 'idem-hr', 'art-hr', 'prompt', 'prompt_activate', 'ledger://princ-hr', ?)`)
      .run(now);
  } finally {
    conn.close();
  }
}

function readEvidenceRows(root: string): { record_kind: string; observation_key: string; occurred_at: string | null; recorded_at: string; payload_json: string }[] {
  const conn = new SqliteConnection({ workspaceDir: root, readonly: true, bootstrapIfMissing: false });
  try {
    return conn.getDb()
      .prepare('SELECT record_kind, observation_key, occurred_at, recorded_at, payload_json FROM intervention_evidence_records ORDER BY record_kind')
      .all() as { record_kind: string; observation_key: string; occurred_at: string | null; recorded_at: string; payload_json: string }[];
  } finally {
    conn.close();
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const TEST_PROFILE: HostEvidenceAdapterProfile = {
  hostKind: 'workbuddy',
  sourceKind: 'workbuddy_pd_hook_event_log',
  sourceLocatorPrefix: 'workbuddy-pd-hook-event-log',
  adapterVersion: 'workbuddy-adapter@0.1.0',
  capabilityDeclarations: () => [
    {
      hostKind: 'workbuddy',
      capability: 'agent_context_delivery',
      status: 'supported',
      adapterVersion: 'workbuddy-adapter@0.1.0',
      channel: 'pd-hook:UserPromptSubmit',
      maxConfirmation: 'submitted',
      note: 'test fixture',
    },
  ],
  appendDegradedLabel: 'workbuddy',
  promptSkippedLabel: 'workbuddy prompt delivery',
  enforcementSkippedLabel: 'workbuddy deny chain',
};

describe('host-evidence-recorder', () => {
  describe('resolveHostEvidenceOccurredAt', () => {
    it('returns undefined when raw timestamp is absent or invalid', () => {
      expect(resolveHostEvidenceOccurredAt(undefined, '2027-01-01T00:05:00.000Z')).toBeUndefined();
      expect(resolveHostEvidenceOccurredAt('not-a-date', '2027-01-01T00:05:00.000Z')).toBeUndefined();
    });

    it('normalizes valid timestamps that precede or equal recordedAt', () => {
      expect(resolveHostEvidenceOccurredAt('2027-01-01T00:01:00Z', '2027-01-01T00:05:00.000Z'))
        .toBe('2027-01-01T00:01:00.000Z');
    });

    it('clamps future timestamps to recordedAt so occurredAt never exceeds recordedAt', () => {
      expect(resolveHostEvidenceOccurredAt('2027-01-01T00:10:00.000Z', '2027-01-01T00:05:00.000Z'))
        .toBe('2027-01-01T00:05:00.000Z');
    });
  });

  describe('recordHostPromptDeliveryEvidence persistence', () => {
    it('persists submitted/attempted delivery with clamped occurredAt and stays idempotent on replay', () => {
      const root = mkWorkspace();
      seedActivation(root);
      const warns: string[] = [];

      recordHostPromptDeliveryEvidence({
        profile: TEST_PROFILE,
        workspaceDir: root,
        sessionId: 'sess-wb-1',
        turnId: 'gen-1',
        occurredAt: '2026-10-01T00:05:00Z',
        injected: [{ principleId: 'princ-hr', activationId: 'act-hr', artifactId: 'art-hr' }],
        warn: (m) => warns.push(m),
      });
      // Replay same observation — must remain idempotent with 1 row.
      recordHostPromptDeliveryEvidence({
        profile: TEST_PROFILE,
        workspaceDir: root,
        sessionId: 'sess-wb-1',
        turnId: 'gen-1',
        occurredAt: '2026-10-01T00:05:00Z',
        injected: [{ principleId: 'princ-hr', activationId: 'act-hr', artifactId: 'art-hr' }],
        warn: (m) => warns.push(m),
      });

      expect(warns).toEqual([]);
      const rows = readEvidenceRows(root);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.record_kind).toBe('delivery');
      expect(rows[0]?.observation_key).toBe('workbuddy|delivery|agent_context|sess-wb-1|gen-1|act-hr');
      expect(rows[0]?.occurred_at).toBe('2026-10-01T00:05:00.000Z');
      expect(Date.parse(rows[0]!.occurred_at!)).toBeLessThanOrEqual(Date.parse(rows[0]!.recorded_at));
    });
  });

  describe('recordHostEnforcementEvidence', () => {
    it('persists the 4-observation atomic enforcement chain for an attributed deny', () => {
      const root = mkWorkspace();
      seedActivation(root);
      const warns: string[] = [];

      recordHostEnforcementEvidence({
        profile: TEST_PROFILE,
        workspaceDir: root,
        sessionId: 'sess-wb-2',
        toolCallId: 'call-99',
        toolName: 'Write',
        activationId: 'act-hr',
        principleId: 'princ-hr',
        action: 'tool_blocked',
        enforcementBoundary: 'workbuddy_permission_decision_encoded_p02_verified',
        actionSummary: 'Write denied by rule rule-1',
        resultSummary: 'deny encoded to WorkBuddy permission decision',
        observationSummary: 'rule rule-1 denied Write',
        warn: (m) => warns.push(m),
        missingToolCallIdWarn: '[PD:Evidence] skipped: missing toolCallId',
      });

      expect(warns).toEqual([]);
      const rows = readEvidenceRows(root);
      expect(rows.map((r) => r.record_kind)).toEqual(['application', 'behavior_episode', 'delivery', 'effect']);
    });

    it('skips cleanly and emits missingAttributionInfo when attribution is absent', () => {
      const infos: string[] = [];
      const warns: string[] = [];
      recordHostEnforcementEvidence({
        profile: TEST_PROFILE,
        workspaceDir: '/nonexistent',
        toolCallId: 'call-1',
        toolName: 'exec',
        action: 'tool_blocked',
        enforcementBoundary: 'test_boundary',
        actionSummary: 'exec denied',
        resultSummary: 'denied',
        observationSummary: 'denied exec',
        info: (m) => infos.push(m),
        warn: (m) => warns.push(m),
        missingAttributionInfo: '[PD:Evidence] skipped: missing attribution',
        missingToolCallIdWarn: '[PD:Evidence] skipped: missing toolCallId',
      });
      expect(infos).toEqual(['[PD:Evidence] skipped: missing attribution']);
      expect(warns).toEqual([]);
    });

    it('skips cleanly and emits missingToolCallIdWarn when toolCallId is blank', () => {
      const warns: string[] = [];
      recordHostEnforcementEvidence({
        profile: TEST_PROFILE,
        workspaceDir: '/nonexistent',
        toolCallId: '   ',
        toolName: 'exec',
        activationId: 'act-1',
        principleId: 'p-1',
        action: 'tool_blocked',
        enforcementBoundary: 'test_boundary',
        actionSummary: 'exec denied',
        resultSummary: 'denied',
        observationSummary: 'denied exec',
        warn: (m) => warns.push(m),
        missingToolCallIdWarn: '[PD:Evidence] skipped: missing toolCallId',
      });
      expect(warns).toEqual(['[PD:Evidence] skipped: missing toolCallId']);
    });
  });
});
