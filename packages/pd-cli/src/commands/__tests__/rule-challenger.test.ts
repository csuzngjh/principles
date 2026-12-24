import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { SqliteConnection, computeArtifactDigest, mapPiArtifactRow, type PiArtifactRow } from '@principles/core/runtime';
import { loadActivePolicies } from '@principles/host-runtime';
import { registerRuleCommand } from '../rule.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function tempdir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-rule-challenger-cli-'));
  dirs.push(dir);
  return dir;
}
function workspace(): string {
  const dir = tempdir();
  const connection = new SqliteConnection({ workspaceDir: dir, readonly: false, bootstrapIfMissing: true });
  connection.getDb();
  connection.close();
  return dir;
}

const ENV_OWNER = 'PD_OWNER_ID';
const ENV_CRED = 'PD_OWNER_CREDENTIAL_ID';
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved[ENV_OWNER] = process.env[ENV_OWNER];
  saved[ENV_CRED] = process.env[ENV_CRED];
  process.env[ENV_OWNER] = 'owner-test';
  process.env[ENV_CRED] = 'cred-test';
});
afterEach(() => {
  for (const key of [ENV_OWNER, ENV_CRED]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

async function runCommand(args: readonly string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const program = new Command();
  program.name('pd').exitOverride();
  registerRuleCommand(program);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  console.log = (value?: unknown) => { stdout.push(String(value)); };
  console.error = (value?: unknown) => { stderr.push(String(value)); };
  process.exitCode = 0;
  try {
    await program.parseAsync(['node', 'pd', ...args]);
    return { stdout: stdout.join('\n'), stderr: stderr.join('\n'), exitCode: process.exitCode ?? 0 };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exitCode = originalExitCode;
  }
}
function parseSingleJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  expect(trimmed.startsWith('{')).toBe(true);
  expect(trimmed.indexOf('\n{')).toBe(-1);
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('CLI output was not one JSON object');
  return parsed as Record<string, unknown>;
}
function countRows(dir: string, table: string): number {
  const connection = new SqliteConnection({ workspaceDir: dir, readonly: true, bootstrapIfMissing: false });
  try {
    const row: unknown = connection.getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
    if (typeof row !== 'object' || row === null || typeof Reflect.get(row, 'n') !== 'number') throw new Error('count query failed');
    const count: unknown = Reflect.get(row, 'n');
    if (typeof count !== 'number') throw new Error('count query failed');
    return count;
  } finally { connection.close(); }
}

const LINEAGE = 'lineage-cli-pingpong';

function policyContent(ruleId: string, versionSequence: number): Record<string, unknown> {
  const tests = [
    { id: 'source-1', origin: 'source', description: 'the original incident', facts: { 'action.kind': 'write' }, expect: 'trigger' },
    { id: 'pos-1', origin: 'positive', description: 'a typical call', facts: { 'action.kind': 'write' }, expect: 'trigger' },
    { id: 'pos-2', origin: 'positive', description: 'another typical call', facts: { 'action.kind': 'write' }, expect: 'trigger' },
    { id: 'neg-1', origin: 'negative', description: 'an unrelated call', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
    { id: 'neg-2', origin: 'negative', description: 'another unrelated call', facts: { 'action.kind': 'read' }, expect: 'no_trigger' },
  ];
  const rulePolicy = {
    version: 2,
    principleId: 'P-CLI-PINGPONG',
    appliesTo: ['write'],
    trigger: { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
    obligation: {
      label: 'verify writes',
      acts: ['verify'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 1 },
    extraExemptPrefixes: [],
    messages: { why: 'Edits should be verified so regressions are caught early.' },
    tests,
  };
  const results = tests.map((test) => ({
    id: test.id,
    origin: test.origin,
    expected: test.expect,
    actual: test.expect === 'trigger' ? 'true' : 'false',
    pass: true,
    unknownFactIds: [],
  }));
  return {
    ruleId,
    ruleLineageId: LINEAGE,
    rulePolicy,
    factCatalogVersion: 1,
    actRegistryVersion: 1,
    meta: { ruleId, versionSequence, ruleLineageId: LINEAGE },
    inputContract: { hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [] } },
    generationReport: {
      rounds: 1,
      strictness: 'medium',
      triggerBudget: 0.25,
      attempts: [{ round: 1, failures: [] }],
      final: {
        test: { total: results.length, passed: results.length, failed: 0, results },
        matrixFailures: [],
        replay: {
          sourceCaseTriggered: true, sourceCaseMissingFactIds: [], sessionsWithApplicableActions: 0, sessionsFirstTriggered: 0,
          triggerShare: 0, judgementTriggerShare: 0, judgementTriggerApplicableJudgements: 0, judgementTriggerTriggeredJudgements: 0, judgementTriggerExcludedSessions: 0, unknownShare: 0, targetUnprovenShare: 0, applicableJudgements: 0, unknownJudgements: 0, targetUnprovenJudgements: 0,
          simulatedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 }, simulatedEnforcementSource: 'suggested', firstTriggers: [], samples: [],
        },
      },
    },
  };
}

describe('pd rule challenger commands', () => {
  it('status is read-only and emits one JSON object for an empty workspace', async () => {
    const dir = workspace();
    const before = countRows(dir, 'activations');
    const run = await runCommand(['rule', 'challenger', 'status', '--workspace', dir, '--json']);
    expect(run.exitCode, run.stdout).toBe(0);
    expect(parseSingleJson(run.stdout)).toMatchObject({ status: 'ok', command: 'status', count: 0, challengers: [] });
    expect(countRows(dir, 'activations')).toBe(before);
  });

  it('approve validates required binding and explicit enforcement with one JSON refusal and no mutation', async () => {
    const dir = workspace();
    const missing = await runCommand(['rule', 'challenger', 'approve', '--workspace', dir, '--json']);
    expect(missing.exitCode).toBe(1);
    expect(parseSingleJson(missing.stdout)).toMatchObject({ status: 'refused', reason: 'activation_id_required' });

    const noChoice = await runCommand(['rule', 'challenger', 'approve', '--activation-id', 'act-x', '--confirm', '--note', 'reviewed', '--workspace', dir, '--json']);
    expect(noChoice.exitCode).toBe(1);
    expect(parseSingleJson(noChoice.stdout)).toMatchObject({ status: 'refused', reason: 'enforcement_explicit_choice_required' });
    expect(countRows(dir, 'activation_decisions')).toBe(0);
  });

  // SPEC-PD-RULE-POLICY-IMPACT-001 R1 (D02): the fourth level used to be refused by the CLI parser,
  // so the one rule kind that can act after the turn could not be approved from the command line.
  it('the real parser accepts pushback as a level, names it in the help, and still refuses an unknown level as invalid', async () => {
    const dir = workspace();
    const approve = (level: string) => runCommand(['rule', 'challenger', 'approve', '--activation-id', 'act-x', '--confirm', '--note', 'reviewed',
      '--enforcement-start', level, '--escalate-after-reminders', 'never', '--waiver-quota', '0', '--workspace', dir, '--json']);

    const pushback = await approve('pushback');
    // Past the level check: the refusal is about the missing challenger, and it is still exactly one JSON object.
    const parsed = parseSingleJson(pushback.stdout);
    expect(parsed).toMatchObject({ status: 'refused' });
    expect(parsed.reason).not.toBe('enforcement_start_invalid');
    expect(parseSingleJson((await approve('block_hard')).stdout)).toMatchObject({ status: 'refused', reason: 'enforcement_start_invalid' });
    expect(countRows(dir, 'activation_decisions')).toBe(0);

    const program = new Command();
    registerRuleCommand(program);
    const command = (parent: Command, name: string) => parent.commands.find((item) => item.name() === name);
    const rule = command(program, 'rule');
    const challenger = rule === undefined ? undefined : command(rule, 'challenger');
    for (const target of [challenger === undefined ? undefined : command(challenger, 'approve'), rule === undefined ? undefined : command(rule, 'rollback')]) {
      const help = target?.helpInformation() ?? '';
      expect(help).toMatch(/--enforcement-start <mode>.*observe\|remind\|block\|pushback/);
    }
  });

  it('reject requires Owner authentication and writes no decision', async () => {
    process.env[ENV_OWNER] = '';
    process.env[ENV_CRED] = '';
    const dir = workspace();
    const run = await runCommand(['rule', 'challenger', 'reject', '--activation-id', 'act-x', '--reason', 'too broad', '--workspace', dir, '--json']);
    expect(run.exitCode).toBe(1);
    expect(parseSingleJson(run.stdout)).toMatchObject({ status: 'refused', reason: 'owner_authentication_required' });
    expect(countRows(dir, 'activation_decisions')).toBe(0);
    expect(countRows(dir, 'activations')).toBe(0);
  });

  it('rollback validates explicit artifacts and enforcement before governance state is touched', async () => {
    const dir = workspace();
    const missing = await runCommand(['rule', 'rollback', '--workspace', dir, '--json']);
    expect(parseSingleJson(missing.stdout)).toMatchObject({ status: 'refused', reason: 'rollback_artifacts_required' });
    const noEnforcement = await runCommand(['rule', 'rollback', '--target-artifact-id', 'a', '--current-artifact-id', 'b', '--confirm', '--note', 'restore', '--workspace', dir, '--json']);
    expect(parseSingleJson(noEnforcement.stdout)).toMatchObject({ status: 'refused', reason: 'enforcement_explicit_choice_required' });
    expect(countRows(dir, 'activation_decisions')).toBe(0);
    expect(countRows(dir, 'activations')).toBe(0);
  });
});

// Regression for the audited P0 rollback ping-pong, driven through the real `pd rule rollback`
// Commander registration: v2→v1→v2→v1 must end with v1 live, and every exit=0 answer must be true.
describe('pd rule rollback ping-pong through the real CLI', () => {

  function seedVersion(connection: SqliteConnection, input: { artifactId: string; ruleId: string; activationId: string; live: boolean }): void {
    const content = policyContent(input.ruleId, input.artifactId.endsWith('-v2') ? 2 : 1);
    const row: PiArtifactRow = {
      artifact_id: input.artifactId,
      artifact_kind: 'rule',
      source_task_id: `task-${input.artifactId}`,
      source_principle_id: 'P-CLI-PINGPONG',
      source_rule_id: input.ruleId,
      lineage_artifact_ids: '[]',
      validation_status: 'validated',
      content_json: JSON.stringify(content),
      created_at: '2026-12-08T00:00:00.000Z',
      updated_at: '2026-12-08T00:00:00.000Z',
    };
    connection.getDb().prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.artifact_id, row.artifact_kind, row.source_task_id, row.source_principle_id, row.source_rule_id, row.lineage_artifact_ids, row.validation_status, row.content_json, row.created_at, row.updated_at);
    const digest = computeArtifactDigest(mapPiArtifactRow(row));
    connection.getDb().prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
      VALUES (?, ?, ?, 'code_tool_hook', 'code_tool_hook_live_activate', ?, ?, ?, ?)
    `).run(input.activationId, `${input.artifactId}::code_tool_hook`, input.artifactId, `impl://${input.ruleId}`, '2026-12-08T00:01:00.000Z', '2026-12-08T00:01:00.000Z', input.live ? null : '2026-12-08T00:02:00.000Z');
    connection.getDb().prepare(`
      INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at)
      VALUES (?, 'eligible', NULL, 1, ?)
    `).run(input.activationId, '2026-12-08T00:01:00.000Z');
    connection.getDb().prepare(`
      INSERT INTO activation_decisions (
        decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
        decision, principal_kind, owner_id, authentication_method, credential_id, policy_version, reason_code, decided_at
      ) VALUES (?, 'activation', ?, ?, ?, ?, 'promote_live', 'configured_owner', 'owner-test', 'console_token', 'cred-test', NULL, 'test_seed', ?)
    `).run(`dec-${input.activationId}`, input.activationId, input.artifactId, digest, JSON.stringify({ start: 'remind', escalateAfterReminders: null, waiverQuota: 1 }), '2026-12-08T00:01:30.000Z');
  }

  function liveArtifactIds(dir: string): readonly string[] {
    const connection = new SqliteConnection({ workspaceDir: dir, readonly: true, bootstrapIfMissing: false });
    try {
      return loadActivePolicies(connection).active.filter((policy) => policy.mode === 'live').map((policy) => policy.artifactId);
    } finally { connection.close(); }
  }

  const ROLLBACK_ARGS = ['--confirm', '--note', 'ping-pong regression', '--enforcement-start', 'observe', '--escalate-after-reminders', 'never', '--waiver-quota', '0'];

  it('reports success only when the rollback actually made the target live (v2→v1→v2→v1)', async () => {
    const dir = workspace();
    const connection = new SqliteConnection({ workspaceDir: dir, readonly: false, bootstrapIfMissing: true });
    try {
      seedVersion(connection, { artifactId: 'art-cli-v1', ruleId: 'policy_cli_v1', activationId: 'act-cli-v1', live: false });
      seedVersion(connection, { artifactId: 'art-cli-v2', ruleId: 'policy_cli_v2', activationId: 'act-cli-v2', live: true });
    } finally { connection.close(); }
    expect(liveArtifactIds(dir)).toEqual(['art-cli-v2']);

    const first = await runCommand(['rule', 'rollback', '--target-artifact-id', 'art-cli-v1', '--current-artifact-id', 'art-cli-v2', ...ROLLBACK_ARGS, '--workspace', dir, '--json']);
    expect(first.exitCode, first.stdout).toBe(0);
    expect(parseSingleJson(first.stdout)).toMatchObject({ status: 'ok', decision: 'promoted' });
    expect(liveArtifactIds(dir)).toEqual(['art-cli-v1']);

    const second = await runCommand(['rule', 'rollback', '--target-artifact-id', 'art-cli-v2', '--current-artifact-id', 'art-cli-v1', ...ROLLBACK_ARGS, '--workspace', dir, '--json']);
    expect(second.exitCode, second.stdout).toBe(0);
    expect(parseSingleJson(second.stdout)).toMatchObject({ status: 'ok', decision: 'promoted' });
    expect(liveArtifactIds(dir)).toEqual(['art-cli-v2']);

    const third = await runCommand(['rule', 'rollback', '--target-artifact-id', 'art-cli-v1', '--current-artifact-id', 'art-cli-v2', ...ROLLBACK_ARGS, '--workspace', dir, '--json']);
    const thirdOutput = parseSingleJson(third.stdout);
    expect(thirdOutput.decision).toBe('promoted');
    expect(liveArtifactIds(dir), `exit=${third.exitCode} output=${JSON.stringify(thirdOutput)}`).toEqual(['art-cli-v1']);
  });
});

// Regression for the audited P1: the Owner approval surface (CLI and Console) must
// carry the old/new rule diff, the Refiner change summary and single-sided counts.
describe('pd rule challenger status rule diff (audit E)', () => {
  function challengerEnvelope(ruleId: string, liveArtifactId: string): Record<string, unknown> {
    const content = policyContent(ruleId, 2);
    const rulePolicy = content.rulePolicy as Record<string, unknown>;
    return {
      ...content,
      rulePolicy: {
        ...rulePolicy,
        trigger: { and: [
          { cmp: '==', left: { fact: 'action.kind' }, right: { const: 'write' } },
          { anyUnder: { fact: 'action.targets' }, prefixes: ['src/'] },
        ] },
        obligation: { ...(rulePolicy.obligation as Record<string, unknown>), acts: ['verify', 'investigate'] },
      },
      inputContract: {
        refinementOfArtifactId: liveArtifactId,
        suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
        hostCapabilities: { hasDesignGate: true, hasAdvisoryChannel: true, exemptPrefixes: [] },
        changeSummary: 'Narrow the trigger to src/ and add investigation.',
      },
    };
  }

  function seedLiveVersion(connection: SqliteConnection): void {
    const content = policyContent('policy_cli_live', 1);
    const row = {
      artifact_id: 'art-cli-live', artifact_kind: 'rule', source_task_id: 'task-live', source_principle_id: 'P-CLI-PINGPONG',
      source_rule_id: 'policy_cli_live', lineage_artifact_ids: '[]', validation_status: 'validated',
      content_json: JSON.stringify(content), created_at: '2026-12-08T00:00:00.000Z', updated_at: '2026-12-08T00:00:00.000Z',
    };
    const digest = computeArtifactDigest(mapPiArtifactRow({ ...row, artifact_kind: 'rule' as const, validation_status: 'validated' as const }));
    const db = connection.getDb();
    db.prepare(`
      INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
      VALUES ('art-cli-live', 'rule', 'task-live', 'P-CLI-PINGPONG', 'policy_cli_live', '[]', 'validated', ?, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z')
    `).run(row.content_json);
    db.prepare(`
      INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
      VALUES ('act-cli-live', 'art-cli-live::code_tool_hook', 'art-cli-live', 'code_tool_hook', 'code_tool_hook_live_activate', 'impl://policy_cli_live', '2026-12-08T00:01:00.000Z', '2026-12-08T00:01:00.000Z', NULL)
    `).run();
    db.prepare('INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at) VALUES (?, ?, NULL, 1, ?)')
      .run('act-cli-live', 'eligible', '2026-12-08T00:01:00.000Z');
    db.prepare(`
      INSERT INTO activation_decisions (
        decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
        decision, principal_kind, owner_id, authentication_method, credential_id, policy_version, reason_code, decided_at
      ) VALUES ('dec-act-cli-live', 'activation', 'act-cli-live', 'art-cli-live', ?, ?, 'promote_live', 'configured_owner', 'owner-test', 'console_token', 'cred-test', NULL, 'test_seed', ?)
    `).run(digest, JSON.stringify({ start: 'remind', escalateAfterReminders: null, waiverQuota: 1 }), '2026-12-08T00:01:30.000Z');
  }

  it('status --json carries changeSummary, ruleDiff and liveOnly counts', async () => {
    const dir = workspace();
    const connection = new SqliteConnection({ workspaceDir: dir, readonly: false, bootstrapIfMissing: true });
    try {
      seedLiveVersion(connection);
      const db = connection.getDb();
      const envelope = challengerEnvelope('policy_cli_challenger', 'art-cli-live');
      const digest = computeArtifactDigest(mapPiArtifactRow({
        artifact_id: 'art-cli-challenger', artifact_kind: 'rule', source_task_id: 'task-ch', source_principle_id: 'P-CLI-PINGPONG',
        source_rule_id: 'policy_cli_challenger', lineage_artifact_ids: '[]', validation_status: 'validated',
        content_json: JSON.stringify(envelope), created_at: '2026-12-08T00:00:00.000Z', updated_at: '2026-12-08T00:00:00.000Z',
      }));
      db.prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES ('art-cli-challenger', 'rule', 'task-ch', 'P-CLI-PINGPONG', 'policy_cli_challenger', '[]', 'validated', ?, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z')
      `).run(JSON.stringify(envelope));
      db.prepare(`
        INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, promoted_at, deactivated_at)
        VALUES ('act-cli-challenger', 'act-cli-challenger', 'art-cli-challenger', 'code_tool_hook', 'code_tool_hook_challenger_activate', 'impl://policy_cli_challenger', '2026-12-08T00:05:00.000Z', NULL, NULL)
      `).run();
      db.prepare(`
        INSERT INTO activation_decisions (
          decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
          decision, principal_kind, owner_id, authentication_method, credential_id, policy_version, reason_code, decided_at
        ) VALUES ('dec-act-cli-challenger', 'activation', 'act-cli-challenger', 'art-cli-challenger', ?, ?, 'continue_observing', 'system_safety', NULL, 'system', NULL, 'rule-policy-challenger-trial-v1', 'policy_challenger_trial_start', ?)
      `).run(digest, JSON.stringify({ start: 'remind', escalateAfterReminders: null, waiverQuota: 1 }), '2026-12-08T00:05:30.000Z');
      db.prepare('INSERT INTO activation_control_states (activation_id, enforcement, isolation_decision_id, version, updated_at) VALUES (?, ?, NULL, 1, ?)')
        .run('act-cli-challenger', 'eligible', '2026-12-08T00:05:00.000Z');
      const judgment = db.prepare(`INSERT INTO policy_decisions (
        decision_id, rule_id, rule_lineage_id, artifact_id, activation_id, mode, host_kind,
        project_workspace_path, host_session_id, tool_call_id, decided_at, expr_result, conclusion,
        missing_json, trace_json, facts_json, advisory_delivered
      ) VALUES (?, 'policy_cli_challenger', ?, 'art-cli-challenger', 'act-cli-challenger', 'challenger',
        'codex', ?, 'session-trial', ?, '2026-12-08T00:06:00.000Z', 'true', 'observe',
        '{"acts":[],"customChecks":[]}', '{"conditions":[],"unknownFacts":[],"notes":[],"truncated":false}', '{}', 0)`);
      for (let i = 0; i < 50; i++) judgment.run('decision-' + i, LINEAGE, process.cwd(), 'call-' + i);
    } finally { connection.close(); }

    const run = await runCommand(['rule', 'challenger', 'status', '--workspace', dir, '--json']);
    expect(run.exitCode, run.stdout).toBe(0);
    const output = parseSingleJson(run.stdout);
    const challengers = output.challengers as Record<string, unknown>[];
    expect(challengers).toHaveLength(1);
    const challenger = challengers[0] ?? {};
    expect(challenger.changeSummary).toBe('Narrow the trigger to src/ and add investigation.');
    const ruleDiff = challenger.ruleDiff as Record<string, { current: string; proposed: string }> | null;
    expect(ruleDiff).not.toBeNull();
    expect(String(ruleDiff?.trigger?.proposed)).toContain('src/');
    expect(String(ruleDiff?.trigger?.current)).not.toContain('src/');
    expect(String(ruleDiff?.obligationActs?.proposed)).toBe('verify,investigate');
    const comparison = challenger.comparison as Record<string, unknown>;
    expect(comparison.liveOnly).toBe(0);
    expect(comparison.challengerOnly).toBe(50);
  });
});
