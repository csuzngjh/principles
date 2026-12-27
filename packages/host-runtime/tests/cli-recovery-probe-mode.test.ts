/**
 * Task 9.1: reachability evidence for the `pd mode declare` / `pd mode waive` recovery
 * surfaces. The probes run the real command with a session id that cannot exist; the only
 * passing result is the refusal given after the governance workspace's trajectory was
 * queried and before anything is written.
 */
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { validateModeDeclarationV2 } from '@principles/core/runtime/internalization/rule-policy-modes';

const fake = vi.hoisted(() => ({
  stdout: '',
  exitCode: 1 as number | null,
  calls: [] as { args: string[]; declarationAtSpawn?: string }[],
}));

vi.mock('node:child_process', async () => {
  const fs = await import('node:fs');
  const nodePath = await import('node:path');
  return {
    spawn: (_execPath: string, argv: string[]) => {
      const args = argv.slice(1);
      const call: { args: string[]; declarationAtSpawn?: string } = { args };
      const projectIndex = args.indexOf('--project');
      const fileIndex = args.indexOf('--file');
      if (args[1] === 'declare' && projectIndex >= 0 && fileIndex >= 0) {
        const declaration = nodePath.join(args[projectIndex + 1] ?? '', args[fileIndex + 1] ?? '');
        if (fs.existsSync(declaration)) call.declarationAtSpawn = fs.readFileSync(declaration, 'utf8');
      }
      fake.calls.push(call);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(fake.stdout));
        child.emit('close', fake.exitCode);
      });
      return child;
    },
  };
});

import { probeCliModeDeclare, probeCliModeWaive, probeCliRecoveryCapabilities } from '../src/cli-recovery-probe.js';

const WORKSPACE = path.resolve('governed-workspace');
const NOT_IN_TRAJECTORY = JSON.stringify({ status: 'refused', reason: 'session_not_found', detail: 'session_not_present_in_trajectory; session pd-recovery-probe-x', nextAction: 'x' });

beforeEach(() => {
  fake.stdout = NOT_IN_TRAJECTORY;
  fake.exitCode = 1;
  fake.calls = [];
});

describe('probeCliModeWaive', () => {
  it('a refusal after the trajectory lookup proves the entry, and the command line carries a session that cannot exist', async () => {
    const result = await probeCliModeWaive({ cliEntry: 'cli.js', workspaceDir: WORKSPACE });
    expect(result).toEqual({ capabilityId: 'mode_waive', channel: 'cli', ok: true, workspaceMatched: true });
    const [call] = fake.calls;
    expect(call?.args.slice(0, 2)).toEqual(['mode', 'waive']);
    expect(call?.args).toContain('--json');
    expect(call?.args[call.args.indexOf('--workspace') + 1]).toBe(WORKSPACE);
    expect(call?.args[call.args.indexOf('--session') + 1]).toMatch(/^pd-recovery-probe-[0-9a-f-]{36}$/);
  });

  it.each([
    ['the governance trajectory is missing', JSON.stringify({ status: 'refused', reason: 'session_not_found', detail: 'trajectory_db_missing; session x', nextAction: 'x' }), 1, 'trajectory was not queried'],
    ['the command refused before consulting the workspace', JSON.stringify({ status: 'refused', reason: 'missing_argument', nextAction: 'x' }), 1, 'refused with missing_argument'],
    ['the command recorded something (exit 0)', JSON.stringify({ status: 'recorded' }), 0, 'exited with code 0'],
    ['a success payload arrives with the refusal exit code', JSON.stringify({ status: 'recorded' }), 1, 'not a structured refusal'],
    ['stdout is not JSON', 'not json', 1, 'not parseable JSON'],
    ['the process was killed', NOT_IN_TRAJECTORY, null, 'exited with code null'],
  ])('is not evidence when %s', async (_name, stdout, exitCode, detail) => {
    fake.stdout = stdout;
    fake.exitCode = exitCode;
    const result = await probeCliModeWaive({ cliEntry: 'cli.js', workspaceDir: WORKSPACE });
    expect(result).toMatchObject({ capabilityId: 'mode_waive', ok: false, workspaceMatched: false });
    expect(result.detail).toContain(detail);
  });
});

describe('probeCliModeDeclare', () => {
  it('declares from a throw-away project directory that holds a real declaration while the command runs and is gone afterwards', async () => {
    const result = await probeCliModeDeclare({ cliEntry: 'cli.js', workspaceDir: WORKSPACE });
    expect(result).toEqual({ capabilityId: 'mode_declare', channel: 'cli', ok: true, workspaceMatched: true });
    const [call] = fake.calls;
    expect(call?.args.slice(0, 2)).toEqual(['mode', 'declare']);
    const project = call?.args[call.args.indexOf('--project') + 1] ?? '';
    // The probe must send what `pd mode declare` accepts today. Judge the payload with the real
    // validator instead of pinning a version literal: a stale literal here let a V1 payload
    // through, the probe reported mode_declare unreachable and emergency_controls failed on
    // every readiness evaluation.
    const outcome = validateModeDeclarationV2(JSON.parse(call?.declarationAtSpawn ?? 'null') as unknown, {
      projectRoot: project,
      platform: process.platform,
      requiredCustomCheckIds: undefined,
    });
    expect(outcome.ok ? [] : outcome.errors).toEqual([]);
    expect(project).not.toBe(WORKSPACE);
    expect(existsSync(project)).toBe(false);
  });

  it('removes the directory and reports the failure when the command is not evidence', async () => {
    fake.exitCode = 0;
    const result = await probeCliModeDeclare({ cliEntry: 'cli.js', workspaceDir: WORKSPACE });
    expect(result).toMatchObject({ capabilityId: 'mode_declare', ok: false, workspaceMatched: false });
    const [call] = fake.calls;
    expect(existsSync(call?.args[call.args.indexOf('--project') + 1] ?? '')).toBe(false);
  });
});

describe('probeCliRecoveryCapabilities', () => {
  it('reports every registry capability exactly once, mode surfaces included', async () => {
    const { RECOVERY_CONTROL_SURFACES } = await import('@principles/core/runtime');
    const evidence = await probeCliRecoveryCapabilities({ cliEntry: 'cli.js', workspaceDir: WORKSPACE });
    expect(evidence.map((entry) => entry.capabilityId).sort()).toEqual(RECOVERY_CONTROL_SURFACES.map((surface) => surface.capabilityId).sort());
    expect(evidence.find((entry) => entry.capabilityId === 'mode_declare')?.channel).toBe('cli');
  });
});
