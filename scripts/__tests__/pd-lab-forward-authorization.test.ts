import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../dev/pd-lab/forward-authorization.mjs');

function workspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-forward-auth-script-'));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  return dir;
}

function run(args: string[]): { status: number | null; json: Record<string, unknown>; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  expect(result.stderr).toBe('');
  return { status: result.status, json: JSON.parse(result.stdout) as Record<string, unknown>, stderr: result.stderr };
}

function createArgs(dir: string): string[] {
  return [
    'create', '--workspace', dir,
    '--decision-id', 'E1-D01-script-test',
    '--purpose', 'bounded E1 authorization script test',
    '--hosts', 'codex',
    '--effective-at', '2026-01-01T00:00:00.000Z',
    '--expires-at', '2099-01-01T00:00:00.000Z',
    '--close-rule', 'real-close-rule.v1=host_close_exact',
  ];
}

function authorizationFile(dir: string): string {
  return path.join(dir, '.state', 'forward-observation-authorization.json');
}

describe('pd-lab forward authorization operator script', () => {
  it('dry-run emits the exact authorization without writing it', () => {
    const dir = workspace();
    try {
      const result = run(createArgs(dir));
      expect(result.status).toBe(0);
      expect(result.json).toMatchObject({ ok: true, mode: 'dry-run', action: 'create' });
      const authorization = result.json.authorization as Record<string, unknown>;
      expect(authorization).toMatchObject({ synthetic: false, decisionId: 'E1-D01-script-test', hostKinds: ['codex'] });
      expect(fs.existsSync(authorizationFile(dir))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('confirm writes a host-valid real authorization, refuses overwrite, and validate reports host scope', () => {
    const dir = workspace();
    try {
      const created = run([...createArgs(dir), '--confirm']);
      expect(created.status).toBe(0);
      expect(created.json).toMatchObject({ ok: true, mode: 'confirm', action: 'create' });
      expect(fs.existsSync(authorizationFile(dir))).toBe(true);

      const valid = run(['validate', '--workspace', dir, '--host', 'codex']);
      expect(valid.status).toBe(0);
      expect(valid.json).toMatchObject({ ok: true, mode: 'real_pilot', decisionId: 'E1-D01-script-test' });

      const wrongHost = run(['validate', '--workspace', dir, '--host', 'openclaw']);
      expect(wrongHost.status).toBe(1);
      expect(wrongHost.json).toMatchObject({ ok: false, reason: 'host_not_in_authorized_scope' });

      const overwrite = run([...createArgs(dir), '--confirm']);
      expect(overwrite.status).toBe(1);
      expect(overwrite.json).toMatchObject({ ok: false, reason: 'authorization_already_exists' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('withdraw is dry-run by default and confirm makes validation fail closed', () => {
    const dir = workspace();
    try {
      expect(run([...createArgs(dir), '--confirm']).status).toBe(0);
      const dry = run(['withdraw', '--workspace', dir]);
      expect(dry.status).toBe(0);
      expect(dry.json).toMatchObject({ ok: true, mode: 'dry-run', action: 'withdraw' });
      expect(run(['validate', '--workspace', dir, '--host', 'codex']).status).toBe(0);

      const withdrawn = run(['withdraw', '--workspace', dir, '--confirm']);
      expect(withdrawn.status).toBe(0);
      expect(withdrawn.json).toMatchObject({ ok: true, mode: 'confirm', action: 'withdrawn' });
      const invalid = run(['validate', '--workspace', dir, '--host', 'codex']);
      expect(invalid.status).toBe(1);
      expect(invalid.json).toMatchObject({ ok: false, reason: 'authorization_withdrawn' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a copied authorization remains bound to its original workspace', () => {
    const source = workspace();
    const copied = workspace();
    try {
      expect(run([...createArgs(source), '--confirm']).status).toBe(0);
      fs.copyFileSync(authorizationFile(source), authorizationFile(copied));
      const result = run(['validate', '--workspace', copied, '--host', 'codex']);
      expect(result.status).toBe(1);
      expect(result.json).toMatchObject({ ok: false, reason: 'workspace_digest_mismatch' });
    } finally {
      fs.rmSync(source, { recursive: true, force: true });
      fs.rmSync(copied, { recursive: true, force: true });
    }
  });
});
