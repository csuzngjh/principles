import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { recordConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import {
  classifyToolFailureOrigin,
  detectTrajectoryStallForSession,
  detectAndAdmitTrajectoryStall,
  scanWorkspaceTrajectoryStalls,
} from '../src/trajectory-stall-detector.js';

const tempDirs: string[] = [];

function createWorkspace(): { workspaceDir: string; dbPath: string } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-stall-'));
  tempDirs.push(workspaceDir);
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    applyTrajectorySchemaBase(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS governance_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rollout_row_id INTEGER NOT NULL DEFAULT 1,
        host_kind TEXT NOT NULL,
        rollout_identity TEXT NOT NULL,
        root_session_id TEXT NOT NULL,
        host_turn_id TEXT NOT NULL DEFAULT 'turn-1',
        kind TEXT NOT NULL,
        logical_key TEXT NOT NULL UNIQUE,
        source_order INTEGER,
        source_ordinal INTEGER,
        tool_use_id TEXT,
        visible_text TEXT,
        sanitized_tool_facts_json TEXT,
        source TEXT NOT NULL DEFAULT 'transcript',
        completeness TEXT NOT NULL DEFAULT 'complete',
        retention_class TEXT NOT NULL DEFAULT 'operational',
        observed_at TEXT NOT NULL
      );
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
        rule_version INTEGER,
        reason TEXT,
        task_payload_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  } finally {
    db.close();
  }
  return { workspaceDir, dbPath };
}

