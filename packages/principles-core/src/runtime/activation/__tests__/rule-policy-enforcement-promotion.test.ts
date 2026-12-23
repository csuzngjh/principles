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
import { validPolicyArtifact } from '../../internalization/__tests__/policy-artifact-test-fixture.js';

const ENFORCEMENT = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 } as const;

function content(extra?: (value: Record<string, unknown>) => void): string {
  const value = JSON.parse(JSON.stringify(validPolicyArtifact())) as Record<string, unknown>;
  extra?.(value);
  return JSON.stringify(value);
}

function artifact(contentJson = content()): PIArtifactSnapshot {
  return { artifactId: 'artifact-1', artifactKind: 'rule', sourceTaskId: 'task-1', lineageArtifactIds: [], validationStatus: 'validated', contentJson, createdAt: '2026-12-06T00:00:00.000Z', updatedAt: '2026-12-06T00:00:00.000Z' };
}

describe('RulePolicy activation admission', () => {
  const writer = new RuleHostWriter();
  it('admits a valid declarative policy without implementationCode', async () => {
    await expect(writer.canActivate(artifact())).resolves.toEqual({ ok: true, riskLevel: 'critical' });
  });
  it('rejects a schema-valid communicate policy while production admission remains closed', async () => {
    const result = await writer.canActivate(artifact(content(value => {
      const wrapper = value.rulePolicy as { appliesTo: string[] };
      wrapper.appliesTo = ['communicate'];
    })));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('policy_kind_not_evaluable:communicate') });
  });
  it('the communicate refusal covers a mixed appliesTo too (PRI-1342: the fixed matrix cannot judge the kind)', async () => {
    const result = await writer.canActivate(artifact(content(value => {
      const wrapper = value.rulePolicy as { appliesTo: string[] };
      wrapper.appliesTo = ['write', 'communicate'];
    })));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('policy_kind_not_evaluable:communicate') });
  });
  function turnEndContent(hasCapability: boolean): string {
    return content(value => {
      const wrapper = value.rulePolicy as { appliesTo: string[]; trigger: unknown; suggestedEnforcement: { start: string }; tests: { id: string; facts: Record<string, unknown> }[] };
      wrapper.appliesTo = ['turn_end'];
      wrapper.trigger = { fact: 'turn.hasWrites' };
      wrapper.suggestedEnforcement.start = 'observe';
      for (const test of wrapper.tests) test.facts = { 'turn.hasWrites': test.id.startsWith('negative') ? false : true };
      const inputContract = value.inputContract as { hostCapabilities: Record<string, unknown> };
      inputContract.hostCapabilities.hasTurnEndPushback = hasCapability;
    });
  }
  it('rejects an exact turn_end policy when the artifact host capability is absent or false', async () => {
    await expect(writer.canActivate(artifact(turnEndContent(false)))).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('host_capability_unavailable:hasTurnEndPushback') });
  });
  it('admits an exact turn_end observe policy when the artifact host capability is true', async () => {
    await expect(writer.canActivate(artifact(turnEndContent(true)))).resolves.toEqual({ ok: true, riskLevel: 'high' });
  });
  it('fails closed when an embedded policy test disagrees with the trigger', async () => {
    const result = await writer.canActivate(artifact(content(value => {
      const wrapper = value.rulePolicy as { tests: { id: string; facts: Record<string, unknown> }[] };
      const [first] = wrapper.tests; if (first !== undefined) first.facts = { 'session.writeTargets': 1 };
    })));
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('policy_tests_failed:source-case') });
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

