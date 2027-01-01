import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as hostRuntime from '@principles/host-runtime';
import { RulePolicyConsoleModel } from '../../src/server/models/RulePolicyConsoleModel.js';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  computeArtifactDigest,
  mapPiArtifactRow,
  type OwnerPromotionActor,
  type PiArtifactRow,
} from '@principles/core/runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import * as principleTreeLedger from '@principles/core/principle-tree-ledger';
import { SqliteDecisionLedgerStore, SqliteFactRequestStore, SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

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

it('keeps a workspace failure until reset, even after unrelated shadow decisions', () => {
  const dir = workspace();
  vi.stubEnv('PD_HOME', path.join(dir, 'home'));
  const connection = new SqliteConnection(dir);
  try {
    connection.getDb();
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1, hostKind: 'codex', mappings: [{ rawToolName: 'Bash', canonicalKind: 'execute' }], declaredAt: new Date().toISOString(),
    });
    const model = new RulePolicyConsoleModel(dir, owner);
    const items = () => model.getAttention().attention?.items;
    hostRuntime.recordDegradedEnforcement(dir, 'failed', new Date(1000));
    const first = items();
    expect(first).toMatchObject([{ kind: 'degraded', approvedAt: null }]);
    hostRuntime.recordDegradedEnforcement(dir, 'retry', new Date(2000));
    new SqliteDecisionLedgerStore(connection).recordDecision({
      ruleId: 'other', ruleLineageId: 'lineage', artifactId: 'artifact', activationId: 'activation',
      mode: 'shadow', hostKind: 'codex', projectWorkspacePath: dir, hostSessionId: 'session', toolCallId: 'call',
      exprResult: 'true', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: {}, advisoryDelivered: false,
    }, new Date(3000));
    expect(items()).toEqual(first);
    rmSync(hostRuntime.markerPathFor(dir));
    expect(items()).toEqual([]);
    hostRuntime.recordDegradedEnforcement(dir, 'failed', new Date(4000));
    expect(items()).toMatchObject([{ kind: 'degraded' }]);
    expect(items()?.[0]?.eventId).not.toBe(first?.[0]?.eventId);
  } finally {
    connection.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
    // Nothing was read, so "0 declarations" would be an invented fact: the summary is unavailable.
    expect(overview.decisionBasisSummary).toBeNull();
  });
});

describe('RulePolicyConsoleModel 7-day summary isolates an unreadable session', () => {
  it('keeps counting the readable sessions and says the summary is incomplete', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    const modeStore = new SqliteModeDeclarationStore(connection);
    const now = new Date();
    const declaration = {
      version: 2,
      situation: { class: 'routine', reason: 'quick note' },
      mode: 'diagnose',
      acts: {
        diagnose: {
          symptom: 'unexpected output in cache lookup',
          reproduction: 'run lookup twice after modifying config',
          hypotheses: [{ cause: 'stale cache entry', check: 'inspect cache timestamp', result: 'confirmed older than config' }],
          nextStep: 'clear cache and re-run lookup',
        },
      },
      decisionBasis: { principles: [], rationale: 'No specific workspace principle applied to this quick read-only diagnosis.' },
    } as const;
    const crossCheck = { acts: {}, principles: { status: 'checked', entries: [] } };
    const retired = '{"acts":{"scope":{"inScope":["src/a.ts"],"outOfScope":[]}},"mode":"plan","situation":{"class":"substantial","reason":"before V2"},"version":1}';
    connection.getDb().prepare(`
      INSERT INTO mode_declarations (record_kind, host_kind, project_workspace_path, host_session_id,
        revision, content_json, content_digest, act_ids_json, scope_json, situation_class,
        act_registry_version, actor_kind, recorded_at)
      VALUES ('declaration','codex',?,'session-readable',1,?,?,'["scope"]','["src/a.ts"]','substantial',1,'host_agent',?)
    `).run(projectDir, retired, createHash('sha256').update(retired).digest('hex'), new Date(now.getTime() - 1000).toISOString());
    for (const hostSessionId of ['session-readable', 'session-corrupt']) {
      modeStore.declare({ hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId, now, crossCheck, declaration });
    }
    connection.close();

    // Isolate truly damaged records; retired V1 in a healthy session is not a corrupt session.
    const realListForSession = SqliteModeDeclarationStore.prototype.listForSession;
    const listForSession = vi.spyOn(SqliteModeDeclarationStore.prototype, 'listForSession').mockImplementation(function (
      this: SqliteModeDeclarationStore,
      hostKind: Parameters<typeof realListForSession>[0],
      projectWorkspacePath: string,
      hostSessionId: string,
    ) {
      if (hostSessionId === 'session-corrupt') throw new Error('record_corrupt: content_digest does not match content_json');
      return realListForSession.call(this, hostKind, projectWorkspacePath, hostSessionId);
    });
    let overview: ReturnType<RulePolicyConsoleModel['getOverview']>;
    try {
      overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    } finally {
      listForSession.mockRestore();
    }
    expect(overview.decisionBasisSummary).toMatchObject({ totalDeclarations: 1, unreadableSessionCount: 1 });
    expect(overview.decisionBasisSummary?.byPrinciple).toEqual([]);
    expect(overview.unavailable.some((item) => item.area === 'declarations (codex:session-corrupt)')).toBe(true);
    expect(overview.sessions.find((item) => item.hostSessionId === 'session-readable')?.declarations.map((d) => d.revision)).toEqual([2]);
    expect(overview.unavailable.some((item) => item.area === 'declarations (codex:session-readable)')).toBe(false);
  });
});


