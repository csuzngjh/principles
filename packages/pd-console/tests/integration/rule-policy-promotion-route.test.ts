import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import {
  applyTrajectorySchemaBase,
  createRuntimeStateHandle,
  computeArtifactDigest,
  type PIArtifactSnapshot,
  SqliteActivationStateStore,
  SqliteApprovalQueueStore,
  SqliteDiagnosticianCommitter,
  type RuntimeStateHandle,
  type DiagnosticianOutputV2,
} from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import { evaluateRuleActivation, saveHostToolDeclaration, loadActivePolicies } from '@principles/host-runtime';
import { closeServices, handleRequest, initServices } from '../../src/server/index.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

const PRINCIPLE_ID = 'a1100000-0000-4000-8000-000000000099';
const RULE_ID = 'rule-policy-console';
const NOW = '2026-12-09T00:00:00.000Z';

function machineIdentity(candidateId: string) {
  return { basis: 'source_declared_relation' as const, candidateId, principleId: PRINCIPLE_ID, sourceAssociationDigest: 'a'.repeat(64) };
}

type FixtureSourceProof = {
  receipt: ReturnType<typeof machineIdentity>;
  artifactDigest: string;
  current: boolean;
};

const sourceProofFixtures = new Map<string, FixtureSourceProof>();

// Exercise the real HTTP/Owner flow, SQLite stores and CLI readiness probes.
// The only injected port is the source observation proof: the full native
// producer is not required to exercise promotion after proof is available.
vi.mock('@principles/host-runtime', async importOriginal => {
  const actual = await importOriginal<typeof import('@principles/host-runtime')>();
  return {
    ...actual,
    createWorkspaceSourceRuleGovernance: (workspaceDir: string): ReturnType<typeof actual.createWorkspaceSourceRuleGovernance> => {
      const fixture = sourceProofFixtures.get(workspaceDir);
      if (!fixture) return actual.createWorkspaceSourceRuleGovernance(workspaceDir);
      return connection => {
        expect(connection.workspaceDir).toBe(workspaceDir);
        const isCurrent = (artifact: PIArtifactSnapshot): boolean =>
          fixture.current && computeArtifactDigest(artifact) === fixture.artifactDigest;
        return {
          readVerifiedSourceRuleIdentity: async (candidateId, artifact) => candidateId === fixture.receipt.candidateId && isCurrent(artifact)
            ? { status: 'resolved', checkedAt: NOW, ...fixture.receipt }
            : { status: 'unresolved', reason: 'source_relation_stale', nextAction: 'wait_for_current_rule_evidence' },
          machineSourceDecisionAuthority: {
            withVerifiedArtifact<T>(artifact: PIArtifactSnapshot, write: () => T): T | null {
              return isCurrent(artifact) ? write() : null;
            },
          },
        };
      };
    },
  };
});


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dataOf(body: unknown): Record<string, unknown> {
  if (!isRecord(body) || !isRecord(body.data)) throw new Error(`unexpected response shape: ${JSON.stringify(body)}`);
  return body.data;
}

async function fetchJson(baseUrl: string, urlPath: string, options?: RequestInit): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(`${baseUrl}${urlPath}`, options);
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text), text };
  } catch {
    return { status: response.status, body: null, text };
  }
}

function diagnosisOutput(machine: boolean): DiagnosticianOutputV2 {
  return {
    valid: true,
    diagnosisId: 'rule-policy-live-path-diagnosis',
    summary: 'The host edited several files and attempted to commit without verification.',
    rootCause: 'Behavior: verification was not performed before the commit decision.',
    violatedPrinciples: [],
    evidence: [],
    confidence: 0.9,
    recommendations: [
      {
        kind: 'principle',
        description: 'Verify the actual result before committing multi-file changes.',
        abstractedPrinciple: 'Verify the actual result before committing multi-file changes.',
        recommendationRef: 'principle-1',
      },
      ...(machine ? [{
        kind: 'rule', description: 'Record investigation before a broad file write.', recommendationRef: 'rule-1',
        triggerPattern: 'broad file write', action: 'investigate first',
        principleAssociation: { status: 'linked', relation: 'implements', target: { type: 'recommendation_ref', recommendationRef: 'principle-1' },
          rationale: 'The same diagnosis linked this candidate.', evidenceRefs: ['synthetic-tested-source'] },
      } satisfies DiagnosticianOutputV2['recommendations'][number]] : []),
    ],
    schemaVersion: 'diagnostician-output-v2',
  };
}

