import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { SqliteConnection } from '@principles/core/runtime';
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
