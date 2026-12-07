/**
 * CLI command tree structure tests — verify command placement.
 *
 * These tests ensure that commands are registered at the correct path in the CLI tree.
 *
 * Performance: help output is cached per unique command path so that repeated
 * assertions on the same subcommand (e.g. "runtime uat --help") only spawn
 * one child process instead of one per test.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { getBuiltPdCliPath } from '../helpers/pd-cli-path.js';

const helpCache = new Map<string, string>();

function runPdHelp(args: string[]): string {
  const key = args.join(' ');
  const cached = helpCache.get(key);
  if (cached !== undefined) return cached;

  try {
    const output = execFileSync('node', [getBuiltPdCliPath(), ...args], {
      encoding: 'utf8',
      cwd: process.cwd(),
    });
    helpCache.set(key, output);
    return output;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && Object.hasOwn(err, 'stdout')) {
      const output = String(Reflect.get(err, 'stdout'));
      helpCache.set(key, output);
      return output;
    }
    throw err;
  }
}

describe('CLI command tree structure', () => {
  it('rejects the retired hidden runtime flow command (not just hidden from help)', () => {
    const result = spawnSync(process.execPath, [getBuiltPdCliPath(), 'runtime', 'flow', 'show', '--json'], {
      encoding: 'utf8',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/unknown command ['"]flow['"]/i);
  });

  it('uat command exists under runtime (pd runtime uat --help)', () => {
    const output = runPdHelp(['runtime', 'uat', '--help']);
    expect(output).toContain('--workspace');
    expect(output).toContain('--count');
    expect(output).toContain('--min-success-rate');
    expect(output).toContain('--json');
  });

  it('uat command description mentions Runtime V2 chain UAT', () => {
    const output = runPdHelp(['runtime', 'uat', '--help']);
    expect(output).toContain('UAT');
  });

  it('runtime subcommand list does NOT include uat (PRI-455: hidden from --help)', () => {
    const output = runPdHelp(['runtime', '--help']);
    expect(output).not.toMatch(/uat\s/);
  });

  it('retired compatibility-scan command is not registered', () => {
    const output = runPdHelp(['runtime', 'compatibility-scan', '--help']);
    expect(output).not.toContain('Usage: pd runtime compatibility-scan');
  });

  it('runtime init rebuild flag describes the incompatible schema-004 baseline repair contract', () => {
    const output = runPdHelp(['runtime', 'init', '--help']);
    expect(output).toContain('--rebuild-preserve-data');
    expect(output).toContain('incompatible schema-004 state.db');
    expect(output).toContain('import compatible rows');
  });

  it('pruning subcommand list is read-only: report/explain/orphans, no review/rollback (2026-10-28 legacy pruning removal)', () => {
    const output = runPdHelp(['runtime', 'pruning', '--help']);
    expect(output).toContain('report');
    expect(output).toContain('explain');
    expect(output).toContain('orphans');
    expect(output).not.toMatch(/^\s+review\s/m);
    expect(output).not.toMatch(/^\s+rollback\s/m);
    expect(output).not.toMatch(/uat\s/);
  });

  it('health snapshot command exists under runtime health (pd runtime health snapshot --help)', () => {
    const output = runPdHelp(['runtime', 'health', 'snapshot', '--help']);
    expect(output).toContain('--workspace');
    expect(output).toContain('--json');
  });

  it('runtime subcommand list includes health (pd runtime --help)', () => {
    const output = runPdHelp(['runtime', '--help']);
    expect(output).toMatch(/health\s/);
  });

  it('activation edit command exists under runtime activation (pd runtime activation edit --help)', () => {
    const output = runPdHelp(['runtime', 'activation', 'edit', '--help']);
    expect(output).toContain('--approval-id');
    expect(output).toContain('--new-artifact-id');
    expect(output).toContain('--edit-reason');
    expect(output).toContain('--workspace');
    expect(output).toContain('--json');
  });

  it('activation subcommand list includes edit (pd runtime activation --help)', () => {
    const output = runPdHelp(['runtime', 'activation', '--help']);
    expect(output).toMatch(/edit\s/);
  });

  it('rulecode command exists with spec/validate/replay subcommands (pd rulecode --help)', () => {
    const output = runPdHelp(['rulecode', '--help']);
    expect(output).toContain('spec');
    expect(output).toContain('validate');
    expect(output).toContain('replay');
  });

  it('rulecode spec subcommand has --json and --workspace (pd rulecode spec --help)', () => {
    const output = runPdHelp(['rulecode', 'spec', '--help']);
    expect(output).toContain('--json');
    expect(output).toContain('--workspace');
  });

  it('rulecode validate subcommand has --code, --code-file, --json (pd rulecode validate --help)', () => {
    const output = runPdHelp(['rulecode', 'validate', '--help']);
    expect(output).toContain('--code');
    expect(output).toContain('--code-file');
    expect(output).toContain('--json');
  });

  it('rulecode replay subcommand has --golden-trace (required), --code, --json (pd rulecode replay --help)', () => {
    const output = runPdHelp(['rulecode', 'replay', '--help']);
    expect(output).toContain('--golden-trace');
    expect(output).toContain('--code');
    expect(output).toContain('--json');
  });

  // cli-7-test-wiring (PR #1358 known gap 补齐): retry 是 INV-03 的核心 Owner
  // 出边,command-tree 注册必须有 wiring 证明,不能只靠 handler 测试。
  it('internalization retry command exists under runtime internalization (pd runtime internalization retry --help)', () => {
    const output = runPdHelp(['runtime', 'internalization', 'retry', '--help']);
    expect(output).toContain('--task');
    expect(output).toContain('--confirm');
    expect(output).toContain('--workspace');
    expect(output).toContain('--json');
  });

  it('internalization subcommand list includes retry (pd runtime internalization --help)', () => {
    const output = runPdHelp(['runtime', 'internalization', '--help']);
    expect(output).toMatch(/retry\s/);
  });
});
