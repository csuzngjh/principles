import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RulePolicyConsoleModel } from '../../src/server/models/RulePolicyConsoleModel.js';
import { SqliteConnection, type OwnerPromotionActor } from '@principles/core/runtime';
import { SqliteDecisionLedgerStore, SqliteFactRequestStore, SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-rule-policy-console-'));
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  const yaml = [
    'version: 1',
    'workspace:',
    `  default: ${dir.replace(/\\/g, '/')}`,
    '  strictness: medium',
    'runtimeProfiles:',
    '  openclaw.default:',
    '    type: openclaw',
    '    source: default',
    'internalAgents:',
    '  defaultRuntime: openclaw.default',
    '  agents:',
    '    diagnostician:',
    '      enabled: true',
    '    dreamer:',
    '      enabled: true',
    '    scribe:',
    '      enabled: true',
    'features: {}',
    '',
  ].join('\n');
  writeFileSync(path.join(dir, '.pd', 'config.yaml'), yaml, 'utf8');
  return dir;
}
const owner: OwnerPromotionActor = { principal: { kind: 'configured_owner', ownerId: 'owner-test' }, authentication: { method: 'local_owner_session', credentialId: 'cred-test' } };

describe('RulePolicyConsoleModel strictness', () => {
  it('refuses writes without the configured Owner identity', () => {
    const result = new RulePolicyConsoleModel(workspace(), null).updateStrictness('strict');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('owner_authentication_required');
  });
  it('writes workspace.strictness through config validation and confirms the persisted value', () => {
    const dir = workspace();
    const result = new RulePolicyConsoleModel(dir, owner).updateStrictness('strict');
    expect(result.ok).toBe(true);
    expect(readFileSync(path.join(dir, '.pd', 'config.yaml'), 'utf8')).toContain('strictness: strict');
  });
  it('rejects values outside the existing strictness key contract', () => {
    const result = new RulePolicyConsoleModel(workspace(), owner).updateStrictness('maximum');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('strictness_invalid');
  });
  it('does not treat break-glass as authority for rule governance writes', () => {
    const breakGlass: OwnerPromotionActor = { principal: { kind: 'break_glass', reason: 'emergency' }, authentication: { method: 'local_break_glass' } };
    const result = new RulePolicyConsoleModel(workspace(), breakGlass).updateStrictness('strict');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('owner_authentication_required');
  });
});

describe('RulePolicyConsoleModel mutation authorization and honest strictness state', () => {
  it('refuses every governance write without the configured Owner identity', async () => {
    const model = new RulePolicyConsoleModel(workspace(), null);
    expect(model.labelDecision({ decisionId: 'decision-1', label: 'correct_block' }).ok).toBe(false);
    expect(model.labelMissed({ sessionId: 's', toolCallId: 1, artifactId: 'a' }).ok).toBe(false);
    expect((await model.approveChallenger({ activationId: 'a', note: 'n', enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } })).ok).toBe(false);
    expect((await model.rejectChallenger({ activationId: 'a', reason: 'r' })).ok).toBe(false);
    expect((await model.rollback({ targetArtifactId: 't', currentArtifactId: 'c', note: 'n', enforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } })).ok).toBe(false);
  });

  it('surfaces malformed config as unavailable instead of pretending medium is evidence', () => {
    const dir = workspace();
    writeFileSync(path.join(dir, '.pd', 'config.yaml'), 'version: [\n', 'utf8');
    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    expect(overview.strictness.status).toBe('unavailable');
    expect(overview.strictness.unavailableReason).toBeTruthy();
  });

  it('reports missing state.db in overview instead of rendering zero metrics', () => {
    const overview = new RulePolicyConsoleModel(workspace(), owner).getOverview();
    expect(overview.lineages).toEqual([]);
    expect(overview.unavailable.some((item) => item.area === 'policy activations')).toBe(true);
  });
});


