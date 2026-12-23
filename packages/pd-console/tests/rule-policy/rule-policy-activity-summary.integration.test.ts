/**
 * Task 3.4 (rule-policy-owner-visibility): RulePolicyConsoleModel.getActivitySummary()
 * against a real SQLite workspace. Real stores, real evaluability, no mocks.
 * Requirements: 1.1, 1.2, 1.3, 1.5, 1.6 (smoke), 1.7, 1.11, 1.12, 2.9 (spot check).
 */
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  type PolicyEnforcement,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { RulePolicyConsoleModel, type RuleActivityEntry, type RuleActivitySummary } from '../../src/server/models/RulePolicyConsoleModel.js';
import { validPolicyArtifact } from '../helpers/policy-artifact.js';

type Mode = 'live' | 'shadow' | 'challenger';
type Outcome = 'satisfied' | 'remind' | 'remind_undelivered' | 'block' | 'observe' | 'waived' | 'unknown';
type Locale = 'zh-CN' | 'en';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const LIVE_RULE = 'rule-live-writes';
const SHADOW_RULE = 'rule-shadow-writes';
const CHALLENGER_RULE = 'rule-challenger-writes';
const NULL_ENFORCEMENT_RULE = 'rule-null-enforcement';
const CHALLENGER_FAULT_RULE = 'rule-challenger-digest-mismatch';
const OTHER_RULE = 'rule-unrelated-other';

const LABELS: Readonly<Record<string, string>> = {
  [LIVE_RULE]: 'Investigate before the live write',
  [SHADOW_RULE]: 'Investigate before the shadow write',
  [CHALLENGER_RULE]: 'Investigate before the challenger write',
  [NULL_ENFORCEMENT_RULE]: 'Investigate before the unenforced write',
};

const LIVE_ENFORCEMENT: PolicyEnforcement = { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 };
const SHADOW_ENFORCEMENT: PolicyEnforcement = { start: 'observe', escalateAfterReminders: null, waiverQuota: 1 };
const CHALLENGER_ENFORCEMENT: PolicyEnforcement = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 };

/** Distinct per-category counts so a mixed-up category or a leaked row changes a number. */
const LIVE_COUNTS: Readonly<Record<Outcome, number>> = {
  satisfied: 2, remind: 3, remind_undelivered: 1, block: 4, observe: 5, waived: 1, unknown: 2,
};
const SHADOW_COUNTS: Readonly<Record<Outcome, number>> = {
  satisfied: 1, remind: 0, remind_undelivered: 2, block: 1, observe: 3, waived: 2, unknown: 1,
};
const LIVE_TOTAL = 18;
const SHADOW_TOTAL = 10;
const OUTCOMES: readonly Outcome[] = ['satisfied', 'remind', 'remind_undelivered', 'block', 'observe', 'waived', 'unknown'];

const SESSION_MARK = 'sess-LEAKMARK';
const CALL_MARK = 'call-LEAKMARK';
const DIR_MARK = 'secret-dir-LEAKMARK';

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected an object');
  return Object.fromEntries(Object.entries(value));
}

function policyContent(ruleId: string): Record<string, unknown> {
  const base = validPolicyArtifact();
  const rulePolicy = asRecord(base.rulePolicy);
  const obligation = asRecord(rulePolicy.obligation);
  return {
    ...base,
    ruleId,
    ruleLineageId: `lineage-${ruleId}`,
    meta: { ruleId, versionSequence: 1, ruleLineageId: `lineage-${ruleId}` },
    rulePolicy: { ...rulePolicy, obligation: { ...obligation, label: LABELS[ruleId] ?? 'Unlabelled rule' } },
  };
}

function writeConfig(dir: string, language: Locale | null): void {
  const lines = [
    'version: 1',
    'workspace:',
    `  default: ${dir.replace(/\\/g, '/')}`,
    '  strictness: medium',
    'features: {}',
  ];
  if (language !== null) lines.push('principles:', `  outputLanguage: ${language}`);
  writeFileSync(path.join(dir, '.pd', 'config.yaml'), `${lines.join('\n')}\n`, 'utf8');
}

