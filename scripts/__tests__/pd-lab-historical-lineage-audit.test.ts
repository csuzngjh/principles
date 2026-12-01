import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(TEST_DIR, '../dev/pd-lab/historical-lineage-audit.mjs');

function makeSnapshot(root: string, opts: { stateVersion?: string; trajectoryVersion?: number; takenAt?: string } = {}) {
  const snapshot = path.join(root, 'snapshot');
  mkdirSync(snapshot, { recursive: true });
  const stateVersion = opts.stateVersion ?? '003';
  const trajectoryVersion = opts.trajectoryVersion ?? 2;

  const state = new Database(path.join(snapshot, 'state.db'));
  state.exec(`
    CREATE TABLE schema_version(version TEXT NOT NULL);
    CREATE TABLE tasks(task_id TEXT PRIMARY KEY, task_kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT, updated_at TEXT, diagnostic_json TEXT);
    CREATE TABLE runs(run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, execution_status TEXT NOT NULL, started_at TEXT, ended_at TEXT);
    CREATE TABLE artifacts(artifact_id TEXT PRIMARY KEY, task_id TEXT, run_id TEXT, artifact_kind TEXT, created_at TEXT);
    CREATE TABLE pain_diagnoses(id TEXT PRIMARY KEY, pain_id TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT);
    CREATE TABLE pi_artifacts(artifact_id TEXT PRIMARY KEY, artifact_kind TEXT, source_task_id TEXT, validation_status TEXT, created_at TEXT);
    CREATE TABLE principle_candidates(candidate_id TEXT PRIMARY KEY, task_id TEXT, status TEXT, created_at TEXT);
  `);
  for (const v of ['000', '001', '002', stateVersion].filter((v, i, a) => a.indexOf(v) === i)) {
    state.prepare('INSERT INTO schema_version(version) VALUES (?)').run(v);
  }
  state.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)').run(
    'diag-p1', 'diagnostician', 'succeeded', '2026-11-01T10:00:02.000Z', '2026-11-01T10:00:03.000Z',
    JSON.stringify({ sourcePainId: 'cp1', sessionIdHint: 's1', hostKind: 'openclaw' }),
  );
  state.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)').run(
    'diag-orphan', 'diagnostician', 'succeeded', '2026-11-01T10:01:00.000Z', '2026-11-01T10:01:03.000Z',
    JSON.stringify({ sourcePainId: 'cp-missing', sessionIdHint: 's9' }),
  );
  state.prepare('INSERT INTO pain_diagnoses VALUES (?,?,?,?)').run('pd1', 'cp1', 'diag-p1', '2026-11-01T10:00:03.000Z');
  state.prepare('INSERT INTO pain_diagnoses VALUES (?,?,?,?)').run('pd-missing', 'cp-missing', 'diag-orphan', '2026-11-01T10:01:03.000Z');
  state.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run('run-diag-p1', 'diag-p1', 'succeeded', '2026-11-01T10:00:02.100Z', '2026-11-01T10:00:03.000Z');
  state.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?)').run('artifact-diag-p1', 'diag-p1', 'run-diag-p1', 'diagnostician_output', '2026-11-01T10:00:03.000Z');
  state.close();

  const traj = new Database(path.join(snapshot, 'trajectory.db'));
  traj.exec(`
    CREATE TABLE schema_version(version INTEGER NOT NULL);
    INSERT INTO schema_version(version) VALUES (${trajectoryVersion});
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE pain_events(id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, source TEXT NOT NULL, score REAL, severity TEXT, origin TEXT, confidence REAL, text TEXT, canonical_pain_id TEXT, runtime_task_id TEXT, host_kind TEXT, created_at TEXT NOT NULL);
    CREATE TABLE user_turns(id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, turn_index INTEGER, raw_text TEXT, blob_ref TEXT, created_at TEXT NOT NULL);
    CREATE TABLE assistant_turns(id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT, raw_text TEXT, blob_ref TEXT, created_at TEXT NOT NULL);
    CREATE TABLE tool_calls(id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, tool_name TEXT, outcome TEXT, params_json TEXT, result_preview TEXT, created_at TEXT NOT NULL, host_kind TEXT);
  `);
  traj.prepare('INSERT INTO sessions VALUES (?,?,?)').run('s1', '2026-11-01T09:50:00.000Z', '2026-11-01T10:05:00.000Z');
  traj.prepare('INSERT INTO pain_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    1, 's1', 'automatic_detector', 80, 'high', 'user_explicit', 0.9, 'SECRET-PAIN-BODY', 'cp1', 'diag-p1', 'openclaw', '2026-11-01T10:00:00.000Z',
  );
  traj.prepare('INSERT INTO pain_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
    2, 's1', 'manual', 50, 'moderate', 'user_manual', 1, 'SECRET-PAIN-BODY-2', 'cp2', null, null, '2026-11-01T10:02:00.000Z',
  );
  traj.prepare('INSERT INTO user_turns VALUES (?,?,?,?,?,?)').run(1, 's1', 1, 'SECRET-USER-BODY', null, '2026-11-01T09:59:00.000Z');
  traj.prepare('INSERT INTO assistant_turns VALUES (?,?,?,?,?,?)').run(1, 's1', 'run-host-1', 'SECRET-ASSISTANT-BODY', null, '2026-11-01T09:59:30.000Z');
  traj.prepare('INSERT INTO tool_calls VALUES (?,?,?,?,?,?,?,?)').run(1, 's1', 'exec', 'success', JSON.stringify({ secret: 'SECRET-PARAMS' }), 'SECRET-RESULT...', '2026-11-01T09:59:40.000Z', 'openclaw');
  traj.close();

  writeFileSync(path.join(snapshot, 'snapshot-report.json'), JSON.stringify({ takenAt: opts.takenAt ?? '2026-11-01T11:00:00.000Z' }));
  return snapshot;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

