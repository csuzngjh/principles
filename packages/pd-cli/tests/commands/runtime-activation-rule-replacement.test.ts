/**
 * Real-SQLite regression tests for `pd runtime activation approve` rule-replacement
 * detection on `code_tool_hook` approvals (SPEC-RULECODE-APPROVED-REVISION-001 §B).
 *
 * Mirrors ApprovalsConsoleModel.approve:
 * - approving a revised RulePolicyV2 artifact replaces its active shadow in the
 *   same transaction (old deactivated + supersede decision recorded, new shadow
 *   activated with Owner digest binding);
 * - multiple matching active shadows refuse with `rule_replacement_refused:
 *   ambiguous_rule_replacement` BEFORE the approval write (approval stays pending);
 * - matching an active LIVE rule refuses with `rule_replacement_refused:
 *   rule_replacement_target_is_live` BEFORE the approval write (no downgrade).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  RuntimeStateManager,
  SqliteActivationStateStore,
  SqliteApprovalQueueStore,
} from '@principles/core/runtime';
import { saveHostToolDeclaration } from '@principles/host-runtime';
import { handleActivationApprove } from '../../src/commands/runtime-activation.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';
import { seedScribeIdentityLineage } from '../helpers/candidate-identity-fixture.js';

const PRINCIPLE_ID = 'a1100000-0000-4000-8000-000000000099';
const NOW = '2026-12-12T00:00:00.000Z';
const EVALUATOR_TASK_ID = 'evaluator-cli-rule-replace';

let workspace = '';
let stdout: string[] = [];
let savedExitCode: typeof process.exitCode;
const savedEnv: Record<string, string | undefined> = {};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lastJson(): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stdout[stdout.length - 1] ?? 'null');
  if (!isRecord(parsed)) throw new Error(`unexpected output: ${stdout.join('\n')}`);
  return parsed;
}

function policyJson(why: string): string {
  const artifact = validPolicyArtifact();
  const policy = artifact.rulePolicy as { messages: { why: string } };
  policy.messages.why = why;
  return JSON.stringify(artifact);
}

/** Insert a rule artifact row with an explicit revision_epoch so multiple revisions share EVALUATOR_TASK_ID. */
function insertRuleArtifact(
  manager: RuntimeStateManager,
  input: { artifactId: string; revisionEpoch: number; lineageArtifactIds: string[]; why: string },
): void {
  manager.connection.getDb().prepare(`
    INSERT INTO pi_artifacts
      (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
       lineage_artifact_ids, validation_status, content_json, created_at, updated_at, revision_epoch)
    VALUES (?, 'rule', ?, ?, 'rule-policy-console', ?, 'validated', ?, ?, ?, ?)
  `).run(
    input.artifactId,
    EVALUATOR_TASK_ID,
    PRINCIPLE_ID,
    JSON.stringify(input.lineageArtifactIds),
    policyJson(input.why),
    NOW,
    NOW,
    input.revisionEpoch,
  );
}

async function seedBase(): Promise<RuntimeStateManager> {
  const manager = new RuntimeStateManager({ workspaceDir: workspace });
  await manager.initialize();
  await seedScribeIdentityLineage(
    manager,
    workspace,
    'cand-cli-replace',
    PRINCIPLE_ID,
    'scribe-cli-replace',
    'pi-art-scribe-cli-replace',
  );
  return manager;
}

