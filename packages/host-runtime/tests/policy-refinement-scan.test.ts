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
