/**
 * SPEC-PD-RULE-POLICY-001 task 3.8 — OpenClaw `facts.sessionWriteTargets`.
 *
 * The bound comes from a read-only `TrajectoryDatabase` method injected through
 * `RuleContextDataSource`, not from the 20-row history window, and it rides on
 * every returned context, including the fail-soft unavailable one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { UNAVAILABLE_RULE_CONTEXT } from '@principles/core/runtime';
import { validateRuleContextV2 } from '@principles/core/runtime/internalization/rule-context-v2';
import { buildProductionRuleContext, type RuleContextDataSource } from '../../src/core/rule-context-assembler.js';
import type { RuleHostContextRow } from '../../src/core/trajectory-types.js';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';
import {
  CONSISTENCY_CURRENT_TARGET,
  CONSISTENCY_EXPECTED_LOWER_BOUND,
  CONSISTENCY_ROWS,
} from '../../../host-runtime/tests/fixtures/session-write-consistency.js';

/** Absolute on every platform: history keys are made relative to it. */
const PROJECT_DIR = path.join(os.tmpdir(), 'pd-oc-swt-project');
const dirs: string[] = [];
const databases: TrajectoryDatabase[] = [];

function realDb(): { db: TrajectoryDatabase; workspaceDir: string } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-swt-'));
  dirs.push(workspaceDir);
  const db = new TrajectoryDatabase({ workspaceDir });
  databases.push(db);
  return { db, workspaceDir };
}

type WritableOutcome = 'success' | 'failure' | 'blocked';
function isWritableOutcome(value: string): value is WritableOutcome {
  return value === 'success' || value === 'failure' || value === 'blocked';
}

/** The OpenClaw writer never stores 'unknown'; shared-fixture rows that need it are patched in place. */
function recordRow(db: TrajectoryDatabase, workspaceDir: string, sessionId: string, toolName: string, params: Record<string, unknown>, outcome = 'success'): void {
  const id = db.recordToolCall({ sessionId, toolName, outcome: isWritableOutcome(outcome) ? outcome : 'success', paramsJson: params });
  if (isWritableOutcome(outcome)) return;
  const raw = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    raw.prepare('UPDATE tool_calls SET outcome = ? WHERE id = ?').run(outcome, id);
  } finally {
    raw.close();
  }
}

function stubSource(overrides: Partial<RuleContextDataSource> = {}): RuleContextDataSource {
  return {
    getRuleHostContextRows: () => ({ rows: [], truncated: false }),
    getSessionWriteRowsBefore: () => [],
    ...overrides,
  };
}

function stubRow(id: number, filePath: string, outcome = 'success'): RuleHostContextRow {
  return { id, toolName: 'edit', outcome, paramsJson: JSON.stringify({ file_path: filePath }) };
}

function assertValid(context: unknown): void {
  expect(validateRuleContextV2(context).valid).toBe(true);
}

