/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §4.1 / §5.2 (phase 2B) — stable cue identities.
 * A cue is identified by an opaque id; delete + re-add of the same text is a
 * new instance, so old feedback never transfers to it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { assignCueIdentities } from '../src/cue-state.js';

const NOW = new Date('2026-12-19T04:00:00.000Z');
let workspaceDir: string;
let dbPath: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cue-state-'));
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
  const sqlite = new Database(dbPath);
  applyTrajectorySchemaBase(sqlite);
  sqlite.close();
});

afterEach(async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
});

const assign = (terms: readonly string[], domain = 'owner_correction', targetId = 'correction') =>
  assignCueIdentities({ workspaceDir, domain, targetId, terms, now: NOW });

function rows(): Array<{ term: string; cue_id: string; retired: number }> {
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    return sqlite.prepare('SELECT term, cue_id, retired_at IS NOT NULL AS retired FROM governance_cue_state ORDER BY id').all() as Array<{ term: string; cue_id: string; retired: number }>;
  } finally {
    sqlite.close();
  }
}

describe('cue identity (§5.2)', () => {
  it('assigns once and stays stable across reloads', () => {
    const first = assign(['这是错的', '不对', '不对']);
    expect(first).toMatchObject({ ok: true, minted: 2, retired: 0 });
    const again = assign(['不对', '这是错的']);
    expect(again).toMatchObject({ ok: true, minted: 0, retired: 0 });
    expect(again.ok && again.ids).toEqual(first.ok && first.ids);
    expect(rows().map((r) => r.retired)).toEqual([0, 0]);
  });

  it('delete + re-add of the same term is a NEW identity; the old instance is retired', () => {
    const first = assign(['try again']);
    const oldId = first.ok ? first.ids['try again'] : 'missing';
    expect(assign([])).toMatchObject({ ok: true, minted: 0, retired: 1 });
    const second = assign(['try again']);
    expect(second).toMatchObject({ ok: true, minted: 1, retired: 0 });
    expect(second.ok && second.ids['try again']).not.toBe(oldId);
    expect(rows().map((r) => r.retired)).toEqual([1, 0]);
  });

  it('other domains and targets keep their own instances', () => {
    const correction = assign(['shared phrase']);
    const syntheticA = assign(['shared phrase'], 'synthetic', 'A');
    const syntheticB = assign(['shared phrase'], 'synthetic', 'B');
    expect(syntheticA).toMatchObject({ ok: true, minted: 1 });
    expect(syntheticB).toMatchObject({ ok: true, minted: 1 });
    const ids = [correction, syntheticA, syntheticB].map((r) => (r.ok ? r.ids['shared phrase'] : ''));
    expect(new Set(ids).size).toBe(3);
    expect(assign(['shared phrase'], 'synthetic', 'A')).toMatchObject({ ok: true, minted: 0, retired: 0 });
  });

  it('degrades with a structured reason instead of throwing', () => {
    expect(assignCueIdentities({ workspaceDir: path.join(workspaceDir, 'missing'), domain: 'd', targetId: 't', terms: ['x'] })).toMatchObject({ ok: false, reason: 'trajectory_db_not_found' });
    expect(assign([''])).toMatchObject({ ok: false, reason: 'cue_identity_input_invalid' });
  });

  it('independent processes converge on one active instance per term', () => {
    const moduleUrl = new URL('../src/cue-state.ts', import.meta.url).href;
    const child = [
      'const m = await import(process.argv[1]);',
      'const [workspaceDir, worker] = process.argv.slice(2);',
      'const r = m.assignCueIdentities({ workspaceDir, domain: "owner_correction", targetId: "correction", terms: ["shared a", "shared b", "w1", "w2", "w3"] });',
      'if (!r.ok) { console.error(JSON.stringify(r)); process.exit(2); }',
      'console.log(JSON.stringify(r.ids));',
    ].join('\n');
    const outputs = ['w1', 'w2', 'w3'].map((worker) => {
      const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child, moduleUrl, workspaceDir, worker], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 60_000 });
      expect(run.status, run.stderr || run.stdout).toBe(0);
      return JSON.parse(run.stdout) as Record<string, string>;
    });
    const sharedIds = outputs.map((ids) => ids['shared a'] + '|' + ids['shared b']);
    expect(new Set(sharedIds).size).toBe(1);
    // Five active instances, none retired: every writer offered the complete set.
    expect(rows().filter((r) => r.retired === 0)).toHaveLength(5);
    expect(rows().filter((r) => r.retired === 1)).toHaveLength(0);
  }, 120_000);
});
