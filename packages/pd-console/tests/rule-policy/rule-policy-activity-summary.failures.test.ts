/**
 * Failure-injection tests for RulePolicyConsoleModel.getActivitySummary()
 * (spec rule-policy-owner-visibility, task 3.5; Requirements 1.4, 1.8, 1.9, 1.10, 1.11).
 *
 * Real SQLite everywhere. Only the specific dependency that must fail is intercepted:
 * evaluateRuleActivation, SqliteDecisionLedgerStore reads and getPrinciplesOutputLanguage.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  computeArtifactDigest,
  mapPiArtifactRow,
  type PiArtifactRow,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  renderRulePolicyCard,
  rulePolicyCardHostFromArtifact,
  validateRulePolicyArtifactContent,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import type * as HostRuntime from '@principles/host-runtime';
import { evaluateRuleActivation, loadActivePolicies } from '@principles/host-runtime';
import { RulePolicyConsoleModel, type RuleActivityEntry } from '../../src/server/models/RulePolicyConsoleModel.js';
import type * as ConfigStore from '../../src/server/config/pd-config-store.js';
import { getPrinciplesOutputLanguage } from '../../src/server/config/pd-config-store.js';

// Only the dependencies that must fail are wrapped; by default they delegate to the real implementation.
vi.mock('@principles/host-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof HostRuntime>();
  return { ...actual, evaluateRuleActivation: vi.fn(actual.evaluateRuleActivation) };
});

vi.mock('../../src/server/config/pd-config-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigStore>();
  return { ...actual, getPrinciplesOutputLanguage: vi.fn(actual.getPrinciplesOutputLanguage) };
});

const realEvaluate = (await vi.importActual<typeof HostRuntime>('@principles/host-runtime')).evaluateRuleActivation;
const realLanguage = (await vi.importActual<typeof ConfigStore>('../../src/server/config/pd-config-store.js')).getPrinciplesOutputLanguage;
const evaluateMock = vi.mocked(evaluateRuleActivation);
const languageMock = vi.mocked(getPrinciplesOutputLanguage);

type LedgerProto = typeof SqliteDecisionLedgerStore.prototype;

/** evaluateRuleActivation throws for one activation and delegates for every other. */
function evaluateThrowsFor(activationId: string, error: unknown): void {
  evaluateMock.mockImplementation((...args: Parameters<typeof evaluateRuleActivation>) => {
    if (args[1] === activationId) throw error;
    return realEvaluate(...args);
  });
}

/** One ledger read throws for one rule id and delegates for every other. */
function ledgerReadThrowsFor(method: 'listDecisionsForRuleVersionInWindow' | 'countApplicableJudgements', ruleId: string, error: Error): void {
  const original = SqliteDecisionLedgerStore.prototype[method] as (this: LedgerProto, ...args: unknown[]) => unknown;
  vi.spyOn(SqliteDecisionLedgerStore.prototype, method).mockImplementation(function (this: LedgerProto, ...args: unknown[]) {
    if (args[0] === ruleId) throw error;
    return original.apply(this, args);
  } as never);
}

const ENFORCEMENT = { start: 'remind' as const, escalateAfterReminders: null, waiverQuota: 1 };

const dirs: string[] = [];
const opened: SqliteConnection[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-rule-activity-failures-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  writeFileSync(path.join(dir, '.pd', 'config.yaml'), [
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
  ].join('\n'), 'utf8');
  return dir;
}

function writableConnection(dir: string): SqliteConnection {
  const connection = new SqliteConnection({ workspaceDir: dir });
  connection.getDb();
  opened.push(connection);
  return connection;
}