afterEach(() => {
  for (const db of databases.splice(0)) db.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('OpenClaw sessionWriteTargets (task 3.8)', () => {
  it('counts the whole session although the history window keeps only 20 rows', () => {
    const { db, workspaceDir } = realDb();
    for (let i = 0; i < 130; i += 1) recordRow(db, workspaceDir, 's1', 'edit', { file_path: `src/f${i}.ts` }, i % 2 === 0 ? 'success' : 'unknown');
    recordRow(db, workspaceDir, 's1', 'bash', { command: 'ls' });
    const ctx = buildProductionRuleContext('s1', 'src/cur.ts', db, workspaceDir, undefined, 'structured_path', ['src/cur.ts']);
    expect(ctx.history).toMatchObject({ status: 'available', truncated: true });
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 131, includesCurrent: true });
    assertValid(ctx);
  });

  it('does not count another session, execute rows, blocked rows, duplicates, <path:basename> targets or exempt paths', () => {
    const { db, workspaceDir } = realDb();
    for (const row of CONSISTENCY_ROWS) {
      if (row.kind === 'write') recordRow(db, workspaceDir, 's1', 'edit', { file_path: row.filePath }, row.outcome);
      else if (row.kind === 'read') recordRow(db, workspaceDir, 's1', 'read', { file_path: row.filePath }, row.outcome);
      else recordRow(db, workspaceDir, 's1', 'bash', { command: row.command }, row.outcome);
    }
    recordRow(db, workspaceDir, 'other-session', 'edit', { file_path: 'src/elsewhere.ts' });
    const ctx = buildProductionRuleContext('s1', CONSISTENCY_CURRENT_TARGET, db, workspaceDir, undefined, 'structured_path', [CONSISTENCY_CURRENT_TARGET]);
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: CONSISTENCY_EXPECTED_LOWER_BOUND, includesCurrent: true });
  });

  it('the real read method honours the id upper bound and exposes no connection', () => {
    const { db, workspaceDir } = realDb();
    recordRow(db, workspaceDir, 's1', 'edit', { file_path: 'src/a.ts' });
    recordRow(db, workspaceDir, 's1', 'edit', { file_path: 'src/b.ts' });
    const all = db.getSessionWriteRowsBefore('s1', Number.MAX_SAFE_INTEGER, (name) => name === 'edit');
    expect(all).toHaveLength(2);
    expect(db.getSessionWriteRowsBefore('s1', all[1]!.id, (name) => name === 'edit').map((r) => r.id)).toEqual([all[0]!.id]);
    expect(db.getSessionWriteRowsBefore('s1', Number.MAX_SAFE_INTEGER, () => false)).toEqual([]);
  });

  it('applies the OpenClaw defaults: memory/, MEMORY.md, .state/, .principles/ are exempt', () => {
    const source = stubSource({
      getSessionWriteRowsBefore: () => [
        stubRow(1, 'memory/x.md'), stubRow(2, 'MEMORY.md'), stubRow(3, '.state/y.json'), stubRow(4, '.principles/z.json'), stubRow(5, 'src/keep.ts'),
      ],
    });
    const ctx = buildProductionRuleContext('s1', 'memory/now.md', source, PROJECT_DIR, undefined, undefined, ['memory/now.md']);
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 1, includesCurrent: true });
  });

  it('history unavailable (window query throws) still carries an available sessionWriteTargets', () => {
    const source = stubSource({
      getRuleHostContextRows: () => { throw new Error('window locked'); },
      getSessionWriteRowsBefore: () => [stubRow(1, 'src/a.ts'), stubRow(2, 'src/b.ts')],
    });
    const ctx = buildProductionRuleContext('s1', 'src/cur.ts', source, PROJECT_DIR, undefined, undefined, ['src/cur.ts']);
    expect(ctx.history.status).toBe('unavailable');
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'available', lowerBound: 3, includesCurrent: true });
    assertValid(ctx);
  });

  it('both queries throwing → unavailable with a structured reason, never an exception', () => {
    const source = stubSource({
      getRuleHostContextRows: () => { throw new Error('window locked'); },
      getSessionWriteRowsBefore: () => { throw new Error('write rows locked'); },
    });
    const ctx = buildProductionRuleContext('s1', 'src/cur.ts', source, PROJECT_DIR);
    expect(ctx.history.status).toBe('unavailable');
    expect(ctx.facts.sessionWriteTargets).toMatchObject({ status: 'unavailable', reason: expect.stringMatching(/^session_write_targets_failed:.*write rows locked/) });
    assertValid(ctx);
  });

  it.each(['unknown', 'openclaw:session-unavailable'])('placeholder session %s → sessionWriteTargets unavailable, no query', (placeholder) => {
    const getSessionWriteRowsBefore = vi.fn(() => [stubRow(1, 'src/a.ts')]);
    const ctx = buildProductionRuleContext(placeholder, 'src/cur.ts', stubSource({ getSessionWriteRowsBefore }), PROJECT_DIR, undefined, undefined, ['src/cur.ts']);
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'unavailable', reason: 'session_id_unavailable' });
    expect(getSessionWriteRowsBefore).not.toHaveBeenCalled();
    assertValid(ctx);
  });

  it('a data source without the read method reports an explicit unsupported reason', () => {
    const ctx = buildProductionRuleContext('s1', 'src/cur.ts', { getRuleHostContextRows: () => ({ rows: [], truncated: false }) }, PROJECT_DIR);
    expect(ctx.facts.sessionWriteTargets).toEqual({ status: 'unavailable', reason: 'session_write_rows_unsupported' });
  });

  it('a missing session id still returns the frozen sentinel (no context to enrich)', () => {
    expect(buildProductionRuleContext(null, 'src/cur.ts', stubSource(), PROJECT_DIR)).toBe(UNAVAILABLE_RULE_CONTEXT);
  });

  it('a malformed row makes the bound unavailable instead of skipping it', () => {
    const source = stubSource({ getSessionWriteRowsBefore: () => [{ id: 1, toolName: 'edit', outcome: 'success', paramsJson: '{broken' }] });
    const ctx = buildProductionRuleContext('s1', 'src/cur.ts', source, PROJECT_DIR);
    expect(ctx.facts.sessionWriteTargets).toMatchObject({ status: 'unavailable', reason: expect.stringMatching(/^session_write_targets_failed:/) });
  });
});
