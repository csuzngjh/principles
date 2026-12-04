/**
 * Pain identity across the production storage and RuleHost boundaries.
 * We seed the Evaluator output contract here; the host-runtime RuleCode
 * canary separately exercises Owner approval and the real shadow writer.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import {
  RuntimeStateManager,
  SqliteActivationStateStore,
  SqliteConnection,
  type RuleHostInput,
} from '@principles/core/runtime';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import { addPrincipleToLedger, loadLedger } from '../../src/core/principle-tree-ledger.js';
import { evaluateThroughSharedGate } from '../helpers/shared-gate-eval.js';
import { safeRmDir } from '../test-utils.js';

describe('Pain ID chain: trajectory -> canonical ledger -> artifact -> live RuleHost', () => {
  it('keeps durable Pain identity traceable to the rule that blocks, and lets a non-match through', async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pain-chain-e2e-'));
    const stateDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    const trajectory = new TrajectoryDatabase({ workspaceDir });
    const state = new RuntimeStateManager({ workspaceDir });
    const painId = 'pain-openclaw-chain-e2e-001';
    const principleId = 'P-CHAIN-001';
    const ruleId = 'rule-chain-001';
    const artifactId = 'pi-rule-chain-001';
    const activationId = 'act-rule-chain-001';
    const sessionId = 'session-openclaw-pain-chain';
    const now = new Date().toISOString();

    try {
      const painRowId = trajectory.recordPainEvent({
        sessionId, source: 'manual', score: 100, reason: 'Owner correction: avoid heartbeat commands',
        severity: 'severe', origin: 'user_manual', canonicalPainId: painId, hostKind: 'openclaw',
      });
      const otherRowId = trajectory.recordPainEvent({
        sessionId, source: 'manual', score: 100, reason: 'Unrelated Owner correction',
        severity: 'severe', origin: 'user_manual', canonicalPainId: 'pain-unrelated', hostKind: 'openclaw',
      });
      expect(Number.isInteger(painRowId)).toBe(true);
      expect(painRowId).toBeGreaterThan(0);
      expect(otherRowId).toBeGreaterThan(painRowId);

      const trajectoryRead = new Database(path.join(stateDir, 'trajectory.db'), { readonly: true, fileMustExist: true });
      try {
        expect(trajectoryRead.prepare(
          'SELECT id, canonical_pain_id, session_id, host_kind FROM pain_events WHERE canonical_pain_id = ?',
        ).get(painId)).toEqual({ id: painRowId, canonical_pain_id: painId, session_id: sessionId, host_kind: 'openclaw' });
      } finally {
        trajectoryRead.close();
      }

      addPrincipleToLedger(stateDir, {
        id: principleId, version: 1, text: 'Do not execute heartbeat commands.', triggerPattern: 'heartbeat',
        action: 'Block heartbeat commands', status: 'active', priority: 'P1', scope: 'general',
        evaluability: 'deterministic', valueScore: 0, adherenceRate: 0, painPreventedCount: 0,
        derivedFromPainIds: [painId], ruleIds: [ruleId], conflictsWithPrincipleIds: [], createdAt: now, updatedAt: now,
      });
      expect(loadLedger(stateDir).tree.principles[principleId]?.derivedFromPainIds).toEqual([painId]);

      await state.initialize();
      await state.piArtifactStore.upsertArtifact({
        artifactId, artifactKind: 'rule', sourceTaskId: 'fixture-evaluator-chain-001',
        sourcePrincipleId: principleId, sourceRuleId: ruleId, lineageArtifactIds: [],
        validationStatus: 'validated', createdAt: now, updatedAt: now,
        contentJson: JSON.stringify({ principleId, ruleId, implementationCode: `
function evaluate(input) {
  var command = input.action.paramsSummary && input.action.paramsSummary.command;
  return typeof command === 'string' && command.indexOf('heartbeat') === 0
    ? { decision: 'block', matched: true, reason: 'PAIN_CHAIN_RULE: owner-protected command' }
    : { decision: 'allow', matched: false, reason: 'outside rule scope' };
}
` }),
      });
      const stored = await state.piArtifactStore.getArtifactById(artifactId);
      expect(stored).toMatchObject({ sourcePrincipleId: principleId, sourceRuleId: ruleId });

      const conn = new SqliteConnection(workspaceDir);
      try {
        // Fixture represents a live activation, not a shortcut in production
        // approval: the companion canary verifies the real approval boundary.
        const activations = new SqliteActivationStateStore(conn);
        await activations.recordActivation({
          activationId, idempotencyKey: `${artifactId}::code_tool_hook`, artifactId,
          channel: 'code_tool_hook', action: 'code_tool_hook_live_activate', targetRef: `impl://${ruleId}`,
          activatedAt: now, deactivatedAt: null,
        });
        expect(conn.getDb().prepare(
          'SELECT artifact_id, target_ref FROM activations WHERE activation_id = ?',
        ).get(activationId)).toMatchObject({ artifact_id: artifactId, target_ref: `impl://${ruleId}` });
      } finally {
        conn.close();
      }

      const input = (command: string): RuleHostInput => ({
        action: { toolName: 'bash', normalizedPath: null, paramsSummary: { command } },
        workspace: { isRiskPath: false },
        session: { sessionId },
        evolution: { epTier: 0 },
        derived: { estimatedLineChanges: 0, bashRisk: 'unknown' },
      });
      const denied = await evaluateThroughSharedGate(workspaceDir, input('heartbeat --status'));
      expect(denied).toMatchObject({
        decision: 'block', matched: true, ruleId, principleId,
        reason: expect.stringContaining('PAIN_CHAIN_RULE'),
      });
      expect(loadLedger(stateDir).tree.principles[denied!.principleId!]?.derivedFromPainIds).toEqual([painId]);
      expect(await evaluateThroughSharedGate(workspaceDir, input('echo safe'))).toBeUndefined();
    } finally {
      await state.close();
      trajectory.dispose();
      safeRmDir(workspaceDir);
    }
  });
});