describe('RulePolicyConsoleModel task 28/29 evidence display reads', () => {
  it('surfaces V2 declaration cross-checks, resolved principle titles, consistency, associated rule and fact requests', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    const knownId = '11111111-1111-4111-8111-111111111111';
    const unknownId = 'unmatched-custom-principle-identifier-12345';
    const connection = new SqliteConnection(dir);
    connection.getDb();
    addPrincipleToLedger(path.join(dir, '.state'), {
      id: knownId,
      text: 'Verify before claiming done\nAlways inspect outputs directly.',
      status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      source: 'owner_manual',
    } as Parameters<typeof addPrincipleToLedger>[1]);
    const ledger = new SqliteDecisionLedgerStore(connection);
    const now = new Date();
    const decisionTime = new Date(now.getTime() - 2 * 60 * 1000);
    const declaredTime = new Date(now.getTime() - 60 * 1000);
    ledger.recordDecision({
      ruleId: 'policy_rule1', ruleLineageId: 'lineage-1', artifactId: 'artifact-1', activationId: 'activation-1',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', toolCallId: 'call-1',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: true,
    }, decisionTime);
    const modeStore = new SqliteModeDeclarationStore(connection);
    modeStore.declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-1', now: declaredTime,
      crossCheck: {
        acts: { investigate: { kind: 'reference', score: 0.5 } },
        principles: {
          status: 'checked',
          entries: [
            { principleId: knownId, status: 'active_in_workspace' },
            { principleId: unknownId, status: 'unknown_id' },
          ],
        },
      },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'multi-file change' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: {
          principles: [
            { principleId: knownId },
            { principleId: unknownId, overridden: true },
          ],
          rationale: 'Keep edits scoped to src/a.ts and note the principle tension explicitly.',
          conflictResolution: 'Prioritized the active workspace verification rule over the unknown reference.',
        },
      },
    });
    // Spontaneous declaration in a separate session with NO policy_decisions rows.
    modeStore.declare({
      hostKind: 'openclaw', projectWorkspacePath: projectDir, hostSessionId: 'session-spontaneous', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'routine', reason: 'quick note' },
        mode: 'diagnose',
        acts: {
          diagnose: {
            symptom: 'unexpected output in cache lookup',
            reproduction: 'run lookup twice after modifying config',
            hypotheses: [{ cause: 'stale cache entry', check: 'inspect cache timestamp', result: 'confirmed older than config' }],
            nextStep: 'clear cache and re-run lookup',
          },
        },
        decisionBasis: {
          principles: [],
          rationale: 'No specific workspace principle applied to this quick read-only diagnosis.',
        },
      },
    });
    ledger.addLabel({
      ruleLineageId: 'lineage-1', targetKind: 'declaration', targetId: `codex:${projectDir}:session-1:1`,
      label: 'substantive', note: 'Specific evidence and matching next actions.', actorKind: 'offline_review',
    }, declaredTime);
    new SqliteFactRequestStore(connection).recordFactRequest({
      observe: 'whether the host displayed the reminder', why: 'The rule cannot tell whether guidance was visible.',
      possibleSource: 'host UI event', principleId: 'principle-1', now: declaredTime,
    });
    connection.close();

    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    const associatedSession = overview.sessions.find((item) => item.hostSessionId === 'session-1');
    const declaration = associatedSession?.declarations[0];
    expect(declaration?.crossCheck).toEqual({
      acts: { investigate: { kind: 'reference', score: 0.5 } },
      principles: {
        status: 'checked',
        entries: [
          { principleId: knownId, status: 'active_in_workspace' },
          { principleId: unknownId, status: 'unknown_id' },
        ],
      },
    });
    expect(declaration?.hasAssociatedRule).toBe(true);
    expect(declaration?.associatedRuleLineageId).toBe('lineage-1');
    expect(declaration?.decisionBasis?.principles).toHaveLength(2);
    expect(declaration?.resolvedPrinciples).toEqual([
      {
        principleId: knownId,
        displayLabel: 'Verify before claiming done',
        title: 'Verify before claiming done',
        overridden: false,
        status: 'active_in_workspace',
      },
      {
        principleId: unknownId,
        displayLabel: 'unmatched-cu…',
        title: null,
        overridden: true,
        status: 'unknown_id',
      },
    ]);
    expect(declaration?.consistency).toMatchObject({
      derivedPosture: 'scoped_write',
      hasPrincipleTension: true,
    });
    expect(declaration?.qualityLabels[0]).toMatchObject({ label: 'substantive', note: 'Specific evidence and matching next actions.' });

    const spontaneousSession = overview.sessions.find((item) => item.hostSessionId === 'session-spontaneous');
    const spontaneousDecl = spontaneousSession?.declarations[0];
    expect(spontaneousDecl?.hasAssociatedRule).toBe(false);
    expect(spontaneousDecl?.associatedRuleLineageId).toBeUndefined();
    expect(spontaneousDecl?.consistency).toMatchObject({
      derivedPosture: 'none',
      status: 'not_applicable',
      hasPrincipleTension: false,
    });

    expect(overview.decisionBasisSummary).not.toBeNull();
    expect(overview.decisionBasisSummary?.totalDeclarations).toBe(2);
    expect(overview.decisionBasisSummary?.tensionCount).toBe(1);
    expect(overview.decisionBasisSummary?.checkableCount).toBe(0);
    expect(overview.decisionBasisSummary?.consistentRate).toBeNull();
    expect(overview.decisionBasisSummary?.byPrinciple).toEqual([
      {
        principleId: knownId,
        displayLabel: 'Verify before claiming done',
        title: 'Verify before claiming done',
        status: 'active_in_workspace',
        citationCount: 1,
        overrideCount: 0,
      },
      {
        principleId: unknownId,
        displayLabel: 'unmatched-cu…',
        title: null,
        status: 'unknown_id',
        citationCount: 1,
        overrideCount: 1,
      },
    ]);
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