async function seedGovernanceMaterial(workspaceDir: string, handle: RuntimeStateHandle, machine = false): Promise<{ candidateId: string; artifactId: string; approvalId: string }> {
  const diagnosis = diagnosisOutput(machine);
  await handle.stateManager.createTask({
    taskId: 'diagnosis-live-path', taskKind: 'diagnostician', status: 'succeeded',
    inputRef: 'owner-provided-evidence', attemptCount: 1, maxAttempts: 3,
  });
  await handle.stateManager.runStore.createRun({
    runId: 'diagnosis-live-path-run', taskId: 'diagnosis-live-path', runtimeKind: 'test-double',
    startedAt: NOW, attemptNumber: 1, executionStatus: 'succeeded', outputPayload: JSON.stringify(diagnosis),
  });
  await new SqliteDiagnosticianCommitter(handle.stateManager.connection).commit({
    taskId: 'diagnosis-live-path', runId: 'diagnosis-live-path-run', output: diagnosis,
    idempotencyKey: 'rule-policy-live-path-diagnosis-commit',
  });
  const candidates = await handle.stateManager.getCandidatesByTaskId('diagnosis-live-path');
  const candidate = candidates.find(row => row.rawRecommendationKind === 'principle');
  if (!candidate) throw new Error('the real diagnostician commit did not create the principle candidate');

  addPrincipleToLedger(path.join(workspaceDir, '.state'), {
    id: PRINCIPLE_ID, version: 1,
    text: 'Verify the actual result before committing multi-file changes.',
    triggerPattern: 'multi-file commit', action: 'verify first', status: 'candidate', priority: 'P1',
    scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0,
    painPreventedCount: 0, derivedFromPainIds: [candidate.candidateId], ruleIds: [], conflictsWithPrincipleIds: [],
    createdAt: NOW, updatedAt: NOW,
  });

  const pipelineCandidate = machine ? candidates.find(row => row.rawRecommendationKind === 'rule') : candidate;
  if (!pipelineCandidate) throw new Error('machine rule candidate missing');
  const dreamerTaskId = `dreamer-${pipelineCandidate.candidateId}-code_tool_hook`;
  const dreamerArtifactId = 'pi-art-dreamer-live-path';
  await handle.stateManager.createTask({
    taskId: dreamerTaskId, taskKind: 'dreamer', status: 'succeeded', attemptCount: 1, maxAttempts: 3,
    diagnosticJson: JSON.stringify({ candidateId: pipelineCandidate.candidateId }),
  });
  await handle.stateManager.piArtifactStore.upsertArtifact({
    artifactId: dreamerArtifactId, artifactKind: 'principle', sourceTaskId: dreamerTaskId,
    lineageArtifactIds: [], validationStatus: 'validated', contentJson: '{}', createdAt: NOW, updatedAt: NOW,
  });

  const artifactId = 'pi-art-rule-policy-live-path';
  await handle.stateManager.piArtifactStore.upsertArtifact({
    artifactId,
    artifactKind: 'rule',
    sourceTaskId: 'scribe-live-path',
    sourcePrincipleId: PRINCIPLE_ID,
    sourceRuleId: RULE_ID,
    lineageArtifactIds: [dreamerArtifactId],
    validationStatus: 'validated',
    contentJson: JSON.stringify({ ...validPolicyArtifact(),
      ...(machine ? { identityResolution: machineIdentity(pipelineCandidate.candidateId) } : {}) }),
    createdAt: NOW,
    updatedAt: NOW,
  });
  const approval = await new SqliteApprovalQueueStore(handle.stateManager.connection).enqueue({
    artifactId,
    channel: 'code_tool_hook',
    riskLevel: 'high',
    confidence: 0.9,
    summary: 'Activate the RulePolicy artifact in shadow mode.',
    triggerReason: 'RulePolicy live-path regression fixture.',
  }, NOW);
  if (machine) {
    const artifact = await handle.stateManager.piArtifactStore.getArtifactById(artifactId);
    if (!artifact) throw new Error('machine rule artifact fixture missing');
    sourceProofFixtures.set(workspaceDir, { receipt: machineIdentity(pipelineCandidate.candidateId), artifactDigest: computeArtifactDigest(artifact), current: true });
  }
  return { candidateId: pipelineCandidate.candidateId, artifactId, approvalId: approval.approvalId };
}

