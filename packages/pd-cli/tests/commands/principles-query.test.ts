import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import {
  handlePrinciplesList,
  handlePrinciplesShow,
  registerPrinciplesQueryCommands,
} from '../../src/commands/principles-query.js';

const tempDirs: string[] = [];

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-prin-query-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  return dir;
}

describe('pd principles list & show (PRI-1361 P4-3c)', () => {
  let stdoutChunks: string[];
  let stderrChunks: string[];

  beforeEach(() => {
    stdoutChunks = [];
    stderrChunks = [];
    process.exitCode = undefined;
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdoutChunks.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists principles with anchorRef and supports --status filter', () => {
    const ws = makeWorkspace();
    const stateDir = path.join(ws, '.state');
    addPrincipleToLedger(stateDir, {
      id: '11111111-1111-4111-8111-111111111111',
      version: 2,
      text: 'Active principle',
      triggerPattern: 'write',
      action: 'verify',
      status: 'active',
      priority: 'P1',
      scope: 'general',
      evaluability: 'deterministic',
      valueScore: 0.5,
      adherenceRate: 0.8,
      painPreventedCount: 1,
      derivedFromPainIds: ['p-1'],
      ruleIds: [],
      conflictsWithPrincipleIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    addPrincipleToLedger(stateDir, {
      id: '22222222-2222-4222-8222-222222222222',
      version: 1,
      text: 'Archived principle',
      triggerPattern: 'delete',
      action: 'stop',
      status: 'archived',
      priority: 'P2',
      scope: 'general',
      evaluability: 'manual_only',
      valueScore: 0,
      adherenceRate: 0,
      painPreventedCount: 0,
      derivedFromPainIds: [],
      ruleIds: [],
      conflictsWithPrincipleIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    handlePrinciplesList({ workspace: ws, status: 'active', json: true });
    expect(process.exitCode).toBeUndefined();
    const parsed = JSON.parse(stdoutChunks.join('')) as { ok: boolean; principles: { anchorRef: string }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.principles.map((p) => p.anchorRef)).toEqual(['11111111-1111-4111-8111-111111111111@2']);
  });

  it('shows exact <principleId>@<version> and reports version_mismatch / missing loudly', () => {
    const ws = makeWorkspace();
    const stateDir = path.join(ws, '.state');
    addPrincipleToLedger(stateDir, {
      id: '11111111-1111-4111-8111-111111111111',
      version: 2,
      text: 'Active principle',
      triggerPattern: 'write',
      action: 'verify',
      status: 'active',
      priority: 'P1',
      scope: 'general',
      evaluability: 'deterministic',
      valueScore: 0.5,
      adherenceRate: 0.8,
      painPreventedCount: 1,
      derivedFromPainIds: ['p-1'],
      ruleIds: [],
      conflictsWithPrincipleIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    handlePrinciplesShow('11111111-1111-4111-8111-111111111111@2', { workspace: ws, json: true });
    const okPayload = JSON.parse(stdoutChunks.join('')) as { ok: boolean; usableAsDeviationAnchor: boolean; principle: { anchorRef: string } };
    expect(okPayload.ok).toBe(true);
    expect(okPayload.usableAsDeviationAnchor).toBe(true);
    expect(okPayload.principle.anchorRef).toBe('11111111-1111-4111-8111-111111111111@2');

    stdoutChunks = [];
    handlePrinciplesShow('11111111-1111-4111-8111-111111111111@1', { workspace: ws, json: true });
    expect(process.exitCode).toBe(1);
    const mismatch = JSON.parse(stdoutChunks.join('')) as { ok: boolean; code: string; currentVersion: number };
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe('version_mismatch');
    expect(mismatch.currentVersion).toBe(2);

    stdoutChunks = [];
    process.exitCode = undefined;
    handlePrinciplesShow('missing-id', { workspace: ws, json: true });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stdoutChunks.join('')).code).toBe('principle_not_found');
  });

  it('registers list and show subcommands cleanly on Commander', () => {
    const cmd = new Command('principles');
    registerPrinciplesQueryCommands(cmd);
    expect(cmd.commands.map((c) => c.name()).sort()).toEqual(['list', 'show']);
  });

  it('returns empty list on an empty workspace with exit code unset', () => {
    const ws = makeWorkspace();
    handlePrinciplesList({ workspace: ws, json: true });
    expect(process.exitCode).toBeUndefined();
    const parsed = JSON.parse(stdoutChunks.join('')) as { ok: boolean; principles: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.principles).toEqual([]);
  });
});
