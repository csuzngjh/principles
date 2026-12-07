/**
 * Real Commander tests for `pd rule replay` (cli-7). The success path uses real
 * state.db/trajectory.db files in a temp governance workspace and proves the
 * trajectory DB/WAL bytes are unchanged by replay.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { Command } from 'commander';
import { SqliteConnection, SqlitePIArtifactStore, applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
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

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function policyContent(): Record<string, unknown> {
  const test = (args: { readonly id: string; readonly origin: string; readonly value: number; readonly expectation: string }): Record<string, unknown> => ({
    id: args.id, origin: args.origin, description: args.id, facts: { 'session.writeTargets': args.value }, expect: args.expectation,
  });
  return {
    ruleId: 'rule-replay-cli',
    factCatalogVersion: FACT_CATALOG_VERSION,
    actRegistryVersion: COGNITIVE_ACT_REGISTRY_VERSION,
    rulePolicy: {
      version: 2,
      principleId: 'P-cli-replay',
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

async function seedWorkspace(): Promise<{ workspace: string; project: string }> {
  const workspace = tempdir('pd-rule-cli-gov-');
  const project = tempdir('pd-rule-cli-project-');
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
      artifactId: 'artifact-replay-1',
      artifactKind: 'rule',
      sourceTaskId: 'task-1',
      sourceRuleId: 'rule-replay-cli',
      lineageArtifactIds: [],
      validationStatus: 'pending',
      contentJson: JSON.stringify(policyContent()),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  } finally {
    connection.close();
  }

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
  } finally {
    db.close();
  }
  return { workspace, project };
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

function parseSingleJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  expect(trimmed.startsWith('{')).toBe(true);
  expect(trimmed.endsWith('}')).toBe(true);
  const parsed: unknown = JSON.parse(trimmed);
  expect(typeof parsed).toBe('object');
  return parsed as Record<string, unknown>;
}

describe('pd rule replay', () => {
  it('registers replay flags on the real Commander command', () => {
    const program = new Command();
    registerRuleCommand(program);
    const rule = program.commands.find((command) => command.name() === 'rule');
    const replay = rule?.commands.find((command) => command.name() === 'replay');
    expect(replay).toBeDefined();
    expect(replay?.options.some((option) => option.long === '--artifact-id' && option.required)).toBe(true);
    expect(replay?.options.some((option) => option.long === '--workspace')).toBe(true);
    expect(replay?.options.some((option) => option.long === '--since')).toBe(true);
    expect(replay?.options.some((option) => option.long === '--json')).toBe(true);
  });

  it('outputs one JSON object and leaves trajectory db/wal hashes unchanged', async () => {
    const { workspace } = await seedWorkspace();
    const dbPath = resolveTrajectoryDbPath(workspace);
    const walPath = `${dbPath}-wal`;
    const beforeDb = sha256(dbPath);
    const beforeWal = fs.existsSync(walPath) ? sha256(walPath) : null;
    const run = await runCommand(['rule', 'replay', '--artifact-id', 'artifact-replay-1', '--workspace', workspace, '--json']);
    expect(run.exitCode, run.stdout).toBe(0);
    const output = parseSingleJson(run.stdout);
    expect(output.status).toBe('ok');
    expect(output.integrity).toMatchObject({ trajectoryDb: 'unchanged' });
    const report = output.report as Record<string, unknown>;
    expect(report.simulatedEnforcementSource).toBe('suggested');
    expect(report.sessionsFirstTriggered).toBe(1);
    expect(report.firstTriggers).toEqual([expect.objectContaining({ sequence: 2, cause: 'trigger' })]);
    expect(output.artifactTests).toMatchObject({ total: 5, passed: 5, failed: 0 });
    expect(output.fixedMatrix).toMatchObject({ failed: 0, failedCaseIds: [] });
    expect(sha256(dbPath)).toBe(beforeDb);
    expect(fs.existsSync(walPath) ? sha256(walPath) : null).toBe(beforeWal);
    expect(fs.existsSync(resolveStateDbPath(workspace))).toBe(true);
  });

  it('refuses an invalid --since before opening replay state for writing', async () => {
    const { workspace } = await seedWorkspace();
    const dbPath = resolveTrajectoryDbPath(workspace);
    const beforeDb = sha256(dbPath);
    const run = await runCommand(['rule', 'replay', '--artifact-id', 'artifact-replay-1', '--workspace', workspace, '--since', '1d', '--json']);
    expect(run.exitCode).toBe(1);
    const output = parseSingleJson(run.stdout);
    expect(output).toMatchObject({ status: 'refused', reason: 'since_invalid' });
    expect(sha256(dbPath)).toBe(beforeDb);
  });

  it('missing artifact-id is a parser error rather than a handler success', async () => {
    const program = new Command();
    program.name('pd').exitOverride();
    registerRuleCommand(program);
    await expect(program.parseAsync(['node', 'pd', 'rule', 'replay', '--json'])).rejects.toThrow();
  });
});