function readAudit(out: string) {
  return JSON.parse(readFileSync(path.join(out, 'historical-lineage-audit.json'), 'utf8'));
}

describe('pd-lab historical lineage audit CLI', () => {
  it('fails closed for a legacy-baseline snapshot unless legacy forensic mode is explicit', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pd-lineage-'));
    const snapshot = makeSnapshot(root);
    const result = runCli(['--snapshot', snapshot, '--out', path.join(root, 'out')]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('schema_baseline_incompatible');
    expect(existsSync(path.join(root, 'out'))).toBe(false);
  });

  it('audits row-level lineage, source groups, trajectory evidence, and anti-joins without emitting raw bodies', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pd-lineage-'));
    const snapshot = makeSnapshot(root);
    const out = path.join(root, 'out');
    const result = runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const audit = readAudit(out);

    expect(audit.schema).toBe('pd-historical-lineage-audit.v1');
    expect(audit.baseline.mode).toBe('legacy-forensic');
    expect(audit.inventory.painEvents.total).toBe(2);
    expect(audit.independence.sessions.count).toBe(1);
    expect(audit.independence.sourceGroups.count).toBe(1);
    expect(audit.trajectoryCoverage.withAnyExecutionTrajectory.count).toBe(2);
    expect(audit.trajectoryCoverage.withConversationAndActionEvidence.count).toBe(2);
    expect(audit.diagnosisLinkage.painToDiagnosis.statusCounts.matched).toBe(1);
    expect(audit.diagnosisLinkage.painToDiagnosis.statusCounts.missing_runtime_task_id).toBe(1);
    expect(audit.diagnosisLinkage.diagnosisToPain.statusCounts.missing_pain_anchor).toBe(1);
    expect(audit.diagnosisLinkage.painDiagnosisToPain.statusCounts.missing_pain_anchor).toBe(1);
    expect(audit.toolAttribution.statusCounts.unavailable_schema_no_turn_id).toBe(1);

    const p1 = audit.perPain.find((row: any) => row.canonicalPainId === 'cp1');
    const p2 = audit.perPain.find((row: any) => row.canonicalPainId === 'cp2');
    expect(p1.diagnosisLinkage.status).toBe('matched');
    expect(p1.researchPaths.pipelineReplay.status).toBe('lineage_candidate');
    expect(p2.researchPaths.pipelineReplay.status).toBe('not_recoverable_host_or_trajectory_unavailable');

    const serialized = JSON.stringify(audit);
    for (const secret of ['SECRET-PAIN-BODY', 'SECRET-USER-BODY', 'SECRET-ASSISTANT-BODY', 'SECRET-PARAMS', 'SECRET-RESULT']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('classifies over-window absence as a skew-window candidate, never proven loss', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pd-lineage-'));
    const snapshot = makeSnapshot(root, { takenAt: '2026-11-01T10:02:30.000Z' });
    const out = path.join(root, 'out');
    const result = runCli(['--snapshot', snapshot, '--out', out, '--allow-legacy-baseline', 'state=003,trajectory=2']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const audit = readAudit(out);
    const p2 = audit.perPain.find((row: any) => row.canonicalPainId === 'cp2');
    expect(p2.diagnosisLinkage.status).toBe('skew_window_candidate');
    expect(audit.diagnosisLinkage.painToDiagnosis.statusCounts.skew_window_candidate).toBe(1);
    expect(audit.diagnosisLinkage.painToDiagnosis.statusCounts.missing_runtime_task_id).toBeUndefined();
  });
});
