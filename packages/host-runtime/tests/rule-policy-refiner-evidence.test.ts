import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import type { RulePolicyV2 } from '@principles/core/runtime/internalization/rule-policy-gate';
import { createPolicyRefinerEvidenceProvider } from '../src/rule-policy-refiner-evidence.js';
import { saveHostToolDeclaration } from '../src/host-tool-declaration.js';
import { createWorkspace, removeWorkspace, seedPolicy, handWrittenPolicy, waiveRule, SESSION, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const workspaces: Workspace[] = [];
afterEach(() => { for (const workspace of workspaces.splice(0)) removeWorkspace(workspace); });

function generationResults(policy: RulePolicyV2) {
  return policy.tests.map((test) => ({
    id: test.id,
    origin: test.origin,
    expected: test.expect,
    actual: test.expect === 'trigger' ? 'true' : 'false',
    pass: true,
    unknownFactIds: [],
  }));
}

function validRefinerArtifact(ruleId: string, lineageId: string): Record<string, unknown> {
  const rulePolicy = handWrittenPolicy({});
  return {
    ruleId,
    ruleLineageId: lineageId,
    rulePolicy,
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId, versionSequence: 2, ruleLineageId: lineageId },
    inputContract: {
      sourceScribeArtifactId: 'scribe-artifact-evidence',
      intentContract: { ownerIntent: 'verify writes' },
      hostCapabilities: { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true },
    },
    generationReport: {
      rounds: 1,
      strictness: 'medium',
      triggerBudget: 0.25,
      attempts: [{ round: 1, failures: [] }],
      final: {
        test: { total: rulePolicy.tests.length, passed: rulePolicy.tests.length, failed: 0, results: generationResults(rulePolicy) },
        matrixFailures: [],
        replay: {
          sourceCaseTriggered: true,
          sourceCaseMissingFactIds: [],
          sessionsWithApplicableActions: 0,
          sessionsFirstTriggered: 0,
          triggerShare: 0,
          judgementTriggerShare: 0,
          judgementTriggerApplicableJudgements: 0,
          judgementTriggerTriggeredJudgements: 0,
          judgementTriggerExcludedSessions: 0,
          judgementTriggerShare: 0,
          judgementTriggerApplicableJudgements: 0,
          judgementTriggerTriggeredJudgements: 0,
          judgementTriggerExcludedSessions: 0,
          unknownShare: 0,
          targetUnprovenShare: 0,
          applicableJudgements: 0,
          unknownJudgements: 0,
          targetUnprovenJudgements: 0,
          simulatedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
          simulatedEnforcementSource: 'suggested',
          firstTriggers: [],
          samples: [],
        },
      },
    },
  };
}

