import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RuleHostWriter } from '../writers/rule-host-writer.js';
import { SqliteActivationSafetyStore } from '../sqlite-activation-safety-store.js';
import { SqliteActivationStateStore } from '../sqlite-activation-state-store.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import type { PIArtifactSnapshot } from '../activation-types.js';
import type { PromotionCommitInput } from '../rulecode-owner-decision-service.js';

const ENFORCEMENT = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;

function policy(): Record<string, unknown> {
  return {
    version: 2,
    principleId: 'P-1', appliesTo: ['write'],
    trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
    obligation: { label: 'Verify before editing', acts: ['verify'], customChecks: [], freshAfter: 'session', scope: { enforce: false }, requireEvidenceCrossCheck: false },
    suggestedEnforcement: ENFORCEMENT,
    extraExemptPrefixes: [],
    messages: { why: 'Edits need verification.' },
    tests: [
      { id: 'source-1', origin: 'source', description: 'source', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'pos-1', origin: 'positive', description: 'positive', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'pos-2', origin: 'positive', description: 'positive two', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'neg-1', origin: 'negative', description: 'negative', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
      { id: 'neg-2', origin: 'negative', description: 'negative two', facts: { 'action.kind': 'execute' }, expect: 'no_trigger' },
    ],
  };
}

function content(extra?: (value: Record<string, unknown>) => void): string {
  const value: Record<string, unknown> = { ruleId: 'rule-1', rulePolicy: policy(), factCatalogVersion: 1, actRegistryVersion: 1 };
  extra?.(value);
  return JSON.stringify(value);
}

function artifact(contentJson = content()): PIArtifactSnapshot {
  return { artifactId: 'artifact-1', artifactKind: 'rule', sourceTaskId: 'task-1', lineageArtifactIds: [], validationStatus: 'validated', contentJson, createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z' };
}

describe('RulePolicy activation admission', () => {
  const writer = new RuleHostWriter({ gateDeps: { evaluateInSandbox: () => { throw new Error('policy artifacts must not enter the JavaScript sandbox'); } } });
  it('admits a valid declarative policy without implementationCode', async () => {
    await expect(writer.canActivate(artifact())).resolves.toEqual({ ok: true, riskLevel: 'high' });
  });
  it('fails closed when an embedded policy test disagrees with the trigger', async () => {
    const result = await writer.canActivate(artifact(content(value => {
      const wrapper = value.rulePolicy as { tests: { facts: Record<string, unknown> }[] };
      const [first] = wrapper.tests; if (first !== undefined) first.facts = { 'action.kind': 'read' };
    })));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('policy_test_failed:source-1') });
  });
});

describe('RulePolicy Owner enforcement commit', () => {
  function workspace() {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-promote-'));
    const connection = new SqliteConnection({ workspaceDir });
    const db = connection.getDb();
    db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES ('artifact-1', 'rule', 'task-1', '[]', 'validated', ?, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')").run(content());
    return { workspaceDir, connection };
  }
  function commitInput(enforcement?: typeof ENFORCEMENT): PromotionCommitInput {
    return {
      decision: {
        decisionId: 'decision-1', subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
        decision: 'promote_live', principal: { kind: 'configured_owner', ownerId: 'owner-1' }, authentication: { method: 'cli_owner_credential', credentialId: 'credential-1' },
        reasonCode: 'owner_accepts_shadow_evidence', note: 'reviewed', evidenceSnapshotId: 'snapshot-1', ...(enforcement ? { enforcement } : {}), decidedAt: '2026-12-06T01:00:00.000Z',
      },
      evidenceSnapshot: {
        snapshotId: 'snapshot-1', snapshotDigest: 'sha256:snapshot', artifactDigest: 'sha256:artifact', lineageRefs: [], hostRuntimeVersion: 'test', safetyGateResults: [],
        shadowSummary: { observed: 20, matched: 1, wouldBlock: 1, wouldAllow: 19, requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 0, firstObservedAt: null, lastObservedAt: null },
        configurationVersion: 'config', redaction: { version: 'redaction', rawParametersStored: false }, createdAt: '2026-12-06T01:00:00.000Z',
      },
      readinessEvaluationId: 'readiness-1', evidenceSnapshotDigest: 'sha256:snapshot', expectedControlVersion: 1, idempotencyKey: 'promote-1',
    };
  }
  async function seed(connection: SqliteConnection) {
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId: 'activation-1', idempotencyKey: 'activation-1-key', artifactId: 'artifact-1', channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: 'impl://rule-1', activatedAt: '2026-12-06T00:30:00.000Z', deactivatedAt: null,
    });
  }
  it('refuses a RulePolicy promotion without the Owner enforcement decision', async () => {
    const env = workspace(); await seed(env.connection);
    await expect(new SqliteActivationSafetyStore(env.connection).commitPromotion(commitInput())).rejects.toThrow(/requires the Owner enforcement/);
    expect(env.connection.getDb().prepare('SELECT COUNT(*) AS n FROM activation_decisions').get()).toEqual({ n: 0 });
    env.connection.close(); fs.rmSync(env.workspaceDir, { recursive: true, force: true });
  });
  it('writes enforcement_json atomically in the real promotion commit', async () => {
    const env = workspace(); await seed(env.connection);
    await new SqliteActivationSafetyStore(env.connection).commitPromotion(commitInput(ENFORCEMENT));
    expect(env.connection.getDb().prepare('SELECT enforcement_json FROM activation_decisions WHERE decision_id = ?').get('decision-1')).toEqual({ enforcement_json: JSON.stringify(ENFORCEMENT) });
    env.connection.close(); fs.rmSync(env.workspaceDir, { recursive: true, force: true });
  });
});
