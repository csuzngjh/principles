/**
 * Real Commander tests for `pd rule label` (task 25.1, cli-7 pattern). The success
 * paths use real state.db/trajectory.db files in temp governance workspaces; label
 * and case rows are read back out of the real database. Failure paths prove nothing
 * was written.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Command } from 'commander';
import { SqliteConnection, SqlitePIArtifactStore, applyTrajectorySchemaBase } from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { FACT_CATALOG_VERSION, COGNITIVE_ACT_REGISTRY_VERSION } from '@principles/core/runtime/internalization/rule-policy-gate';
import { saveHostToolDeclaration } from '@principles/host-runtime';
import { registerRuleCommand } from '../rule.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const ENV_OWNER = 'PD_OWNER_ID';
const ENV_CRED = 'PD_OWNER_CREDENTIAL_ID';
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv[ENV_OWNER] = process.env[ENV_OWNER];
  savedEnv[ENV_CRED] = process.env[ENV_CRED];
  process.env[ENV_OWNER] = 'owner-test';
  process.env[ENV_CRED] = 'cred-test';
});
afterEach(() => {
  for (const key of [ENV_OWNER, ENV_CRED]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function policyContent(lineage: string): Record<string, unknown> {
  const test = (args: { readonly id: string; readonly origin: string; readonly value: number; readonly expectation: string }): Record<string, unknown> => ({
    id: args.id, origin: args.origin, description: args.id, facts: { 'session.writeTargets': args.value }, expect: args.expectation,
  });
  return {
    ruleId: 'rule-label-cli',
    factCatalogVersion: FACT_CATALOG_VERSION,
    actRegistryVersion: COGNITIVE_ACT_REGISTRY_VERSION,
    meta: { ruleId: 'rule-label-cli', versionSequence: 1, ruleLineageId: lineage },
    rulePolicy: {
      version: 2,
      principleId: 'P-cli-label',
      appliesTo: ['write'],
      trigger: { cmp: '>=', left: { fact: 'session.writeTargets' }, right: { const: 2 } },
      obligation: {
        label: 'large change',
        acts: ['investigate'],
        customChecks: [],
        freshAfter: 'session',
        scope: { enforce: false },
        requireEvidenceCrossCheck: false,
      },
      suggestedEnforcement: { start: 'remind', escalateAfterReminders: null, waiverQuota: 1 },
      extraExemptPrefixes: [],
      messages: { why: 'large changes need investigation' },
      tests: [
        test({ id: 'source-trigger', origin: 'source', value: 2, expectation: 'trigger' }),
        test({ id: 'positive-one', origin: 'positive', value: 2, expectation: 'trigger' }),
        test({ id: 'positive-two', origin: 'positive', value: 3, expectation: 'trigger' }),
        test({ id: 'negative-one', origin: 'negative', value: 0, expectation: 'no_trigger' }),
        test({ id: 'negative-two', origin: 'negative', value: 1, expectation: 'no_trigger' }),
      ],
    },
  };
}

const LINEAGE = 'artifact-label-1';

async function seedWorkspace(opts: { readonly withDecision?: boolean; readonly withTrajectory?: boolean; readonly withForeignRow?: boolean; readonly decisionOverrides?: Partial<Parameters<SqliteDecisionLedgerStore['recordDecision']>[0]> }): Promise<{ workspace: string; project: string; decisionId?: string }> {
  const workspace = tempdir('pd-rule-label-gov-');
  const project = tempdir('pd-rule-label-project-');
  let seededDecisionId: string | undefined;
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  const declared = saveHostToolDeclaration(workspace, {
    version: 1,
    hostKind: 'codex',
    mappings: [{ rawToolName: 'write_file', canonicalKind: 'write' }],
    declaredAt: new Date().toISOString(),
  });
  if (!declared.ok) throw new Error(`test declaration failed: ${declared.reason}`);
  const connection = new SqliteConnection({ workspaceDir: workspace, readonly: false, bootstrapIfMissing: true });
  try {
    connection.getDb().prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    const store = new SqlitePIArtifactStore(connection);
    await store.createArtifact({
      artifactId: LINEAGE,
      artifactKind: 'rule',
      sourceTaskId: 'task-1',
      sourceRuleId: 'rule-label-cli',
      lineageArtifactIds: [],
      validationStatus: 'pending',
      contentJson: JSON.stringify(policyContent(LINEAGE)),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    if (opts.withDecision === true) {
      const ledger = new SqliteDecisionLedgerStore(connection);
      const recorded = ledger.recordDecision({
        ruleId: 'rule-label-cli',
        ruleLineageId: LINEAGE,
        artifactId: LINEAGE,
        activationId: 'activation-1',
        mode: 'live',
        hostKind: 'codex',
        projectWorkspacePath: project,
        hostSessionId: 's1',
        toolCallId: 'tu-2',
        exprResult: 'true',
        conclusion: 'block',
        missing: { acts: ['investigate'], customChecks: [] },
        trace: { conditions: [], unknownFacts: [], notes: [] },
        facts: { 'session.writeTargets': 3 },
        advisoryDelivered: false,
        ...opts.decisionOverrides,
      }, new Date());
      seededDecisionId = recorded.decisionId;
    }
  } finally {
    connection.close();
  }

  if (opts.withTrajectory === true) {
    fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspace)), { recursive: true });
    const db = new Database(resolveTrajectoryDbPath(workspace));
    try {
      applyTrajectorySchemaBase(db);
      const insert = db.prepare(`INSERT INTO tool_calls
        (session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      const base = Date.UTC(2026, 0, 1);
      insert.run('s1', 'write_file', 'success', JSON.stringify({ file_path: 'src/a.ts' }), new Date(base).toISOString(), project, 'codex', 'tu-1');
      insert.run('s1', 'write_file', 'success', JSON.stringify({ file_path: 'src/b.ts' }), new Date(base + 60_000).toISOString(), project, 'codex', 'tu-2');
      if (opts.withForeignRow === true) {
        // row id 3: a call that exists in the trajectory but belongs to another session
        insert.run('s2', 'write_file', 'success', JSON.stringify({ file_path: 'src/c.ts' }), new Date(base + 120_000).toISOString(), project, 'codex', 'tu-3');
      }
    } finally {
      db.close();
    }
  }
  return { workspace, project, ...(seededDecisionId === undefined ? {} : { decisionId: seededDecisionId }) };
}

interface CapturedRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCommand(args: readonly string[]): Promise<CapturedRun> {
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

/** Type guard for fixture values that must exist; a missing one is a broken fixture, not a type assertion. */
function mustString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('test fixture did not produce the expected string');
  return value;
}

function parseSingleJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  expect(trimmed.startsWith('{')).toBe(true);
  expect(trimmed.endsWith('}')).toBe(true);
  return JSON.parse(trimmed) as Record<string, unknown>;
}

function readRows(workspace: string, table: string): readonly Record<string, unknown>[] {
  const connection = new SqliteConnection({ workspaceDir: workspace, readonly: true, bootstrapIfMissing: false });
  try {
    return connection.getDb().prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
  } finally {
    connection.close();
  }
}

describe('pd rule label', () => {
  it('registers label flags on the real Commander command', () => {
    const program = new Command();
    registerRuleCommand(program);
    const rule = program.commands.find((command) => command.name() === 'rule');
    const label = rule?.commands.find((command) => command.name() === 'label');
    expect(label).toBeDefined();
    for (const flag of ['--decision', '--session', '--tool-call', '--artifact-id', '--label', '--note', '--workspace', '--json']) {
      expect(label?.options.some((option) => option.long === flag), flag).toBe(true);
    }
  });

  it('correct_block on a decision writes label and trigger case with the decision facts, strict single JSON', async () => {
    const { workspace, decisionId } = await seedWorkspace({ withDecision: true });
    const run = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'correct_block', '--note', 'good catch', '--workspace', workspace, '--json']);
    expect(run.exitCode, run.stdout).toBe(0);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({
      status: 'ok', label: 'correct_block', targetKind: 'decision',
      ruleLineageId: LINEAGE, expect: 'trigger', targetId: decisionId,
    });
    expect(typeof output.labelId).toBe('string');
    expect(typeof output.caseId).toBe('string');

    const labels = readRows(workspace, 'policy_labels');
    expect(labels).toHaveLength(1);
    expect(labels[0]).toMatchObject({ label: 'correct_block', actor_kind: 'owner', owner_id: 'owner-test', note: 'good catch' });
    const cases = readRows(workspace, 'policy_label_cases');
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ expect: 'trigger', label_id: output.labelId });
    expect(JSON.parse(mustString(cases[0]?.facts_json))).toEqual({ 'session.writeTargets': 3 });
  });

  it('false_positive writes a no_trigger case', async () => {
    const { workspace, decisionId } = await seedWorkspace({ withDecision: true });
    const run = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'false_positive', '--workspace', workspace, '--json']);
    expect(run.exitCode, run.stdout).toBe(0);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({ status: 'ok', expect: 'no_trigger' });
    const cases = readRows(workspace, 'policy_label_cases');
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ expect: 'no_trigger' });
  });

  const invalidBlockFeedbackDecisions: Array<Partial<Parameters<SqliteDecisionLedgerStore['recordDecision']>[0]>> = [
    { conclusion: 'observe', exprResult: 'false' },
    { conclusion: 'satisfied' },
    { conclusion: 'waived' },
    { conclusion: 'remind' },
    { conclusion: 'unknown', exprResult: 'unknown' },
    { conclusion: 'observe', trace: { conditions: [], unknownFacts: [], notes: ['evaluation_point:turn_end', 'policy_conclusion:pushback', 'pushback_sent'] } },
    { conclusion: 'block', toolCallId: 'turn_end:fixture' },
    { conclusion: 'block', mode: 'shadow' },
  ];

  it.each(invalidBlockFeedbackDecisions)('refuses block feedback on an ineligible decision %# without cases', async (variant) => {
    const { workspace, decisionId } = await seedWorkspace({ withDecision: true, decisionOverrides: variant });
    for (const label of ['correct_block', 'false_positive'] as const) {
      const run = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', label, '--workspace', workspace, '--json']);
      expect(run.exitCode).toBe(1);
      expect(parseSingleJson(run.stdout)).toMatchObject({ status: 'refused', reason: 'decision_not_block_verdict' });
    }
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
    expect(readRows(workspace, 'policy_label_cases')).toHaveLength(0);
  });

  it('preserves legacy tool-call block feedback even when the trigger result was false', async () => {
    const { workspace, decisionId } = await seedWorkspace({
      withDecision: true, decisionOverrides: { exprResult: 'false', trace: { conditions: [], unknownFacts: [], notes: ['policy_reason:scope_drift'] } },
    });
    const run = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'false_positive', '--workspace', workspace, '--json']);
    expect(run.exitCode).toBe(0);
    expect(parseSingleJson(run.stdout)).toMatchObject({ status: 'ok', expect: 'no_trigger' });
    expect(readRows(workspace, 'policy_label_cases')).toHaveLength(1);
  });

  it('requires a concrete decision for both block feedback labels, not a session', async () => {
    const { workspace } = await seedWorkspace({});
    for (const label of ['correct_block', 'false_positive'] as const) {
      const run = await runCommand(['rule', 'label', '--session', 's1', '--artifact-id', LINEAGE, '--label', label, '--workspace', workspace, '--json']);
      expect(run.exitCode).toBe(1);
      expect(parseSingleJson(run.stdout)).toMatchObject({ status: 'refused', reason: 'block_label_needs_decision' });
    }
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
    expect(readRows(workspace, 'policy_label_cases')).toHaveLength(0);
  });

  it('registration-only labels write no case', async () => {
    const { workspace, decisionId } = await seedWorkspace({ withDecision: true });
    const run = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'substantive', '--workspace', workspace, '--json']);
    expect(run.exitCode, run.stdout).toBe(0);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({ status: 'ok', label: 'substantive' });
    expect(output.caseId).toBeUndefined();
    expect(readRows(workspace, 'policy_labels')).toHaveLength(1);
    expect(readRows(workspace, 'policy_label_cases')).toHaveLength(0);
  });

  it('missed rebuilds the selected call facts through the trajectory reconstruction and expects trigger', async () => {
    const { workspace } = await seedWorkspace({ withTrajectory: true });
    // the second write_file call (tu-2) is trajectory row id 2 in insertion order
    const run = await runCommand(['rule', 'label', '--session', 's1', '--tool-call', '2', '--artifact-id', LINEAGE, '--label', 'missed', '--workspace', workspace, '--json']);
    expect(run.exitCode, run.stdout).toBe(0);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({
      status: 'ok', label: 'missed', targetKind: 'session', targetId: 's1', expect: 'trigger', ruleLineageId: LINEAGE,
    });
    const cases = readRows(workspace, 'policy_label_cases');
    expect(cases).toHaveLength(1);
    const facts = JSON.parse(mustString(cases[0]?.facts_json)) as Record<string, unknown>;
    // rebuilt facts must carry the expression-referenced session fact from the real trajectory
    expect(facts['session.writeTargets']).toBe(2);
    expect(String(cases[0]?.description)).toContain('s1');
  });

  it('refuses without a registered Owner identity and writes nothing', async () => {
    // empty env values force invalid_env regardless of any machine-level owner.json
    process.env[ENV_OWNER] = '';
    process.env[ENV_CRED] = '';
    const { workspace, decisionId } = await seedWorkspace({ withDecision: true });
    const run = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'correct_block', '--workspace', workspace, '--json']);
    expect(run.exitCode).toBe(1);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({ status: 'refused', reason: 'owner_authentication_required' });
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
    expect(readRows(workspace, 'policy_label_cases')).toHaveLength(0);
  });

  it('refuses a missing decision and writes nothing', async () => {
    const { workspace } = await seedWorkspace({});
    const run = await runCommand(['rule', 'label', '--decision', 'decision-absent', '--label', 'correct_block', '--workspace', workspace, '--json']);
    expect(run.exitCode).toBe(1);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({ status: 'refused', reason: 'decision_not_found' });
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
  });

  it('refuses incoherent flag combinations before touching the workspace', async () => {
    const { workspace, decisionId } = await seedWorkspace({ withDecision: true });
    const ambiguous = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--session', 's1', '--label', 'correct_block', '--workspace', workspace, '--json']);
    expect(parseSingleJson(ambiguous.stdout)).toMatchObject({ status: 'refused', reason: 'target_ambiguous' });
    const missedOnDecision = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'missed', '--workspace', workspace, '--json']);
    expect(parseSingleJson(missedOnDecision.stdout)).toMatchObject({ status: 'refused', reason: 'missed_needs_session_target' });
    const missedNoCall = await runCommand(['rule', 'label', '--session', 's1', '--artifact-id', LINEAGE, '--label', 'missed', '--workspace', workspace, '--json']);
    expect(parseSingleJson(missedNoCall.stdout)).toMatchObject({ status: 'refused', reason: 'tool_call_missing' });
    const badLabel = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'wrong', '--workspace', workspace, '--json']);
    expect(parseSingleJson(badLabel.stdout)).toMatchObject({ status: 'refused', reason: 'label_invalid' });
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
  });

  it('refuses a missed label when the call exists but belongs to a different session', async () => {
    const { workspace } = await seedWorkspace({ withTrajectory: true, withForeignRow: true });
    // row id 3 belongs to session s2, not s1: the command must refuse without writing any state
    const run = await runCommand(['rule', 'label', '--session', 's1', '--tool-call', '3', '--artifact-id', LINEAGE, '--label', 'missed', '--workspace', workspace, '--json']);
    expect(run.exitCode).toBe(1);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({ status: 'refused', reason: 'tool_call_not_in_session' });
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
    expect(readRows(workspace, 'policy_label_cases')).toHaveLength(0);
  });

  it('refuses a missed label for a call absent from the trajectory', async () => {
    const { workspace } = await seedWorkspace({ withTrajectory: true });
    const run = await runCommand(['rule', 'label', '--session', 's1', '--tool-call', '999', '--artifact-id', LINEAGE, '--label', 'missed', '--workspace', workspace, '--json']);
    expect(run.exitCode).toBe(1);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({ status: 'refused', reason: 'tool_call_not_found' });
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
  });

  it('refuses notes outside the 1-500 character contract', async () => {
    const { workspace, decisionId } = await seedWorkspace({ withDecision: true });
    const longNote = 'x'.repeat(501);
    const run = await runCommand(['rule', 'label', '--decision', mustString(decisionId), '--label', 'correct_block', '--note', longNote, '--workspace', workspace, '--json']);
    expect(parseSingleJson(run.stdout)).toMatchObject({ status: 'refused', reason: 'note_invalid' });
    expect(readRows(workspace, 'policy_labels')).toHaveLength(0);
  });
});