type SeedAction = 'code_tool_hook_live_activate' | 'code_tool_hook_shadow_activate' | 'code_tool_hook_challenger_activate';

interface SeededPolicy {
  readonly ruleId: string;
  readonly artifactId: string;
  readonly activationId: string;
  readonly content: Record<string, unknown>;
}

function insertArtifact(connection: SqliteConnection, row: PiArtifactRow): void {
  connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
}

interface OwnerDecisionSeed {
  readonly decisionId: string;
  readonly activationId: string;
  readonly artifactId: string;
  readonly digest: string;
  readonly enforcement: PolicyEnforcement | null;
  readonly decision: 'promote_live' | 'continue_observing';
  readonly reasonCode: string;
  readonly decidedAt: string;
}

function insertOwnerDecision(connection: SqliteConnection, seed: OwnerDecisionSeed): void {
  connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-test', 'console_token', 'cred-test', ?, ?)
  `).run(seed.decisionId, seed.activationId, seed.artifactId, seed.digest,
    seed.enforcement === null ? null : JSON.stringify(seed.enforcement), seed.decision, seed.reasonCode, seed.decidedAt);
}

function insertChallengerDecision(connection: SqliteConnection, seed: Pick<OwnerDecisionSeed, 'decisionId' | 'activationId' | 'artifactId' | 'digest' | 'enforcement' | 'decidedAt'>): void {
  connection.getDb().prepare(`
    INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, policy_version, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, 'continue_observing', 'system_safety', NULL, 'system', NULL, 'rule-policy-challenger-trial-v1', 'policy_challenger_trial_start', ?)
  `).run(seed.decisionId, seed.activationId, seed.artifactId, seed.digest, JSON.stringify(seed.enforcement), seed.decidedAt);
}

/** Artifact + activation + Owner decision(s), written the way the production approval path leaves them. */
async function seedPolicy(
  connection: SqliteConnection,
  input: { ruleId: string; action: SeedAction; enforcement: PolicyEnforcement | null; laterDecisionWithoutEnforcement?: boolean; approvedDigest?: string },
): Promise<SeededPolicy> {
  const { ruleId, action, enforcement } = input;
  const artifactId = `art-${ruleId}`;
  const activationId = `act-${ruleId}`;
  const content = policyContent(ruleId);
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
  insertArtifact(connection, row);
  await new SqliteActivationStateStore(connection).recordActivation({
    activationId,
    idempotencyKey: `${artifactId}::code_tool_hook`,
    artifactId,
    channel: 'code_tool_hook',
    action,
    targetRef: `impl://${ruleId}`,
    activatedAt: new Date().toISOString(),
    deactivatedAt: null,
  });
  const digest = input.approvedDigest ?? computeArtifactDigest(mapPiArtifactRow(row));
  const shadow = action === 'code_tool_hook_shadow_activate';
  if (action === 'code_tool_hook_challenger_activate') {
    insertChallengerDecision(connection, { decisionId: `dec-${activationId}`, activationId, artifactId, digest, enforcement, decidedAt: '2026-12-05T00:00:01.000Z' });
  } else {
    insertOwnerDecision(connection, {
      decisionId: `dec-${activationId}`, activationId, artifactId, digest, enforcement,
      decision: shadow ? 'continue_observing' : 'promote_live',
      reasonCode: shadow ? 'initial_shadow_approval' : 'test_policy_gate',
      decidedAt: '2026-12-05T00:00:01.000Z',
    });
  }
  if (input.laterDecisionWithoutEnforcement === true) {
    // The continue_observing bug shape: a LATER Owner decision that carries no enforcement.
    insertOwnerDecision(connection, {
      decisionId: `dec-${activationId}-later`, activationId, artifactId, digest, enforcement: null,
      decision: 'continue_observing', reasonCode: 'owner_continue_observing', decidedAt: '2026-12-05T00:00:02.000Z',
    });
  }
  return { ruleId, artifactId, activationId, content };
}

interface World {
  readonly dir: string;
  readonly project: string;
  readonly newestInWindow: Readonly<Record<string, string>>;
  readonly policies: Readonly<Record<string, SeededPolicy>>;
}