async function withDb<T>(fn: (db: ReturnType<RuntimeStateManager['connection']['getDb']>) => T | Promise<T>): Promise<T> {
  const manager = new RuntimeStateManager({ workspaceDir: workspace, bootstrapIfMissing: false });
  await manager.initialize();
  try {
    return await fn(manager.connection.getDb());
  } finally {
    await manager.close();
  }
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-rule-replace-'));
  stdout = [];
  savedExitCode = process.exitCode;
  for (const key of ['PD_OWNER_ID', 'PD_OWNER_CREDENTIAL_ID']) savedEnv[key] = process.env[key];
  process.env.PD_OWNER_ID = 'owner-cli-test';
  process.env.PD_OWNER_CREDENTIAL_ID = 'credential-cli-test';
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const declared = saveHostToolDeclaration(workspace, {
    version: 1,
    hostKind: 'openclaw',
    mappings: [
      { rawToolName: 'exec', canonicalKind: 'execute' },
      { rawToolName: 'write', canonicalKind: 'write' },
      { rawToolName: 'edit', canonicalKind: 'write' },
    ],
    declaredAt: NOW,
  });
  if (!declared.ok) throw new Error(`host declaration save failed: ${declared.reason}`);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = savedExitCode;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('pd runtime activation approve rule-replacement detection (code_tool_hook)', () => {
  it('atomically supersedes the active shadow activation when approving a revised RulePolicyV2 artifact', async () => {
    const manager = await seedBase();
    let approvalId = '';
    try {
      insertRuleArtifact(manager, {
        artifactId: 'art-rule-v1',
        revisionEpoch: 0,
        lineageArtifactIds: ['pi-art-dreamer-cand-cli-replace'],
        why: 'v1 why',
      });
      await new SqliteActivationStateStore(manager.connection).recordActivation({
        activationId: 'act-rule-v1',
        idempotencyKey: 'art-rule-v1::code_tool_hook',
        artifactId: 'art-rule-v1',
        channel: 'code_tool_hook',
        action: 'code_tool_hook_shadow_activate',
        targetRef: 'impl://rule-policy-console',
        activatedAt: NOW,
        deactivatedAt: null,
      });
      insertRuleArtifact(manager, {
        artifactId: 'art-rule-v2',
        revisionEpoch: 1,
        lineageArtifactIds: ['pi-art-dreamer-cand-cli-replace', 'art-rule-v1'],
        why: 'v2 why',
      });
      const approval = await new SqliteApprovalQueueStore(manager.connection).enqueue({
        artifactId: 'art-rule-v2',
        channel: 'code_tool_hook',
        riskLevel: 'high',
        confidence: 0.9,
        summary: 'Approve revised RulePolicyV2 in shadow',
      }, NOW);
      approvalId = approval.approvalId;
    } finally {
      await manager.close();
    }

    await handleActivationApprove({ workspace, approvalId, json: true });

    const result = lastJson();
    expect(result, stdout.join('\n')).toMatchObject({ ok: true, approvalId });
    expect(process.exitCode).not.toBe(1);

    const state = await withDb((db) => ({
      oldAct: db.prepare('SELECT activation_id, deactivated_at FROM activations WHERE activation_id = ?').get('act-rule-v1'),
      newActs: db.prepare('SELECT activation_id, artifact_id, action, deactivated_at FROM activations WHERE artifact_id = ?').all('art-rule-v2'),
      decisions: db.prepare('SELECT activation_id, artifact_id, decision, reason_code FROM activation_decisions ORDER BY decision').all(),
    }));

    expect(state.oldAct, stdout.join('\n')).toMatchObject({ activation_id: 'act-rule-v1' });
    expect(Reflect.get(state.oldAct as object, 'deactivated_at'), stdout.join('\n')).not.toBeNull();
    expect(state.newActs).toHaveLength(1);
    expect(state.newActs[0]).toMatchObject({
      artifact_id: 'art-rule-v2',
      action: 'code_tool_hook_shadow_activate',
      deactivated_at: null,
    });
    expect(state.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ activation_id: 'act-rule-v1', artifact_id: 'art-rule-v1', decision: 'supersede' }),
      expect.objectContaining({ artifact_id: 'art-rule-v2', decision: 'continue_observing', reason_code: 'initial_shadow_approval' }),
    ]));
  });

  it('refuses ambiguous rule replacement BEFORE writing approval or activations', async () => {
    const manager = await seedBase();
    let approvalId = '';
    try {
      for (const [index, suffix] of ['v1a', 'v1b'].entries()) {
        insertRuleArtifact(manager, {
          artifactId: `art-rule-${suffix}`,
          revisionEpoch: index,
          lineageArtifactIds: ['pi-art-dreamer-cand-cli-replace'],
          why: `${suffix} why`,
        });
        await new SqliteActivationStateStore(manager.connection).recordActivation({
          activationId: `act-rule-${suffix}`,
          idempotencyKey: `art-rule-${suffix}::code_tool_hook`,
          artifactId: `art-rule-${suffix}`,
          channel: 'code_tool_hook',
          action: 'code_tool_hook_shadow_activate',
          targetRef: 'impl://rule-policy-console',
          activatedAt: NOW,
          deactivatedAt: null,
        });
      }
      insertRuleArtifact(manager, {
        artifactId: 'art-rule-v2',
        revisionEpoch: 2,
        lineageArtifactIds: ['pi-art-dreamer-cand-cli-replace', 'art-rule-v1a', 'art-rule-v1b'],
        why: 'v2 why',
      });
      const approval = await new SqliteApprovalQueueStore(manager.connection).enqueue({
        artifactId: 'art-rule-v2',
        channel: 'code_tool_hook',
        riskLevel: 'high',
        confidence: 0.9,
        summary: 'Approve ambiguous revised RulePolicyV2',
      }, NOW);
      approvalId = approval.approvalId;
    } finally {
      await manager.close();
    }

    await handleActivationApprove({ workspace, approvalId, json: true });

    expect(process.exitCode, stdout.join('\n')).toBe(1);
    const result = lastJson();
    expect(result).toMatchObject({ ok: false, approvalId });
    expect(String(result.reason)).toContain('rule_replacement_refused: ambiguous_rule_replacement');
    expect(typeof result.nextAction).toBe('string');

    const state = await withDb((db) => ({
      approval: db.prepare('SELECT status FROM approvals WHERE approval_id = ?').get(approvalId),
      v2Activations: db.prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?').get('art-rule-v2'),
      decisions: db.prepare('SELECT COUNT(*) AS n FROM activation_decisions').get(),
      activeOld: db.prepare('SELECT COUNT(*) AS n FROM activations WHERE deactivated_at IS NULL').get(),
    }));
    expect(state).toEqual({
      approval: { status: 'pending' },
      v2Activations: { n: 0 },
      decisions: { n: 0 },
      activeOld: { n: 2 },
    });
  });

  it('refuses replacing an active live rule BEFORE writing approval', async () => {
    const manager = await seedBase();
    let approvalId = '';
    try {
      insertRuleArtifact(manager, {
        artifactId: 'art-rule-live',
        revisionEpoch: 0,
        lineageArtifactIds: ['pi-art-dreamer-cand-cli-replace'],
        why: 'live why',
      });
      await new SqliteActivationStateStore(manager.connection).recordActivation({
        activationId: 'act-rule-live',
        idempotencyKey: 'art-rule-live::code_tool_hook',
        artifactId: 'art-rule-live',
        channel: 'code_tool_hook',
        action: 'code_tool_hook_live_activate',
        targetRef: 'impl://rule-policy-console',
        activatedAt: NOW,
        promotedAt: NOW,
        deactivatedAt: null,
      });
      insertRuleArtifact(manager, {
        artifactId: 'art-rule-v2',
        revisionEpoch: 1,
        lineageArtifactIds: ['pi-art-dreamer-cand-cli-replace', 'art-rule-live'],
        why: 'v2 why',
      });
      const approval = await new SqliteApprovalQueueStore(manager.connection).enqueue({
        artifactId: 'art-rule-v2',
        channel: 'code_tool_hook',
        riskLevel: 'high',
        confidence: 0.9,
        summary: 'Attempt to replace live rule with shadow',
      }, NOW);
      approvalId = approval.approvalId;
    } finally {
      await manager.close();
    }

    await handleActivationApprove({ workspace, approvalId, json: true });

    expect(process.exitCode, stdout.join('\n')).toBe(1);
    const result = lastJson();
    expect(result).toMatchObject({ ok: false, approvalId });
    expect(String(result.reason)).toContain('rule_replacement_refused: rule_replacement_target_is_live');
    expect(typeof result.nextAction).toBe('string');

    const state = await withDb((db) => ({
      approval: db.prepare('SELECT status FROM approvals WHERE approval_id = ?').get(approvalId),
      v2Activations: db.prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?').get('art-rule-v2'),
    }));
    expect(state).toEqual({ approval: { status: 'pending' }, v2Activations: { n: 0 } });
  });
});
