import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

const withLockSpy = vi.hoisted(() => vi.fn());
vi.mock('@principles/core/principle-tree-ledger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/core/principle-tree-ledger')>();
  withLockSpy.mockImplementation(actual.withLock);
  return {
    ...actual,
    withLock: withLockSpy,
  };
});

const convergeSpy = vi.hoisted(() => vi.fn());
vi.mock('@principles/core/runtime/trajectory-schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/core/runtime/trajectory-schema')>();
  convergeSpy.mockImplementation(actual.convergeTrajectorySchemaVersion);
  return {
    ...actual,
    convergeTrajectorySchemaVersion: convergeSpy,
  };
});

import { TrajectoryDatabase } from '../../src/core/trajectory.js';

describe('W2-2 TrajectoryDatabase hot-path locking and schema convergence', () => {
  let workspaceDir: string;
  let db: TrajectoryDatabase;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-traj-w2-2-'));
    withLockSpy.mockClear();
    convergeSpy.mockClear();
    db = new TrajectoryDatabase({ workspaceDir });
    // Clear open-time calls so assertions measure write-path overhead only.
    withLockSpy.mockClear();
    convergeSpy.mockClear();
  });

  afterEach(() => {
    db.dispose();
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('recordToolCall acquires exactly 1 write lock, skips per-call schema convergence, and upserts the session', () => {
    const rowId = db.recordToolCall({
      sessionId: 'sess-tc-1',
      toolName: 'read',
      outcome: 'success',
      turnId: 'turn-1',
    });

    expect(rowId).toBeGreaterThan(0);
    expect(withLockSpy).toHaveBeenCalledTimes(1);
    expect(convergeSpy).toHaveBeenCalledTimes(0);

    const sessions = db.listRecentSessions();
    expect(sessions.map((s) => s.sessionId)).toContain('sess-tc-1');
  });

  it('recordToolCall acquires exactly 1 write lock for failure outcome as well', () => {
    const rowId = db.recordToolCall({
      sessionId: 'sess-tc-fail',
      toolName: 'bash',
      outcome: 'failure',
      errorType: 'ENOENT',
      errorMessage: 'missing',
    });

    expect(rowId).toBeGreaterThan(0);
    expect(withLockSpy).toHaveBeenCalledTimes(1);
    expect(convergeSpy).toHaveBeenCalledTimes(0);

    const sessions = db.listRecentSessions();
    expect(sessions.map((s) => s.sessionId)).toContain('sess-tc-fail');
  });

  it('recordToolCall runs schema convergence inside the write lock when a missing-column error occurs after open', () => {
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    const raw = new Database(dbPath);
    try {
      raw.exec('DROP INDEX IF EXISTS idx_tool_calls_turn_id');
      raw.exec('DROP INDEX IF EXISTS idx_tool_calls_session_turn_id');
      raw.exec('ALTER TABLE tool_calls DROP COLUMN turn_id');
    } finally {
      raw.close();
    }

    expect(() =>
      db.recordToolCall({
        sessionId: 'sess-tc-drift',
        toolName: 'read',
        outcome: 'success',
      }),
    ).toThrow(/schema_version_incompatible|drifted object/i);

    expect(withLockSpy).toHaveBeenCalledTimes(1);
    expect(convergeSpy).toHaveBeenCalledTimes(1);
  });

  it('recordToolCall runs schema convergence inside the write lock on SQLite "no such column" errors as well', () => {
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    const raw = new Database(dbPath);
    try {
      raw.exec(`
        CREATE TRIGGER trg_w2_2_missing_col
        AFTER INSERT ON tool_calls
        BEGIN
          SELECT NEW.nonexistent_col;
        END;
      `);
    } finally {
      raw.close();
    }

    expect(() =>
      db.recordToolCall({
        sessionId: 'sess-tc-no-such-col',
        toolName: 'read',
        outcome: 'success',
      }),
    ).toThrow(/no such column/i);

    expect(withLockSpy).toHaveBeenCalledTimes(1);
    expect(convergeSpy).toHaveBeenCalledTimes(1);
  });

  it('recordPainEvent acquires exactly 1 write lock and upserts the session (insert and canonical conflict update)', () => {
    const id1 = db.recordPainEvent({
      sessionId: 'sess-pain-1',
      source: 'user_correction',
      score: 70,
      canonicalPainId: 'pain_w2_2_1',
      runtimeTaskId: 'task-1',
    });
    expect(id1).toBeGreaterThan(0);
    expect(withLockSpy).toHaveBeenCalledTimes(1);

    const sessions = db.listRecentSessions();
    expect(sessions.map((s) => s.sessionId)).toContain('sess-pain-1');

    withLockSpy.mockClear();
    const id2 = db.recordPainEvent({
      sessionId: 'sess-pain-1',
      source: 'user_correction',
      score: 70,
      canonicalPainId: 'pain_w2_2_1',
      runtimeTaskId: 'task-2',
    });
    expect(id2).toBe(id1);
    expect(withLockSpy).toHaveBeenCalledTimes(1);
  });
});
