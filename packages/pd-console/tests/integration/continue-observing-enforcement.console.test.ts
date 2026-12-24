/**
 * RED-first tests for spec rule-policy-continue-observing-enforcement (task 1.2), Console level.
 * A shadow RulePolicy activation is approved WITH enforcement (observe) through the production
 * atomic writer (SqliteActivationStateStore.recordShadowActivationWithOwnerDecision). The Owner then
 * clicks "continue observing" WITHOUT enforcement, through the real model and the real HTTP route.
 * The rule must stay evaluable for the production verdict source (evaluateRuleActivation).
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
const ARTIFACT_ID = 'pi-art-continue-observing';
const ACTIVATION_ID = 'act-continue-observing';
const OBSERVE = { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } as const;
const ACTOR: OwnerPromotionActor = {
  principal: { kind: 'configured_owner', ownerId: 'owner-continue-test' },
  authentication: { method: 'local_owner_session', credentialId: 'credential-continue-test' },
};

let workspaceDir = '';
let priorOwnerId: string | undefined;
let priorCredentialId: string | undefined;

async function seedApprovedShadow(enforcement: typeof OBSERVE | null = OBSERVE): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir });
  try {
    await handle.stateManager.createTask({
      taskId: 'scribe-continue', taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    });
    await handle.stateManager.piArtifactStore.upsertArtifact({
      artifactId: ARTIFACT_ID, artifactKind: 'rule', sourceTaskId: 'scribe-continue',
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
      decisionId: 'dec-shadow-init-continue', decisionIdempotencyKey: 'dec-shadow-init-continue-key',
      artifactDigest: computeArtifactDigest({
        artifactId: artifact.artifactId, artifactKind: artifact.artifactKind, sourceTaskId: artifact.sourceTaskId,
        sourcePrincipleId: artifact.sourcePrincipleId, sourceRuleId: artifact.sourceRuleId,
        lineageArtifactIds: artifact.lineageArtifactIds, validationStatus: artifact.validationStatus,
        contentJson: artifact.contentJson, createdAt: artifact.createdAt, updatedAt: artifact.updatedAt,
      }),
      ...(enforcement === null ? {} : { enforcement }), ownerId: ACTOR.principal.kind === 'configured_owner' ? ACTOR.principal.ownerId : '',
      authenticationMethod: 'local_owner_session', credentialId: 'credential-continue-test',
      reasonCode: 'initial_shadow_approval', note: null, decidedAt: NOW,
    });
  } finally {
    await handle.close();
  }
}

async function readState(): Promise<{ verdict: ReturnType<typeof evaluateRuleActivation>; rows: { decision_id: string; enforcement_json: string | null }[] }> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const db = handle.stateManager.connection.getDb();
    return {
      verdict: evaluateRuleActivation(db, ACTIVATION_ID, ARTIFACT_ID),
      rows: db.prepare('SELECT decision_id, enforcement_json FROM activation_decisions WHERE activation_id = ? ORDER BY decided_at, rowid')
        .all(ACTIVATION_ID) as { decision_id: string; enforcement_json: string | null }[],
    };
  } finally {
    await handle.close();
  }
}

beforeEach(async () => {
  priorOwnerId = process.env.PD_OWNER_ID;
  priorCredentialId = process.env.PD_OWNER_CREDENTIAL_ID;
  process.env.PD_OWNER_ID = 'owner-continue-test';
  process.env.PD_OWNER_CREDENTIAL_ID = 'credential-continue-test';
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-continue-observing-console-'));
  await seedApprovedShadow();
});

afterEach(async () => {
  if (priorOwnerId === undefined) delete process.env.PD_OWNER_ID; else process.env.PD_OWNER_ID = priorOwnerId;
  if (priorCredentialId === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID; else process.env.PD_OWNER_CREDENTIAL_ID = priorCredentialId;
  await closeServices();
  fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('continue-observing keeps a RulePolicy shadow evaluable (task 1.2, Console level)', () => {
  it('precondition: the production approval writer produced an evaluable rule with non-null enforcement', async () => {
    const { verdict, rows } = await readState();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(String(rows[0]?.enforcement_json))).toEqual(OBSERVE);
    expect(verdict).toEqual({ evaluable: true });
  });

  it('ActivationsConsoleModel.continueObserving without enforcement leaves the rule evaluable', async () => {
    const model = new ActivationsConsoleModel(workspaceDir);
    try {
      await model.continueObserving(ACTIVATION_ID, { actor: ACTOR, idempotencyKey: 'continue-model-1', reasonCode: 'collect_more_evidence' });
    } finally {
      model.dispose();
    }
    const { verdict, rows } = await readState();
    expect(rows).toHaveLength(2);
    expect(verdict).toEqual({ evaluable: true });
  });

  it('POST /api/activations/:id/continue-observing without enforcement succeeds and the rule stays evaluable', async () => {
    const services = await initServices(workspaceDir);
    const server = http.createServer(handleRequest(services));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no server address');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/activations/${ACTIVATION_ID}/continue-observing`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: 'continue-route-1', reasonCode: 'collect_more_evidence' }),
      });
      const text = await response.text();
      expect(response.status, text).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    }
    const { verdict, rows } = await readState();
    expect(rows).toHaveLength(2);
    expect(verdict).toEqual({ evaluable: true });
  });

  // --- task 2.2: model validation, explicit enforcement, route contract ---------------------

  const EXPLICIT = { start: 'observe', escalateAfterReminders: null, waiverQuota: 1 } as const;

  async function reseedWithoutEnforcement(): Promise<void> {
    await closeServices();
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-continue-observing-null-'));
    await seedApprovedShadow(null);
  }

  async function postRoute(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
    const services = await initServices(workspaceDir);
    const server = http.createServer(handleRequest(services));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no server address');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/activations/${ACTIVATION_ID}/continue-observing`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const json: unknown = await response.json();
      return { status: response.status, json: typeof json === 'object' && json !== null ? Object.fromEntries(Object.entries(json)) : {} };
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    }
  }

  async function modelContinue(enforcement: unknown, key: string): Promise<unknown> {
    const model = new ActivationsConsoleModel(workspaceDir);
    try {
      return await model.continueObserving(ACTIVATION_ID, { actor: ACTOR, idempotencyKey: key, reasonCode: 'collect_more_evidence', ...(enforcement === undefined ? {} : { enforcement }) });
    } finally {
      model.dispose();
    }
  }

  // SPEC-PD-RULE-POLICY-IMPACT-001 R1 narrowed what an explicit enforcement may do here: it no
  // longer replaces the approved level (that is an approval, and goes through recovery or
  // promotion). It is either the approved level — written, exactly as inheriting it would be —
  // or refused with no row. A level is still supplied when nothing is approved yet.
  it('model: an explicit enforcement that repeats the approved one is carried by the new row and the rule stays evaluable', async () => {
    await modelContinue(OBSERVE, 'continue-explicit-1');
    const { verdict, rows } = await readState();
    expect(rows).toHaveLength(2);
    expect(JSON.parse(String(rows[1]?.enforcement_json))).toEqual(OBSERVE);
    expect(verdict).toEqual({ evaluable: true });
  });

  it('model: an explicit enforcement that differs from the approved one is refused and writes no row', async () => {
    await expect(modelContinue(EXPLICIT, 'continue-explicit-change')).rejects.toMatchObject({
      code: 'policy_enforcement_change_requires_reapproval',
      detail: { reason: 'approved_level_change', allowedStarts: ['observe'] },
    });
    const { verdict, rows } = await readState();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(String(rows[0]?.enforcement_json))).toEqual(OBSERVE);
    expect(verdict).toEqual({ evaluable: true });
  });

  it('model: with no level approved yet, an explicit valid enforcement is written and the rule becomes evaluable', async () => {
    await reseedWithoutEnforcement();
    await modelContinue(EXPLICIT, 'continue-explicit-first');
    const { verdict, rows } = await readState();
    expect(rows).toHaveLength(2);
    expect(JSON.parse(String(rows[1]?.enforcement_json))).toEqual(EXPLICIT);
    expect(verdict).toEqual({ evaluable: true });
  });

  it('model: an invalid enforcement is rejected and writes no row', async () => {
    await expect(modelContinue({ start: 'nonsense' }, 'continue-invalid-1')).rejects.toThrow('Continue observing requires a valid policy enforcement');
    expect((await readState()).rows).toHaveLength(1);
  });

  it('model: recover-to-shadow keeps its own invalid-enforcement message', async () => {
    const model = new ActivationsConsoleModel(workspaceDir);
    try {
      await expect(model.recoverRuleCodeToShadow(ACTIVATION_ID, 0, { actor: ACTOR, idempotencyKey: 'recover-invalid-1', reasonCode: 'r', enforcement: { start: 'nonsense' } }))
        .rejects.toThrow('Recovery requires a valid policy enforcement');
    } finally {
      model.dispose();
    }
  });

  it('model: nothing inheritable and no explicit enforcement is rejected with enforcement_unavailable and writes no row', async () => {
    await reseedWithoutEnforcement();
    await expect(modelContinue(undefined, 'continue-null-1')).rejects.toThrow(/^enforcement_unavailable/);
    const { rows } = await readState();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.enforcement_json).toBeNull();
  });

  it('route: a body repeating the approved enforcement succeeds and is persisted', async () => {
    const { status, json } = await postRoute({ idempotencyKey: 'continue-route-explicit', reasonCode: 'collect_more_evidence', enforcement: OBSERVE });
    expect(status, JSON.stringify(json)).toBe(200);
    const { verdict, rows } = await readState();
    expect(JSON.parse(String(rows[1]?.enforcement_json))).toEqual(OBSERVE);
    expect(verdict).toEqual({ evaluable: true });
  });

  it('route: a body changing the approved enforcement is a 409 that names the field and the level to send, and writes nothing', async () => {
    const { status, json } = await postRoute({ idempotencyKey: 'continue-route-explicit-change', reasonCode: 'collect_more_evidence', enforcement: EXPLICIT });
    expect(status, JSON.stringify(json)).toBe(409);
    expect(json.error).toBe('policy_enforcement_change_requires_reapproval');
    // The same `enforcement` object a refused promotion returns.
    expect(json.enforcement).toEqual({ field: 'enforcement.start', reason: 'approved_level_change', allowedStarts: ['observe'] });
    expect(String(json.nextAction)).toMatch(/approved level \(observe\)/);
    const { verdict, rows } = await readState();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(String(rows[0]?.enforcement_json))).toEqual(OBSERVE);
    expect(verdict).toEqual({ evaluable: true });
  });

  it('route: an invalid enforcement is a 400 validation_error with the reason and a next action', async () => {
    const { status, json } = await postRoute({ idempotencyKey: 'continue-route-invalid', reasonCode: 'collect_more_evidence', enforcement: { start: 'nonsense' } });
    expect(status).toBe(400);
    expect(json.error).toBe('validation_error');
    expect(json.message).toBe('Continue observing requires a valid policy enforcement');
    expect(typeof json.nextAction).toBe('string');
    expect((await readState()).rows).toHaveLength(1);
  });

  it('route: nothing inheritable is a 409 enforcement_unavailable with a next action', async () => {
    await reseedWithoutEnforcement();
    const { status, json } = await postRoute({ idempotencyKey: 'continue-route-null', reasonCode: 'collect_more_evidence' });
    expect(status).toBe(409);
    expect(json.error).toBe('enforcement_unavailable');
    expect(String(json.message)).toMatch(/^enforcement_unavailable/);
    expect(String(json.nextAction)).toMatch(/enforcement/i);
    expect((await readState()).rows).toHaveLength(1);
  });

  it('route: an idempotency key already used by a different decision is a 409 idempotency_conflict', async () => {
    // Copy the seeded row (decisions are immutable, inserts are allowed) onto another activation so
    // its idempotency key already belongs to a decision about a different subject.
    const handle = await createRuntimeStateHandle({ workspaceDir });
    try {
      const db = handle.stateManager.connection.getDb();
      db.pragma('foreign_keys = OFF');
      db.exec(`CREATE TEMP TABLE foreign_decision AS SELECT * FROM activation_decisions WHERE decision_id = 'dec-shadow-init-continue';\n        UPDATE foreign_decision SET decision_id = 'dec-foreign', activation_id = 'act-foreign', idempotency_key = 'foreign-key';\n        INSERT INTO activation_decisions SELECT * FROM foreign_decision;`);
    } finally {
      await handle.close();
    }
    const { status, json } = await postRoute({ idempotencyKey: 'foreign-key', reasonCode: 'collect_more_evidence' });
    expect(status, JSON.stringify(json)).toBe(409);
    expect(json.error).toBe('idempotency_conflict');
    expect((await readState()).rows).toHaveLength(1);
  });
});