function grantConsent(workspaceDir: string, host: 'codex' | 'workbuddy' | 'openclaw'): void {
  const res = recordConversationIngestionConsent(workspaceDir, host, {
    decision: 'granted',
    decidedVia: 'pd_console',
    disclosureVersion: 'test-v1',
  });
  expect(res.ok).toBe(true);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('classifyToolFailureOrigin (W5)', () => {
  it('classifies provider/rate-limit/network errors as infrastructure', () => {
    expect(classifyToolFailureOrigin({ outcome: 'failure', errorType: 'rate_limit', errorMessage: '429 Too Many Requests' })).toBe('infrastructure');
    expect(classifyToolFailureOrigin({ outcome: 'failure', errorType: null, errorMessage: 'connect ETIMEDOUT 10.0.0.1:443' })).toBe('infrastructure');
    expect(classifyToolFailureOrigin({ outcome: 'failure', errorType: 'Error', errorMessage: 'HTTP 503 Service Unavailable' })).toBe('infrastructure');
  });

  it('degrades backfilled rows with NULL errorType and NULL errorMessage to unknown when no concrete failure signal exists', () => {
    expect(
      classifyToolFailureOrigin({
        outcome: 'failure',
        errorType: null,
        errorMessage: null,
        resultPreview: null,
        sanitizedToolFactsJson: null,
      }),
    ).toBe('unknown');

    expect(
      classifyToolFailureOrigin({
        outcome: 'failure',
        errorType: null,
        errorMessage: null,
        resultPreview: 'raw output without error marker',
        sanitizedToolFactsJson: JSON.stringify({ facts: { toolName: 'shell' } }),
      }),
    ).toBe('unknown');
  });

  it('recognizes actionable failure when structured sanitizedToolFactsJson proves non-zero exitCode or error text', () => {
    expect(
      classifyToolFailureOrigin({
        outcome: 'failure',
        errorType: null,
        errorMessage: null,
        sanitizedToolFactsJson: JSON.stringify({ facts: { toolName: 'edit_file', exitCode: 1, stderr: 'patch rejected' } }),
      }),
    ).toBe('actionable_failure');
  });
});

describe('detectTrajectoryStallForSession & detectAndAdmitTrajectoryStall (R4 / W5)', () => {
  it('orders by governance_observations.source_order even when tool_calls.created_at is out-of-order, and admits to Pain Inbox', () => {
    const { workspaceDir, dbPath } = createWorkspace();
    grantConsent(workspaceDir, 'codex');

    const db = new Database(dbPath);
    try {
      const insertTc = db.prepare(
        `INSERT INTO tool_calls (session_id, tool_name, outcome, error_type, error_message, params_json, created_at, host_kind, tool_use_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertObs = db.prepare(
        `INSERT INTO governance_observations (host_kind, rollout_identity, root_session_id, kind, logical_key, source_order, source_ordinal, tool_use_id, observed_at)
         VALUES (?, ?, ?, 'tool_call', ?, ?, ?, ?, ?)`,
      );

      // Earlier success (source_order = 10), even though backfilled later (created_at = 10:05)
      insertTc.run('sess-1', 'edit_file', 'success', null, null, JSON.stringify({ file_path: 'src/app.ts' }), '2026-12-03T10:05:00.000Z', 'codex', 'tu-0');
      insertObs.run('codex', 'roll-1', 'sess-1', 'obs-0', 10, 0, 'tu-0', '2026-12-03T10:00:00.000Z');

      // 3 consecutive actionable failures at source_order 20, 30, 40
      for (let i = 1; i <= 3; i += 1) {
        insertTc.run('sess-1', 'edit_file', 'failure', 'patch_failed', 'hunk failed', JSON.stringify({ file_path: './src/app.ts' }), `2026-12-03T10:0${i}:00.000Z`, 'codex', `tu-${i}`);
        insertObs.run('codex', 'roll-1', 'sess-1', `obs-${i}`, 10 + i * 10, i, `tu-${i}`, `2026-12-03T10:0${i}:00.000Z`);
      }
    } finally {
      db.close();
    }

    const res = detectAndAdmitTrajectoryStall({ workspaceDir, hostKind: 'codex', sessionId: 'sess-1' });
    expect(res.ok).toBe(true);
    expect(res.disposition).toBe('inbox_candidate');

    // Re-running is idempotent
    const second = detectAndAdmitTrajectoryStall({ workspaceDir, hostKind: 'codex', sessionId: 'sess-1' });
    expect(second.disposition).toBe('already_exists');

    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const gsa = checkDb.prepare('SELECT host_kind, signal_kind, decision FROM governance_signal_admissions').all();
      expect(gsa).toEqual([{ host_kind: 'codex', signal_kind: 'trajectory_stall', decision: 'inbox_candidate' }]);
      // Must NEVER write directly to pain_events
      const pains = checkDb.prepare('SELECT COUNT(*) AS n FROM pain_events').get() as { n: number };
      expect(pains.n).toBe(0);
    } finally {
      checkDb.close();
    }
  });

  it('returns unknown_incomplete when cross-table join is ambiguous (>1) or missing source_order (never falls back to created_at)', () => {
    const { workspaceDir, dbPath } = createWorkspace();
    const db = new Database(dbPath);
    try {
      db.prepare(
        `INSERT INTO tool_calls (session_id, tool_name, outcome, error_type, error_message, params_json, created_at, host_kind, tool_use_id)
         VALUES (?, ?, 'failure', 'err', 'boom', ?, ?, 'codex', ?)`,
      ).run('sess-ambig', 'edit_file', JSON.stringify({ file_path: 'a.ts' }), '2026-12-03T10:00:00.000Z', 'tu-dup');
      // Two observation rows matching the same tool_use_id -> ambiguous!
      db.prepare(
        `INSERT INTO governance_observations (host_kind, rollout_identity, root_session_id, kind, logical_key, source_order, tool_use_id, observed_at)
         VALUES ('codex', 'r1', 'sess-ambig', 'tool_call', 'k1', 10, 'tu-dup', '2026-12-03T10:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO governance_observations (host_kind, rollout_identity, root_session_id, kind, logical_key, source_order, tool_use_id, observed_at)
         VALUES ('codex', 'r1', 'sess-ambig', 'tool_call', 'k2', 20, 'tu-dup', '2026-12-03T10:00:00.000Z')`,
      ).run();

      // Missing source_order session
      db.prepare(
        `INSERT INTO tool_calls (session_id, tool_name, outcome, error_type, error_message, params_json, created_at, host_kind, tool_use_id)
         VALUES ('sess-null', 'edit_file', 'failure', 'err', 'boom', ?, ?, 'workbuddy', 'tu-null')`,
      ).run(JSON.stringify({ file_path: 'b.ts' }), '2026-12-03T10:00:00.000Z');
      db.prepare(
        `INSERT INTO governance_observations (host_kind, rollout_identity, root_session_id, kind, logical_key, source_order, tool_use_id, observed_at)
         VALUES ('workbuddy', 'r2', 'sess-null', 'tool_call', 'k3', NULL, 'tu-null', '2026-12-03T10:00:00.000Z')`,
      ).run();
    } finally {
      db.close();
    }

    const ambig = detectTrajectoryStallForSession({ workspaceDir, hostKind: 'codex', sessionId: 'sess-ambig' });
    expect(ambig).toEqual({ status: 'unknown_incomplete', reason: 'observation_join_ambiguous' });

    const missingOrder = detectTrajectoryStallForSession({ workspaceDir, hostKind: 'workbuddy', sessionId: 'sess-null' });
    expect(missingOrder).toEqual({ status: 'unknown_incomplete', reason: 'missing_source_order' });
  });

  it('breaks streak on unknown outcome, infrastructure error, null-error degradation, or missing targetPath, and isolates hosts', () => {
    const { workspaceDir, dbPath } = createWorkspace();
    const db = new Database(dbPath);
    try {
      const add = (host: string, sess: string, i: number, outcome: string, errType: string | null, errMsg: string | null, params: Record<string, unknown>) => {
        db.prepare(
          `INSERT INTO tool_calls (session_id, tool_name, outcome, error_type, error_message, params_json, created_at, host_kind, tool_use_id)
           VALUES (?, 'edit_file', ?, ?, ?, ?, '2026-12-03T10:00:00.000Z', ?, ?)`,
        ).run(sess, outcome, errType, errMsg, JSON.stringify(params), host, `tu-${host}-${sess}-${i}`);
        db.prepare(
          `INSERT INTO governance_observations (host_kind, rollout_identity, root_session_id, kind, logical_key, source_order, tool_use_id, observed_at)
           VALUES (?, 'r', ?, 'tool_call', ?, ?, ?, '2026-12-03T10:00:00.000Z')`,
        ).run(host, sess, `obs-${host}-${sess}-${i}`, i * 10, `tu-${host}-${sess}-${i}`);
      };

      // Session with unknown outcome breaking streak
      add('codex', 's-unk', 1, 'failure', 'err', 'fail', { file_path: 'x.ts' });
      add('codex', 's-unk', 2, 'unknown', null, null, { file_path: 'x.ts' });
      add('codex', 's-unk', 3, 'failure', 'err', 'fail', { file_path: 'x.ts' });
      add('codex', 's-unk', 4, 'failure', 'err', 'fail', { file_path: 'x.ts' });

      // Session with null error fields (backfilled) breaking streak
      add('codex', 's-nullerr', 1, 'failure', 'err', 'fail', { file_path: 'x.ts' });
      add('codex', 's-nullerr', 2, 'failure', null, null, { file_path: 'x.ts' });
      add('codex', 's-nullerr', 3, 'failure', 'err', 'fail', { file_path: 'x.ts' });
      add('codex', 's-nullerr', 4, 'failure', 'err', 'fail', { file_path: 'x.ts' });

      // Session missing targetPath
      add('codex', 's-nopath', 1, 'failure', 'err', 'fail', { command: 'ls' });
      add('codex', 's-nopath', 2, 'failure', 'err', 'fail', { command: 'ls' });
      add('codex', 's-nopath', 3, 'failure', 'err', 'fail', { command: 'ls' });

      // Host isolation: 2 codex + 2 workbuddy on SAME session_id 'shared' -> neither reaches 3
      add('codex', 'shared', 1, 'failure', 'err', 'fail', { file_path: 'z.ts' });
      add('codex', 'shared', 2, 'failure', 'err', 'fail', { file_path: 'z.ts' });
      add('workbuddy', 'shared', 3, 'failure', 'err', 'fail', { file_path: 'z.ts' });
      add('workbuddy', 'shared', 4, 'failure', 'err', 'fail', { file_path: 'z.ts' });
    } finally {
      db.close();
    }

    expect(detectTrajectoryStallForSession({ workspaceDir, hostKind: 'codex', sessionId: 's-unk' }).status).toBe('no_stall');
    expect(detectTrajectoryStallForSession({ workspaceDir, hostKind: 'codex', sessionId: 's-nullerr' }).status).toBe('no_stall');
    expect(detectTrajectoryStallForSession({ workspaceDir, hostKind: 'codex', sessionId: 's-nopath' }).status).toBe('no_stall');
    expect(detectTrajectoryStallForSession({ workspaceDir, hostKind: 'codex', sessionId: 'shared' }).status).toBe('no_stall');
    expect(detectTrajectoryStallForSession({ workspaceDir, hostKind: 'workbuddy', sessionId: 'shared' }).status).toBe('no_stall');
  });

  it('supports OpenClaw real-time monotonic id ordering and fail-closed consent in scanWorkspaceTrajectoryStalls', () => {
    const { workspaceDir, dbPath } = createWorkspace();
    // Do NOT grant consent yet
    const db = new Database(dbPath);
    try {
      for (let i = 1; i <= 3; i += 1) {
        db.prepare(
          `INSERT INTO tool_calls (session_id, tool_name, outcome, error_type, error_message, params_json, created_at, host_kind)
           VALUES ('oc-1', 'write_file', 'failure', 'write_err', 'permission denied', ?, '2026-12-03T10:00:00.000Z', 'openclaw')`,
        ).run(JSON.stringify({ file_path: 'README.md' }));
      }
    } finally {
      db.close();
    }

    const unauthReport = scanWorkspaceTrajectoryStalls({ workspaceDir });
    expect(unauthReport.scannedSessions).toBe(1);
    expect(unauthReport.skippedUnauthorized).toBe(1);
    expect(unauthReport.admittedInboxCandidates).toBe(0);

    // Now grant consent -> scans and admits 1 inbox candidate
    grantConsent(workspaceDir, 'openclaw');
    const authReport = scanWorkspaceTrajectoryStalls({ workspaceDir });
    expect(authReport.admittedInboxCandidates).toBe(1);
  });
});