function handWrittenPolicy(label: string): Record<string, unknown> {
  return {
    version: 2,
    principleId: 'P-HAND-1',
    appliesTo: ['write'],
    trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
    obligation: { label, acts: ['verify'], customChecks: [], freshAfter: 'session', scope: { enforce: false }, requireEvidenceCrossCheck: false },
    suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Edits should be verified so regressions are caught early.' },
    tests: [
      { id: 'source-1', origin: 'source', description: 'the original incident', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'pos-1', origin: 'positive', description: 'a typical call', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'pos-2', origin: 'positive', description: 'another typical call', facts: { 'action.kind': 'write' }, expect: 'trigger' },
      { id: 'neg-1', origin: 'negative', description: 'an unrelated call', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
      { id: 'neg-2', origin: 'negative', description: 'another unrelated call', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
    ],
  };
}

function generationReport(policy: Record<string, unknown>): Record<string, unknown> {
  const tests = policy.tests as readonly { id: string; origin: string; expect: string }[];
  const results = tests.map((test) => ({
    id: test.id,
    origin: test.origin,
    expected: test.expect,
    actual: test.expect === 'trigger' ? 'true' : 'false',
    pass: true,
    unknownFactIds: [],
  }));
  return {
    rounds: 1,
    strictness: 'medium',
    triggerBudget: 0.25,
    attempts: [{ round: 1, failures: [] }],
    final: {
      test: { total: results.length, passed: results.length, failed: 0, results },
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
        unknownShare: 0,
        targetUnprovenShare: 0,
        applicableJudgements: 0,
        unknownJudgements: 0,
        targetUnprovenJudgements: 0,
        simulatedEnforcement: ENFORCEMENT,
        simulatedEnforcementSource: 'suggested',
        firstTriggers: [],
        samples: [],
      },
    },
  };
}

function artifactContent(ruleId: string, lineageId: string, label: string): Record<string, unknown> {
  const policy = handWrittenPolicy(label);
  return {
    ruleId,
    ruleLineageId: lineageId,
    rulePolicy: policy,
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId, versionSequence: 1, ruleLineageId: lineageId },
    inputContract: { hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [] } },
    generationReport: generationReport(policy),
  };
}

interface SeedRule {
  readonly key: string;
  readonly action: 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate';
  readonly label?: string;
  /** null stores no Owner enforcement decision, so loadActivePolicies reports `enforcement_missing`. */
  readonly enforcement?: typeof ENFORCEMENT | null;
  readonly mutateContent?: (content: Record<string, unknown>) => Record<string, unknown>;
}

interface Seeded {
  readonly ruleId: string;
  readonly lineageId: string;
  readonly artifactId: string;
  readonly activationId: string;
  readonly content: Record<string, unknown>;
}