function decisionShape(outcome: Outcome): { exprResult: 'true' | 'unknown'; conclusion: 'satisfied' | 'remind' | 'block' | 'observe' | 'waived' | 'unknown'; advisoryDelivered: boolean; acts: string[] } {
  switch (outcome) {
    case 'satisfied': return { exprResult: 'true', conclusion: 'satisfied', advisoryDelivered: false, acts: [] };
    case 'remind': return { exprResult: 'true', conclusion: 'remind', advisoryDelivered: true, acts: ['investigate'] };
    case 'remind_undelivered': return { exprResult: 'true', conclusion: 'remind', advisoryDelivered: false, acts: ['investigate'] };
    case 'block': return { exprResult: 'true', conclusion: 'block', advisoryDelivered: false, acts: ['investigate'] };
    case 'observe': return { exprResult: 'true', conclusion: 'observe', advisoryDelivered: false, acts: [] };
    case 'waived': return { exprResult: 'true', conclusion: 'waived', advisoryDelivered: false, acts: [] };
    case 'unknown': return { exprResult: 'unknown', conclusion: 'unknown', advisoryDelivered: false, acts: [] };
  }
}

async function buildWorld(language: Locale | null): Promise<World> {
  const dir = mkdtempSync(path.join(tmpdir(), 'pd-rule-activity-'));
  const project = path.join(dir, 'project');
  mkdirSync(path.join(dir, '.pd'), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeConfig(dir, language);
  const connection = new SqliteConnection({ workspaceDir: dir });
  connection.getDb();
  try {
    const policies: Record<string, SeededPolicy> = {};
    policies[LIVE_RULE] = await seedPolicy(connection, { ruleId: LIVE_RULE, action: 'code_tool_hook_live_activate', enforcement: LIVE_ENFORCEMENT });
    policies[SHADOW_RULE] = await seedPolicy(connection, { ruleId: SHADOW_RULE, action: 'code_tool_hook_shadow_activate', enforcement: SHADOW_ENFORCEMENT });
    policies[CHALLENGER_RULE] = await seedPolicy(connection, { ruleId: CHALLENGER_RULE, action: 'code_tool_hook_challenger_activate', enforcement: CHALLENGER_ENFORCEMENT });
    policies[NULL_ENFORCEMENT_RULE] = await seedPolicy(connection, {
      ruleId: NULL_ENFORCEMENT_RULE, action: 'code_tool_hook_shadow_activate', enforcement: SHADOW_ENFORCEMENT, laterDecisionWithoutEnforcement: true,
    });
    // A challenger the loader refuses (approved digest no longer matches the artifact): not an entry in this feature.
    policies[CHALLENGER_FAULT_RULE] = await seedPolicy(connection, {
      ruleId: CHALLENGER_FAULT_RULE, action: 'code_tool_hook_challenger_activate', enforcement: CHALLENGER_ENFORCEMENT,
      approvedDigest: 'sha256:not-the-artifact-digest',
    });

    const ledger = new SqliteDecisionLedgerStore(connection);
    const now = Date.now();
    let seq = 0;
    const newestInWindow: Record<string, string> = {};
    const record = (ruleId: string, mode: Mode, outcome: Outcome, at: number, key: string): void => {
      seq += 1;
      const shape = decisionShape(outcome);
      const policy = policies[ruleId];
      ledger.recordApplicable({
        ruleId,
        ruleLineageId: `lineage-${ruleId}`,
        artifactId: policy?.artifactId ?? `art-${ruleId}`,
        activationId: policy?.activationId ?? `act-${ruleId}`,
        mode,
        hostKind: 'codex',
        projectWorkspacePath: project,
        hostSessionId: `${SESSION_MARK}-${seq}`,
        toolCallId: `${CALL_MARK}-${seq}`,
        exprResult: shape.exprResult,
        conclusion: shape.conclusion,
        missing: { acts: shape.acts, customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] },
        facts: { 'action.kind': 'write', 'action.targets': [path.join(project, DIR_MARK, 'deep', 'report.ts')] },
        advisoryDelivered: shape.advisoryDelivered,
      }, new Date(at));
      if (at >= now - 7 * DAY) {
        const iso = new Date(at).toISOString();
        const known = newestInWindow[key];
        if (known === undefined || iso > known) newestInWindow[key] = iso;
      }
    };

    // In-window rows of the rule's own id and mode (the only ones that may be counted).
    const seedOwn = (ruleId: string, mode: Mode, counts: Readonly<Record<Outcome, number>>): void => {
      let slot = 0;
      for (const outcome of OUTCOMES) {
        for (let i = 0; i < counts[outcome]; i += 1) {
          slot += 1;
          record(ruleId, mode, outcome, now - slot * 30 * 60 * 1000, `${ruleId}:${mode}`);
        }
      }
    };
    seedOwn(LIVE_RULE, 'live', LIVE_COUNTS);
    seedOwn(SHADOW_RULE, 'shadow', SHADOW_COUNTS);

    // SAME rule id, ANOTHER mode: newer than every own row, so a leak also moves latestAt.
    for (let i = 0; i < 6; i += 1) record(LIVE_RULE, 'shadow', 'block', now - (i + 1) * 60 * 1000, `${LIVE_RULE}:shadow`);
    for (let i = 0; i < 4; i += 1) record(LIVE_RULE, 'challenger', 'block', now - (i + 1) * 60 * 1000, `${LIVE_RULE}:challenger`);
    for (let i = 0; i < 7; i += 1) record(SHADOW_RULE, 'live', 'block', now - (i + 1) * 60 * 1000, `${SHADOW_RULE}:live`);
    // ANOTHER rule id (also newer than the own rows).
    for (let i = 0; i < 5; i += 1) record(OTHER_RULE, 'live', 'block', now - (i + 1) * 60 * 1000, `${OTHER_RULE}:live`);
    for (let i = 0; i < 5; i += 1) record(OTHER_RULE, 'shadow', 'block', now - (i + 1) * 60 * 1000, `${OTHER_RULE}:shadow`);
    // Challenger activation's own rows and the NULL-enforcement rule's rows.
    for (let i = 0; i < 3; i += 1) record(CHALLENGER_RULE, 'challenger', 'observe', now - (i + 1) * HOUR, `${CHALLENGER_RULE}:challenger`);
    for (let i = 0; i < 2; i += 1) record(NULL_ENFORCEMENT_RULE, 'shadow', 'observe', now - (i + 1) * HOUR, `${NULL_ENFORCEMENT_RULE}:shadow`);
    // OLDER than the 7-day window, same rule id and mode.
    for (let i = 0; i < 4; i += 1) record(LIVE_RULE, 'live', 'block', now - 8 * DAY - i * HOUR, `old:${LIVE_RULE}`);
    for (let i = 0; i < 3; i += 1) record(SHADOW_RULE, 'shadow', 'block', now - 30 * DAY - i * HOUR, `old:${SHADOW_RULE}`);

    return { dir, project, newestInWindow, policies };
  } finally {
    connection.close();
  }
}

