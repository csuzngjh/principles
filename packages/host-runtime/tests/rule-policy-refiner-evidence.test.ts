import { afterEach, describe, expect, it } from 'vitest';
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
    }, new Date());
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
    expect(input.host).toEqual({ exemptPrefixes: ['.principles/modes/'], hasDesignGate: true, hasAdvisoryChannel: true });
    expect(input.currentInputContract).toMatchObject({ sourceScribeArtifactId: 'scribe-artifact-evidence' });
    expect(input.ruleCard).not.toBeNull();
    expect(input.principle).toMatchObject({ principleDraft: { statement: 'Verify writes before editing.' } });
    expect(input.labelCases).toHaveLength(1);
    const falsePositive = input.samples.find((sample) => typeof sample === 'object' && sample !== null && Reflect.get(sample, 'kind') === 'false_positive');
    expect(falsePositive).toMatchObject({ decisionId: decision.decisionId, facts: { 'action.kind': 'write' } });
    const waiver = input.samples.find((sample) => typeof sample === 'object' && sample !== null && Reflect.get(sample, 'kind') === 'waiver');
    expect(waiver).toMatchObject({ hostSessionId: SESSION, facts: { 'action.kind': 'write' } });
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

  it('keeps the full appeal window and binds each appeal to the pre-appeal decision of its exact host/project/session', async () => {
    const { workspace, artifactId } = await seedEvidenceWorkspace();
    const base = Date.now() - 60_000;
    const recordDecision = (input: {
      readonly projectWorkspacePath: string;
      readonly hostKind: 'codex' | 'openclaw' | 'workbuddy';
      readonly toolCallId: string;
      readonly offsetMs: number;
      readonly fact: string;
    }) => workspace.ledger.recordDecision({
      ruleId: 'rule-evidence', ruleLineageId: 'lineage-evidence', artifactId, activationId: 'act-rule-evidence',
      mode: 'live', hostKind: input.hostKind, projectWorkspacePath: input.projectWorkspacePath, hostSessionId: SESSION,
      toolCallId: input.toolCallId, exprResult: 'true', conclusion: 'remind', missing: { acts: ['verify'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': input.fact }, advisoryDelivered: true,
    }, new Date(base + input.offsetMs));

    recordDecision({ projectWorkspacePath: workspace.project, hostKind: 'codex', toolCallId: 'before-appeal', offsetMs: 0, fact: 'write' });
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
          version: 1,
          situation: { class: 'substantial', reason: 'unrelated sessions must not evict appeal evidence' },
          mode: 'plan',
          acts: { verify: { checks: [{ what: 'noise', how: 'test', result: 'pass' }], gaps: [] } },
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
      facts: { 'action.kind': 'write' },
      decisionId: expect.any(String),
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