async function seedShadowEvidence(workspaceDir: string, input: { artifactId: string; activationId: string; activatedAt: string; host?: 'codex' | 'openclaw' }): Promise<void> {
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: false });
  try {
    const ledger = new SqliteDecisionLedgerStore(handle.stateManager.connection);
    const hostKind = input.host ?? 'openclaw';
    const hostSessionId = hostKind + '-session-live-path';
    const baseMs = Date.parse(input.activatedAt);
    for (let index = 0; index < 5; index += 1) {
      ledger.bumpApplicable({ ruleId: RULE_ID, mode: 'shadow', hostSessionId }, new Date(baseMs + index));
    }
    const decision = (toolCallId: string, offsetMs: number, exprResult: 'true' | 'false' | 'unknown', conclusion: 'observe' | 'unknown') => ledger.recordDecision({
      ruleId: RULE_ID,
      ruleLineageId: 'lineage-policy-console',
      artifactId: input.artifactId,
      activationId: input.activationId,
      mode: 'shadow',
      hostKind,
      projectWorkspacePath: workspaceDir,
      hostSessionId,
      toolCallId,
      exprResult,
      conclusion,
      missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: exprResult === 'false' ? ['policy_conclusion:not_triggered'] : [] },
      facts: { 'session.writeTargets': exprResult === 'true' ? 3 : { unknown: true, reason: 'fixture unknown fact' } },
      advisoryDelivered: false,
    }, new Date(baseMs + offsetMs));
    decision('neutral-0', 0, 'false', 'observe');
    decision('neutral-4', 400, 'false', 'observe');
    decision('tool-live-path-1', 100, 'true', 'observe');
    decision('tool-live-path-2', 200, 'true', 'observe');
    decision('tool-live-path-3', 300, 'unknown', 'unknown');
  } finally {
    await handle.close();
  }
}