function expectedCard(seeded: SeededPolicy, enforcement: PolicyEnforcement, locale: Locale): { title: string; summary: string } {
  const validated = validateRulePolicyArtifactContent(seeded.content);
  if (!validated.ok) throw new Error(`fixture artifact invalid: ${validated.errors.join('; ')}`);
  const card = renderRulePolicyCard(validated.content.rulePolicy, enforcement, rulePolicyCardHostFromArtifact(validated.content), locale);
  return { title: card.title, summary: card.summary };
}

function seededOf(world: World, ruleId: string): SeededPolicy {
  const found = world.policies[ruleId];
  if (found === undefined) throw new Error(`no seeded policy for ${ruleId}`);
  return found;
}

function newestOf(world: World, key: string): string {
  const found = world.newestInWindow[key];
  if (found === undefined) throw new Error(`no in-window row seeded for ${key}`);
  return found;
}

function entryOf(entries: readonly RuleActivityEntry[], ruleId: string): RuleActivityEntry {
  const found = entries.find((entry) => entry.ruleId === ruleId);
  if (found === undefined) throw new Error(`no entry for ${ruleId}; got ${entries.map((entry) => entry.ruleId).join(', ')}`);
  return found;
}

function okActivity(entry: RuleActivityEntry): Extract<RuleActivityEntry['activity'], { status: 'ok' }> {
  if (entry.activity.status !== 'ok') throw new Error(`activity unavailable for ${entry.ruleId}: ${entry.activity.reason}`);
  return entry.activity;
}

