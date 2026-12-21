/**
 * Seeds for the Console `evaluability` field tests (spec rule-policy-continue-observing-enforcement, task 5.1).
 * Uses the production atomic writer for the RulePolicy shadow activation and the activation store for
 * non-RulePolicy / prompt rows, so the rows are the shapes the model really reads.
 */
import type Database from 'better-sqlite3';
import {
  computeArtifactDigest,
  createRuntimeStateHandle,
  SqliteActivationStateStore,
  type OwnerPromotionActor,
} from '@principles/core/runtime';
import { validPolicyArtifact } from './policy-artifact.js';

export const SEED_NOW = '2026-12-09T00:00:00.000Z';
export const SEED_OBSERVE = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;
export const SEED_ACTOR: OwnerPromotionActor = {
  principal: { kind: 'configured_owner', ownerId: 'owner-evaluability-test' },
  authentication: { method: 'local_owner_session', credentialId: 'credential-evaluability-test' },
};

export async function seedArtifact(workspaceDir: string, artifactId: string, content: unknown): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir });
  try {
    const taskId = `scribe-${artifactId}`;
    await handle.stateManager.createTask({ taskId, taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3 });
    await handle.stateManager.piArtifactStore.upsertArtifact({
      artifactId, artifactKind: 'rule', sourceTaskId: taskId,
      sourcePrincipleId: 'a1100000-0000-4000-8000-000000000099', sourceRuleId: `rule-${artifactId}`,
      lineageArtifactIds: [], validationStatus: 'validated', contentJson: JSON.stringify(content),
      createdAt: SEED_NOW, updatedAt: SEED_NOW,
    });
  } finally {
    await handle.close();
  }
}

/** RulePolicy shadow activation approved WITH enforcement through the production atomic writer. */
export async function seedApprovedRulePolicyShadow(
  workspaceDir: string,
  activationId: string,
  artifactId: string,
  content: unknown = validPolicyArtifact(),
): Promise<void> {
  await seedArtifact(workspaceDir, artifactId, content);
  const handle = await createRuntimeStateHandle({ workspaceDir });
  try {
    const artifact = await handle.stateManager.piArtifactStore.getArtifactById(artifactId);
    if (!artifact) throw new Error('artifact fixture missing');
    await new SqliteActivationStateStore(handle.stateManager.connection).recordShadowActivationWithOwnerDecision({
      record: {
        activationId, idempotencyKey: `${artifactId}::code_tool_hook`, artifactId,
        channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: `impl://${artifactId}`,
        activatedAt: SEED_NOW, promotedAt: null, deactivatedAt: null,
      },
      decisionId: `dec-init-${activationId}`, decisionIdempotencyKey: `dec-init-key-${activationId}`,
      artifactDigest: computeArtifactDigest({
        artifactId: artifact.artifactId, artifactKind: artifact.artifactKind, sourceTaskId: artifact.sourceTaskId,
        sourcePrincipleId: artifact.sourcePrincipleId, sourceRuleId: artifact.sourceRuleId,
        lineageArtifactIds: artifact.lineageArtifactIds, validationStatus: artifact.validationStatus,
        contentJson: artifact.contentJson, createdAt: artifact.createdAt, updatedAt: artifact.updatedAt,
      }),
      enforcement: SEED_OBSERVE,
      ownerId: 'owner-evaluability-test', authenticationMethod: 'local_owner_session', credentialId: 'credential-evaluability-test',
      reasonCode: 'initial_shadow_approval', note: null, decidedAt: SEED_NOW,
    });
  } finally {
    await handle.close();
  }
}

/** A bare activation row (no decision) for channels/artifacts the production writer does not cover. */
export async function seedBareActivation(
  workspaceDir: string,
  value: { activationId: string; artifactId: string; channel: 'prompt' | 'code_tool_hook'; action: string },
): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir });
  try {
    await new SqliteActivationStateStore(handle.stateManager.connection).recordActivation({
      activationId: value.activationId, idempotencyKey: `${value.artifactId}::${value.channel}`, artifactId: value.artifactId,
      channel: value.channel, action: value.action, targetRef: `impl://${value.artifactId}`,
      activatedAt: SEED_NOW, promotedAt: null, deactivatedAt: null,
    });
  } finally {
    await handle.close();
  }
}

/** Runs raw SQL on the writable state DB (legacy-shape rows, tampering). */
export async function withWritableDb(workspaceDir: string, run: (db: Database.Database) => void): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir });
  try {
    run(handle.stateManager.connection.getDb());
  } finally {
    await handle.close();
  }
}
