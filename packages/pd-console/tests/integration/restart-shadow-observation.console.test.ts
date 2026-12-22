/**
 * Restart observation at the Console boundary (model + the real HTTP route), against the shadow
 * the production approval writer creates. The route must carry the reason code the store keys on,
 * the restarted shadow must be evaluable right away, and the refusal paths must write nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  computeArtifactDigest,
  createRuntimeStateHandle,
  SqliteActivationStateStore,
  type OwnerPromotionActor,
} from '@principles/core/runtime';
import { evaluateRuleActivation } from '@principles/host-runtime';
import { ActivationsConsoleModel } from '../../src/server/models/ActivationsConsoleModel.js';
import { closeServices, handleRequest, initServices } from '../../src/server/index.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

const NOW = '2026-12-09T00:00:00.000Z';
const ARTIFACT_ID = 'pi-art-restart-observation';
const ACTIVATION_ID = 'act-restart-observation';
const OBSERVE = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;
const ACTOR: OwnerPromotionActor = {
  principal: { kind: 'configured_owner', ownerId: 'owner-restart-test' },
  authentication: { method: 'local_owner_session', credentialId: 'credential-restart-test' },
};

type ActivationRow = { activation_id: string; action: string; deactivated_at: string | null };

let workspaceDir = '';
let priorOwnerId: string | undefined;
let priorCredentialId: string | undefined;

async function seedApprovedShadow(): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir });
  try {
    await handle.stateManager.createTask({
      taskId: 'scribe-restart', taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    });
    await handle.stateManager.piArtifactStore.upsertArtifact({
      artifactId: ARTIFACT_ID, artifactKind: 'rule', sourceTaskId: 'scribe-restart',
      sourcePrincipleId: 'a1100000-0000-4000-8000-000000000099', sourceRuleId: 'rule-policy-console',
      lineageArtifactIds: [], validationStatus: 'validated', contentJson: JSON.stringify(validPolicyArtifact()),
      createdAt: NOW, updatedAt: NOW,
    });
    const artifact = await handle.stateManager.piArtifactStore.getArtifactById(ARTIFACT_ID);
    if (!artifact) throw new Error('artifact fixture missing');
    await new SqliteActivationStateStore(handle.stateManager.connection).recordShadowActivationWithOwnerDecision({
      record: {
        activationId: ACTIVATION_ID, idempotencyKey: `${ARTIFACT_ID}::code_tool_hook`, artifactId: ARTIFACT_ID,
        channel: 'code_tool_hook', action: 'code_tool_hook_shadow_activate', targetRef: 'impl://rule-policy-console',
        activatedAt: NOW, promotedAt: null, deactivatedAt: null,
      },
      decisionId: 'dec-shadow-init-restart', decisionIdempotencyKey: 'dec-shadow-init-restart-key',
      artifactDigest: computeArtifactDigest({
        artifactId: artifact.artifactId, artifactKind: artifact.artifactKind, sourceTaskId: artifact.sourceTaskId,
        sourcePrincipleId: artifact.sourcePrincipleId, sourceRuleId: artifact.sourceRuleId,
        lineageArtifactIds: artifact.lineageArtifactIds, validationStatus: artifact.validationStatus,
        contentJson: artifact.contentJson, createdAt: artifact.createdAt, updatedAt: artifact.updatedAt,
      }),
      enforcement: OBSERVE, ownerId: ACTOR.principal.kind === 'configured_owner' ? ACTOR.principal.ownerId : '',
      authenticationMethod: 'local_owner_session', credentialId: 'credential-restart-test',
      reasonCode: 'initial_shadow_approval', note: null, decidedAt: NOW,
    });
  } finally {
    await handle.close();
  }
}

/** Every activation of the artifact with the production evaluability verdict for each. */
async function readActivations(): Promise<{ rows: ActivationRow[]; verdicts: Record<string, unknown> }> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const db = handle.stateManager.connection.getDb();
    const rows: unknown = db.prepare('SELECT activation_id, action, deactivated_at FROM activations WHERE artifact_id = ? ORDER BY activated_at, rowid').all(ARTIFACT_ID);
    if (!Array.isArray(rows)) throw new Error('activation rows unavailable');
    const typed = rows.map((row: unknown) => {
      if (typeof row !== 'object' || row === null) throw new Error('malformed activation row');
      const record = Object.fromEntries(Object.entries(row));
      return { activation_id: String(record.activation_id), action: String(record.action), deactivated_at: record.deactivated_at === null ? null : String(record.deactivated_at) };
    });
    const verdicts: Record<string, unknown> = {};
    for (const row of typed) verdicts[row.activation_id] = evaluateRuleActivation(db, row.activation_id, ARTIFACT_ID);
    return { rows: typed, verdicts };
  } finally {
    await handle.close();
  }
}

