import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '../trajectory-schema.js';
import { closeObservationOpportunity, recordObservationOpportunity } from '../forward-evidence.js';
import {
  FORWARD_AUTHORIZATION_SCHEMA,
  FORWARD_REAL_SCOPE,
  FORWARD_OBSERVATION_DISABLED_ENV,
  forwardObservationCloseRuleApproved,
  forwardObservationScopeAuthorized,
  forwardObservationWorkspaceDigest,
  inspectForwardObservationAuthorization,
} from '../forward-observation-scope.js';

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-real-auth-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  return dir;
}

function writeAuthorization(workspaceDir: string, value: Record<string, unknown>): void {
  fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'), `${JSON.stringify(value, null, 2)}\n`);
}

function realAuthorization(workspaceDir: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: false,
    scope: FORWARD_REAL_SCOPE,
    decisionId: 'E1-D01-test-decision',
    purpose: 'bounded E1 quality pilot fixture',
    workspaceDigest: forwardObservationWorkspaceDigest(workspaceDir),
    hostKinds: ['codex'],
    effectiveAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('forward observation real authorization scope', () => {
  it('authorizes only the approved host inside the validity window', () => {
    const dir = workspace();
    try {
      writeAuthorization(dir, realAuthorization(dir));
      expect(inspectForwardObservationAuthorization(dir, 'codex')).toMatchObject({
        ok: true,
        mode: 'real_pilot',
        decisionId: 'E1-D01-test-decision',
      });
      expect(forwardObservationScopeAuthorized(dir, 'codex')).toBe(true);
      expect(forwardObservationScopeAuthorized(dir, 'workbuddy')).toBe(false);
      expect(forwardObservationScopeAuthorized(dir)).toBe(false);
      expect(inspectForwardObservationAuthorization(dir, 'workbuddy').reason).toBe('host_not_in_authorized_scope');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not restore an old observation generation when identical bytes are authorized again', () => {
    const dir = workspace();
    try {
      const authorization = realAuthorization(dir);
      writeAuthorization(dir, authorization);
      const original = inspectForwardObservationAuthorization(dir, 'codex').generationDigest;
      expect(original).toMatch(/^[a-f0-9]{64}$/);
      expect(inspectForwardObservationAuthorization(dir, 'codex').generationDigest).toBe(original);
      expect(inspectForwardObservationAuthorization(dir, 'workbuddy').generationDigest).toBeUndefined();

      writeAuthorization(dir, { ...authorization, withdrawnAt: '2026-01-02T00:00:00.000Z' });
      expect(inspectForwardObservationAuthorization(dir, 'codex')).toMatchObject({ ok: false, reason: 'authorization_withdrawn' });
      expect(inspectForwardObservationAuthorization(dir, 'codex').generationDigest).toBeUndefined();
      const replacement = path.join(dir, '.state', 'replacement-test-fixture.json');
      fs.writeFileSync(replacement, `${JSON.stringify(authorization, null, 2)}\n`);
      fs.renameSync(replacement, path.join(dir, '.state', 'forward-observation-authorization.json'));
      expect(inspectForwardObservationAuthorization(dir, 'codex').generationDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(inspectForwardObservationAuthorization(dir, 'codex').generationDigest).not.toBe(original);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults to local single-owner mode when absent or expired, and fails closed for disabled, copied, not-yet-effective, withdrawn, and malformed real authorizations', () => {
    const dir = workspace();
    const copied = workspace();
    try {
      expect(inspectForwardObservationAuthorization(dir, 'codex')).toMatchObject({
        ok: true,
        mode: 'local_owner_default',
        reason: 'local_owner_default_enabled',
      });

      const disabledMarker = path.join(dir, '.state', 'forward-observation-disabled');
      fs.writeFileSync(disabledMarker, '1\n');
      expect(inspectForwardObservationAuthorization(dir, 'codex')).toMatchObject({
        ok: false,
        mode: 'disabled',
        reason: 'local_forward_observation_disabled',
      });
      fs.rmSync(disabledMarker);

      const valid = realAuthorization(dir);
      writeAuthorization(copied, valid);
      expect(forwardObservationScopeAuthorized(copied, 'codex')).toBe(false);
      expect(inspectForwardObservationAuthorization(copied, 'codex').reason).toBe('workspace_digest_mismatch');

      writeAuthorization(dir, realAuthorization(dir, { closeRules: [{ ruleId: 'real-close-rule.v1', closeEvidenceKinds: ['host_close_exact'], painSettlement: 'close_boundary' }], expiresAt: '2000-01-01T00:00:00.000Z' }));
      expect(forwardObservationCloseRuleApproved({ workspaceDir: dir, ruleId: 'real-close-rule.v1', closeEvidenceKind: 'host_close_exact', hostKind: 'codex' })).toBe(false);
      expect(inspectForwardObservationAuthorization(dir, 'codex')).toMatchObject({
        ok: true,
        mode: 'local_owner_default',
        reason: 'expired_pilot_fallback_local_owner',
      });

      writeAuthorization(dir, realAuthorization(dir, { effectiveAt: '2099-01-01T00:00:00.000Z', expiresAt: '2099-01-02T00:00:00.000Z' }));
      expect(inspectForwardObservationAuthorization(dir, 'codex').reason).toBe('authorization_not_yet_effective');

      writeAuthorization(dir, realAuthorization(dir, { withdrawnAt: '2026-01-02T00:00:00.000Z' }));
      expect(inspectForwardObservationAuthorization(dir, 'codex').reason).toBe('authorization_withdrawn');

      writeAuthorization(dir, realAuthorization(dir, { decisionId: '' }));
      expect(inspectForwardObservationAuthorization(dir, 'codex').reason).toBe('decision_id_required');

      writeAuthorization(dir, realAuthorization(dir, { hostKinds: ['not-a-host'] }));
      expect(inspectForwardObservationAuthorization(dir, 'codex').reason).toBe('host_kinds_invalid');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(copied, { recursive: true, force: true });
    }
  });

  it('rejects synthetic-looking fields in real authorization and malformed close rules', () => {
    const dir = workspace();
    try {
      writeAuthorization(dir, realAuthorization(dir, { nonce: '0123456789abcdef' }));
      expect(inspectForwardObservationAuthorization(dir, 'codex').reason).toBe('unexpected_or_missing_real_fields');
      writeAuthorization(dir, realAuthorization(dir, {
        closeRules: [{ ruleId: 'bad', closeEvidenceKinds: [], painSettlement: 'close_boundary' }],
      }));
      expect(inspectForwardObservationAuthorization(dir, 'codex').reason).toBe('close_rules_invalid');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses real authorization to approve only explicit close rules and still never emits confirmed Non-Pain', () => {
    const dir = workspace();
    const db = new Database(':memory:');
    try {
      applyTrajectorySchemaBase(db);
      writeAuthorization(dir, realAuthorization(dir, {
        closeRules: [{ ruleId: 'real-close-rule.v1', closeEvidenceKinds: ['host_close_exact'], painSettlement: 'close_boundary' }],
      }));
      expect(forwardObservationCloseRuleApproved({ workspaceDir: dir, ruleId: 'real-close-rule.v1', closeEvidenceKind: 'host_close_exact', hostKind: 'codex' })).toBe(true);
      expect(forwardObservationCloseRuleApproved({ workspaceDir: dir, ruleId: 'real-close-rule.v1', closeEvidenceKind: 'host_close_exact', hostKind: 'workbuddy' })).toBe(false);
      process.env[FORWARD_OBSERVATION_DISABLED_ENV] = '1';
      try { expect(forwardObservationCloseRuleApproved({ workspaceDir: dir, ruleId: 'real-close-rule.v1', closeEvidenceKind: 'host_close_exact', hostKind: 'codex' })).toBe(false); } finally { delete process.env[FORWARD_OBSERVATION_DISABLED_ENV]; }
      const created = recordObservationOpportunity(db, {
        hostKind: 'codex', sessionId: 's1', turnId: 't1', toolCallId: 'call-1', toolName: 'Read', params: {}, preReceivedAt: '2026-01-01T00:00:00.000Z',
      });
      const closed = closeObservationOpportunity(db, {
        hostKind: 'codex', sessionId: 's1', turnId: 't1', toolCallId: 'call-1', closeEvidenceKind: 'host_close_exact', workspaceDir: dir, closeRuleId: 'real-close-rule.v1',
      });
      expect(closed.status).toBe('closed');
      const row = db.prepare('SELECT close_state, behavior_classification FROM observation_opportunities WHERE opportunity_id = ?').get(created.opportunityId) as Record<string, unknown>;
      expect(row).toMatchObject({ close_state: 'CLOSED', behavior_classification: 'NO_PAIN_SIGNAL' });
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
