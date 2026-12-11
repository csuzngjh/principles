/**
 * RulePolicy canary — RuleHost gate + interception receipt + lineage.
 *
 * This is the RulePolicy successor of the retired executable RuleCode canary:
 * a validated rule artifact is armed through the real activation and Owner
 * digest-binding rows, judged by the real production gate, then passed through
 * the real OpenClaw interception adapter. The protected object is not policy
 * authoring; it is the production receipt/lineage chain.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { SqliteConnection } from '@principles/core/runtime';
import { createProductionRuleHostGate } from '@principles/host-runtime';
import type { HostEvent } from '@principles/core/host';
import { handleSharedRuleHostResult } from '../../src/hooks/gate.js';
import type { PluginHookBeforeToolCallEvent, PluginHookToolContext } from '../../src/openclaw-sdk.js';
import { WorkspaceContext } from '../../src/core/workspace-context.js';
import { primeOpenclawTestDatabases } from '../test-utils.js';
import { seedRulePolicy } from '../helpers/rule-policy-fixture.js';

const PRINCIPLE_ID = '2d23707d-11a3-4484-a35d-124e19904eac';
const EVALUATOR_TASK_ID = 'canary-rule-eval-001';
const RULE_ID = `rule-${EVALUATOR_TASK_ID}`;
const ARTIFACT_ID = `pi-rule-${EVALUATOR_TASK_ID}-run_canary-rule-eval_1`;
const ARTIFACT_VERSION = createHash('sha256').update(ARTIFACT_ID, 'utf8').digest('hex');
const ACTIVATION_ID = `act_code_${RULE_ID}_${ARTIFACT_VERSION}`;
const SESSION_ID = 'canary-rule-policy-session';
const CANARY_BLOCK_REASON = 'CANARY_POLICY_BLOCK_5e2a';

let workspaceDir: string;
let sqliteConn: SqliteConnection;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-rule-policy-canary-'));
  primeOpenclawTestDatabases(workspaceDir);
  WorkspaceContext.clearCache();
  sqliteConn = new SqliteConnection(workspaceDir);
  sqliteConn.getDb();
});

afterEach(() => {
  WorkspaceContext.clearCache();
  try { sqliteConn?.close(); } catch { /* best-effort */ }
  try { fs.rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows */ }
});

async function persistAndActivatePolicy(): Promise<void> {
  await seedRulePolicy(sqliteConn, {
    artifactId: ARTIFACT_ID,
    activationId: ACTIVATION_ID,
    principleId: PRINCIPLE_ID,
    ruleId: RULE_ID,
    lineageArtifactIds: ['pi-art-scribe-canary-001'],
    targetRef: `impl://${RULE_ID}_${ARTIFACT_VERSION}`,
    label: CANARY_BLOCK_REASON,
    trigger: { anyUnder: { fact: 'action.targets' }, prefixes: ['protected/'] },
  });
}

function protectedPath(): string {
  return path.join(workspaceDir, 'protected', 'blocked.txt');
}

function safePath(): string {
  return path.join(workspaceDir, 'file.txt');
}

function makeHostEvent(filePath: string, toolCallId: string): HostEvent {
  return {
    kind: 'before_tool_call',
    context: { workspaceDir, sessionId: SESSION_ID, toolName: 'write', toolCallId },
    rawPayload: { toolInput: { toolName: 'write', params: { file_path: filePath, content: 'payload' } } },
    source: 'openclaw:before_tool_call',
  };
}

function makePluginEvent(filePath: string, toolUseId: string): PluginHookBeforeToolCallEvent {
  return { toolName: 'write', params: { file_path: filePath, content: 'payload' }, toolUseId } as PluginHookBeforeToolCallEvent;
}

function makeCtx(): PluginHookToolContext & { workspaceDir: string } {
  return { workspaceDir, sessionId: SESSION_ID, logger: { warn: () => undefined, error: () => undefined, info: () => undefined } };
}

describe('RulePolicy canary — real RuleHost gate, interception receipt and lineage', () => {
  it('before activation the rule is not enforced; a non-matching call is never blocked', async () => {
    const gate = createProductionRuleHostGate({ hostKind: 'openclaw' });
    const before = await gate(makeHostEvent(protectedPath(), 'toolu-canary-0'));
    expect(before.decision).toBe('allow');

    await persistAndActivatePolicy();
    const unmatched = await gate(makeHostEvent(safePath(), 'toolu-canary-1'));
    expect(unmatched.decision).toBe('allow');
    expect((unmatched.metadata as { evaluatedLiveRules?: number }).evaluatedLiveRules).toBe(1);
    expect((unmatched.metadata as { policyEvaluated?: boolean }).policyEvaluated).toBe(true);
  }, 60_000);

  it('live policy: the gate denies, and the receipt carries the activated rule lineage', async () => {
    await persistAndActivatePolicy();

    const gate = createProductionRuleHostGate({ hostKind: 'openclaw' });
    const gateResult = await gate(makeHostEvent(protectedPath(), 'toolu-canary-2'));
    expect(gateResult.decision).toBe('deny');
    expect(gateResult.reason).toContain(CANARY_BLOCK_REASON);
    const metadata = gateResult.metadata as { ruleId?: string; principleId?: string; evaluations?: { activationId?: string }[] };
    expect(metadata.ruleId).toBe(RULE_ID);
    expect(metadata.principleId).toBe(PRINCIPLE_ID);

    const handled = handleSharedRuleHostResult(makePluginEvent(protectedPath(), 'toolu-canary-2'), makeCtx(), gateResult);
    expect(handled?.block).toBe(true);

    const db = sqliteConn.getDb();
    const artifact = db.prepare('SELECT source_principle_id AS p, source_rule_id AS r, lineage_artifact_ids AS lineage FROM pi_artifacts WHERE artifact_id = ?')
      .get(ARTIFACT_ID) as { p: string; r: string; lineage: string };
    const activation = db.prepare('SELECT activation_id AS id, target_ref AS t, action AS a FROM activations WHERE artifact_id = ?')
      .get(ARTIFACT_ID) as { id: string; t: string; a: string };
    const applications = db.prepare(
      'SELECT principle_id AS p, rule_id AS r, activation_id AS a, kind AS k, channel AS c, tool_name AS tool FROM principle_applications WHERE kind = ?',
    ).all('rule_blocked') as { p: string; r: string; a: string | null; k: string; c: string; tool: string }[];

    expect(JSON.parse(artifact.lineage)).toEqual(['pi-art-scribe-canary-001']);
    expect(activation.a).toBe('code_tool_hook_live_activate');
    expect(metadata.evaluations?.some((evaluation) => evaluation.activationId === activation.id)).toBe(true);
    expect(applications).toHaveLength(1);
    const receipt = applications[0];
    expect(receipt?.p).toBe(artifact.p);
    expect(activation.t).toBe(`impl://${artifact.r}_${ARTIFACT_VERSION}`);
    expect(receipt?.r).toBe(artifact.r);
    expect(receipt?.a).toBe(activation.id);
    expect(receipt?.c).toBe('code_tool_hook');
    expect(receipt?.tool).toBe('write');

    const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    try {
      const blocks = trajectory.prepare('SELECT tool_name AS tool, reason AS reason FROM gate_blocks').all() as { tool: string; reason: string }[];
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.tool).toBe('write');
      expect(blocks[0]?.reason).toContain(CANARY_BLOCK_REASON);
    } finally {
      trajectory.close();
    }
  }, 60_000);
});
