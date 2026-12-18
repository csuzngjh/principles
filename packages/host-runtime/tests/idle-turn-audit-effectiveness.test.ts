import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  ensureIdleAuditSchema,
  summarizeIdleTurnAuditEffectiveness,
} from '../src/idle-turn-audit.js';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-r5-effectiveness-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('summarizeIdleTurnAuditEffectiveness', () => {
  it('returns a zeroed scorecard with null acceptance rate when trajectory DB does not exist', () => {
    const workspaceDir = createTempWorkspace();
    const report = summarizeIdleTurnAuditEffectiveness({
      workspaceDir,
      windowDays: 7,
      now: new Date('2026-12-18T12:00:00.000Z'),
    });

    expect(report.ok).toBe(true);
    expect(report.windowDays).toBe(7);
    expect(report.auditedSessionsTotal).toBe(0);
    expect(report.budgetUsedInWindow).toBe(0);
    expect(report.inbox.totalAdmitted).toBe(0);
    expect(report.ownerAcceptanceRate).toBeNull();
  });

  it('aggregates outcomes, budget usage, multi-host Pain Inbox dispositions, and acceptance rate within the window', () => {
    const workspaceDir = createTempWorkspace();
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      ensureIdleAuditSchema(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS governance_signal_admissions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          host_kind TEXT NOT NULL,
          logical_observation_key TEXT NOT NULL UNIQUE,
          rollout_identity TEXT NOT NULL,
          root_session_id TEXT NOT NULL,
          signal_kind TEXT NOT NULL,
          decision TEXT NOT NULL,
          canonical_pain_id TEXT,
          diagnostician_task_id TEXT,
          rule_version TEXT,
          reason TEXT,
          task_payload_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);

      // Outcomes inside 7-day window (2026-12-11 .. 2026-12-18) + 1 outside
      const insertOutcome = db.prepare(
        'INSERT INTO idle_audit_outcomes (idempotency_key, outcome, audited_at) VALUES (?, ?, ?)',
      );
      insertOutcome.run('k1', 'inbox_candidate', '2026-12-17T10:00:00.000Z');
      insertOutcome.run('k2', 'inbox_candidate', '2026-12-17T11:00:00.000Z');
      insertOutcome.run('k3', 'no_deviation', '2026-12-16T09:00:00.000Z');
      insertOutcome.run('k4', 'inconclusive', '2026-12-15T09:00:00.000Z');
      insertOutcome.run('k5', 'timed_out', '2026-12-14T09:00:00.000Z');
      insertOutcome.run('k_old', 'inbox_candidate', '2026-11-01T09:00:00.000Z');

      // Daily budgets inside window + 1 outside
      const wsKey = path.resolve(workspaceDir);
      const insertBudget = db.prepare(
        'INSERT INTO idle_audit_daily_budgets (workspace_key, utc_day, used_count, updated_at) VALUES (?, ?, ?, ?)',
      );
      insertBudget.run(wsKey, '2026-12-17', 4, '2026-12-17T20:00:00.000Z');
      insertBudget.run(wsKey, '2026-12-18', 2, '2026-12-18T10:00:00.000Z');
      // 2026-12-11 is 8 calendar days before 2026-12-18 (outside 7-day UTC window)
      insertBudget.run(wsKey, '2026-12-11', 5, '2026-12-11T20:00:00.000Z');
      insertBudget.run(wsKey, '2026-11-01', 9, '2026-11-01T20:00:00.000Z');

      // Pain Inbox admissions for idle_audit_deviation
      const insertAdmission = db.prepare(
        `INSERT INTO governance_signal_admissions (
           host_kind, logical_observation_key, rollout_identity, root_session_id,
           signal_kind, decision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertAdmission.run('codex', 'k1', 'r1', 's1', 'idle_audit_deviation', 'inbox_approved', '2026-12-17T10:00:00.000Z', '2026-12-17T12:00:00.000Z');
      insertAdmission.run('openclaw', 'k2', 'r2', 's2', 'idle_audit_deviation', 'acknowledged_observation', '2026-12-17T11:00:00.000Z', '2026-12-17T13:00:00.000Z');
      insertAdmission.run('codex', 'k3', 'r3', 's3', 'idle_audit_deviation', 'inbox_dismissed', '2026-12-16T10:00:00.000Z', '2026-12-16T12:00:00.000Z');
      insertAdmission.run('workbuddy', 'k4', 'r4', 's4', 'idle_audit_deviation', 'inbox_candidate', '2026-12-18T08:00:00.000Z', '2026-12-18T08:00:00.000Z');
      insertAdmission.run('codex', 'k5', 'r5', 's5', 'idle_audit_deviation', 'abandoned', '2026-12-13T08:00:00.000Z', '2026-12-14T08:00:00.000Z');
      // Non-R5 signal should be excluded
      insertAdmission.run('codex', 'other1', 'r6', 's6', 'user_frustration', 'inbox_approved', '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z');
      // Old R5 signal outside window should be excluded
      insertAdmission.run('codex', 'old1', 'r7', 's7', 'idle_audit_deviation', 'inbox_approved', '2026-11-01T10:00:00.000Z', '2026-11-01T10:00:00.000Z');
    } finally {
      db.close();
    }

    const report = summarizeIdleTurnAuditEffectiveness({
      workspaceDir,
      windowDays: 7,
      now: new Date('2026-12-18T12:00:00.000Z'),
    });

    expect(report.auditedSessionsTotal).toBe(5);
    expect(report.outcomes).toEqual({
      inboxCandidate: 2,
      noDeviation: 1,
      inconclusive: 1,
      timedOut: 1,
      other: 0,
    });
    expect(report.budgetUsedInWindow).toBe(6);
    expect(report.inbox).toEqual({
      totalAdmitted: 5,
      approved: 1,
      acknowledged: 1,
      dismissed: 1,
      pending: 1,
      expiredOrRevoked: 1,
    });
    // (1 approved + 1 acknowledged) / (1 + 1 + 1 dismissed) = 2/3 = 0.6667
    expect(report.ownerAcceptanceRate).toBe(0.6667);
    expect(report.byHost.codex).toEqual({ admitted: 3, approved: 1, acknowledged: 0, dismissed: 1, pending: 0 });
    expect(report.byHost.openclaw).toEqual({ admitted: 1, approved: 0, acknowledged: 1, dismissed: 0, pending: 0 });
    expect(report.byHost.workbuddy).toEqual({ admitted: 1, approved: 0, acknowledged: 0, dismissed: 0, pending: 1 });
  });
});