async function postRestart(requestBody: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
  const services = await initServices(workspaceDir);
  const server = http.createServer(handleRequest(services));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no server address');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/activations/${ACTIVATION_ID}/recover-to-shadow`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestBody),
    });
    const json: unknown = await response.json();
    const payload = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
    return { status: response.status, json: payload };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
}

beforeEach(async () => {
  priorOwnerId = process.env.PD_OWNER_ID;
  priorCredentialId = process.env.PD_OWNER_CREDENTIAL_ID;
  process.env.PD_OWNER_ID = 'owner-restart-test';
  process.env.PD_OWNER_CREDENTIAL_ID = 'credential-restart-test';
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-restart-observation-console-'));
  await seedApprovedShadow();
});

afterEach(async () => {
  if (priorOwnerId === undefined) delete process.env.PD_OWNER_ID; else process.env.PD_OWNER_ID = priorOwnerId;
  if (priorCredentialId === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID; else process.env.PD_OWNER_CREDENTIAL_ID = priorCredentialId;
  await closeServices();
  fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('restart shadow observation (Console level)', () => {
  it('model: closes the shadow and opens an evaluable one when the reason code is restart_shadow_observation', async () => {
    const model = new ActivationsConsoleModel(workspaceDir);
    let restarted: unknown;
    try {
      restarted = await model.recoverRuleCodeToShadow(ACTIVATION_ID, 1, { actor: ACTOR, idempotencyKey: 'restart-model-1', reasonCode: 'restart_shadow_observation' });
    } finally {
      model.dispose();
    }
    expect(restarted).toMatchObject({ sourceActivationId: ACTIVATION_ID, shadowActivationId: expect.stringMatching(/^activation-recovery-/) });

    const { rows, verdicts } = await readActivations();
    expect(rows.map(row => [row.action, row.deactivated_at === null])).toEqual([['code_tool_hook_shadow_activate', false], ['code_tool_hook_shadow_activate', true]]);
    expect(verdicts[rows[1]?.activation_id ?? '']).toEqual({ evaluable: true });
  });

  it('model: a recovery without the restart reason still refuses the shadow and writes nothing', async () => {
    const model = new ActivationsConsoleModel(workspaceDir);
    try {
      await expect(model.recoverRuleCodeToShadow(ACTIVATION_ID, 1, { actor: ACTOR, idempotencyKey: 'recover-on-shadow-1', reasonCode: 'owner_requests_revalidation' }))
        .rejects.toThrow('Recovery requires one isolated live activation');
    } finally {
      model.dispose();
    }
    const { rows } = await readActivations();
    expect(rows.map(row => row.deactivated_at)).toEqual([null]);
  });

  it('route: carries the reason code and control version through to a fresh, evaluable shadow', async () => {
    const { status, json } = await postRestart({ idempotencyKey: 'restart-route-1', reasonCode: 'restart_shadow_observation', controlVersion: 1 });
    expect(status, JSON.stringify(json)).toBe(200);
    expect(json.success).toBe(true);
    const data = (json.data ?? {}) as Record<string, unknown>;
    expect(data.sourceActivationId).toBe(ACTIVATION_ID);
    expect(data.shadowActivationId).toMatch(/^activation-recovery-/);

    const { rows, verdicts } = await readActivations();
    expect(rows[0]).toMatchObject({ activation_id: ACTIVATION_ID, deactivated_at: expect.any(String) });
    expect(rows[1]).toMatchObject({ activation_id: data.shadowActivationId, deactivated_at: null });
    expect(verdicts[String(data.shadowActivationId)]).toEqual({ evaluable: true });
  });

  it('route: a stale control version is a 409 with a refresh next action, and nothing is written', async () => {
    const { status, json } = await postRestart({ idempotencyKey: 'restart-route-stale', reasonCode: 'restart_shadow_observation', controlVersion: 2 });
    expect(status, JSON.stringify(json)).toBe(409);
    expect(json.error).toBe('owner_decision_failed');
    expect(json.message).toBe('Shadow observation restart expected version 2');
    expect(String(json.nextAction)).toMatch(/refresh the owner review/i);

    const { rows } = await readActivations();
    expect(rows.map(row => row.deactivated_at)).toEqual([null]);
  });
});