async function seedRule(connection: SqliteConnection, seed: SeedRule): Promise<Seeded> {
  const ruleId = `policy_${createHash('sha256').update(seed.key).digest('hex').slice(0, 16)}`;
  const lineageId = `lineage-${seed.key}`;
  const artifactId = `art-${seed.key}`;
  const activationId = `act-${seed.key}`;
  const base = artifactContent(ruleId, lineageId, seed.label ?? `Verify before editing (${seed.key})`);
  const content = seed.mutateContent === undefined ? base : seed.mutateContent(base);
  const row: PiArtifactRow = {
    artifact_id: artifactId,
    artifact_kind: 'rule',
    source_task_id: `task-${artifactId}`,
    source_principle_id: 'P-HAND-1',
    source_rule_id: ruleId,
    lineage_artifact_ids: '[]',
    validation_status: 'validated',
    content_json: JSON.stringify(content),
    created_at: '2026-12-05T00:00:00.000Z',
    updated_at: '2026-12-05T00:00:00.000Z',
  };
  const db = connection.getDb();
  db.prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId,
    idempotencyKey: `${artifactId}::code_tool_hook`,
    artifactId,
    channel: 'code_tool_hook',
    action: seed.action,
    targetRef: `impl://${ruleId}`,
    activatedAt: new Date().toISOString(),
    deactivatedAt: null,
  });
  const enforcement = seed.enforcement === undefined ? ENFORCEMENT : seed.enforcement;
  const shadow = seed.action === 'code_tool_hook_shadow_activate';
  db.prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-test', 'console_token', 'cred-test', ?, ?)
  `).run(
    `dec-${activationId}`, activationId, artifactId, computeArtifactDigest(mapPiArtifactRow(row)),
    enforcement === null ? null : JSON.stringify(enforcement),
    shadow ? 'continue_observing' : 'promote_live', shadow ? 'initial_shadow_approval' : 'test_activity_failures',
    '2026-12-05T00:00:01.000Z',
  );
  return { ruleId, lineageId, artifactId, activationId, content };
}

function recordDecisions(
  connection: SqliteConnection,
  rule: Seeded,
  options: { readonly mode: 'live' | 'shadow'; readonly count: number; readonly counted?: boolean },
): void {
  const { mode, count } = options;
  const ledger = new SqliteDecisionLedgerStore(connection);
  const decidedAt = new Date(Date.now() - 60 * 60 * 1000);
  for (let i = 0; i < count; i++) {
    const input = {
      ruleId: rule.ruleId, ruleLineageId: rule.lineageId, artifactId: rule.artifactId, activationId: rule.activationId,
      mode, hostKind: 'codex' as const, projectWorkspacePath: path.join(tmpdir(), 'pd-activity-project'),
      hostSessionId: `session-${rule.ruleId}`, toolCallId: `call-${i}`, exprResult: 'true' as const, conclusion: 'remind' as const,
      missing: { acts: ['verify'], customChecks: [] }, trace: { conditions: [], unknownFacts: [], notes: [] },
      facts: { 'action.kind': 'write' }, advisoryDelivered: true,
    };
    if (options.counted === true) ledger.recordApplicable(input, decidedAt);
    else ledger.recordDecision(input, decidedAt);
  }
}

function entryFor(entries: readonly RuleActivityEntry[], rule: Seeded): RuleActivityEntry {
  const entry = entries.find((candidate) => candidate.activationId === rule.activationId);
  if (entry === undefined) throw new Error(`no entry for ${rule.activationId}`);
  return entry;
}

const HUGE_MESSAGE = Array.from({ length: 200 }, (_, i) => `line ${i} of a very noisy failure\r\n\tindented detail ${'x'.repeat(10)}`).join('\n');

beforeEach(() => {
  evaluateMock.mockReset();
  evaluateMock.mockImplementation(realEvaluate);
  languageMock.mockReset();
  languageMock.mockImplementation(realLanguage);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const connection of opened.splice(0)) {
    try { connection.close(); } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('getActivitySummary failure injection', () => {
  it('Req 1.10: missing state.db yields no entries and exactly one unavailable item with reason and nextAction', () => {
    const dir = makeWorkspace();
    expect(existsSync(path.join(dir, '.pd', 'state.db'))).toBe(false);

    const summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();

    expect(summary.entries).toEqual([]);
    expect(summary.unavailable).toHaveLength(1);
    expect(summary.unavailable[0]?.reason).toBe('state.db missing');
    expect(summary.unavailable[0]?.nextAction.length).toBeGreaterThan(0);
    // Nothing is known about any rule here, so nothing may be called "not running".
    expect(summary.unavailable[0]).not.toHaveProperty('notRunning');
    expect(summary.unavailable[0]).not.toHaveProperty('activationId');
    expect(existsSync(path.join(dir, '.pd', 'state.db'))).toBe(false);
  });

  it('Req 1.11: a loader fault becomes an unavailable item with that fault reason and nextAction; valid entries remain', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const good = await seedRule(connection, { key: 'good', action: 'code_tool_hook_live_activate' });
    const noEnforcement = await seedRule(connection, { key: 'noenf', action: 'code_tool_hook_shadow_activate', enforcement: null });
    connection.close();

    const probe = new SqliteConnection({ workspaceDir: dir, readonly: true, bootstrapIfMissing: false });
    const expectedFault = (() => {
      try { return loadActivePolicies(probe).faults[0]; } finally { probe.close(); }
    })();
    expect(expectedFault?.reason.startsWith('enforcement_missing')).toBe(true);

    const summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();

    expect(summary.entries.map((entry) => entry.activationId)).toEqual([good.activationId]);
    expect(summary.unavailable).toHaveLength(1);
    expect(summary.unavailable[0]?.reason).toBe(expectedFault?.reason);
    expect(summary.unavailable[0]?.nextAction).toBe(expectedFault?.nextAction);
    expect(summary.unavailable[0]?.nextAction.length).toBeGreaterThan(0);
    // The gate does not evaluate this activation, so the Owner must be told it is not running.
    expect(summary.unavailable[0]?.activationId).toBe(noEnforcement.activationId);
    expect(summary.unavailable[0]?.notRunning).toBe(true);
  });

  it('Req 1.11 / design: an artifact the loader accepts but the card validator rejects is unavailable with policy_artifact_invalid and an activation-page nextAction', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const good = await seedRule(connection, { key: 'good', action: 'code_tool_hook_live_activate' });
    const broken = await seedRule(connection, {
      key: 'broken',
      action: 'code_tool_hook_shadow_activate',
      mutateContent: (content) => {
        const { generationReport: _dropped, ...rest } = content;
        return rest;
      },
    });
    connection.close();

    const summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();

    expect(summary.entries.map((entry) => entry.activationId)).toEqual([good.activationId]);
    expect(summary.unavailable).toHaveLength(1);
    const [item] = summary.unavailable;
    expect(item?.reason.startsWith('policy_artifact_invalid')).toBe(true);
    expect(item?.area).toContain(broken.ruleId);
    expect(item?.nextAction.toLowerCase()).toContain('activation page');
    // 1.14: the loader accepted this rule, so it is still evaluated; it must not be flagged as not running.
    expect(item).not.toHaveProperty('notRunning');
    expect(item).not.toHaveProperty('activationId');
  });

  it('Req 1.8: an evaluateRuleActivation throw makes only that entry unknown, bounded, and never running', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const broken = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    const sibling = await seedRule(connection, { key: 'b', action: 'code_tool_hook_shadow_activate' });
    connection.close();
    evaluateThrowsFor(broken.activationId, new Error('evaluability exploded'));


    const summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();

    const brokenEntry = entryFor(summary.entries, broken);
    expect(brokenEntry.runningState).toEqual({ state: 'unknown', reason: 'evaluability exploded' });
    expect(brokenEntry.runningState.state).not.toBe('running');
    expect(brokenEntry.activity.status).toBe('ok');
    expect(entryFor(summary.entries, sibling).runningState).toEqual({ state: 'running' });
    expect(summary.unavailable).toEqual([]);
  });

  it('Req 1.8: a non-Error throw is still reported as unknown with a non-empty reason', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const rule = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    connection.close();
    evaluateThrowsFor(rule.activationId, '');

    const entry = entryFor(new RulePolicyConsoleModel(dir, null).getActivitySummary().entries, rule);

    expect(entry.runningState.state).toBe('unknown');
    expect(entry.runningState).toEqual({ state: 'unknown', reason: 'unknown_error' });
  });

  it('Req 1.9: a listDecisionsForRuleVersionInWindow throw marks only that entry unavailable, with no counts (not zero)', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const broken = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    const sibling = await seedRule(connection, { key: 'b', action: 'code_tool_hook_shadow_activate' });
    recordDecisions(connection, broken, { mode: 'live', count: 2 });
    recordDecisions(connection, sibling, { mode: 'shadow', count: 3 });
    connection.close();
    ledgerReadThrowsFor('listDecisionsForRuleVersionInWindow', broken.ruleId, new Error('ledger read failed'));


    const summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();

    const brokenEntry = entryFor(summary.entries, broken);
    expect(brokenEntry.activity).toEqual({ status: 'unavailable', reason: 'ledger read failed' });
    expect(brokenEntry.activity).not.toHaveProperty('checkedCount');
    expect(brokenEntry.activity).not.toHaveProperty('digest');
    const siblingEntry = entryFor(summary.entries, sibling);
    expect(siblingEntry.activity.status).toBe('ok');
    if (siblingEntry.activity.status === 'ok') expect(siblingEntry.activity.checkedCount).toBe(3);
    expect(brokenEntry.runningState).toEqual({ state: 'running' });
  });

  it('Req 1.9: a countApplicableJudgements throw marks the entry unavailable, with no counts (not zero)', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const rule = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    recordDecisions(connection, rule, { mode: 'live', count: 2 });
    connection.close();
    vi.spyOn(SqliteDecisionLedgerStore.prototype, 'countApplicableJudgements').mockImplementation(() => { throw new Error('count query failed'); });

    const entry = entryFor(new RulePolicyConsoleModel(dir, null).getActivitySummary().entries, rule);

    expect(entry.activity).toEqual({ status: 'unavailable', reason: 'count query failed' });
    expect(entry.activity).not.toHaveProperty('checkedCount');
    expect(entry.activity).not.toHaveProperty('digest');
  });

  it('Req 1.9: countApplicableJudgements returning null (mocked) is unavailable with policy_metrics_history_incomplete', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const rule = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    recordDecisions(connection, rule, { mode: 'live', count: 2 });
    connection.close();
    vi.spyOn(SqliteDecisionLedgerStore.prototype, 'countApplicableJudgements').mockReturnValue(null);

    const entry = entryFor(new RulePolicyConsoleModel(dir, null).getActivitySummary().entries, rule);

    expect(entry.activity).toEqual({ status: 'unavailable', reason: 'policy_metrics_history_incomplete' });
  });

  it('Req 1.9: real incomplete history (session counter exceeds surviving rows) is unavailable with policy_metrics_history_incomplete', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const rule = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    recordDecisions(connection, rule, { mode: 'live', count: 2, counted: true });
    // decisions are append-only, so simulate retention pruning by raising the session counter above the surviving rows
    connection.getDb().prepare('UPDATE policy_session_counters SET applicable_count = applicable_count + 3 WHERE rule_id = ?').run(rule.ruleId);
    connection.close();

    const entry = entryFor(new RulePolicyConsoleModel(dir, null).getActivitySummary().entries, rule);

    expect(entry.activity).toEqual({ status: 'unavailable', reason: 'policy_metrics_history_incomplete' });
  });

  it('Req 1.4: an unreadable output language falls back to zh-CN card text; en renders English card text', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const rule = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate', label: 'Verify before editing' });
    connection.close();
    const validated = validateRulePolicyArtifactContent(rule.content);
    if (!validated.ok) throw new Error(`fixture artifact invalid: ${validated.errors.join('; ')}`);
    const card = (locale: 'zh-CN' | 'en') => renderRulePolicyCard(validated.content.rulePolicy, ENFORCEMENT, rulePolicyCardHostFromArtifact(validated.content), locale);
    expect(card('zh-CN').summary).not.toBe(card('en').summary);

    languageMock.mockReturnValue({ ok: false, error: 'yaml_error', statusCode: 500, message: 'YAML parse error', nextAction: 'Fix YAML syntax in .pd/config.yaml' });
    const fallback = entryFor(new RulePolicyConsoleModel(dir, null).getActivitySummary().entries, rule);
    expect(fallback.title).toBe(card('zh-CN').title);
    expect(fallback.summary).toBe(card('zh-CN').summary);

    languageMock.mockReturnValue({ ok: true, outputLanguage: 'en', source: 'user_config' });
    const english = entryFor(new RulePolicyConsoleModel(dir, null).getActivitySummary().entries, rule);
    expect(english.title).toBe(card('en').title);
    expect(english.summary).toBe(card('en').summary);
  });

  it('bounds a 5000+ character multi-line error to <= 300 characters without newlines (running state and ledger)', async () => {
    expect(HUGE_MESSAGE.length).toBeGreaterThan(5000);
    expect(HUGE_MESSAGE).toContain('\n');
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const rule = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    connection.close();
    evaluateThrowsFor(rule.activationId, new Error(HUGE_MESSAGE));
    ledgerReadThrowsFor('listDecisionsForRuleVersionInWindow', rule.ruleId, new Error(HUGE_MESSAGE));

    const entry = entryFor(new RulePolicyConsoleModel(dir, null).getActivitySummary().entries, rule);

    expect(entry.runningState.state).toBe('unknown');
    const runningReason = entry.runningState.state === 'running' ? '' : entry.runningState.reason;
    const ledgerReason = entry.activity.status === 'unavailable' ? entry.activity.reason : '';
    for (const reason of [runningReason, ledgerReason]) {
      expect(reason.length).toBeGreaterThan(0);
      expect(Array.from(reason).length).toBeLessThanOrEqual(300);
      expect(reason).not.toMatch(/[\r\n]/);
    }
  });

  it('closes the connection after a failure: repeat calls work and no lock lingers', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const rule = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    recordDecisions(connection, rule, { mode: 'live', count: 1 });
    connection.close();
    const closeSpy = vi.spyOn(SqliteConnection.prototype, 'close');
    const listSpy = vi.spyOn(SqliteDecisionLedgerStore.prototype, 'listDecisionsForRuleVersionInWindow').mockImplementationOnce(() => { throw new Error('first call ledger failure'); });
    evaluateMock.mockImplementationOnce(() => { throw new Error('first call evaluability failure'); });
    const model = new RulePolicyConsoleModel(dir, null);

    const first = entryFor(model.getActivitySummary().entries, rule);
    expect(first.runningState.state).toBe('unknown');
    expect(first.activity.status).toBe('unavailable');
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const second = entryFor(model.getActivitySummary().entries, rule);
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(second.runningState).toEqual({ state: 'running' });
    expect(second.activity.status).toBe('ok');
    if (second.activity.status === 'ok') expect(second.activity.checkedCount).toBe(1);
    expect(closeSpy).toHaveBeenCalledTimes(2);

    const probe = new SqliteConnection({ workspaceDir: dir, readonly: true, bootstrapIfMissing: false });
    try {
      expect(probe.getDb().prepare('SELECT COUNT(*) AS n FROM policy_decisions').get()).toEqual({ n: 1 });
    } finally { probe.close(); }
    const writer = new SqliteConnection({ workspaceDir: dir, bootstrapIfMissing: false });
    opened.push(writer);
    writer.getDb().prepare('BEGIN IMMEDIATE').run();
    writer.getDb().prepare('ROLLBACK').run();
    writer.close();
    expect(() => rmSync(path.join(dir, '.pd', 'state.db'), { force: true })).not.toThrow();
  });

  it('closes the connection even when loadActivePolicies fails to read the activation tables', () => {
    const dir = makeWorkspace();
    // Not a PD database: the loader's activation query throws.
    writeFileSync(path.join(dir, '.pd', 'state.db'), 'this is not a sqlite database', 'utf8');
    const model = new RulePolicyConsoleModel(dir, null);

    expect(() => model.getActivitySummary()).toThrow();
    expect(() => model.getActivitySummary()).toThrow();
    expect(() => rmSync(path.join(dir, '.pd', 'state.db'))).not.toThrow();
  });

  it('keeps every other entry intact when one sibling fails on both evaluability and ledger', async () => {
    const dir = makeWorkspace();
    const connection = writableConnection(dir);
    const broken = await seedRule(connection, { key: 'a', action: 'code_tool_hook_live_activate' });
    const sibling = await seedRule(connection, { key: 'b', action: 'code_tool_hook_live_activate' });
    recordDecisions(connection, sibling, { mode: 'live', count: 2 });
    connection.close();
    evaluateThrowsFor(broken.activationId, new Error('boom'));
    ledgerReadThrowsFor('countApplicableJudgements', broken.ruleId, new Error('boom'));


    const summary = new RulePolicyConsoleModel(dir, null).getActivitySummary();

    expect(entryFor(summary.entries, broken).runningState.state).toBe('unknown');
    expect(entryFor(summary.entries, broken).activity.status).toBe('unavailable');
    const ok = entryFor(summary.entries, sibling);
    expect(ok.runningState).toEqual({ state: 'running' });
    expect(ok.activity.status === 'ok' && ok.activity.checkedCount).toBe(2);
  });
});
