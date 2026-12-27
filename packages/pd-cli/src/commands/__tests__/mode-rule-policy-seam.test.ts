/**
 * `pd mode` reads the live RulePolicyV2 set (SPEC-PD-RULE-POLICY-001 design §3, §13).
 * Real state.db rows: an artifact, its activation, and the Owner decision that carries the
 * approved digest and the enforcement. The seam must answer exactly what the gate enforces.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
} from '@principles/core/runtime';
import { ACTIVE_POLICY_SEAM } from '../mode-rule-policy-seam.js';

interface Seed {
  ruleId: string;
  action?: string;
  enforcement?: { start: string; escalateAfterReminders: number | null; waiverQuota: number } | null;
  customChecks?: { id: string; act: string; question: string }[];
  tamper?: boolean;
}

let gov = '';
let connection: SqliteConnection;

beforeEach(() => {
  gov = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-mode-seam-'));
  connection = new SqliteConnection({ workspaceDir: gov });
  connection.getDb();
});

afterEach(() => {
  connection.close();
  fs.rmSync(gov, { recursive: true, force: true });
});

function policyOf(label: string, customChecks: Seed['customChecks']): Record<string, unknown> {
  return {
    version: 2,
    principleId: 'P-SEAM',
    appliesTo: ['write'],
    trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
    obligation: { label, acts: ['verify', 'investigate'], customChecks: customChecks ?? [], freshAfter: 'session', scope: { enforce: false }, requireEvidenceCrossCheck: false },
    suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Edits should be verified so regressions are caught early.' },
    tests: [
      { id: 'source-1', origin: 'source', description: 'the incident', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'pos-1', origin: 'positive', description: 'a write', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'pos-2', origin: 'positive', description: 'another write', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'neg-1', origin: 'negative', description: 'a read', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
      { id: 'neg-2', origin: 'negative', description: 'another read', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
    ],
  };
}

async function seed(input: Seed): Promise<void> {
  const artifactId = `art-${input.ruleId}`;
  const activationId = `act-${input.ruleId}`;
  const content = { ruleId: input.ruleId, rulePolicy: policyOf('Verify before editing', input.customChecks), factCatalogVersion: 1, actRegistryVersion: 1 };
  const row: PiArtifactRow = {
    artifact_id: artifactId, artifact_kind: 'rule', source_task_id: `task-${artifactId}`, source_principle_id: 'P-SEAM', source_rule_id: input.ruleId,
    lineage_artifact_ids: '[]', validation_status: 'validated', content_json: JSON.stringify(content), created_at: '2026-12-05T00:00:00.000Z', updated_at: '2026-12-05T00:00:00.000Z',
  };
  const db = connection.getDb();
  db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId, idempotencyKey: `${artifactId}::code_tool_hook`, artifactId, channel: 'code_tool_hook',
    action: input.action ?? 'code_tool_hook_live_activate', targetRef: `impl://${input.ruleId}`, activatedAt: new Date().toISOString(), deactivatedAt: null,
  });
  const enforcement = input.enforcement === undefined ? { start: 'block', escalateAfterReminders: null, waiverQuota: 2 } : input.enforcement;
  db.prepare(`INSERT INTO activation_decisions (decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json, decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at)
    VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'test_seam', ?)`)
    // A shadow activation is bound by the row the approval path writes (continue_observing); live by promotion.
    .run(`dec-${activationId}`, activationId, artifactId, computeArtifactDigest(mapPiArtifactRow(row)), enforcement === null ? null : JSON.stringify(enforcement),
      input.action === 'code_tool_hook_shadow_activate' ? 'continue_observing' : 'promote_live', '2026-12-05T00:00:01.000Z');
  if (input.tamper === true) db.prepare('UPDATE pi_artifacts SET content_json = replace(content_json, ?, ?) WHERE artifact_id = ?').run('Verify before editing', 'Changed after approval', artifactId);
}

const scope = (): { governanceWorkspace: string; projectWorkspace: string } => ({ governanceWorkspace: gov, projectWorkspace: path.join(gov, 'project') });

describe('ACTIVE_POLICY_SEAM', () => {
  it('has no follow-up questions and accepts no waiver when no policy is active', () => {
    expect(ACTIVE_POLICY_SEAM.loadRequiredCustomCheckIds(scope())).toBeUndefined();
    expect(ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: gov, ruleId: 'nope' })).toBeNull();
  });

  it('returns the union of LIVE policies\' follow-up questions per act and ignores shadow rules', async () => {
    await seed({ ruleId: 'rule-a', customChecks: [{ id: 'callers_checked', act: 'investigate', question: 'Which callers did you look at?' }] });
    await seed({ ruleId: 'rule-b', action: 'code_tool_hook_shadow_activate', customChecks: [{ id: 'shadow_only_check', act: 'verify', question: 'Shadow check must not become required.' }] });
    await seed({ ruleId: 'rule-c', customChecks: [{ id: 'tests_named', act: 'verify', question: 'Which tests did you run?' }, { id: 'callers_checked', act: 'investigate', question: 'Which callers did you look at?' }] });
    const required = ACTIVE_POLICY_SEAM.loadRequiredCustomCheckIds(scope());
    expect(required?.investigate).toEqual(['callers_checked']);
    expect(required?.verify).toEqual(['tests_named']);
    expect(required?.clarify).toEqual([]);
    expect(ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: gov, ruleId: 'rule-b' })).toBeNull();
  });

  it('rejects two different live questions sharing one answer slot', async () => {
    await seed({ ruleId: 'rule-a', customChecks: [{ id: 'callers_checked', act: 'investigate', question: 'Which callers did you look at?' }] });
    await seed({ ruleId: 'rule-c', customChecks: [{ id: 'callers_checked', act: 'investigate', question: 'Same id, other live rule.' }] });
    expect(() => ACTIVE_POLICY_SEAM.loadRequiredCustomCheckIds(scope())).toThrow('conflicting_live_question');
  });

  it('accepts a waiver for a live rule with the Owner-decided quota, and nothing else', async () => {
    await seed({ ruleId: 'rule-waivable' });
    await seed({ ruleId: 'rule-no-quota', enforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 0 } });
    expect(ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: gov, ruleId: 'rule-waivable' })).toEqual({
      obligationLabel: { 'zh-CN': 'Verify before editing', en: 'Verify before editing' },
      quota: 2,
    });
    expect(ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: gov, ruleId: 'rule-no-quota' })).toBeNull();
    expect(ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: gov, ruleId: 'unknown-rule' })).toBeNull();
  });

  it('imposes nothing for a policy the gate would not enforce (no Owner enforcement, or changed after approval)', async () => {
    await seed({ ruleId: 'rule-unenforced', enforcement: null, customChecks: [{ id: 'one_check', act: 'verify', question: 'Which tests?' }] });
    await seed({ ruleId: 'rule-tampered', tamper: true, customChecks: [{ id: 'two_check', act: 'verify', question: 'Which tests?' }] });
    expect(ACTIVE_POLICY_SEAM.loadRequiredCustomCheckIds(scope())).toBeUndefined();
    expect(ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: gov, ruleId: 'rule-unenforced' })).toBeNull();
    expect(ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: gov, ruleId: 'rule-tampered' })).toBeNull();
  });

  it('throws, never answers "none", when the governance workspace cannot be read', () => {
    const missing = path.join(gov, 'does-not-exist');
    expect(() => ACTIVE_POLICY_SEAM.loadRequiredCustomCheckIds({ governanceWorkspace: missing, projectWorkspace: missing })).toThrow();
    expect(() => ACTIVE_POLICY_SEAM.loadWaiverPolicy({ governanceWorkspace: missing, ruleId: 'r' })).toThrow();
  });
});
