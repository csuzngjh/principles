/**
 * SPEC-PD-RULE-POLICY-001 task 11.3 - OpenClaw session-activity reader.
 *
 * `TrajectoryDatabase.getSessionActivityRowsBefore` is a read-only method
 * injected through `RuleContextDataSource`; the reader factory degrades to an
 * explicit error when the source lacks it, and `assembleFacts` turns that into
 * unknown activity facts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assembleFacts } from '@principles/host-runtime/fact-assembler';
import { createOpenClawSessionActivityRowReader, type RuleContextDataSource } from '../../src/core/rule-context-assembler.js';
import { OPENCLAW_TOOL_SEMANTICS } from '../../src/constants/tool-semantics.js';
import { TrajectoryDatabase } from '../../src/core/trajectory.js';

const NO_BOUND = Number.MAX_SAFE_INTEGER;
const dirs: string[] = [];
const databases: TrajectoryDatabase[] = [];

function realDb(): TrajectoryDatabase {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-oc-act-'));
  dirs.push(workspaceDir);
  const db = new TrajectoryDatabase({ workspaceDir });
  databases.push(db);
  return db;
}

function record(db: TrajectoryDatabase, sessionId: string, toolName: string, params: Record<string, unknown>, outcome: 'success' | 'failure' | 'blocked' = 'success'): number {
  return db.recordToolCall({ sessionId, toolName, outcome, paramsJson: params });
}

afterEach(() => {
  for (const db of databases.splice(0)) db.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('TrajectoryDatabase.getSessionActivityRowsBefore', () => {
  it('returns every tool kind of one session, newest first, bounded by id', () => {
    const db = realDb();
    const first = record(db, 's1', 'edit', { file_path: 'a.ts' });
    const second = record(db, 's1', 'bash', { command: 'make' }, 'failure');
    record(db, 'other', 'bash', { command: 'ls' });
    const third = record(db, 's1', 'read', { file_path: 'a.ts' });
    const all = db.getSessionActivityRowsBefore('s1', NO_BOUND, 100);
    expect(all.truncated).toBe(false);
    expect(all.rows.map((r) => [r.id, r.toolName, r.outcome])).toEqual([[third, 'read', 'success'], [second, 'bash', 'failure'], [first, 'edit', 'success']]);
    expect(typeof all.rows[0].createdAt).toBe('string');
    expect(Number.isFinite(Date.parse(all.rows[0].createdAt))).toBe(true);
    expect(db.getSessionActivityRowsBefore('s1', third, 100).rows.map((r) => r.id)).toEqual([second, first]);
  });

  it('applies the limit and reports truncation by fetching one extra row', () => {
    const db = realDb();
    const ids = Array.from({ length: 5 }, (_, i) => record(db, 's1', 'bash', { command: `c${i}` }));
    const cut = db.getSessionActivityRowsBefore('s1', NO_BOUND, 3);
    expect(cut.rows.map((r) => r.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(cut.truncated).toBe(true);
    expect(db.getSessionActivityRowsBefore('s1', NO_BOUND, 5).truncated).toBe(false);
  });

  it('rejects an invalid limit instead of returning an empty window', () => {
    const db = realDb();
    expect(() => db.getSessionActivityRowsBefore('s1', NO_BOUND, 0)).toThrow('session_activity_limit_invalid');
  });
});

describe('createOpenClawSessionActivityRowReader', () => {
  it('delegates to the data source with the id bound and limit', () => {
    const db = realDb();
    record(db, 's1', 'edit', { file_path: 'a.ts' });
    const reader = createOpenClawSessionActivityRowReader(db);
    expect(reader('s1', NO_BOUND, 10).rows).toHaveLength(1);
    expect(() => reader('s1', 'not-a-number', 10)).toThrow('history_cutoff_invalid');
  });

  it('throws session_activity_rows_unsupported for a source without the optional method', () => {
    const source: RuleContextDataSource = { getRuleHostContextRows: () => ({ rows: [], truncated: false }) };
    expect(() => createOpenClawSessionActivityRowReader(source)('s1', NO_BOUND, 10)).toThrow('session_activity_rows_unsupported');
  });

  it('feeds the assembler: facts from real rows, and unknown (with the reason) for an unsupported source', () => {
    const db = realDb();
    record(db, 's1', 'edit', { file_path: 'a.ts' });
    record(db, 's1', 'bash', { command: 'git push --force' });
    record(db, 's1', 'bash', { command: 'make' }, 'failure');
    record(db, 's1', 'bash', { command: 'make' }, 'failure');
    const needed = new Set(['session.hasWrites', 'session.toolFailureStreak', 'session.previousHighImpactAt'] as const);
    const base = {
      needed,
      current: { kind: 'execute', toolName: 'bash' },
      sessionWriteTargets: { status: 'available', lowerBound: 1, includesCurrent: true },
      history: undefined,
      modeState: undefined,
      designGate: undefined,
      toolSemantics: OPENCLAW_TOOL_SEMANTICS,
      sessionId: 's1',
      beforeKey: NO_BOUND,
      projectRoot: os.tmpdir(),
    } as const;
    const facts = assembleFacts({ ...base, readActivity: createOpenClawSessionActivityRowReader(db) });
    expect(facts['session.hasWrites']).toBe(true);
    expect(facts['session.toolFailureStreak']).toBe(2);
    expect(typeof facts['session.previousHighImpactAt']).toBe('string');

    const unsupported: RuleContextDataSource = { getRuleHostContextRows: () => ({ rows: [], truncated: false }) };
    const degraded = assembleFacts({ ...base, readActivity: createOpenClawSessionActivityRowReader(unsupported) });
    expect(degraded['session.hasWrites']).toEqual({ unknown: true, reason: 'session_activity_read_failed:session_activity_rows_unsupported' });
  });
});