describe('RulePolicyConsoleModel task 28/29 evidence display reads', () => {
  it('surfaces declaration cross-checks, offline quality labels and fact requests', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    const connection = new SqliteConnection(dir);
    connection.getDb();
    const ledger = new SqliteDecisionLedgerStore(connection);
    const now = new Date('2026-12-08T10:00:00.000Z');
    ledger.recordDecision({
      ruleId: 'policy_rule1', ruleLineageId: 'lineage-1', artifactId: 'artifact-1', activationId: 'activation-1',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', toolCallId: 'call-1',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: true,
    }, now);
    const modeStore = new SqliteModeDeclarationStore(connection);
    modeStore.declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', now,
      crossCheck: { investigate: { kind: 'reference', score: 0.5 } },
      declaration: {
        version: 1,
        situation: { class: 'substantial', reason: 'multi-file change' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
      },
    });
    ledger.addLabel({
      ruleLineageId: 'lineage-1', targetKind: 'declaration', targetId: `codex:${projectDir}:session-1:1`,
      label: 'substantive', note: 'Specific evidence and matching next actions.', actorKind: 'offline_review',
    }, now);
    new SqliteFactRequestStore(connection).recordFactRequest({
      observe: 'whether the host displayed the reminder', why: 'The rule cannot tell whether guidance was visible.',
      possibleSource: 'host UI event', principleId: 'principle-1', now,
    });
    connection.close();

    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    const declaration = overview.sessions[0]?.declarations[0];
    expect(declaration?.crossCheck).toEqual({ investigate: { kind: 'reference', score: 0.5 } });
    expect(declaration?.qualityLabels[0]).toMatchObject({ label: 'substantive', note: 'Specific evidence and matching next actions.' });
    expect(overview.factRequests[0]).toMatchObject({ observe: 'whether the host displayed the reminder', requestCount: 1, status: 'open' });
  });
});

// Real store + Owner-facing model; no host/model/provider involved.
describe('RulePolicy block feedback targets', () => {
  it('only offers and persists feedback on live tool-call block verdicts', () => {
    const dir = workspace();
    const rows = [
      { key: 'not-triggered', conclusion: 'observe', exprResult: 'false', mode: 'live', notes: [], eligible: false },
      { key: 'satisfied', conclusion: 'satisfied', exprResult: 'true', mode: 'live', notes: [], eligible: false },
      { key: 'waived', conclusion: 'waived', exprResult: 'true', mode: 'live', notes: [], eligible: false },
      { key: 'reminded', conclusion: 'remind', exprResult: 'true', mode: 'live', notes: [], eligible: false },
      { key: 'unknown', conclusion: 'unknown', exprResult: 'unknown', mode: 'live', notes: [], eligible: false },
      { key: 'pushback', conclusion: 'observe', exprResult: 'true', mode: 'live', notes: ['evaluation_point:turn_end', 'policy_conclusion:pushback', 'pushback_sent'], eligible: false },
      { key: 'old-turn-note', conclusion: 'block', exprResult: 'true', mode: 'live', notes: ['evaluation_point:turn_end'], eligible: false },
      { key: 'turn_end:truncated', conclusion: 'block', exprResult: 'true', mode: 'live', notes: [], eligible: false },
      { key: 'shadow-block', conclusion: 'block', exprResult: 'true', mode: 'shadow', notes: [], eligible: false },
      { key: 'normal-tool', conclusion: 'block', exprResult: 'true', mode: 'live', notes: [], eligible: true },
      { key: 'scope-drift', conclusion: 'block', exprResult: 'false', mode: 'live', notes: ['policy_reason:scope_drift'], eligible: true },
    ] as const;
    const connection = new SqliteConnection(dir);
    const ids: string[] = [];
    try {
      const ledger = new SqliteDecisionLedgerStore(connection);
      for (const row of rows) {
        const decision = ledger.recordDecision({
          ruleId: 'rule-feedback', ruleLineageId: 'lineage-feedback', artifactId: 'artifact-feedback', activationId: 'activation-feedback',
          mode: row.mode, hostKind: 'codex', projectWorkspacePath: dir, hostSessionId: 'session-feedback', toolCallId: row.key,
          exprResult: row.exprResult, conclusion: row.conclusion, missing: { acts: [], customChecks: [] },
          trace: { conditions: [], unknownFacts: [], notes: [...row.notes] },
          facts: { 'action.tool': 'Write' }, advisoryDelivered: false,
        }, new Date());
        ids.push(decision.decisionId);
      }
    } finally { connection.close(); }

    const model = new RulePolicyConsoleModel(dir, owner);
    const judgments = model.getOverview().recentJudgments;
    for (const [index, row] of rows.entries()) {
      const decisionId = ids[index]!;
      if (row.mode === 'live') expect(judgments.find(item => item.decisionId === decisionId)?.blockLabelEligible, row.key).toBe(row.eligible);
      for (const label of ['correct_block', 'false_positive'] as const) {
        expect(model.labelDecision({ decisionId, label }).ok, `${row.key} ${label}`).toBe(row.eligible);
      }
    }
    const verify = new SqliteConnection(dir);
    try {
      const db = verify.getDb();
      expect(db.prepare("SELECT COUNT(*) AS n FROM policy_labels").get()).toEqual({ n: 4 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM policy_label_cases").get()).toEqual({ n: 4 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM policy_label_cases WHERE expect='trigger'").get()).toEqual({ n: 2 });
    } finally { verify.close(); }
  });
});

