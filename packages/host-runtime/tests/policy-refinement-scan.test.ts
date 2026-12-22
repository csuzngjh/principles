import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getDefaultPdConfig, createRuntimeStateHandle, hydratePITaskRecord } from '@principles/core/runtime';
import { scanPolicyRefinementTriggers } from '../src/policy-refinement-scan.js';
import { createWorkspace, removeWorkspace, seedPolicy, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const workspaces: Workspace[] = [];
function configure(workspace: Workspace, model = 'model-a') {
  const config = getDefaultPdConfig();
  config.runtimeProfiles['fixture'] = { type: 'pi-ai', provider: 'openai', model, apiKeyEnv: 'PD_REFINER_TEST_KEY' };
  config.internalAgents.defaultRuntime = 'fixture';
  vi.stubEnv('PD_REFINER_TEST_KEY', 'fixture-key');
  fs.writeFileSync(path.join(workspace.gov, '.pd', 'config.yaml'), JSON.stringify(config));
}
afterEach(() => { vi.unstubAllEnvs(); for (const workspace of workspaces.splice(0)) removeWorkspace(workspace); });

describe('scanPolicyRefinementTriggers', () => {
  it('enqueues one executable refiner task for a live policy over the false-positive threshold, then dedupes', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    configure(workspace);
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
      vi.stubEnv('PD_REFINER_TEST_KEY', '');
      const unavailable = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(unavailable.enqueued).toEqual([]);
      expect(unavailable.suppressed[0]?.reason).toMatch(/^refiner_runtime_/);
      configure(workspace);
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
      const db = workspace.connection.getDb();
      const terminal = db.prepare("UPDATE tasks SET last_error=? WHERE task_id=?");
      for (const [failure, reason] of [['runtime_unavailable', 'refiner_runtime_repair_required'], ['input_invalid', 'refiner_input_repair_required']]) {
        terminal.run(failure, first.enqueued[0]);
        const paused = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
        expect(paused.enqueued).toEqual([]);
        expect(paused.suppressed[0]?.reason).toBe(reason);
      }
      terminal.run('timeout', first.enqueued[0]);
      const revised = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(revised.enqueued).toHaveLength(1);
      expect(revised.enqueued).not.toEqual(first.enqueued);
      db.prepare("UPDATE tasks SET status='failed', last_error='runtime_unavailable' WHERE task_id=?").run(revised.enqueued[0]);
      configure(workspace, 'model-b');
      const probe = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(probe.enqueued).toHaveLength(1);
      expect((await handle.stateManager.getTask(probe.enqueued[0] ?? ''))?.maxAttempts).toBe(1);
      expect((await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager)).enqueued).toEqual([]);
    } finally { await handle.close(); }
  });

  it('uses the complete live window and a session-deduped trigger numerator even when newer shadow rows exceed 1000', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    configure(workspace);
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
    for (const [idx, hostSessionId] of ['applicable-c', 'applicable-d'].entries()) {
      workspace.ledger.recordApplicable({
        ruleId: 'rule-scan-window',
        ruleLineageId: 'lineage-scan-window',
        artifactId: seeded.artifactId,
        activationId: seeded.activationId,
        mode: 'live',
        hostKind: 'codex',
        projectWorkspacePath: workspace.project,
        hostSessionId,
        toolCallId: `live-non-trigger-${idx}`,
        exprResult: 'false',
        conclusion: 'observe',
        missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] },
        facts: { 'action.kind': 'read' },
        advisoryDelivered: false,
      }, new Date(baseMs + 5000 + idx));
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
    configure(workspace);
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
    configure(workspace);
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
    configure(workspace);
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
    configure(workspace);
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

  it('enqueues a new refinement revision when Owner rejects a challenger candidate, then dedupes until new feedback arrives', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    configure(workspace);
    await seedPolicy(workspace.connection, {
      ruleId: 'rule-scan-reject',
      action: 'code_tool_hook_live_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-scan-reject' }),
    });
    for (const targetId of ['session-r1', 'session-r2']) {
      workspace.ledger.addLabel({
        ruleLineageId: 'lineage-scan-reject', targetKind: 'session', targetId,
        label: 'false_positive', actorKind: 'owner', ownerId: 'owner-test', note: 'too broad',
      }, new Date());
    }
    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const first = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(first.enqueued).toHaveLength(1);
      const db = workspace.connection.getDb();
      db.prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(first.enqueued[0]);
      const deduped = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(deduped.enqueued).toEqual([]);
      expect(deduped.suppressed[0]?.reason).toBe('refinement_revision_already_attempted');

      // Seed a deactivated challenger activation and an Owner rejection decision for the same lineage.
      const challenger = await seedPolicy(workspace.connection, {
        ruleId: 'rule-scan-reject-v2',
        action: 'code_tool_hook_challenger_activate',
        enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
        rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-scan-reject' }),
      });
      const rejectedAt = new Date().toISOString();
      db.prepare('UPDATE activations SET deactivated_at = ? WHERE activation_id = ?').run(rejectedAt, challenger.activationId);
      db.prepare(`INSERT INTO activation_decisions (
        decision_id, subject_kind, activation_id, artifact_id, artifact_digest, decision,
        principal_kind, owner_id, authentication_method, credential_id,
        reason_code, note, decided_at
      ) VALUES (?, 'activation', ?, ?, 'digest-challenger', 'reject_after_shadow', 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'too_noisy', 'narrow scope to production writes', ?)`)
        .run('dec-reject-1', challenger.activationId, challenger.artifactId, rejectedAt);

      const afterReject = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(afterReject.enqueued).toHaveLength(1);
      expect(afterReject.enqueued[0]).not.toBe(first.enqueued[0]);
      db.prepare("UPDATE tasks SET status = 'succeeded' WHERE task_id = ?").run(afterReject.enqueued[0]);
      const dedupedAgain = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(dedupedAgain.enqueued).toEqual([]);
      expect(dedupedAgain.suppressed[0]?.reason).toBe('refinement_revision_already_attempted');
    } finally { await handle.close(); }
  });

  it('does not trigger a distorted trigger_rate refinement when retention pruning deleted part of the 14-day window', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    configure(workspace);
    const seeded = await seedPolicy(workspace.connection, {
      ruleId: 'rule-scan-pruned',
      action: 'code_tool_hook_live_activate',
      enforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 },
      rewriteContent: (content) => ({ ...content, ruleLineageId: 'lineage-scan-pruned' }),
    });
    const nowMs = Date.now();
    const tenDaysAgo = new Date(nowMs - 10 * 24 * 60 * 60 * 1000);
    const oneDayAgo = new Date(nowMs - 1 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 10; i += 1) {
      workspace.ledger.recordApplicable({
        ruleId: 'rule-scan-pruned', ruleLineageId: 'lineage-scan-pruned',
        artifactId: seeded.artifactId, activationId: seeded.activationId,
        mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project,
        hostSessionId: 'old-clean-session', toolCallId: `old-ok-${i}`,
        exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'read' }, advisoryDelivered: false,
      }, new Date(tenDaysAgo.getTime() + i));
    }
    workspace.ledger.recordApplicable({
      ruleId: 'rule-scan-pruned', ruleLineageId: 'lineage-scan-pruned',
      artifactId: seeded.artifactId, activationId: seeded.activationId,
      mode: 'live', hostKind: 'codex', projectWorkspacePath: workspace.project,
      hostSessionId: 'recent-triggered', toolCallId: 'recent-1',
      exprResult: 'true', conclusion: 'remind', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.kind': 'write' }, advisoryDelivered: true,
    }, oneDayAgo);
    expect(workspace.ledger.purgeDecisionsOlderThan(new Date(nowMs - 8 * 24 * 60 * 60 * 1000)).purged).toBe(10);

    const handle = await createRuntimeStateHandle({ workspaceDir: workspace.gov, readonly: false });
    try {
      const result = await scanPolicyRefinementTriggers(workspace.gov, handle.stateManager);
      expect(result.enqueued).toEqual([]);
      expect(result.suppressed).toContainEqual({ ruleLineageId: 'lineage-scan-pruned', reason: 'policy_metrics_history_incomplete' });
    } finally { await handle.close(); }
  });
});