function digestCounts(counts: Readonly<Record<Outcome, number>>): Record<string, number> {
  // Seeded rows carry no notes and every observe row triggered, so the five categories that read
  // the expression result and the trace notes (SPEC-PD-RULE-POLICY-IMPACT-001 R2) stay at zero.
  return {
    followed: counts.satisfied,
    not_triggered: 0,
    reminded: counts.remind,
    reminder_undelivered: counts.remind_undelivered,
    blocked: counts.block,
    unexecutable: 0,
    pushback_requested: 0,
    pushback_undelivered: 0,
    pushback_would_send: 0,
    recorded_only: counts.observe,
    waived: counts.waived,
    undecidable: counts.unknown,
  };
}

function scalar(row: unknown, column: string): unknown {
  return typeof row === 'object' && row !== null ? Reflect.get(row, column) : undefined;
}

interface DbSnapshot {
  readonly tableRows: Readonly<Record<string, number>>;
  readonly size: number;
  readonly mtimeMs: number;
}

function snapshotDb(dir: string): DbSnapshot {
  const dbPath = path.join(dir, '.pd', 'state.db');
  const stat = statSync(dbPath);
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables: unknown[] = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const tableRows: Record<string, number> = {};
    for (const table of tables) {
      const name = scalar(table, 'name');
      if (typeof name !== 'string') throw new Error('sqlite_master row without a table name');
      const counted = scalar(db.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get(), 'n');
      if (typeof counted !== 'number') throw new Error(`row count of ${name} is not a number`);
      tableRows[name] = counted;
    }
    return { tableRows, size: stat.size, mtimeMs: stat.mtimeMs };
  } finally {
    db.close();
  }
}