describe.each(['openclaw', 'codex'] as const)('RulePolicy first live promotion through the real Console HTTP route on %s', (host) => {
  let server: http.Server | undefined;
  let baseUrl = '';
  let workspaceDir = '';
  let priorOwnerId: string | undefined;
  let priorCredentialId: string | undefined;

  beforeAll(async () => {
    priorOwnerId = process.env.PD_OWNER_ID;
    priorCredentialId = process.env.PD_OWNER_CREDENTIAL_ID;
    process.env.PD_OWNER_ID = 'owner-live-path-test';
    process.env.PD_OWNER_CREDENTIAL_ID = 'credential-live-path-test';

    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-rule-policy-live-path-'));
    const declared = saveHostToolDeclaration(workspaceDir, {
      version: 1,
      hostKind: host,
      mappings: [
        { rawToolName: 'exec', canonicalKind: 'execute' },
        { rawToolName: 'write', canonicalKind: 'write' },
        { rawToolName: 'edit', canonicalKind: 'write' },
      ],
      declaredAt: NOW,
    });
    if (!declared.ok) throw new Error(`host declaration save failed: ${declared.reason}`);
    fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspaceDir)), { recursive: true });
    const trajectory = new Database(resolveTrajectoryDbPath(workspaceDir));
    applyTrajectorySchemaBase(trajectory);
    trajectory.close();

    const handle = await createRuntimeStateHandle({ workspaceDir });
    const seeded = await seedGovernanceMaterial(workspaceDir, handle);
    await handle.close();

    const services = await initServices(workspaceDir);
    const listeningServer = http.createServer(handleRequest(services));
    server = listeningServer;
    await new Promise<void>(resolve => listeningServer.listen(0, '127.0.0.1', resolve));
    const address = listeningServer.address();
    if (address === null || typeof address === 'string') throw new Error('no server address');
    baseUrl = `http://127.0.0.1:${address.port}`;

    const approved = await fetchJson(baseUrl, `/api/approvals/${encodeURIComponent(seeded.approvalId)}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 'Approve the RulePolicy into shadow observation.' }),
    });
    expect(approved.status, approved.text).toBe(200);

    const readHandle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const activations = await new SqliteActivationStateStore(readHandle.stateManager.connection).listCodeToolHookActivations(true);
      const activation = activations.find(record => record.artifactId === seeded.artifactId && record.action === 'code_tool_hook_shadow_activate' && record.deactivatedAt === null);
      if (!activation) throw new Error(`shadow activation was not created through the Console approval route: ${approved.text}`);
      await seedShadowEvidence(workspaceDir, { host, artifactId: seeded.artifactId, activationId: activation.activationId, activatedAt: activation.activatedAt });
    } finally {
      await readHandle.close();
    }
  }, 30_000);

  afterAll(async () => {
    if (priorOwnerId === undefined) delete process.env.PD_OWNER_ID;
    else process.env.PD_OWNER_ID = priorOwnerId;
    if (priorCredentialId === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID;
    else process.env.PD_OWNER_CREDENTIAL_ID = priorCredentialId;
    const activeServer = server;
    if (activeServer !== undefined) {
      await new Promise<void>((resolve, reject) => activeServer.close(error => (error ? reject(error) : resolve())));
    }
    await closeServices();
    if (workspaceDir !== '') fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('the route approval itself wrote the digest-binding Owner decision, so the shadow rule is evaluable (no seeded decision rows)', async () => {
    const readHandle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const db = readHandle.stateManager.connection.getDb();
      const activation = (await new SqliteActivationStateStore(readHandle.stateManager.connection).listCodeToolHookActivations(true))
        .find(record => record.action === 'code_tool_hook_shadow_activate' && record.deactivatedAt === null);
      if (!activation) throw new Error('fixture shadow activation missing');
      const rows = db.prepare(
        'SELECT decision, principal_kind, owner_id, credential_id, authentication_method, reason_code, artifact_digest, enforcement_json FROM activation_decisions WHERE activation_id = ?',
      ).all(activation.activationId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        decision: 'continue_observing',
        principal_kind: 'configured_owner',
        owner_id: 'owner-live-path-test',
        credential_id: 'credential-live-path-test',
        authentication_method: 'local_owner_session',
        reason_code: 'initial_shadow_approval',
      });
      expect(String(Reflect.get(rows[0] as object, 'artifact_digest'))).toMatch(/^sha256:/);
      expect(Reflect.get(rows[0] as object, 'enforcement_json')).not.toBeNull();
      // The same verdict source the gate and `pd activation list` use.
      expect(evaluateRuleActivation(db, activation.activationId, activation.artifactId)).toEqual({ evaluable: true });
    } finally {
      await readHandle.close();
    }
  });

  it('refuses a rule approval with no registered Owner identity BEFORE any write: 403, approval stays pending, no activation', async () => {
    const seedHandle = await createRuntimeStateHandle({ workspaceDir });
    const artifactId = 'pi-art-rule-policy-no-owner';
    const approvalId = await (async () => {
      await seedHandle.stateManager.piArtifactStore.upsertArtifact({
        artifactId, artifactKind: 'rule', sourceTaskId: 'scribe-no-owner', sourcePrincipleId: PRINCIPLE_ID, sourceRuleId: 'rule-policy-no-owner',
        lineageArtifactIds: [], validationStatus: 'validated', contentJson: JSON.stringify(validPolicyArtifact()), createdAt: NOW, updatedAt: NOW,
      });
      const approval = await new SqliteApprovalQueueStore(seedHandle.stateManager.connection).enqueue({
        artifactId, channel: 'code_tool_hook', riskLevel: 'high', confidence: 0.9, summary: 'no owner', triggerReason: 'no-owner regression',
      }, NOW);
      return approval.approvalId;
    })();
    await seedHandle.close();
    const savedId = process.env.PD_OWNER_ID;
    const savedCredential = process.env.PD_OWNER_CREDENTIAL_ID;
    delete process.env.PD_OWNER_ID;
    delete process.env.PD_OWNER_CREDENTIAL_ID;
    try {
      const response = await fetchJson(baseUrl, `/api/approvals/${encodeURIComponent(approvalId)}/approve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 'no owner' }),
      });
      expect(response.status, response.text).toBe(403);
      expect(response.text).toContain('owner_identity_required');
    } finally {
      if (savedId !== undefined) process.env.PD_OWNER_ID = savedId;
      if (savedCredential !== undefined) process.env.PD_OWNER_CREDENTIAL_ID = savedCredential;
    }
    const verifyHandle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const db = verifyHandle.stateManager.connection.getDb();
      expect(db.prepare('SELECT status FROM approvals WHERE approval_id = ?').get(approvalId)).toEqual({ status: 'pending' });
      expect(db.prepare('SELECT COUNT(*) AS n FROM activations WHERE artifact_id = ?').get(artifactId)).toEqual({ n: 0 });
    } finally {
      await verifyHandle.close();
    }
  });

  it('promotes a fresh approved shadow RulePolicy to live and persists ledger-derived evidence', { timeout: 30_000 }, async () => {
    const readHandle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    let activationId = '';
    let artifactId = '';
    try {
      const activation = (await new SqliteActivationStateStore(readHandle.stateManager.connection).listCodeToolHookActivations(true))
        .find(record => record.action === 'code_tool_hook_shadow_activate' && record.deactivatedAt === null);
      if (!activation) throw new Error('fixture shadow activation missing');
      activationId = activation.activationId;
      artifactId = activation.artifactId;
    } finally {
      await readHandle.close();
    }

    const reviewResponse = await fetchJson(baseUrl, `/api/activations/${encodeURIComponent(activationId)}/owner-review`);
    expect(reviewResponse.status, reviewResponse.text).toBe(200);
    const review = dataOf(reviewResponse.body);
    const readiness = review.readiness;
    const artifact = review.artifact;
    const controlState = review.controlState;
    if (!isRecord(readiness) || !isRecord(artifact) || !isRecord(controlState)) throw new Error(`owner review payload incomplete: ${reviewResponse.text}`);
    expect(readiness.status, reviewResponse.text).toBe('evidence_insufficient');
    const shadowSummary = isRecord(readiness.evidenceSnapshot) && isRecord(readiness.evidenceSnapshot.shadowSummary)
      ? readiness.evidenceSnapshot.shadowSummary
      : null;
    expect(shadowSummary).toMatchObject({
      observed: 5,
      applicableJudgments: 5,
      matched: 2,
      neutralControl: 2,
      triggerRate: 0.4,
      unknownRate: 0.2,
    });
    expect(review.policyEnforcementOptions).toMatchObject({ evaluationPoint: 'tool_call',
      allowedStarts: host === 'codex' ? ['observe', 'remind', 'block'] : ['observe', 'block'] });

    const promotionBody = (idempotencyKey: string, enforcement: Record<string, unknown>) => JSON.stringify({
      idempotencyKey,
      reasonCode: 'controlled_rollout',
      note: 'Controlled first-live rollout for a regression-tested RulePolicy.',
      artifactId,
      artifactDigest: artifact.digest,
      controlVersion: controlState.version,
      confirmed: true,
      enforcement,
    });
    // SPEC-PD-RULE-POLICY-IMPACT-001 D05/R1: "remind" used to be accepted here and then degrade to
    // observe at the gate, so the Owner approved a protection that never ran. It is refused with the
    // levels this host can act on.
    const remindResponse = await fetchJson(baseUrl, `/api/activations/${encodeURIComponent(activationId)}/promote`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: promotionBody('rule-policy-live-path-promote-remind', { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 }),
    });
    if (host === 'codex') {
      // T14: the previously executable reminder loses its channel after the host changes.
      // Neither the approval nor the Live enforcement is seeded in SQLite.
      expect(remindResponse.status, remindResponse.text).toBe(200);
      fs.rmSync(path.join(workspaceDir, '.pd', 'host-tool-semantics', 'codex.json'));
      expect(saveHostToolDeclaration(workspaceDir, {
        version: 1, hostKind: 'openclaw', declaredAt: NOW,
        mappings: [{ rawToolName: 'write', canonicalKind: 'write' }, { rawToolName: 'exec', canonicalKind: 'execute' }, { rawToolName: 'edit', canonicalKind: 'write' }],
      }).ok).toBe(true);
      const live = dataOf((await fetchJson(baseUrl, `/api/activations/${activationId}/owner-review`)).body);
      if (!isRecord(live.controlState)) throw new Error('missing live control');
      const enforcement = { start: 'block', escalateAfterReminders: null, waiverQuota: 0 };
      const request = { confirmed: true, artifactId, artifactDigest: artifact.digest, enforcement, note: 'Review on current host' };
      const result = await fetchJson(baseUrl, `/api/activations/${activationId}/recover-to-shadow`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          ...request, reasonCode: 'repair_incompatible_live', hostKind: 'openclaw', controlVersion: live.controlState.version,
          idempotencyKey: 'repair-host-change',
        }),
      });
      expect(result.status, result.text).toBe(200);
      const next = dataOf(result.body).shadowActivationId;
      if (typeof next !== 'string') throw new Error('missing shadow');
      const read = async () => dataOf((await fetchJson(baseUrl, `/api/activations/${next}/owner-review`)).body);
      const fresh = await read();
      expect(fresh.activation).toMatchObject({ action: 'code_tool_hook_shadow_activate' });
      if (!isRecord(fresh.activation) || typeof fresh.activation.activatedAt !== 'string') throw new Error('missing observation window');
      await seedShadowEvidence(workspaceDir, { activationId: next, artifactId, activatedAt: fresh.activation.activatedAt });
      const observed = await read();
      if (!isRecord(observed.controlState)) throw new Error('missing control version');
      expect(observed.readiness).toMatchObject({ evidenceSnapshot: { shadowSummary: { applicableJudgments: 5 } } });
      const resumed = await fetchJson(baseUrl, `/api/activations/${next}/promote`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          ...request, reasonCode: 'controlled_rollout', controlVersion: observed.controlState.version, idempotencyKey: 'promote-after-repair',
        }),
      });
      expect(resumed.status, resumed.text).toBe(200);
      const reopened = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
      try {
        const connection = reopened.stateManager.connection;
        expect(evaluateRuleActivation(connection.getDb(), next, artifactId)).toEqual({ evaluable: true });
        expect(loadActivePolicies(connection).active).toMatchObject([{ activationId: next, mode: 'live', enforcement }]);
      } finally { await reopened.close(); }
      return;
    }
    expect(remindResponse.status, remindResponse.text).toBe(409);
    expect(JSON.parse(remindResponse.text)).toMatchObject({
      success: false,
      error: 'policy_enforcement_incompatible',
      failedChecks: [],
      enforcement: { field: 'enforcement.start', reason: 'host_capability_unavailable', allowedStarts: ['observe', 'block'] },
    });
    expect(String((JSON.parse(remindResponse.text) as { nextAction: string }).nextAction)).toMatch(/observe, block/);

    const promoteResponse = await fetchJson(baseUrl, `/api/activations/${encodeURIComponent(activationId)}/promote`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: promotionBody('rule-policy-live-path-promote', { start: 'block', escalateAfterReminders: null, waiverQuota: 1 }),
    });
    // The refused attempt wrote nothing: the same control version and digest still commit.
    expect(promoteResponse.status, promoteResponse.text).toBe(200);
    expect(dataOf(promoteResponse.body)).toMatchObject({ decision: 'promoted', activationId });

    const verifyHandle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const activation = (await new SqliteActivationStateStore(verifyHandle.stateManager.connection).listCodeToolHookActivations(true))
        .find(record => record.activationId === activationId);
      expect(activation).toMatchObject({ action: 'code_tool_hook_live_activate', deactivatedAt: null });
      expect(typeof activation?.promotedAt).toBe('string');
      expect(verifyHandle.stateManager.connection.getDb()
        .prepare('SELECT COUNT(*) AS n FROM activation_decisions WHERE activation_id = ?').get(activationId)).toEqual({ n: 2 });
      const snapshotRow: unknown = verifyHandle.stateManager.connection.getDb()
        .prepare('SELECT shadow_summary FROM activation_evidence_snapshots ORDER BY created_at DESC LIMIT 1').get();
      if (!isRecord(snapshotRow) || typeof snapshotRow.shadow_summary !== 'string') throw new Error('promotion evidence snapshot missing');
      const persistedSummary: unknown = JSON.parse(snapshotRow.shadow_summary);
      expect(persistedSummary).toMatchObject({ applicableJudgments: 5, triggerRate: 0.4, unknownRate: 0.2 });
    } finally {
      await verifyHandle.close();
    }
  });
});


