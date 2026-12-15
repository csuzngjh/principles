import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeStateHandle, hydratePITaskRecord } from '@principles/core/runtime';
import { scanPolicyRefinementTriggers } from '../src/policy-refinement-scan.js';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const workspaces: Workspace[] = [];
afterEach(() => { for (const workspace of workspaces.splice(0)) removeWorkspace(workspace); });

describe('scanPolicyRefinementTriggers', () => {
  it('enqueues one executable refiner task for a live policy over the false-positive threshold, then dedupes', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    await seedPolicy(workspace.connection, {
      ruleId: 'rule-scan',
      action: 'code_tool_hook_live_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-scan' }),
    });
    for (const targetId of ['session-a', 'session-b']) {
      workspace.ledger.addLabel({
        ruleLineageId: 'lineage-scan', targetKind: 'session', targetId,
        label: 'false_positive', actorKind: 'owner', ownerId: 'owner-test', note: 'not applicable here',
      }, new Date());
    }
    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const first = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(first.scanned).toBe(1);
      expect(first.enqueued).toHaveLength(1);
      const task = await handle.stateManager.getTask(first.enqueued[0] ?? '');
      expect(task?.taskKind).toBe('policy_refiner');
      expect(task?.maxAttempts).toBe(3);
      const pi = task === null ? null : hydratePITaskRecord(task);
      expect(pi?.channel).toBe('code_tool_hook');
      expect(pi?.dependencyTaskIds).toEqual([]);
      expect(pi?.inputArtifactRefs).toEqual([{ artifactType: 'rule_policy', ref: 'art-rule-scan' }]);

      const second = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(second.enqueued).toEqual([]);
      expect(second.suppressed.some((item) => item.reason === 'refinement_already_queued')).toBe(true);
      workspace.connection.getDb().prepare("UPDATE tasks SET status = 'failed' WHERE task_id = ?").run(first.enqueued[0]);
      const repeat = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(repeat.enqueued).toEqual([]);
      expect(repeat.suppressed[0]?.reason).toBe('refinement_revision_already_attempted');
      workspace.ledger.addLabel({
        ruleLineageId: 'lineage-scan', targetKind: 'session', targetId: 'session-c',
        label: 'missed', actorKind: 'owner', ownerId: 'owner-test',
      }, new Date());
      const revised = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(revised.enqueued).toHaveLength(1);
      expect(revised.enqueued).not.toEqual(first.enqueued);
    } finally { await handle.close(); }
  });

  it('uses the complete live window and a session-deduped trigger numerator even when newer shadow rows exceed 1000', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const seeded = await seedPolicy(workspace.connection, {
      ruleId: 'rule-scan-window',
      action: 'code_tool_hook_live_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-scan-window' }),
    });
    const baseMs = Date.now() - 2 * 24 * 60 * 60 * 1000;
    const record = (input: {
      readonly mode: 'live' | 'shadow';
      readonly session: string;
      readonly toolCallId: string;
      readonly offsetMs: number;
    }) => {
      workspace.ledger.recordDecision({
        ruleId: 'rule-scan-window',
        ruleLineageId: 'lineage-scan-window',
        artifactId: seeded.artifactId,
        activationId: seeded.activationId,
        mode: input.mode,
        hostKind: 'codex',
        projectWorkspacePath: workspace.project,
        hostSessionId: input.session,
        toolCallId: input.toolCallId,
        exprResult: 'true',
        conclusion: input.mode === 'live' ? 'remind' : 'observe',
        missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] },
        facts: { 'action.kind': 'write' },
        advisoryDelivered: input.mode === 'live',
      }, new Date(baseMs + input.offsetMs));
    };
    record({ mode: 'live', session: 'triggered-a', toolCallId: 'live-a-1', offsetMs: 0 });
    record({ mode: 'live', session: 'triggered-a', toolCallId: 'live-a-2', offsetMs: 1000 });
    record({ mode: 'live', session: 'triggered-b', toolCallId: 'live-b-1', offsetMs: 2000 });
    for (let index = 0; index < 1000; index += 1) {
      record({ mode: 'shadow', session: `shadow-${index}`, toolCallId: `shadow-call-${index}`, offsetMs: 3000 + index });
    }
    for (const hostSessionId of ['triggered-a', 'triggered-b', 'applicable-c', 'applicable-d']) {
      workspace.ledger.bumpApplicable({ ruleId: 'rule-scan-window', mode: 'live', hostSessionId }, new Date());
    }

    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const result = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(result.enqueued).toHaveLength(1);
    } finally { await handle.close(); }
  });

  it('uses the complete label window even when more than 1000 newer non-triggering labels exist', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    await seedPolicy(workspace.connection, {
      ruleId: 'rule-scan-label-window',
      action: 'code_tool_hook_live_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-scan-label-window' }),
    });
    const baseMs = Date.now() - 2 * 24 * 60 * 60 * 1000;
    workspace.ledger.addLabel({
      ruleLineageId: 'lineage-scan-label-window', targetKind: 'session', targetId: 'missed-session',
      label: 'missed', actorKind: 'owner', ownerId: 'owner-test', note: 'the oldest in-window label still counts',
    }, new Date(baseMs));
    for (let index = 0; index < 1000; index += 1) {
      workspace.ledger.addLabel({
        ruleLineageId: 'lineage-scan-label-window', targetKind: 'session', targetId: `correct-${index}`,
        label: 'correct_block', actorKind: 'owner', ownerId: 'owner-test', note: 'non-triggering noise',
      }, new Date(baseMs + index + 1));
    }

    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const result = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(result.enqueued).toHaveLength(1);
    } finally { await handle.close(); }
  });

  it('does not count a previous version\'s same-lineage decisions toward the current ruleId trigger rate', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    const seeded = await seedPolicy(workspace.connection, {
      ruleId: 'rule-scan-v2',
      action: 'code_tool_hook_live_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-scan-versioned' }),
    });
    const baseMs = Date.now() - 2 * 24 * 60 * 60 * 1000;
    for (const [index, hostSessionId] of ['old-triggered-a', 'old-triggered-b'].entries()) {
      workspace.ledger.recordDecision({
        ruleId: 'rule-scan-v1',
        ruleLineageId: 'lineage-scan-versioned',
        artifactId: 'art-rule-scan-v1',
        activationId: 'act-rule-scan-v1',
        mode: 'live',
        hostKind: 'codex',
        projectWorkspacePath: workspace.project,
        hostSessionId,
        toolCallId: `old-call-${index}`,
        exprResult: 'true',
        conclusion: 'remind',
        missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] },
        facts: { 'action.kind': 'write' },
        advisoryDelivered: true,
      }, new Date(baseMs + index));
    }
    for (const hostSessionId of ['current-a', 'current-b', 'current-c', 'current-d']) {
      workspace.ledger.bumpApplicable({ ruleId: 'rule-scan-v2', mode: 'live', hostSessionId }, new Date());
    }

    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const result = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(result.enqueued).toEqual([]);
    } finally { await handle.close(); }
  });

  it('suppresses refinement while a challenger activation exists for the same lineage', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    await seedPolicy(workspace.connection, {
      ruleId: 'rule-live', action: 'code_tool_hook_live_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-shared' }),
    });
    await seedPolicy(workspace.connection, {
      ruleId: 'rule-challenger', action: 'code_tool_hook_challenger_activate',
      enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-shared' }),
    });
    for (const targetId of ['session-a', 'session-b']) {
      workspace.ledger.addLabel({
        ruleLineageId: 'lineage-shared', targetKind: 'session', targetId,
        label: 'false_positive', actorKind: 'owner', ownerId: 'owner-test', note: 'not applicable here',
      }, new Date());
    }
    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const result = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(result.scanned).toBe(1);
      expect(result.enqueued).toEqual([]);
    } finally { await handle.close(); }
  });

  it('does not enqueue for shadow-only policies or below-threshold live policies', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    await seedPolicy(workspace.connection, {
      ruleId: 'rule-shadow', action: 'code_tool_hook_shadow_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-shadow' }),
    });
    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const result = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(result.scanned).toBe(0);
      expect(result.enqueued).toEqual([]);
    } finally { await handle.close(); }
  });
});