describe('RulePolicyConsoleModel.getActivitySummary against a real SQLite workspace (zh-CN default)', () => {
  let world: World;
  let generatedAt = '';
  let entries: readonly RuleActivityEntry[] = [];
  let unavailable: RuleActivitySummary['unavailable'] = [];
  let before: DbSnapshot;
  let after: DbSnapshot;

  beforeAll(async () => {
    world = await buildWorld(null);
    before = snapshotDb(world.dir);
    const summary = new RulePolicyConsoleModel(world.dir, null).getActivitySummary();
    after = snapshotDb(world.dir);
    generatedAt = summary.generatedAt;
    entries = summary.entries;
    unavailable = summary.unavailable;
    expect(summary.windowDays).toBe(7);
  });

  afterAll(() => {
    rmSync(world.dir, { recursive: true, force: true });
  });

  it('1.1/1.2: returns exactly the live and shadow activations and no challenger entry', () => {
    expect(entries.map((entry) => entry.ruleId).sort()).toEqual([LIVE_RULE, SHADOW_RULE].sort());
    expect(entryOf(entries, LIVE_RULE).mode).toBe('live');
    expect(entryOf(entries, SHADOW_RULE).mode).toBe('shadow');
    expect(entries.some((entry) => entry.ruleId === CHALLENGER_RULE)).toBe(false);
    expect(entries.some((entry) => entry.mode !== 'live' && entry.mode !== 'shadow')).toBe(false);
    expect(entryOf(entries, LIVE_RULE).enforcement).toEqual(LIVE_ENFORCEMENT);
    expect(entryOf(entries, SHADOW_RULE).enforcement).toEqual(SHADOW_ENFORCEMENT);
  });

  it('1.3: title and summary equal renderRulePolicyCard output in the default zh-CN locale', () => {
    for (const [ruleId, enforcement] of [[LIVE_RULE, LIVE_ENFORCEMENT], [SHADOW_RULE, SHADOW_ENFORCEMENT]] as const) {
      const entry = entryOf(entries, ruleId);
      const expected = expectedCard(seededOf(world, ruleId), enforcement, 'zh-CN');
      expect(entry.title).toBe(expected.title);
      expect(entry.summary).toBe(expected.summary);
      expect(entry.title).toContain(LABELS[ruleId]);
      expect(entry.summary.length).toBeGreaterThan(0);
    }
  });

  it('1.5: counts come only from the entry rule id and mode, only inside the 7-day window', () => {
    const live = okActivity(entryOf(entries, LIVE_RULE));
    const shadow = okActivity(entryOf(entries, SHADOW_RULE));
    expect(live.digest.counts).toEqual(digestCounts(LIVE_COUNTS));
    expect(shadow.digest.counts).toEqual(digestCounts(SHADOW_COUNTS));
    expect(live.checkedCount).toBe(LIVE_TOTAL);
    expect(shadow.checkedCount).toBe(SHADOW_TOTAL);
  });

  it('1.5: checkedCount equals countApplicableJudgements for the same rule id, mode and window', () => {
    const connection = new SqliteConnection({ workspaceDir: world.dir, readonly: true, bootstrapIfMissing: false });
    try {
      const ledger = new SqliteDecisionLedgerStore(connection);
      const until = new Date(generatedAt);
      const since = new Date(until.getTime() - 7 * DAY);
      expect(okActivity(entryOf(entries, LIVE_RULE)).checkedCount).toBe(ledger.countApplicableJudgements(LIVE_RULE, 'live', { since, until }));
      expect(okActivity(entryOf(entries, SHADOW_RULE)).checkedCount).toBe(ledger.countApplicableJudgements(SHADOW_RULE, 'shadow', { since, until }));
      // The leak candidates really exist in the ledger, so the equality above is a filter proof, not an empty-table coincidence.
      expect(ledger.countApplicableJudgements(LIVE_RULE, 'shadow', { since, until })).toBe(6);
      expect(ledger.countApplicableJudgements(LIVE_RULE, 'challenger', { since, until })).toBe(4);
      expect(ledger.countApplicableJudgements(SHADOW_RULE, 'live', { since, until })).toBe(7);
      expect(ledger.countApplicableJudgements(OTHER_RULE, 'live', { since, until })).toBe(5);
      const wide = new Date(until.getTime() - 60 * DAY);
      expect(ledger.countApplicableJudgements(LIVE_RULE, 'live', { since: wide, until })).toBe(LIVE_TOTAL + 4);
      expect(ledger.countApplicableJudgements(SHADOW_RULE, 'shadow', { since: wide, until })).toBe(SHADOW_TOTAL + 3);
    } finally {
      connection.close();
    }
  });

  it('1.6 (smoke): latestAt is the newest in-window row of the entry own rule id and mode', () => {
    const live = okActivity(entryOf(entries, LIVE_RULE));
    const shadow = okActivity(entryOf(entries, SHADOW_RULE));
    expect(live.digest.latestAt).toBe(world.newestInWindow[`${LIVE_RULE}:live`]);
    expect(shadow.digest.latestAt).toBe(world.newestInWindow[`${SHADOW_RULE}:shadow`]);
    // Newer rows of another mode or another rule exist and must not win.
    expect(newestOf(world, `${LIVE_RULE}:shadow`) > (live.digest.latestAt ?? '')).toBe(true);
    expect(newestOf(world, `${OTHER_RULE}:live`) > (live.digest.latestAt ?? '')).toBe(true);
    expect(live.digest.moments.length).toBe(3);
    expect(live.digest.moments.length).toBeLessThanOrEqual(3);
    expect(live.digest.moments[0]?.decidedAt).toBe(live.digest.latestAt);
  });

  it('1.7: valid live and shadow entries are running', () => {
    expect(entryOf(entries, LIVE_RULE).runningState).toEqual({ state: 'running' });
    expect(entryOf(entries, SHADOW_RULE).runningState).toEqual({ state: 'running' });
  });

  it('1.7/1.11: an activation whose latest Owner decision has no enforcement is never reported as running', () => {
    // loadActivePolicies refuses it with an enforcement_missing fault before any entry is built,
    // so it surfaces as an unavailable item (1.11), not as a running entry.
    expect(entries.some((entry) => entry.ruleId === NULL_ENFORCEMENT_RULE)).toBe(false);
    const faults = unavailable.filter((item) => item.reason.includes('enforcement_missing'));
    expect(faults).toHaveLength(1);
    expect(faults[0]?.nextAction.length ?? 0).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.runningState.state === 'running')).toBe(true);
  });

  it('1.11: that refused live/shadow activation is marked notRunning and carries its own activationId', () => {
    const [fault] = unavailable.filter((item) => item.reason.includes('enforcement_missing'));
    expect(fault?.notRunning).toBe(true);
    expect(fault?.activationId).toBe(seededOf(world, NULL_ENFORCEMENT_RULE).activationId);
  });

  it('1.11: a refused challenger activation is reported but not flagged notRunning (challenger is not an entry)', () => {
    const challengerActivationId = seededOf(world, CHALLENGER_FAULT_RULE).activationId;
    const faults = unavailable.filter((item) => item.reason.includes(challengerActivationId));
    expect(faults).toHaveLength(1);
    expect(faults[0]?.reason.startsWith('policy_digest_')).toBe(true);
    expect(faults[0]).not.toHaveProperty('notRunning');
    expect(faults[0]).not.toHaveProperty('activationId');
    // Only the live/shadow refusal carries the flag.
    expect(unavailable.filter((item) => item.notRunning === true)).toHaveLength(1);
  });

  it('2.9 (spot check): moments never carry session ids, tool-call ids or directory paths', () => {
    for (const ruleId of [LIVE_RULE, SHADOW_RULE]) {
      const moments = okActivity(entryOf(entries, ruleId)).digest.moments;
      expect(moments.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(moments);
      expect(serialized).not.toContain(SESSION_MARK);
      expect(serialized).not.toContain(CALL_MARK);
      expect(serialized).not.toContain(DIR_MARK);
      expect(serialized).not.toContain(world.project);
      expect(serialized).not.toContain(world.dir);
      expect(moments.every((moment) => moment.targetName === 'report.ts')).toBe(true);
      expect(Object.keys(moments[0] ?? {}).sort()).toEqual(['actionLabel', 'category', 'decidedAt', 'missingSteps', 'targetName']);
    }
    // The ids really are in the ledger (the absence above is meaningful) and not in the whole response.
    const wholeResponse = JSON.stringify(entries);
    expect(wholeResponse).not.toContain(SESSION_MARK);
    expect(wholeResponse).not.toContain(CALL_MARK);
  });

  it('1.12: the call performs no write (row counts of every table, db size and mtime unchanged)', () => {
    expect(Object.keys(before.tableRows).length).toBeGreaterThan(5);
    expect(before.tableRows.policy_decisions).toBeGreaterThan(40);
    expect(before.tableRows.activations).toBe(5);
    expect(after.tableRows).toEqual(before.tableRows);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });
});

describe('RulePolicyConsoleModel.getActivitySummary output language', () => {
  let world: World;
  afterAll(() => {
    rmSync(world.dir, { recursive: true, force: true });
  });

  it('1.3/1.4: renders title and summary in the configured principles output language (en)', async () => {
    world = await buildWorld('en');
    const summary = new RulePolicyConsoleModel(world.dir, null).getActivitySummary();
    for (const [ruleId, enforcement] of [[LIVE_RULE, LIVE_ENFORCEMENT], [SHADOW_RULE, SHADOW_ENFORCEMENT]] as const) {
      const entry = entryOf(summary.entries, ruleId);
      const seeded = seededOf(world, ruleId);
      const en = expectedCard(seeded, enforcement, 'en');
      expect(entry.title).toBe(en.title);
      expect(entry.summary).toBe(en.summary);
      expect(entry.summary).not.toBe(expectedCard(seeded, enforcement, 'zh-CN').summary);
    }
  });
});