function writeTrajectoryToolCalls(
  workspaceDir: string,
  rows: ReadonlyArray<{
    hostKind: string;
    projectDir: string;
    sessionId: string;
    toolName: string;
    outcome: string;
    params: Record<string, unknown>;
    createdAt: string;
    toolUseId?: string | null;
  }>,
): void {
  const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS tool_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      host_kind TEXT,
      tool_name TEXT,
      outcome TEXT,
      params_json TEXT,
      project_dir TEXT,
      tool_use_id TEXT,
      created_at TEXT
    )`);
    const insert = db.prepare(`
      INSERT INTO tool_calls (session_id, host_kind, tool_name, outcome, params_json, project_dir, tool_use_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [index, row] of rows.entries()) {
      insert.run(row.sessionId, row.hostKind, row.toolName, row.outcome, JSON.stringify(row.params), row.projectDir, row.toolUseId === undefined ? `use-${index + 1}` : row.toolUseId, row.createdAt);
    }
  } finally {
    db.close();
  }
}

async function seedRuleArtifactAndMaybeActivate(
  connection: SqliteConnection,
  input: {
    ruleId: string;
    lineageId: string;
    artifactId: string;
    activationId?: string;
    versionSequence?: number;
    extraExemptPrefixes: string[];
    activateLive?: boolean;
  },
): Promise<void> {
  const base = validPolicyArtifact();
  const baseRulePolicy = base.rulePolicy as Record<string, unknown>;
  const content = {
    ...base,
    ruleId: input.ruleId,
    ruleLineageId: input.lineageId,
    meta: { ruleId: input.ruleId, versionSequence: input.versionSequence ?? 1, ruleLineageId: input.lineageId },
    rulePolicy: {
      ...baseRulePolicy,
      extraExemptPrefixes: input.extraExemptPrefixes,
    },
  };
  const row: PiArtifactRow = {
    artifact_id: input.artifactId,
    artifact_kind: 'rule',
    source_task_id: `task-${input.artifactId}`,
    source_principle_id: 'P-EXEMPT-1',
    source_rule_id: input.ruleId,
    lineage_artifact_ids: '[]',
    validation_status: 'validated',
    content_json: JSON.stringify(content),
    created_at: '2026-12-05T00:00:00.000Z',
    updated_at: '2026-12-05T00:00:00.000Z',
  };
  connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
  if (input.activateLive === false || input.activationId === undefined) return;
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId: input.activationId,
    idempotencyKey: `${input.artifactId}::code_tool_hook`,
    artifactId: input.artifactId,
    channel: 'code_tool_hook',
    action: 'code_tool_hook_live_activate',
    targetRef: `rule:${input.ruleId}`,
    activatedAt: '2026-12-05T00:00:00.000Z',
  });
  const digest = computeArtifactDigest(mapPiArtifactRow(row));
  connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, 'promote_live', 'configured_owner', 'owner-test', 'console_token', 'cred-test', 'owner_live_promotion', ?)
  `).run(
    `dec-${input.activationId}`,
    input.activationId,
    input.artifactId,
    digest,
    JSON.stringify({ start: 'block', escalateAfterReminders: null, waiverQuota: 0 }),
    '2026-12-05T00:00:00.000Z',
  );
}

async function seedLivePolicyWithExemptPrefix(
  connection: SqliteConnection,
  input: { ruleId: string; lineageId: string; artifactId: string; activationId: string; extraExemptPrefixes: string[] },
): Promise<void> {
  await seedRuleArtifactAndMaybeActivate(connection, { ...input, activateLive: true });
}

describe('RulePolicyConsoleModel Pass B: exempt prefixes, decision linkage, degradation and bounded queries', () => {
  it('merges associated live rule exempt prefixes so writes to rule-exempt paths are not flagged as mismatch', async () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    await seedLivePolicyWithExemptPrefix(connection, {
      ruleId: 'rule-exempt',
      lineageId: 'lineage-exempt',
      artifactId: 'art-exempt',
      activationId: 'act-exempt',
      extraExemptPrefixes: ['generated/'],
    });
    const now = new Date();
    const decisionTime = new Date(now.getTime() - 2 * 60 * 1000);
    const declaredTime = new Date(now.getTime() - 60 * 1000);
    const actionTime = new Date(now.getTime() - 30 * 1000);
    const ledger = new SqliteDecisionLedgerStore(connection);
    const recordedDecision = ledger.recordDecision({
      ruleId: 'rule-exempt', ruleLineageId: 'lineage-exempt', artifactId: 'art-exempt', activationId: 'act-exempt',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-exempt', toolCallId: 'call-exempt',
      exprResult: 'true', conclusion: 'block', missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: false,
    }, decisionTime);
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-exempt', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts; generated/ is exempt by the active rule.' },
      },
    });
    connection.close();

    writeTrajectoryToolCalls(dir, [{
      hostKind: 'codex',
      projectDir,
      sessionId: 'session-exempt',
      toolName: 'Write',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'generated', 'types.ts') },
      createdAt: actionTime.toISOString(),
    }]);

    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    const declaration = overview.sessions.find((s) => s.hostSessionId === 'session-exempt')?.declarations[0];
    expect(declaration?.consistency?.status).toBe('consistent');
    expect(declaration?.associatedRuleLineageId).toBe('lineage-exempt');
    expect(declaration?.associatedDecisionId).toBe(recordedDecision.decisionId);
    expect(declaration?.associatedActivationId).toBe('act-exempt');
    expect(declaration?.associatedArtifactId).toBe('art-exempt');
    expect(overview.decisionBasisSummary?.mismatchCount).toBe(0);
    expect(overview.decisionBasisSummary?.consistentCount).toBe(1);
  });

  it('surfaces mismatchToolCallId for a unique matching offending trajectory row', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    const now = new Date();
    const decisionTime = new Date(now.getTime() - 2 * 60 * 1000);
    const declaredTime = new Date(now.getTime() - 60 * 1000);
    const actionTime = new Date(now.getTime() - 30 * 1000);
    const ledger = new SqliteDecisionLedgerStore(connection);
    const decision = ledger.recordDecision({
      ruleId: 'rule-miss', ruleLineageId: 'lineage-miss', artifactId: 'art-miss', activationId: 'act-miss',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-miss', toolCallId: 'call-miss',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: true,
    }, decisionTime);
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-miss', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts.' },
      },
    });
    connection.close();

    writeTrajectoryToolCalls(dir, [{
      hostKind: 'codex',
      projectDir,
      sessionId: 'session-miss',
      toolName: 'Write',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'src', 'other.ts') },
      createdAt: actionTime.toISOString(),
    }]);

    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    const declaration = overview.sessions.find((s) => s.hostSessionId === 'session-miss')?.declarations[0];
    expect(declaration?.consistency?.status).toBe('mismatch');
    expect(declaration?.mismatchToolCallId).toBe(1);
    expect(declaration?.missedBlockTarget).toBeNull();
    expect(declaration?.associatedDecisionId).toBe(decision.decisionId);
    expect(declaration?.associatedActivationId).toBe('act-miss');
    expect(declaration?.associatedArtifactId).toBe('art-miss');
  });

  it('records structured unavailable entries when principle lookup or trajectory read fails', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-degraded', now: new Date(),
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts.' },
      },
    });
    connection.close();

    const realLedger = principleTreeLedger.readLedgerState(path.join(dir, '.state')).ledger;
    const ledgerSpy = vi.spyOn(principleTreeLedger, 'readLedgerState').mockReturnValueOnce({
      // Shaped as the real `SqliteLedgerAvailability` unreadable variant (`problem`): a mock with a
      // field the production type never carries would pass here while production loses the reason.
      ledger: realLedger,
      availability: { status: 'unreadable', problem: 'ledger_corrupt_test' },
    });
    try {
      const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
      expect(overview.unavailable.some((item) => item.area === 'principle lookup' && item.reason === 'ledger_corrupt_test' && item.nextAction.length > 0)).toBe(true);
      const trajectoryUnavailable = overview.unavailable.find((item) => item.area === 'trajectory (codex:session-degraded)');
      expect(trajectoryUnavailable).toBeDefined();
      expect(trajectoryUnavailable?.reason.length).toBeGreaterThan(0);
      expect(trajectoryUnavailable?.reason.startsWith('tool_semantics_unavailable:')).toBe(false);
      expect(trajectoryUnavailable?.nextAction.length).toBeGreaterThan(0);
      const declaration = overview.sessions.find((s) => s.hostSessionId === 'session-degraded')?.declarations[0];
      expect(declaration?.consistency?.status).toBe('trajectory_unavailable');
      expect(declaration?.consistency?.unavailableReason).toBe(trajectoryUnavailable?.reason);
    } finally {
      ledgerSpy.mockRestore();
    }
  });

  it('evaluates each declaration on its own window so rev 2 after 45 read calls still detects mismatch', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [
        { rawToolName: 'Read', canonicalKind: 'read' },
        { rawToolName: 'Write', canonicalKind: 'write' },
      ],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const now = new Date();
    const rev1Time = new Date(now.getTime() - 10 * 60 * 1000);
    const rev2Time = new Date(now.getTime() - 2 * 60 * 1000);
    const writeTime = new Date(now.getTime() - 60 * 1000);

    const connection = new SqliteConnection(dir);
    connection.getDb();
    const modeStore = new SqliteModeDeclarationStore(connection);
    modeStore.declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-windowed', now: rev1Time,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit 1' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts in rev 1.' },
      },
    });
    modeStore.declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-windowed', now: rev2Time,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit 2' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts in rev 2.' },
      },
    });
    connection.close();

    const rows = Array.from({ length: 45 }, (_, idx) => ({
      hostKind: 'codex',
      projectDir,
      sessionId: 'session-windowed',
      toolName: 'Read',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'src', `file-${idx}.ts`) },
      createdAt: new Date(rev1Time.getTime() + (idx + 1) * 5_000).toISOString(),
    }));
    rows.push({
      hostKind: 'codex',
      projectDir,
      sessionId: 'session-windowed',
      toolName: 'Write',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'src', 'outside.ts') },
      createdAt: writeTime.toISOString(),
    });
    writeTrajectoryToolCalls(dir, rows);

    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    const declarations = overview.sessions.find((s) => s.hostSessionId === 'session-windowed')?.declarations ?? [];
    const rev1 = declarations.find((d) => d.revision === 1);
    const rev2 = declarations.find((d) => d.revision === 2);
    expect(rev1?.consistency?.status).toBe('consistent');
    expect(rev2?.consistency?.status).toBe('mismatch');
    expect(rev2?.consistency?.mismatchDetail?.reason).toBe('write_out_of_scope');
    expect(rev2?.mismatchToolCallId).toBe(46);
    expect(overview.decisionBasisSummary?.mismatchCount).toBe(1);
    expect(overview.decisionBasisSummary?.consistentCount).toBe(1);
  });

  it('uses the historical matched decision artifact exemptions rather than the lineage current live v2 artifact', async () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    // Historical v1 artifact has NO generated/ exemption.
    await seedRuleArtifactAndMaybeActivate(connection, {
      ruleId: 'rule-hist',
      lineageId: 'lineage-hist',
      artifactId: 'art-hist-v1',
      versionSequence: 1,
      extraExemptPrefixes: [],
      activateLive: false,
    });
    // Currently live v2 artifact DOES exempt generated/.
    await seedRuleArtifactAndMaybeActivate(connection, {
      ruleId: 'rule-hist',
      lineageId: 'lineage-hist',
      artifactId: 'art-hist-v2',
      activationId: 'act-hist-v2',
      versionSequence: 2,
      extraExemptPrefixes: ['generated/'],
      activateLive: true,
    });
    const now = new Date();
    const decisionTime = new Date(now.getTime() - 2 * 60 * 1000);
    const declaredTime = new Date(now.getTime() - 60 * 1000);
    const actionTime = new Date(now.getTime() - 30 * 1000);
    new SqliteDecisionLedgerStore(connection).recordDecision({
      ruleId: 'rule-hist', ruleLineageId: 'lineage-hist', artifactId: 'art-hist-v1', activationId: 'act-hist-v1',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-hist', toolCallId: 'call-hist',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: true,
    }, decisionTime);
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-hist', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts.' },
      },
    });
    connection.close();

    writeTrajectoryToolCalls(dir, [{
      hostKind: 'codex',
      projectDir,
      sessionId: 'session-hist',
      toolName: 'Write',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'generated', 'b.ts') },
      createdAt: actionTime.toISOString(),
    }]);

    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    const declaration = overview.sessions.find((s) => s.hostSessionId === 'session-hist')?.declarations[0];
    expect(declaration?.associatedArtifactId).toBe('art-hist-v1');
    expect(declaration?.consistency?.status).toBe('mismatch');
    expect(declaration?.consistency?.mismatchDetail?.reason).toBe('write_out_of_scope');
    expect(overview.decisionBasisSummary?.mismatchCount).toBe(1);
    expect(overview.decisionBasisSummary?.consistentCount).toBe(0);
  });

  it('resolves an earlier declaration pre-declaration live decision even with more than 200 later decisions in the session', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    const now = new Date();
    const preDecisionTime = new Date(now.getTime() - 10 * 60 * 1000);
    const declaredTime = new Date(now.getTime() - 9 * 60 * 1000);

    const connection = new SqliteConnection(dir);
    connection.getDb();
    const ledger = new SqliteDecisionLedgerStore(connection);
    const earlierDecision = ledger.recordDecision({
      ruleId: 'rule-old', ruleLineageId: 'lineage-old', artifactId: 'art-old', activationId: 'act-old',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-many-decisions', toolCallId: 'call-0',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: true,
    }, preDecisionTime);
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-many-decisions', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts.' },
      },
    });
    for (let idx = 1; idx <= 205; idx += 1) {
      ledger.recordDecision({
        ruleId: 'rule-later', ruleLineageId: 'lineage-later', artifactId: 'art-later', activationId: 'act-later',
        mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-many-decisions', toolCallId: `call-${idx}`,
        exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Read' }, advisoryDelivered: false,
      }, new Date(declaredTime.getTime() + idx * 1_000));
    }
    connection.close();

    const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
    const declaration = overview.sessions.find((s) => s.hostSessionId === 'session-many-decisions')?.declarations[0];
    expect(declaration?.hasAssociatedRule).toBe(true);
    expect(declaration?.associatedDecisionId).toBe(earlierDecision.decisionId);
    expect(declaration?.associatedRuleLineageId).toBe('lineage-old');
    expect(declaration?.associatedArtifactId).toBe('art-old');
    expect(declaration?.associatedActivationId).toBe('act-old');
  });

  it('reuses session records and consistency results between sessions and decisionBasisSummary in a single getOverview() call', () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const now = new Date();
    const t1 = new Date(now.getTime() - 10 * 60 * 1000);
    const t2 = new Date(now.getTime() - 5 * 60 * 1000);

    const connection = new SqliteConnection(dir);
    connection.getDb();
    const store = new SqliteModeDeclarationStore(connection);
    for (const [ts, file] of [[t1, 'src/a.ts'], [t2, 'src/b.ts']] as const) {
      store.declare({
        hostKind: 'codex',
        projectWorkspacePath: projectDir,
        hostSessionId: 'session-cache-reuse',
        now: ts,
        crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
        declaration: {
          version: 2,
          situation: { class: 'substantial', reason: 'scoped edit' },
          mode: 'plan',
          acts: {
            investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
            scope: { inScope: [file], outOfScope: ['everything else'] },
          },
          decisionBasis: { principles: [], rationale: `Only edit ${file}.` },
        },
      });
    }
    connection.close();

    writeTrajectoryToolCalls(dir, [
      {
        hostKind: 'codex',
        projectDir,
        sessionId: 'session-cache-reuse',
        toolName: 'Write',
        outcome: 'success',
        params: { file_path: path.join(projectDir, 'src', 'a.ts') },
        createdAt: new Date(t1.getTime() + 10_000).toISOString(),
      },
      {
        hostKind: 'codex',
        projectDir,
        sessionId: 'session-cache-reuse',
        toolName: 'Write',
        outcome: 'success',
        params: { file_path: path.join(projectDir, 'src', 'b.ts') },
        createdAt: new Date(t2.getTime() + 10_000).toISOString(),
      },
    ]);

    const listSpy = vi.spyOn(SqliteModeDeclarationStore.prototype, 'listForSession');
    const evalSpy = vi.spyOn(
      RulePolicyConsoleModel as unknown as { evaluateDeclarationConsistencyForRecord: (...args: unknown[]) => unknown },
      'evaluateDeclarationConsistencyForRecord',
    );
    try {
      const overview = new RulePolicyConsoleModel(dir, owner).getOverview();
      expect(overview.decisionBasisSummary?.totalDeclarations).toBe(2);
      expect(overview.decisionBasisSummary?.consistentCount).toBe(2);
      // One read per session instead of reading twice (sessions + 7-day summary).
      expect(listSpy).toHaveBeenCalledTimes(1);
      // One evaluation per declaration instead of evaluating twice (sessions + 7-day summary).
      expect(evalSpy).toHaveBeenCalledTimes(2);
    } finally {
      listSpy.mockRestore();
      evalSpy.mockRestore();
    }
  });
});

describe('RulePolicyConsoleModel missedBlockTarget binding and D6 fields', () => {
  it.each([true, false])('never binds pre-declaration rule A to post-declaration action B (native identity present: %s)', async (hasNativeId) => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    await seedRuleArtifactAndMaybeActivate(connection, {
      ruleId: 'rule-a',
      lineageId: 'lineage-a',
      artifactId: 'art-a',
      activationId: 'act-a',
      extraExemptPrefixes: [],
    });
    const now = new Date();
    const preDecisionTime = new Date(now.getTime() - 2 * 60 * 1000);
    const declaredTime = new Date(now.getTime() - 60 * 1000);
    const actionTime = new Date(now.getTime() - 30 * 1000);
    const ledger = new SqliteDecisionLedgerStore(connection);
    const ruleADecision = ledger.recordDecision({
      ruleId: 'rule-a', ruleLineageId: 'lineage-a', artifactId: 'art-a', activationId: 'act-a',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-misbind', toolCallId: 'call-rule-a',
      exprResult: 'true', conclusion: 'remind', missing: { acts: ['investigate'], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: true,
    }, preDecisionTime);
    if (!hasNativeId) {
      // Different physical call whose native ID coincidentally equals this row ID.
      // Missing raw identity must never be repaired by assuming a SQLite row ID.
      ledger.recordDecision({
        ruleId: 'rule-a', ruleLineageId: 'lineage-a', artifactId: 'art-a', activationId: 'act-a',
        mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-misbind', toolCallId: '1',
        exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: false,
      }, actionTime);
    }
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-misbind', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts.' },
      },
    });
    connection.close();

    writeTrajectoryToolCalls(dir, [{
      hostKind: 'codex',
      projectDir,
      sessionId: 'session-misbind',
      toolName: 'Write',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'src', 'b.ts') },
      createdAt: actionTime.toISOString(),
      toolUseId: hasNativeId ? 'use-1' : null,
    }]);

    const model = new RulePolicyConsoleModel(dir, owner);
    const overview = model.getOverview();
    const declaration = overview.sessions.find((s) => s.hostSessionId === 'session-misbind')?.declarations[0];
    expect(declaration?.consistency?.status).toBe('mismatch');
    expect(declaration?.mismatchToolCallId).toBe(1);
    expect(declaration?.associatedDecisionId).toBe(ruleADecision.decisionId);
    expect(declaration?.associatedArtifactId).toBe('art-a');
    expect(declaration?.missedBlockTarget).toBeNull();
    if (!hasNativeId) {
      expect(overview.unavailable).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'native_tool_call_id_missing' })]));
    }
    // D6 read-only fields round-trip on the declaration view.
    expect(declaration?.registration).toBe('complete');
    expect(declaration?.choiceEvidence).toBe('declared_choice');
    expect(declaration?.windowTruncated).toBe(false);

    const rejected = model.labelMissed({ sessionId: 'session-misbind', toolCallId: 1, artifactId: 'art-a' });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.statusCode).toBe(409);
      expect(rejected.reason).toBe(hasNativeId ? 'applicable_rule_not_found' : 'native_tool_call_id_missing');
    }
    const verify = new SqliteConnection(dir);
    try {
      expect(verify.getDb().prepare('SELECT COUNT(*) AS n FROM policy_label_cases').get()).toEqual({ n: 0 });
    } finally { verify.close(); }
  });

  it.each(['codex', 'workbuddy', 'openclaw'] as const)('%s: binds the native call, allows labeling once, and rejects unrelated/duplicate requests', async (hostKind) => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind,
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    await seedRuleArtifactAndMaybeActivate(connection, {
      ruleId: 'rule-exact',
      lineageId: 'lineage-exact',
      artifactId: 'art-exact',
      activationId: 'act-exact',
      extraExemptPrefixes: [],
    });
    await seedRuleArtifactAndMaybeActivate(connection, {
      ruleId: 'rule-other',
      lineageId: 'lineage-other',
      artifactId: 'art-other',
      activationId: 'act-other',
      extraExemptPrefixes: [],
    });
    const now = new Date();
    const declaredTime = new Date(now.getTime() - 60 * 1000);
    const actionTime = new Date(now.getTime() - 30 * 1000);
    const ledger = new SqliteDecisionLedgerStore(connection);
    // Native call identity (use-1) intentionally differs from SQLite row id 1.
    const exactDecision = ledger.recordDecision({
      ruleId: 'rule-exact', ruleLineageId: 'lineage-exact', artifactId: 'art-exact', activationId: 'act-exact',
      mode: 'live', hostKind, projectWorkspacePath: projectDir, hostSessionId: 'session-exact', toolCallId: 'use-1',
      exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: false,
    }, actionTime);
    new SqliteModeDeclarationStore(connection).declare({
      hostKind, projectWorkspacePath: projectDir, hostSessionId: 'session-exact', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts.' },
      },
    });
    connection.close();

    writeTrajectoryToolCalls(dir, [{
      hostKind,
      projectDir,
      sessionId: 'session-exact',
      toolName: 'Write',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'src', 'b.ts') },
      createdAt: actionTime.toISOString(),
    }]);

    const model = new RulePolicyConsoleModel(dir, owner);
    const overview = model.getOverview();
    const declaration = overview.sessions.find((s) => s.hostSessionId === 'session-exact')?.declarations[0];
    expect(declaration?.missedBlockTarget).toEqual({
      ruleLineageId: 'lineage-exact',
      artifactId: 'art-exact',
      activationId: 'act-exact',
      decisionId: exactDecision.decisionId,
      toolCallId: 1,
    });

    // Tampered artifactId pointing to an unrelated rule is rejected server-side.
    const tampered = model.labelMissed({ sessionId: 'session-exact', toolCallId: 1, artifactId: 'art-other' });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) {
      expect(tampered.statusCode).toBe(409);
      expect(tampered.reason).toBe('applicable_rule_mismatch');
    }

    // Valid label succeeds once.
    const ok = model.labelMissed({ sessionId: 'session-exact', toolCallId: 1, artifactId: 'art-exact' });
    expect(ok.ok).toBe(true);

    // Duplicate label is rejected server-side.
    const duplicate = model.labelMissed({ sessionId: 'session-exact', toolCallId: 1, artifactId: 'art-exact' });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.reason).toBe('missed_label_duplicate');
    }
    const verify = new SqliteConnection(dir);
    try {
      expect(verify.getDb().prepare('SELECT rule_lineage_id FROM policy_label_cases').all()).toEqual([{ rule_lineage_id: 'lineage-exact' }]);
    } finally { verify.close(); }
  });

  it('leaves missedBlockTarget null and rejects labelMissed when multiple live decisions match the same toolCallId', async () => {
    const dir = workspace();
    const projectDir = path.join(dir, 'project');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(path.join(dir, '.state'), { recursive: true });
    hostRuntime.saveHostToolDeclaration(dir, {
      version: 1,
      hostKind: 'codex',
      mappings: [{ rawToolName: 'Write', canonicalKind: 'write' }],
      declaredAt: '2026-12-05T00:00:00.000Z',
    });
    const connection = new SqliteConnection(dir);
    connection.getDb();
    await seedRuleArtifactAndMaybeActivate(connection, {
      ruleId: 'rule-amb-1', lineageId: 'lineage-amb-1', artifactId: 'art-amb-1', activationId: 'act-amb-1', extraExemptPrefixes: [],
    });
    await seedRuleArtifactAndMaybeActivate(connection, {
      ruleId: 'rule-amb-2', lineageId: 'lineage-amb-2', artifactId: 'art-amb-2', activationId: 'act-amb-2', extraExemptPrefixes: [],
    });
    const now = new Date();
    const declaredTime = new Date(now.getTime() - 60 * 1000);
    const actionTime = new Date(now.getTime() - 30 * 1000);
    const ledger = new SqliteDecisionLedgerStore(connection);
    ledger.recordDecision({
      ruleId: 'rule-amb-1', ruleLineageId: 'lineage-amb-1', artifactId: 'art-amb-1', activationId: 'act-amb-1',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-amb', toolCallId: 'use-1',
      exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: false,
    }, actionTime);
    ledger.recordDecision({
      ruleId: 'rule-amb-2', ruleLineageId: 'lineage-amb-2', artifactId: 'art-amb-2', activationId: 'act-amb-2',
      mode: 'live', hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-amb', toolCallId: 'use-1',
      exprResult: 'false', conclusion: 'observe', missing: { acts: [], customChecks: [] },
      trace: { conditions: [], unknownFacts: [], notes: [] }, facts: { 'action.tool': 'Write' }, advisoryDelivered: false,
    }, actionTime);
    new SqliteModeDeclarationStore(connection).declare({
      hostKind: 'codex', projectWorkspacePath: projectDir, hostSessionId: 'session-amb', now: declaredTime,
      crossCheck: { acts: {}, principles: { status: 'checked', entries: [] } },
      declaration: {
        version: 2,
        situation: { class: 'substantial', reason: 'scoped edit' },
        mode: 'plan',
        acts: {
          investigate: { findings: [{ fact: 'f', evidence: 'e', verified: true }], existing: ['x'], affected: ['y'] },
          scope: { inScope: ['src/a.ts'], outOfScope: ['everything else'] },
        },
        decisionBasis: { principles: [], rationale: 'Only edit src/a.ts.' },
      },
    });
    connection.close();

    writeTrajectoryToolCalls(dir, [{
      hostKind: 'codex',
      projectDir,
      sessionId: 'session-amb',
      toolName: 'Write',
      outcome: 'success',
      params: { file_path: path.join(projectDir, 'src', 'b.ts') },
      createdAt: actionTime.toISOString(),
    }]);

    const model = new RulePolicyConsoleModel(dir, owner);
    const declaration = model.getOverview().sessions.find((s) => s.hostSessionId === 'session-amb')?.declarations[0];
    expect(declaration?.missedBlockTarget).toBeNull();

    const rejected = model.labelMissed({ sessionId: 'session-amb', toolCallId: 1, artifactId: 'art-amb-1' });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.statusCode).toBe(409);
      expect(rejected.reason).toBe('applicable_rule_ambiguous');
    }
  });
});