// SPEC-PD-RULE-POLICY-IMPACT-001 R1 (T02): the promotion commit is one of the writers every
// Owner decision goes through. It can see the artifact but not the workspace's current hosts, so
// it owns the half of the judgement that is intrinsic to the rule — its check point — and states
// the levels that check point allows. The host's channels are judged by the layer that can see
// them (the same check, run before it gets here; see the Console acceptance test).
describe('RulePolicy Owner enforcement commit: one judgement per check point', () => {
  type Start = 'observe' | 'remind' | 'block' | 'pushback';
  type Point = 'tool_call' | 'turn_end' | 'mixed';
  type Level = NonNullable<PromotionCommitInput['decision']['enforcement']>;
  interface Host { readonly name: string; readonly advisory: boolean; readonly pushback: boolean }

  const STARTS: readonly Start[] = ['observe', 'remind', 'block', 'pushback'];
  /** Each host's proven channels, sealed into the artifact. The store must not read them: they describe the generating host, not the approving workspace. */
  const HOSTS: readonly Host[] = [
    { name: 'codex', advisory: true, pushback: false },
    { name: 'openclaw', advisory: false, pushback: true },
    { name: 'workbuddy', advisory: false, pushback: false },
  ];
  /** Which levels a check point allows a rule to act with, on a host that has the channel for it. */
  const VALID_AT: Readonly<Record<Point, readonly Start[]>> = { tool_call: ['observe', 'remind', 'block'], turn_end: ['observe', 'pushback'], mixed: [] };

  function matrixContent(point: Point, host: Host): string {
    return content((value) => {
      const wrapper = value.rulePolicy as { appliesTo: string[]; trigger: unknown; suggestedEnforcement: { start: string }; tests: { id: string; facts: Record<string, unknown> }[] };
      const capabilities = (value.inputContract as { hostCapabilities: Record<string, unknown> }).hostCapabilities;
      capabilities.hasAdvisoryChannel = host.advisory;
      if (point === 'tool_call') return;
      wrapper.appliesTo = point === 'turn_end' ? ['turn_end'] : ['write', 'turn_end'];
      wrapper.trigger = { fact: 'turn.hasWrites' };
      wrapper.suggestedEnforcement.start = 'observe';
      for (const test of wrapper.tests) test.facts = { 'turn.hasWrites': !test.id.startsWith('negative') };
      capabilities.hasTurnEndPushback = host.pushback;
    });
  }

  const CASES = HOSTS.flatMap((host) => (Object.keys(VALID_AT) as Point[]).flatMap((point) => STARTS.map((start) => ({ host, point, start }) as const)));
  const levelOf = (start: Start): Level => ({ start, escalateAfterReminders: null, waiverQuota: 0 });

  it.each(CASES)('$host.name / $point / $start', async ({ host, point, start }) => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-policy-matrix-'));
    const connection = new SqliteConnection({ workspaceDir });
    const db = connection.getDb();
    db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES ('artifact-1', 'rule', 'task-1', '[]', 'validated', ?, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')").run(matrixContent(point, host));
    await new SqliteActivationStateStore(connection).recordActivation({
      activationId: 'activation-1', idempotencyKey: 'activation-1-key', artifactId: 'artifact-1', channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: 'impl://rule-1', activatedAt: '2026-12-06T00:30:00.000Z', deactivatedAt: null,
    });
    const input: PromotionCommitInput = {
      decision: {
        decisionId: 'decision-1', subject: { kind: 'activation', activationId: 'activation-1', artifactId: 'artifact-1', artifactDigest: 'sha256:artifact' },
        decision: 'promote_live', principal: { kind: 'configured_owner', ownerId: 'owner-1' }, authentication: { method: 'cli_owner_credential', credentialId: 'credential-1' },
        reasonCode: 'owner_accepts_shadow_evidence', note: 'reviewed', evidenceSnapshotId: 'snapshot-1', enforcement: levelOf(start), decidedAt: '2026-12-06T01:00:00.000Z',
      },
      evidenceSnapshot: {
        snapshotId: 'snapshot-1', snapshotDigest: 'sha256:snapshot', artifactDigest: 'sha256:artifact', lineageRefs: [], hostRuntimeVersion: 'test', safetyGateResults: [],
        shadowSummary: { observed: 20, matched: 1, wouldBlock: 1, wouldAllow: 19, requireApproval: 0, autoCorrect: 0, errors: 0, neutralControl: 0, firstObservedAt: null, lastObservedAt: null },
        configurationVersion: 'config', redaction: { version: 'redaction', rawParametersStored: false }, createdAt: '2026-12-06T01:00:00.000Z',
      },
      readinessEvaluationId: 'readiness-1', evidenceSnapshotDigest: 'sha256:snapshot', expectedControlVersion: 1, idempotencyKey: 'promote-1',
    };
    try {
      if (VALID_AT[point].includes(start)) {
        await expect(new SqliteActivationSafetyStore(connection).commitPromotion(input)).resolves.toBeDefined();
        expect(db.prepare('SELECT enforcement_json FROM activation_decisions').all()).toEqual([{ enforcement_json: JSON.stringify(levelOf(start)) }]);
      } else {
        await expect(new SqliteActivationSafetyStore(connection).commitPromotion(input)).rejects.toMatchObject({
          code: 'policy_enforcement_incompatible',
          detail: { reason: point === 'mixed' ? 'policy_kind_not_evaluable' : 'incompatible_enforcement', allowedStarts: VALID_AT[point] },
        });
        // A refused level writes no decision and leaves the rule in shadow.
        expect(db.prepare('SELECT COUNT(*) AS n FROM activation_decisions').get()).toEqual({ n: 0 });
        expect((await new SqliteActivationStateStore(connection).listCodeToolHookActivations(true))[0]).toMatchObject({ action: 'code_tool_hook_shadow_activate' });
      }
    } finally {
      connection.close();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('covers every cell of the table', () => {
    expect(CASES).toHaveLength(HOSTS.length * Object.keys(VALID_AT).length * STARTS.length);
    // 9 (before a tool call) + 6 (after the turn) levels are accepted, whatever the artifact sealed.
    expect(CASES.filter(({ point, start }) => VALID_AT[point].includes(start))).toHaveLength(15);
  });
});