type MachinePromotionCase = 'owner-ready' | 'source-withdrawn' | 'missing-observations' | 'no-owner';

async function exerciseMachineRoute(lane: MachinePromotionCase): Promise<void> {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-rule-policy-machine-route-'));
  const prior = { owner: process.env.PD_OWNER_ID, credential: process.env.PD_OWNER_CREDENTIAL_ID };
  process.env.PD_OWNER_ID = 'owner-machine-route-test';
  process.env.PD_OWNER_CREDENTIAL_ID = 'fixture-machine-route-credential';
  let server: http.Server | undefined;
  const dbHandle = await createRuntimeStateHandle({ workspaceDir });
  try {
    const declared = saveHostToolDeclaration(workspaceDir, {
      version: 2, hostKind: 'codex', declaredAt: NOW,
      mappings: [{ rawToolName: 'apply_patch', canonicalKind: 'write', writePayloadFormat: 'file-header-patch' },
        { rawToolName: 'Bash', canonicalKind: 'execute' }],
    });
    expect(declared).toMatchObject({ ok: true });
    fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspaceDir)), { recursive: true });
    const trajectory = new Database(resolveTrajectoryDbPath(workspaceDir));
    try { applyTrajectorySchemaBase(trajectory); } finally { trajectory.close(); }
    const { artifactId, approvalId } = await seedGovernanceMaterial(workspaceDir, dbHandle, true);
    const proof = sourceProofFixtures.get(workspaceDir);
    if (!proof) throw new Error('source proof port was not arranged');
    const db = dbHandle.stateManager.connection.getDb();
    const state = () => ({
      approvals: db.prepare('SELECT * FROM approvals ORDER BY approval_id').all(),
      activations: db.prepare('SELECT * FROM activations ORDER BY activation_id').all(),
      controls: db.prepare('SELECT * FROM activation_control_states ORDER BY activation_id').all(),
      decisions: db.prepare('SELECT * FROM activation_decisions ORDER BY decision_id').all(),
      evidence: db.prepare('SELECT * FROM activation_evidence_snapshots ORDER BY snapshot_id').all(),
    });
    const services = await initServices(workspaceDir);
    const listeningServer = http.createServer(handleRequest(services));
    server = listeningServer;
    await new Promise<void>(resolve => listeningServer.listen(0, '127.0.0.1', resolve));
    const address = listeningServer.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture server address');
    const base = `http://127.0.0.1:${address.port}`;
    const post = (url: string, body: object) => fetchJson(base, url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

    expect(state()).toMatchObject({ approvals: [expect.objectContaining({ status: 'pending' })], activations: [], decisions: [] });
    const approved = await post(`/api/approvals/${approvalId}/approve`, { host: 'codex', note: 'Explicitly approve only shadow observation.' });
    expect(approved.status, approved.text).toBe(200);
    expect(dataOf(approved.body)).toMatchObject({ activation: { decision: 'activated', action: 'code_tool_hook_shadow_activate' } });
    const [shadow] = await new SqliteActivationStateStore(dbHandle.stateManager.connection).listCodeToolHookActivations(true);
    if (!shadow) throw new Error('expected one actual shadow activation');
    expect(state()).toMatchObject({ approvals: [expect.objectContaining({ status: 'approved', decided_by: 'owner-machine-route-test' })],
      activations: [expect.objectContaining({ action: 'code_tool_hook_shadow_activate', promoted_at: null })],
      decisions: [expect.objectContaining({ decision: 'continue_observing', artifact_digest: proof.artifactDigest })] });

    if (lane !== 'missing-observations') {
      const oldEnough = Date.now() - 26 * 60 * 60 * 1000;
      db.prepare('UPDATE activations SET activated_at=? WHERE activation_id=?').run(new Date(oldEnough).toISOString(), shadow.activationId);
      const observations = new SqliteDecisionLedgerStore(dbHandle.stateManager.connection);
      for (let sample = 0; sample < 24; sample += 1) {
        const date = new Date(oldEnough + 1000 + sample);
        const hostSessionId = `fixture-observation-${sample}`;
        observations.bumpApplicable({ ruleId: RULE_ID, mode: 'shadow', hostSessionId }, date);
        observations.recordDecision({
          ruleId: RULE_ID, ruleLineageId: 'lineage-policy-console', artifactId, activationId: shadow.activationId,
          mode: 'shadow', hostKind: 'codex', projectWorkspacePath: workspaceDir, hostSessionId,
          toolCallId: `observation-${sample}`, exprResult: sample < 6 ? 'true' : 'false', conclusion: 'observe',
          missing: { acts: [], customChecks: [] }, trace: { conditions: [], unknownFacts: [], notes: sample < 6 ? [] : ['policy_conclusion:not_triggered'] },
          facts: { 'session.writeTargets': sample < 6 ? 3 : 1 }, advisoryDelivered: false,
        }, date);
      }
    }
    const activationPath = `/api/activations/${shadow.activationId}`;
    const review = await fetchJson(base, `${activationPath}/owner-review`);
    expect(review.status, review.text).toBe(200);
    expect(dataOf(review.body), review.text).toMatchObject({ readiness: { status: lane === 'missing-observations' ? 'evidence_insufficient' : 'ready' } });
    if (lane === 'source-withdrawn') proof.current = false;
    if (lane === 'no-owner') {
      delete process.env.PD_OWNER_ID;
      delete process.env.PD_OWNER_CREDENTIAL_ID;
    }
    const before = state();
    const promoted = await post(`${activationPath}/promote`, { idempotencyKey: 'owner-machine-route-decision',
      reasonCode: 'explicit_ready_review', artifactId, artifactDigest: proof.artifactDigest, controlVersion: 1,
      confirmed: true, enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } });
    const after = state();
    if (lane === 'owner-ready') {
      expect(promoted.status, promoted.text).toBe(200);
      expect(dataOf(promoted.body)).toMatchObject({ decision: 'promoted', activationId: shadow.activationId });
      expect(after.approvals).toEqual(before.approvals);
      expect(after.activations).toEqual([expect.objectContaining({ action: 'code_tool_hook_live_activate', promoted_at: expect.any(String) })]);
      expect(after.decisions).toHaveLength(before.decisions.length + 1);
      expect(after.evidence).toHaveLength(before.evidence.length + 1);
    } else {
      const error = lane === 'no-owner' ? 'owner_authentication_required' : lane === 'source-withdrawn' ? 'promotion_commit_failed' : 'evidence_override_reason_required';
      expect(promoted, promoted.text).toMatchObject({ status: lane === 'no-owner' ? 403 : 409, body: { error } });
      if (lane === 'source-withdrawn') expect(promoted.text).toContain('machine_source_rule_evidence_not_current');
      expect(after).toEqual(before);
    }
  } finally {
    sourceProofFixtures.delete(workspaceDir);
    if (prior.owner === undefined) delete process.env.PD_OWNER_ID; else process.env.PD_OWNER_ID = prior.owner;
    if (prior.credential === undefined) delete process.env.PD_OWNER_CREDENTIAL_ID; else process.env.PD_OWNER_CREDENTIAL_ID = prior.credential;
    const activeServer = server;
    if (activeServer !== undefined) await new Promise<void>((resolve, reject) => activeServer.close(error => (error ? reject(error) : resolve())));
    await closeServices();
    await dbHandle.close();
    fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

describe('machine source RulePolicy through the real Console HTTP route', () => {
  it.each(['owner-ready', 'source-withdrawn', 'missing-observations', 'no-owner'] as const)(
    'approval activates only shadow; separate promotion observes the real %s boundary',
    { timeout: 35_000 },
    exerciseMachineRoute,
  );
});