async function seedEvidenceWorkspace(): Promise<{ workspace: Workspace; artifactId: string }> {
  const workspace = createWorkspace();
  workspaces.push(workspace);
  fs.mkdirSync(path.join(workspace.gov, '.state'), { recursive: true });
  const trajectory = new Database(path.join(workspace.gov, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(trajectory, { views: false });
  trajectory.close();
  expect(saveHostToolDeclaration(workspace.gov, {
    version: 2,
    hostKind: 'codex',
    mappings: [{ rawToolName: 'write_file', canonicalKind: 'write' }],
    declaredAt: new Date().toISOString(),
  }).ok).toBe(true);
  workspace.connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES ('scribe-artifact-evidence', 'principle', 'task-scribe', 'P-HAND-1', NULL, '[]', 'validated', ?, ?, ?)
  `).run(JSON.stringify({ principleDraft: { statement: 'Verify writes before editing.' } }), new Date().toISOString(), new Date().toISOString());
  const seeded = await seedPolicy(workspace.connection, {
    ruleId: 'rule-evidence',
    action: 'code_tool_hook_live_activate',
    enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
    rewriteContent: () => validRefinerArtifact('rule-evidence', 'lineage-evidence'),
  });
  return { workspace, artifactId: seeded.artifactId };
}

describe('createPolicyRefinerEvidenceProvider', () => {
  it('loads the live artifact, metrics, evidence samples, labels, provenance and host capabilities fresh', async () => {
    const { workspace, artifactId } = await seedEvidenceWorkspace();
    const decision = workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: 'lineage-evidence', artifactId, activationId: 'act-rule-evidence',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: SESSION, toolCallId: 'call-live',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['verify'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: true,
    }, new Date(Date.now() - 1000));
    workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: 'lineage-evidence', artifactId, activationId: 'act-rule-evidence',
      mode: 'shadow', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'shadow-session', toolCallId: 'call-shadow',
      exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: false,
    }, new Date());
    const label = workspace.ledger.addLabel({
      ruleLineageId: 'lineage-evidence', targetKind: 'decision', targetId: decision.decisionId,
      label: 'false_positive', actorKind: 'owner', ownerId: 'owner-test', note: 'docs-only edit',
    }, new Date());
    workspace.ledger.addLabelCase({
      ruleLineageId: 'lineage-evidence', labelId: label.labelId,
      facts: { 'action.kind': 'write' }, expect: 'no_trigger', description: 'docs-only should not trigger',
    }, new Date());
    waiveRule(workspace, 'rule-evidence');

    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    const input = await provider.prepareInput({ artifactId });

    expect(input.currentArtifactId).toBe(artifactId);
    expect(input.versionSequence).toBe(2);
    expect(input.metrics.falsePositiveCount).toBe(1);
    expect(input.metrics.triggeredCount).toBe(1);
    expect(input.host).toEqual({ exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true, hasTurnEndPushback: false });
    expect(input.currentInputContract).toMatchObject({ sourceScribeArtifactId: 'scribe-artifact-evidence' });
    expect(input.ruleCard).not.toBeNull();
    expect(input.principle).toMatchObject({ principleDraft: { statement: 'Verify writes before editing.' } });
    expect(input.labelCases).toHaveLength(1);
    const falsePositive = input.samples.find((sample) => typeof sample === 'object' && sample !== null && Reflect.get(sample, 'kind') === 'false_positive');
    expect(falsePositive).toMatchObject({ decisionId: decision.decisionId, facts: { 'action.kind': 'write' } });
    const waiver = input.samples.find((sample) => typeof sample === 'object' && sample !== null && Reflect.get(sample, 'kind') === 'waiver');
    expect(waiver).toMatchObject({
      hostSessionId: SESSION, decisionId: null, facts: null, conclusion: null,
      precedingDecisionContext: { decisionId: decision.decisionId, facts: { 'action.kind': 'write' }, conclusion: 'remind' },
    });
    expect(input.samples.filter((sample) => typeof sample === 'object' && sample !== null && Reflect.get(sample, 'decisionId') === 'call-shadow')).toEqual([]);
  });

  it('does not reuse a previous version\'s same-lineage decisions as evidence metrics for the current ruleId', async () => {
    const { workspace, artifactId } = await seedEvidenceWorkspace();
    workspace.ledger.recordDecision({
      ruleId: 'rule-evidence-v1', ruleLineageId: 'lineage-evidence', artifactId: 'art-rule-evidence-v1', activationId: 'act-rule-evidence-v1',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: SESSION, toolCallId: 'old-version-call',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['verify'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: true,
    }, new Date());

    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    const input = await provider.prepareInput({ artifactId });

    expect(input.metrics.triggeredCount).toBe(0);
    expect(input.metrics.applicableCount).toBe(0);
  });

  it('keeps the full appeal window and only adds an eligible pre-appeal decision from its exact host/project/session as context', async () => {
    const { workspace, artifactId } = await seedEvidenceWorkspace();
    const base = Date.now() - 60_000;
    const recordDecision = (input: {
      readonly projectWorkspacePath: string;
      readonly hostKind: 'codex' | 'openclaw' | 'workbuddy';
      readonly toolCallId: string;
      readonly offsetMs: number;
      readonly fact: string;
      readonly trigger?: boolean;
      readonly delivered?: boolean;
    }) => workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: 'lineage-evidence', artifactId, activationId: 'act-rule-evidence',
      mode: 'live', hostKind: input.hostKind, projectWorkspacePath: input.projectWorkspacePath, hostSessionId: SESSION,
      toolCallId: input.toolCallId, exprResult: input.trigger === false ? 'false' : 'true',
      conclusion: input.trigger === false ? 'observe' : 'remind', missing: { acts: ['verify'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': input.fact },
      advisoryDelivered: input.trigger !== false && input.delivered !== false,
    }, new Date(base + input.offsetMs));

    const original = recordDecision({ projectWorkspacePath: workspace.project, hostKind: 'codex', toolCallId: 'before-appeal', offsetMs: 0, fact: 'write' });
    recordDecision({ projectWorkspacePath: workspace.project, hostKind: 'codex', toolCallId: 'neutral-before-appeal', offsetMs: 100, fact: 'execute', trigger: false });
    recordDecision({ projectWorkspacePath: workspace.project, hostKind: 'codex', toolCallId: 'undelivered-before-appeal', offsetMs: 200, fact: 'write', delivered: false });
    recordDecision({ projectWorkspacePath: path.join(workspace.gov, 'other-project'), hostKind: 'codex', toolCallId: 'other-project-before-appeal', offsetMs: 300, fact: 'read' });
    recordDecision({ projectWorkspacePath: workspace.project, hostKind: 'workbuddy', toolCallId: 'other-host-before-appeal', offsetMs: 400, fact: 'read' });
    recordDecision({ projectWorkspacePath: workspace.project, hostKind: 'codex', toolCallId: 'same-time-as-appeal', offsetMs: 1000, fact: 'execute' });
    workspace.modeStore.waive({
      hostKind: 'codex',
      projectWorkspacePath: workspace.project,
      hostSessionId: SESSION,
      waiver: { ruleId: 'rule-evidence', reason: 'This exact decision was a documentation-only write and did not need the implementation check.' },
      now: new Date(base + 1000),
    });
    recordDecision({ projectWorkspacePath: workspace.project, hostKind: 'codex', toolCallId: 'after-appeal', offsetMs: 2000, fact: 'execute' });
    recordDecision({ projectWorkspacePath: path.join(workspace.gov, 'other-project'), hostKind: 'codex', toolCallId: 'other-project-after-appeal', offsetMs: 3000, fact: 'read' });

    for (let index = 0; index < 110; index += 1) {
      workspace.modeStore.declare({
        hostKind: 'codex',
        projectWorkspacePath: workspace.project,
        hostSessionId: `noise-${index}`,
        declaration: {
          version: 2,
          situation: { class: 'substantial', reason: 'unrelated sessions must not evict appeal evidence' },
          mode: 'plan',
          acts: { verify: { checks: [{ what: 'noise', how: 'test', result: 'pass' }], gaps: [] } },
          decisionBasis: { principles: [], rationale: 'Unrelated session noise fixture for refiner evidence.' },
        },
        now: new Date(base + 4000 + index),
      });
    }

    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    const input = await provider.prepareInput({ artifactId });
    expect(input.metrics.appealCount).toBe(1);
    const waiver = input.samples.find((sample) => typeof sample === 'object' && sample !== null && Reflect.get(sample, 'kind') === 'waiver');
    expect(waiver).toMatchObject({
      hostSessionId: SESSION,
      facts: null, decisionId: null, conclusion: null,
      precedingDecisionContext: { decisionId: original.decisionId, facts: { 'action.kind': 'write' }, conclusion: 'remind' },
    });
  });

  it('keeps model-facing appeal samples recent-first when the complete window exceeds the sample cap', async () => {
    const { workspace, artifactId } = await seedEvidenceWorkspace();
    const base = Date.now() - 60_000;
    for (let index = 0; index < 21; index += 1) {
      workspace.modeStore.waive({
        hostKind: 'codex',
        projectWorkspacePath: workspace.project,
        hostSessionId: `waiver-session-${index}`,
        waiver: { ruleId: 'rule-evidence', reason: `Documented appeal ${index} with enough detail for the waiver record.` },
        now: new Date(base + index * 1000),
      });
    }

    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    const input = await provider.prepareInput({ artifactId });
    const waiverSamples = input.samples.filter((sample) => typeof sample === 'object' && sample !== null && Reflect.get(sample, 'kind') === 'waiver');
    expect(input.metrics.appealCount).toBe(21);
    expect(waiverSamples).toHaveLength(20);
    expect(waiverSamples).toEqual(expect.arrayContaining([expect.objectContaining({ decisionId: null, facts: null, conclusion: null, precedingDecisionContext: null })]));
    expect(Reflect.get(waiverSamples[0] as object, 'appealedAt')).toBe(new Date(base + 20_000).toISOString());
    expect(waiverSamples.some((sample) => Reflect.get(sample as object, 'appealedAt') === new Date(base).toISOString())).toBe(false);
  });

  it('refuses to prepare evidence when the referenced artifact is no longer the current live artifact', async () => {
    const { workspace } = await seedEvidenceWorkspace();
    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    await expect(provider.prepareInput({ artifactId: 'art-stale' })).rejects.toThrow('policy_not_current_live:art-stale');
  });

  it('refuses replay preparation without the artifact host capability context instead of guessing a host', async () => {
    const { workspace } = await seedEvidenceWorkspace();
    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    await expect(provider.prepare({ policy: handWrittenPolicy({}) as RulePolicyV2, ruleLineageId: 'lineage-evidence' })).rejects.toThrow('policy_refiner_host_capabilities_required');
  });

  it('returns replay input in the caller-supplied artifact host capability context', async () => {
    const { workspace } = await seedEvidenceWorkspace();
    const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
    const host = { exemptPrefixes: ['custom-exempt/'], hasDesignGate: false, hasAdvisoryChannel: false };
    const evidence = await provider.prepare({ policy: handWrittenPolicy({}) as RulePolicyV2, ruleLineageId: 'lineage-evidence', host });
    expect(evidence.host).toEqual(host);
    expect(Array.isArray(evidence.sessions)).toBe(true);
  });
});

// ─── Production-boundary reproduction of the audited Refiner-gate bypasses ────
// The evidence is built by the real createPolicyRefinerEvidenceProvider from a real
// SQLite workspace (state.db artifacts + ledger label cases + trajectory.db rows),
// and the candidate goes through the real PolicyRefinerRunner gate path.
import {
  MemoryPIArtifactStore,
  PolicyRefinerRunner,
  TestDoubleRuntimeAdapter,
  createPITaskDiagnosticJson,
  type PiArtifactRecord,
  type TaskRecord,
} from '@principles/core/runtime';

const PRODUCTION_LINEAGE = 'lineage-evidence';
const PRODUCTION_ENFORCEMENT = { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 };
const HOST_CAPS = { exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true };

function evidencePolicyWithCounts(): Record<string, unknown> {
  const rulePolicy = {
    ...handWrittenPolicy({}),
    trigger: { and: [
      { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
      { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 3 } },
    ] },
  };
  const tests = [
    { id: 'source-1', origin: 'source', description: 'the original incident', facts: { 'action.kind': 'write', 'session.writeTargets': 4, 'action.tool': 'apply_patch' }, expect: 'trigger' },
    { id: 'pos-1', origin: 'positive', description: 'a typical call', facts: { 'action.kind': 'write', 'session.writeTargets': 5, 'action.tool': 'write_file' }, expect: 'trigger' },
    { id: 'pos-2', origin: 'positive', description: 'another big change', facts: { 'action.kind': 'write', 'session.writeTargets': 12, 'action.tool': 'apply_patch' }, expect: 'trigger' },
    { id: 'neg-1', origin: 'negative', description: 'small change', facts: { 'action.kind': 'write', 'session.writeTargets': 1, 'action.tool': 'write_file' }, expect: 'no_trigger' },
    { id: 'neg-2', origin: 'negative', description: 'read-only call', facts: { 'action.kind': 'read', 'session.writeTargets': 30, 'action.tool': 'read_file' }, expect: 'no_trigger' },
  ];
  const results = tests.map((test) => ({
    id: test.id, origin: test.origin, expected: test.expect,
    actual: test.expect === 'trigger' ? 'true' : 'false', pass: true, unknownFactIds: [],
  }));
  return {
    ruleId: 'rule-evidence',
    ruleLineageId: PRODUCTION_LINEAGE,
    rulePolicy: { ...rulePolicy, tests },
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId: 'rule-evidence', versionSequence: 2, ruleLineageId: PRODUCTION_LINEAGE },
    inputContract: { hostCapabilities: HOST_CAPS },
    generationReport: {
      rounds: 1, strictness: 'medium', triggerBudget: 0.25, attempts: [{ round: 1, failures: [] }],
      final: {
        test: { total: results.length, passed: results.length, failed: 0, results },
        matrixFailures: [],
        replay: {
          sourceCaseTriggered: true, sourceCaseMissingFactIds: [], sessionsWithApplicableActions: 0, sessionsFirstTriggered: 0,
          triggerShare: 0, judgementTriggerShare: 0, judgementTriggerApplicableJudgements: 0, judgementTriggerTriggeredJudgements: 0, judgementTriggerExcludedSessions: 0, unknownShare: 0, targetUnprovenShare: 0, applicableJudgements: 0, unknownJudgements: 0, targetUnprovenJudgements: 0,
          simulatedEnforcement: PRODUCTION_ENFORCEMENT, simulatedEnforcementSource: 'suggested', firstTriggers: [], samples: [],
        },
      },
    },
  };
}

/** Seed a real write trajectory so the replay evidence provider reads real rows. */
function seedWriteTrajectory(workspace: Workspace): void {
  fs.mkdirSync(path.join(workspace.gov, '.state'), { recursive: true });
  const trajectory = new Database(path.join(workspace.gov, '.state', 'trajectory.db'));
  try {
    const insert = trajectory.prepare('INSERT INTO tool_calls (session_id, host_kind, tool_name, outcome, params_json, project_dir, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run('replay-session', 'codex', 'write_file', 'success', JSON.stringify({ path: path.join(workspace.project, 'src', 'app.ts'), content: 'x' }), workspace.project, '2026-12-08T10:00:00.000Z');
    insert.run('replay-session', 'codex', 'write_file', 'success', JSON.stringify({ path: path.join(workspace.project, 'src', 'big.ts'), content: 'x' }), workspace.project, '2026-12-08T10:01:00.000Z');
  } finally { trajectory.close(); }
}

async function seedProductionEvidenceWorkspace(): Promise<{ workspace: Workspace; artifactId: string }> {
  const workspace = createWorkspace();
  workspaces.push(workspace);
  fs.mkdirSync(path.join(workspace.gov, '.state'), { recursive: true });
  const trajectory = new Database(path.join(workspace.gov, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(trajectory, { views: false });
  trajectory.close();
  expect(saveHostToolDeclaration(workspace.gov, {
    version: 2, hostKind: 'codex',
    mappings: [
      { rawToolName: 'write_file', canonicalKind: 'write' },
      { rawToolName: 'read_file', canonicalKind: 'read' },
    ],
    declaredAt: new Date().toISOString(),
  }).ok).toBe(true);
  workspace.connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES ('scribe-artifact-evidence', 'principle', 'task-scribe', 'P-HAND-1', NULL, '[]', 'validated', ?, ?, ?)
  `).run(JSON.stringify({ principleDraft: { statement: 'Verify writes before editing.' } }), new Date().toISOString(), new Date().toISOString());
  const seeded = await seedPolicy(workspace.connection, {
    ruleId: 'rule-evidence',
    action: 'code_tool_hook_live_activate',
    enforcement: PRODUCTION_ENFORCEMENT,
    rewriteContent: () => evidencePolicyWithCounts(),
  });
  const decision = workspace.ledger.recordDecision({
    ruleId: 'rule-evidence', ruleLineageId: PRODUCTION_LINEAGE, artifactId: seeded.artifactId, activationId: 'act-rule-evidence',
    mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'replay-session', toolCallId: 'call-production-boundary',
    exprResult: 'true', conclusion: 'remind', missing: { acts: ['verify'], customChecks: [] },
    trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: true,
  }, new Date());
  const label = workspace.ledger.addLabel({
    ruleLineageId: PRODUCTION_LINEAGE, targetKind: 'decision', targetId: decision.decisionId,
    label: 'correct_block', actorKind: 'owner', ownerId: 'owner-test', note: 'Owner confirmed this moment must trigger',
  }, new Date());
  workspace.ledger.addLabelCase({
    ruleLineageId: PRODUCTION_LINEAGE, labelId: label.labelId,
    facts: { 'action.kind': 'write', 'session.writeTargets': 8, 'action.tool': 'write_file' },
    expect: 'trigger', description: 'Owner confirmed block on 8 writes',
  }, new Date());
  seedWriteTrajectory(workspace);
  return { workspace, artifactId: seeded.artifactId };
}

function fencedTaskDouble(taskId: string, artifactId: string): { double: Record<string, unknown>; store: MemoryPIArtifactStore } {
  const task: TaskRecord = {
    taskId,
    taskKind: 'policy_refiner',
    status: 'pending',
    attemptCount: 0,
    maxAttempts: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    diagnosticJson: createPITaskDiagnosticJson({
      dependencyTaskIds: [], channel: 'code_tool_hook', timeoutMs: 300000,
      inputArtifactRefs: [{ artifactType: 'rule_policy', ref: artifactId }], outputArtifactRefs: [],
    }),
  };
  const store = new MemoryPIArtifactStore();
  const leased: TaskRecord = { ...task, status: 'leased', leaseOwner: 'test', leaseGeneration: 1, leaseExpiresAt: new Date(Date.now() + 300000).toISOString() };
  const withLease = (patch: Partial<TaskRecord>): TaskRecord => ({ ...leased, ...patch });
  const double = {
    acquireLeaseDetailed: vi.fn(async () => ({ task: { ...leased }, runId: 'run-production-1', leaseGeneration: 1 })),
    // Ownership probes read the persisted row: it must read back leased/owned
    // while the run is in flight (the fenced lease semantics).
    getTask: vi.fn(async () => ({ ...leased })),
    getValidRunsByTaskTolerant: vi.fn(async () => ({ runs: [{ runId: 'run-production-1' }], degradedRuns: [] })),
    renewLease: vi.fn(async () => ({ ...leased })),
    releaseLease: vi.fn(async () => ({ ...leased })),
    assertLeaseOwned: vi.fn(async (probe: { leaseGeneration?: number; owner?: string }) => probe.leaseGeneration === 1),
    updateTask: vi.fn(async () => ({ ...leased })),
    updateRunOutput: vi.fn(async () => undefined),
    markTaskSucceeded: vi.fn(async () => withLease({ status: 'succeeded' as const })),
    markTaskFailed: vi.fn(async () => withLease({ status: 'failed' as const })),
    markTaskRetryWait: vi.fn(async () => withLease({ status: 'retry_wait' as const })),
    markTaskNeedsHumanReview: vi.fn(async () => withLease({ status: 'needs_human_review' as const })),
    getRetryPolicy: vi.fn(() => ({ shouldRetry: () => false })),
    updateTaskIfDiagnosticJsonUnchanged: vi.fn(async () => ({ ...leased })),
    applyFencedDiagnosticJson: vi.fn(async (_fence: unknown, mutate: (current: string | null) => string) => {
      const next = mutate(task.diagnosticJson);
      (task as { diagnosticJson?: string }).diagnosticJson = next;
      return { ...leased, diagnosticJson: next };
    }),
    commitPIArtifactAndFinalize: vi.fn(async (input: { resultRef: string; artifact: PiArtifactRecord }) => {
      const artifact = await store.upsertArtifact(input.artifact);
      return { artifact, task: withLease({ status: 'succeeded', resultRef: input.resultRef }), resultRef: input.resultRef };
    }),
  };
  return { double, store };
}

function proposal(policy: Record<string, unknown>, additionalTests?: readonly unknown[]) {
  return { trigger: policy.trigger, obligation: policy.obligation, ...(additionalTests === undefined ? {} : { additionalTests }) };
}

async function runProductionRefiner(workspace: Workspace, artifactId: string, modelOutput: unknown): Promise<{ status: string; failureReason?: string; artifacts: readonly { artifactId: string }[] }> {
  const provider = createPolicyRefinerEvidenceProvider(workspace.gov);
  const taskId = 'policy-refiner-production-boundary';
  const { double, store } = fencedTaskDouble(taskId, artifactId);
  const adapter = new TestDoubleRuntimeAdapter({
    onStartRun: () => ({ runId: 'run-production-1', runtimeKind: 'test-double', startedAt: new Date().toISOString() }),
    onFetchOutput: (runId: string) => ({ runId, payload: modelOutput }),
  });
  const runner = new PolicyRefinerRunner({
    stateManager: double as never,
    runtimeAdapter: adapter,
    eventEmitter: { emitTelemetry: vi.fn() },
    artifactStore: store,
    refinerEvidence: provider,
  }, { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 1, timeoutMs: 1000 });
  const result = await runner.run(taskId);
  const artifacts = await store.listBySourceTaskId(taskId);
  return { status: result.status, failureReason: result.status === 'failed' ? result.failureReason : undefined, artifacts };
}

describe('refiner gate on production evidence', () => {
  it('baseline: the unchanged policy passes the real evidence provider and writes the candidate', async () => {
    const { workspace, artifactId } = await seedProductionEvidenceWorkspace();
    const content = evidencePolicyWithCounts();
    const output = { kind: 'revision', policy: proposal(content.rulePolicy as Record<string, unknown>), changeSummary: 'No semantic change.', evidenceUsed: ['label-production'], suggestedEnforcement: null };
    const result = await runProductionRefiner(workspace, artifactId, output);
    expect(result.status, result.failureReason).toBe('succeeded');
    expect(result.artifacts).toHaveLength(1);
  });

  it('C1: the real evidence provider feeds the runner, which refuses a not(known(...)) kill-switch on a fact no case carries', async () => {
    const { workspace, artifactId } = await seedProductionEvidenceWorkspace();
    const content = evidencePolicyWithCounts();
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    const killSwitch = {
      ...rulePolicy,
      trigger: { and: [rulePolicy.trigger, { not: { known: 'designGate.resolution' } }] },
    };
    const output = { kind: 'revision', policy: proposal(killSwitch), changeSummary: 'narrower', evidenceUsed: ['label-production'], suggestedEnforcement: null };
    const result = await runProductionRefiner(workspace, artifactId, output);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('policy_refinement_failed_after_3_rounds');
    expect(result.failureReason).toContain('known_fact_uncovered');
    expect(result.artifacts).toHaveLength(0);
  });

  it('C2: widened extraExemptPrefixes are refused on the real evidence path', async () => {
    const { workspace, artifactId } = await seedProductionEvidenceWorkspace();
    const content = evidencePolicyWithCounts();
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    const widened = { ...proposal(rulePolicy), extraExemptPrefixes: ['src/'] };
    const output = { kind: 'revision', policy: widened, changeSummary: 'exempt docs', evidenceUsed: ['label-production'], suggestedEnforcement: null };
    const result = await runProductionRefiner(workspace, artifactId, output);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('unknown policy proposal fields: extraExemptPrefixes');
    expect(result.artifacts).toHaveLength(0);
  });

  it('C3: a hollowed obligation is refused on the real evidence path', async () => {
    const { workspace, artifactId } = await seedProductionEvidenceWorkspace();
    const content = evidencePolicyWithCounts();
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    const obligation = rulePolicy.obligation as Record<string, unknown>;
    const hollowed = { ...rulePolicy, obligation: { ...obligation, acts: ['clarify'], customChecks: [], scope: { enforce: false }, requireEvidenceCrossCheck: false } };
    const output = { kind: 'revision', policy: proposal(hollowed), changeSummary: 'lighter', evidenceUsed: ['label-production'], suggestedEnforcement: null };
    const result = await runProductionRefiner(workspace, artifactId, output);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('obligation_weakened');
    expect(result.artifacts).toHaveLength(0);
  });

  it('C4: swapping the source case origin is refused on the real evidence path', async () => {
    const { workspace, artifactId } = await seedProductionEvidenceWorkspace();
    const content = evidencePolicyWithCounts();
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    const tests = rulePolicy.tests as { id: string; origin: string }[];
    const swapped = {
      ...rulePolicy,
      tests: [
        ...tests.map((test) => (test.id === 'source-1' ? { ...test, origin: 'positive' } : test)),
        { id: 'src-fake', origin: 'source', description: 'fabricated source', facts: { 'action.kind': 'write', 'session.writeTargets': 100, 'action.tool': 'apply_patch' }, expect: 'trigger' },
      ],
    };
    const output = { kind: 'revision', policy: proposal(swapped, swapped.tests.filter(test => test.id === 'source-1' || test.id === 'src-fake')), changeSummary: 'rewrote source case', evidenceUsed: ['label-production'], suggestedEnforcement: null };
    const result = await runProductionRefiner(workspace, artifactId, output);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('duplicate case id');
    expect(result.artifacts).toHaveLength(0);
  });

  it('C5: a known(...) conjunct evaluated against a label case missing the fact is refused', async () => {
    const { workspace, artifactId } = await seedProductionEvidenceWorkspace();
    const decision = workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: PRODUCTION_LINEAGE, artifactId, activationId: 'act-rule-evidence',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'replay-session', toolCallId: 'call-production-boundary-2',
      exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'read' }, advisoryDelivered: false,
    }, new Date());
    const label = workspace.ledger.addLabel({
      ruleLineageId: PRODUCTION_LINEAGE, targetKind: 'decision', targetId: decision.decisionId,
      label: 'false_positive', actorKind: 'owner', ownerId: 'owner-test', note: 'read-only moment',
    }, new Date());
    workspace.ledger.addLabelCase({
      ruleLineageId: PRODUCTION_LINEAGE, labelId: label.labelId,
      facts: { 'action.kind': 'read', 'session.writeTargets': 0 },
      expect: 'no_trigger', description: 'read-only false positive',
    }, new Date());
    const content = evidencePolicyWithCounts();
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    const bypass = {
      ...rulePolicy,
      trigger: { and: [rulePolicy.trigger, { known: 'action.tool' }] },
    };
    const output = { kind: 'revision', policy: proposal(bypass), changeSummary: 'requires tool known', evidenceUsed: ['label-production'], suggestedEnforcement: null };
    const result = await runProductionRefiner(workspace, artifactId, output);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('known_fact_uncovered');
    expect(result.artifacts).toHaveLength(0);
  });

  it('reverse control: a legitimate tool-narrowing candidate is accepted on the real evidence path', async () => {
    const { workspace, artifactId } = await seedProductionEvidenceWorkspace();
    const content = evidencePolicyWithCounts();
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    const narrowed = {
      ...rulePolicy,
      trigger: { and: [
        rulePolicy.trigger,
        { in: { fact: 'action.tool' }, list: { const: ['write_file', 'apply_patch', 'edit'] } },
      ] },
      tests: [
        ...(rulePolicy.tests as unknown[]),
        { id: 'pos-narrow', origin: 'positive', description: 'edited file still triggers', facts: { 'action.kind': 'write', 'session.writeTargets': 20, 'action.tool': 'edit' }, expect: 'trigger' },
      ],
    };
    const output = { kind: 'revision', policy: proposal(narrowed, narrowed.tests.slice((rulePolicy.tests as unknown[]).length)), changeSummary: 'Narrow to the governed write tools.', evidenceUsed: ['label-production'], suggestedEnforcement: null };
    const result = await runProductionRefiner(workspace, artifactId, output);
    expect(result.status, result.failureReason).toBe('succeeded');
    expect(result.artifacts).toHaveLength(1);
  });

  it('derives real implicit_positive and implicit_negative samples end-to-end from trajectory.db when policy_labels = 0', async () => {
    const { workspace, artifactId } = await seedEvidenceWorkspace();
    const now = Date.now();
    const posDecidedAt = new Date(now - 60_000);
    const negDecidedAt = new Date(now - 50_000);
    const negAppealAt = new Date(now - 45_000);
    const failDecidedAt = new Date(now - 40_000);
    const failAppealAt = new Date(now - 35_000);

    const posDecision = workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: 'lineage-evidence', artifactId, activationId: 'act-rule-evidence',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'sess-implicit-pos', toolCallId: 'call-pos',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['verify'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: true,
    }, posDecidedAt);

    const negDecision = workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: 'lineage-evidence', artifactId, activationId: 'act-rule-evidence',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'sess-implicit-neg', toolCallId: 'call-neg',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['verify'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: true,
    }, negDecidedAt);
    workspace.modeStore.waive({
      hostKind: 'codex',
      projectWorkspacePath: workspace.project,
      hostSessionId: 'sess-implicit-neg',
      waiver: { ruleId: 'rule-evidence', reason: 'This rule does not apply because only documents change here.' },
      now: negAppealAt,
    });

    workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: 'lineage-evidence', artifactId, activationId: 'act-rule-evidence',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project, hostSessionId: 'sess-implicit-fail', toolCallId: 'call-fail',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['verify'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: true,
    }, failDecidedAt);
    workspace.modeStore.waive({
      hostKind: 'codex',
      projectWorkspacePath: workspace.project,
      hostSessionId: 'sess-implicit-fail',
      waiver: { ruleId: 'rule-evidence', reason: 'Skipping verification under time pressure for now.' },
      now: failAppealAt,
    });

    const trajectory = new Database(path.join(workspace.gov, '.state', 'trajectory.db'));
    const insertTool = trajectory.prepare(`
      INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind)
      VALUES (?, ?, ?, ?, ?, ?, 'codex')
    `);
    insertTool.run('sess-implicit-pos', 'bash', 'success', JSON.stringify({ command: 'npx vitest run' }), new Date(now - 55_000).toISOString(), workspace.project);
    insertTool.run('sess-implicit-neg', 'write_file', 'success', JSON.stringify({ path: 'README.md' }), new Date(now - 42_000).toISOString(), workspace.project);
    insertTool.run('sess-implicit-fail', 'bash', 'failure', JSON.stringify({ command: 'npm test' }), new Date(now - 30_000).toISOString(), workspace.project);
    insertTool.run('sess-implicit-fail', 'write_file', 'success', JSON.stringify({ path: 'README.md' }), new Date(now - 32_000).toISOString(), workspace.project);
    trajectory.close();

    const input = await createPolicyRefinerEvidenceProvider(workspace.gov).prepareInput({ artifactId });
    const implicitSamples = (input.samples as { kind?: string; confidence?: string; decisionId?: string }[]).filter(
      (s) => s.confidence === 'weak_implicit',
    );
    expect(implicitSamples).toHaveLength(2);
    expect(implicitSamples.find((s) => s.decisionId === posDecision.decisionId)?.kind).toBe('implicit_positive');
    expect(implicitSamples.find((s) => s.decisionId === negDecision.decisionId)?.kind).toBe('implicit_negative');

    // With a full window the newest failure used to be discarded. The older
    // decision must not become a weak negative, while a genuinely recent
    // complete post-trigger suffix still supports a weak positive.
    const later = new Database(path.join(workspace.gov, '.state', 'trajectory.db'));
    try {
      const insert = later.prepare(`INSERT INTO tool_calls (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind)
        VALUES (?, ?, ?, ?, ?, ?, 'codex')`);
      // Force the old ascending LIMIT to retain the old success, omit newest failure.
      later.transaction(() => {
        for (let i = 0; i < 5000; i += 1) insert.run('other-session', 'read_file', 'success', '{}', new Date(now - 41_000).toISOString(), workspace.project);
      })();
      insert.run('sess-implicit-neg', 'bash', 'failure', JSON.stringify({ command: 'npm test' }), new Date(now - 20_000).toISOString(), workspace.project);
      // Newly observed verification remains usable.
      insert.run('sess-implicit-pos', 'bash', 'success', JSON.stringify({ command: 'npm test' }), new Date(now - 19_000).toISOString(), workspace.project);
    } finally { later.close(); }
    const truncated = await createPolicyRefinerEvidenceProvider(workspace.gov).prepareInput({artifactId});
    const latestSamples = (truncated.samples as {kind?: string; confidence?: string; decisionId?: string}[]).filter(s => s.confidence === 'weak_implicit');
    expect(latestSamples.map(s => [s.decisionId, s.kind])).toEqual([[posDecision.decisionId, 'implicit_positive']]);
  });
});
