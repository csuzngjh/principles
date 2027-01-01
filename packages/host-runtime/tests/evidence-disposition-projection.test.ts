import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteConnection } from '@principles/core/runtime';
import { projectWorkspaceEvidenceDisposition } from '../src/evidence-disposition-projection.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('projectWorkspaceEvidenceDisposition (Batch A)', () => {
  it('returns strictly read-only disposition and reports missing trajectory.db honestly', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ev-proj-'));
    dirs.push(workspaceDir);
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
    try {
      const db = conn.getDb();
      const now = '2027-01-01T08:00:00.000Z';
      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('scribe-c1-code_tool_hook', 'scribe', 'needs_human_review', 'in', 0, 3, ?, ?, ?)
      `).run(JSON.stringify({ identityPreflight: { reason: 'source_rule_waiting_for_evidence' }, hostKind: 'openclaw' }), now, now);
    } finally {
      conn.close();
    }
    const stateDbPath = path.join(workspaceDir, '.pd', 'state.db');
    const beforeStat = fs.statSync(stateDbPath);

    const report = projectWorkspaceEvidenceDisposition({ workspaceDir, includeRecoveryPreview: true });

    const afterStat = fs.statSync(stateDbPath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(report.readOnly).toBe(true);
    expect(report.recoveryPreviewEnabled).toBe(true);
    expect(report.summary.ownerActionRequired).toBe(0);
    expect(report.breakdown.scribeSourceRuleWaiting).toBe(1);
    expect(report.companionAttention).toEqual([]);
    expect(report.unavailable.some((u) => u.source === 'trajectory_db' && u.reason === 'missing')).toBe(true);
  });
});
