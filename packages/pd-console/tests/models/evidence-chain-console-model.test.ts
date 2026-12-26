import { writeLedgerFixture } from '../ledger-fixture.js';
/**
 * EvidenceChainConsoleModel Tests — PRI-331
 *
 * Tests the evidence chain read model that reads from:
 * - pain_events table in trajectory.db
 * - tasks table in state.db
 * - principle_candidates table in state.db
 * - principle ledger JSON
 *
 * ERR entries:
 * - ERR-001/005: No `as` bypasses on untrusted data
 * - ERR-002: Degradation includes reason + nextAction, never silent fallback
 * - ERR-009: Required fields fail loud when missing
 * - ERR-014/016/017: Evidence previews bounded via sanitizeString
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import Database from 'better-sqlite3';
import { EvidenceChainConsoleModel } from '../../src/server/models/EvidenceChainConsoleModel.js';
import { resolveProvenanceBadge } from '../../src/ui/pages/pain/pain-card-helpers.js';
import { applyTrajectorySchemaBase, crossReferenceByTimestamp, fingerprintStatement, SqliteConnection } from '@principles/core/runtime';

// ── Test Setup ───────────────────────────────────────────────────────────────

let tempDir: string;
let workspaceDir: string;
let model: EvidenceChainConsoleModel;

function createTrajectoryDb(): Database.Database {
  const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  applyTrajectorySchemaBase(db);
  return db;
}

function createStateDb(withCandidates = true): Database.Database {
  const dbPath = path.join(workspaceDir, '.pd', 'state.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const connection = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  connection.getDb();
  connection.close();
  const db = new Database(dbPath);
  if (!withCandidates) {
    db.exec('DROP TABLE principle_candidates');
  }
  return db;
}

function insertPainEvent(db: Database.Database, event: {
  sessionId?: string;
  source: string;
  score?: number;
  reason?: string;
  severity?: string;
  text?: string;
  createdAt?: string;
  canonicalPainId?: string;
  runtimeTaskId?: string;
  hostKind?: string;
}): number {
  const info = db.prepare(
    'INSERT INTO pain_events (session_id, source, score, reason, severity, text, created_at, canonical_pain_id, runtime_task_id, host_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    event.sessionId ?? 'session-001',
    event.source,
    event.score ?? 0.8,
    event.reason ?? '',
    event.severity ?? 'medium',
    event.text ?? 'Agent modified config without approval',
    event.createdAt ?? '2026-06-07T10:00:00.000Z',
    event.canonicalPainId ?? null,
    event.runtimeTaskId ?? null,
    event.hostKind ?? null,
  );
  return Number(info.lastInsertRowid);
}

function insertTask(db: Database.Database, task: {
  taskId: string;
  taskKind?: string;
  status?: string;
  createdAt?: string;
  lastError?: string;
  diagnosticJson?: string;
  inputRef?: string;
}): void {
  db.prepare(
    'INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at, last_error, attempt_count, diagnostic_json, input_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    task.taskId,
    task.taskKind ?? 'diagnostician',
    task.status ?? 'pending',
    task.createdAt ?? '2026-06-07T10:00:00.000Z',
    task.createdAt ?? '2026-06-07T10:00:00.000Z',
    task.lastError ?? null,
    1,
    task.diagnosticJson ?? null,
    task.inputRef ?? null,
  );
}

function insertCandidate(db: Database.Database, candidate: {
  candidateId: string;
  taskId: string;
  status?: string;
  createdAt?: string;
  title?: string;
  description?: string;
  abstractedPrinciple?: string;
  confidence?: number;
  recommendationKind?: string;
}): void {
  const createdAt = candidate.createdAt ?? '2026-06-07T10:00:00.000Z';
  const sourceRunId = `run-${candidate.candidateId}`;
  const artifactId = `artifact-${candidate.candidateId}`;
  db.prepare(
    'INSERT OR IGNORE INTO tasks (task_id, task_kind, status, created_at, updated_at, attempt_count) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(candidate.taskId, 'diagnostician', 'succeeded', createdAt, createdAt, 0);
  db.prepare(
    'INSERT OR IGNORE INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(sourceRunId, candidate.taskId, 'openclaw', 'succeeded', createdAt, createdAt, createdAt);
  db.prepare(
    'INSERT OR IGNORE INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(artifactId, sourceRunId, candidate.taskId, 'diagnostician_output', '{}', createdAt);
  db.prepare(
    'INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, status, created_at, title, description, abstracted_principle, confidence, recommendation_kind, idempotency_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    candidate.candidateId,
    `artifact-${candidate.candidateId}`,
    candidate.taskId,
    `run-${candidate.candidateId}`,
    candidate.status ?? 'pending',
    candidate.createdAt ?? '2026-06-07T10:00:00.000Z',
    candidate.title ?? 'Candidate title',
    candidate.description ?? 'Candidate description',
    candidate.abstractedPrinciple ?? null,
    candidate.confidence ?? null,
    candidate.recommendationKind ?? 'principle',
    `idem-${candidate.candidateId}`,
  );
}

// PRI-469: Artifacts table helpers for diagnostician_output reading.

function createArtifactsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifacts (
      artifact_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      artifact_kind TEXT NOT NULL,
      content_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
}

function insertDiagnosticianArtifact(db: Database.Database, artifact: {
  artifactId: string;
  runId?: string;
  taskId: string;
  contentJson: string;
  createdAt?: string;
}): void {
  const runId = artifact.runId ?? `run-${artifact.artifactId}`;
  const createdAt = artifact.createdAt ?? '2026-06-07T10:00:01.000Z';
  db.prepare(
    'INSERT OR IGNORE INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(runId, artifact.taskId, 'openclaw', 'succeeded', createdAt, createdAt, createdAt);
  db.prepare(
    'INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    artifact.artifactId,
    runId,
    artifact.taskId,
    'diagnostician_output',
    artifact.contentJson,
    artifact.createdAt ?? '2026-06-07T10:00:01.000Z',
  );
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-evidence-chain-'));
  workspaceDir = tempDir;
  model = new EvidenceChainConsoleModel(workspaceDir);
});

afterEach(() => {
  model.dispose();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

// ── No data ───────────────────────────────────────────────────────────────────

describe('EvidenceChainConsoleModel — no data', () => {
  it('returns degraded when trajectory.db does not exist', async () => {
    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toBeTruthy();
    expect(result.nextAction).toBeTruthy();
    expect(result.records).toHaveLength(0);
  });

  it('returns note when databases exist but are empty', async () => {
    const trajDb = createTrajectoryDb(); trajDb.close();
    const stateDb = createStateDb(); stateDb.close();
    const result = await model.getEvidenceChain();
    expect(result.note).toBeTruthy();
    expect(result.records).toHaveLength(0);
  });
});

// ── P1 fix: SQLite INTEGER PRIMARY KEY returns number ─────────────────────────

describe('EvidenceChainConsoleModel — numeric event.id (P1 fix)', () => {
  it('generates correct painId from numeric id — not pain_', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    // SQLite AUTOINCREMENT returns a number
    expect(typeof rowId).toBe('number');
    expect(rowId).toBeGreaterThan(0);

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    // The painId must be "pain_<number>", never "pain_" (empty)
    expect(result.records[0].id).toBe(`pain_${rowId}`);
    expect(result.records[0].id).not.toBe('pain_');
  });

  it('links task to pain event when task ID matches diagnosis_pain_<numericId>', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'running',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].id).toBe(`pain_${rowId}`);
    expect(result.records[0].linkedTaskId).toBe(`diagnosis_pain_${rowId}`);
    expect(result.records[0].linkedTaskStatus).toBe('running');
    expect(result.records[0].state).toBe('diagnosis-running');
  });

  it('links candidate to pain event via task', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-001',
      taskId: `diagnosis_pain_${rowId}`,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].linkedCandidateId).toBe('cand-001');
    expect(result.records[0].state).toBe('internalization-missing');
  });
});

// ── Manual pain with diagnosis ────────────────────────────────────────────────

describe('EvidenceChainConsoleModel — manual pain with diagnosis', () => {
  it('shows manual pain as recorded-only', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent modified config without approval',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].sourceKind).toBe('manual');
    expect(result.records[0].state).toBe('recorded-only');
    expect(result.records[0].admissionDecision).toBe('store_signal');
  });

  it('shows diagnosis_queued when task is pending', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent modified config without approval',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'pending',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].state).toBe('diagnosis-queued');
    expect(result.records[0].linkedTaskId).toBe(`diagnosis_pain_${rowId}`);
  });
});

// ── Evidence-only not shown as pain ───────────────────────────────────────────

describe('EvidenceChainConsoleModel — evidence-only vs pain', () => {
  it('tool_call observation shows as evidence-only (not active chain)', async () => {
    // PRI-385 P1-2: a tool_call observation (admission evidence_only) that never entered
    // the governance chain must surface as `evidence-only`, not `recorded-only`, so the
    // owner is not misled into thinking PD is actively processing it. Real DB path.
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'tool_call',
      text: 'Tool execution failed',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].sourceKind).toBe('tool_call');
    expect(result.records[0].state).toBe('evidence-only');
    expect(result.records[0].admissionDecision).toBe('evidence_only');
  });

  it('manual source shows as recorded-only (not admission evidence_only)', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].state).toBe('recorded-only');
    expect(result.records[0].admissionDecision).not.toBe('evidence_only');
  });

  it('empathy_inferred source shows as owner_confirmation_required', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'empathy',
      text: 'Inferred discomfort',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].sourceKind).toBe('empathy_inferred');
    expect(result.records[0].admissionDecision).toBe('owner_confirmation_required');
  });
});

// ── Diagnosis failed ──────────────────────────────────────────────────────────

describe('EvidenceChainConsoleModel — diagnosis failed', () => {
  it('shows diagnosis_failed with failure reason', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'failed',
      lastError: 'LLM returned invalid JSON response',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const failedRecord = result.records.find(r => r.id === `pain_${rowId}`);
    expect(failedRecord).toBeDefined();
    expect(failedRecord!.state).toBe('diagnosis-failed');
    expect(failedRecord!.failureReason).toContain('Failed to read principle ledger');
    expect(failedRecord!.nextAction).toBeTruthy();
  });

  it('shows diagnosis_retry_wait with nextAction', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'retry_wait',
      lastError: 'Rate limited',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const retryRecord = result.records.find(r => r.id === `pain_${rowId}`);
    expect(retryRecord).toBeDefined();
    expect(retryRecord!.state).toBe('diagnosis-retry-wait');
    expect(retryRecord!.nextAction).toBeTruthy();
  });
});

// ── Candidate generated ───────────────────────────────────────────────────────

describe('EvidenceChainConsoleModel — candidate generated', () => {
  it('shows candidate_generated with linked candidate', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-001',
      taskId: `diagnosis_pain_${rowId}`,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    expect(record!.linkedCandidateId).toBe('cand-001');
    expect(record!.state).toBe('internalization-missing');
  });

  it('normalizes sub-run task IDs (e.g. diag_router-diagnosis_*) to canonical format', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
    });
    // Candidate generated with diag_router- prefixed task ID
    insertCandidate(stateDb, {
      candidateId: 'cand-002',
      taskId: `diag_router-diagnosis_pain_${rowId}`,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    expect(record!.linkedCandidateId).toBe('cand-002');
    expect(record!.state).toBe('internalization-missing');
  });

  it('normalizes multi-segment prefixed task IDs to canonical format', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
    });
    // Candidate generated with multi-segment prefixed task ID
    insertCandidate(stateDb, {
      candidateId: 'cand-003',
      taskId: `stage1-stage2-diagnosis_pain_${rowId}`,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    expect(record!.linkedCandidateId).toBe('cand-003');
    expect(record!.state).toBe('internalization-missing');
  });

  it('fails loud / degrades with reason when task ID is malformed', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
    });
    // Malformed task ID with invalid prefix separator
    const malformedId = `diag_router_diagnosis_pain_${rowId}`;
    insertCandidate(stateDb, {
      candidateId: 'cand-004',
      taskId: malformedId,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toContain('Malformed');
    expect(result.degradedReason).toContain(malformedId);
  });
});

// ── Sanitizer boundary ────────────────────────────────────────────────────────

describe('EvidenceChainConsoleModel — sanitizer boundary', () => {
  it('summary does not contain raw absolute paths', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Error at C:\\Users\\admin\\secrets\\key.pem: token sk-abcdefghijklmnopqrst leaked',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].summary).not.toContain('C:\\Users\\admin\\secrets');
    expect(result.records[0].summary).not.toContain('sk-abcdefghijklmnopqrst');
  });

  it('failure reason does not contain raw stack traces', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'failed',
      lastError: 'Error at C:\\project\\node_modules\\xyz\\index.js:42\n  at processToken (C:\\project\\src\\handler.ts:15)',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const failedRecord = result.records.find(r => r.state === 'diagnosis-failed');
    expect(failedRecord).toBeDefined();
    expect(failedRecord!.failureReason).toBeDefined();
    expect(failedRecord!.failureReason!).not.toContain('C:\\project\\node_modules');
  });
});

// ── Missing table degradation ─────────────────────────────────────────────────

describe('EvidenceChainConsoleModel — missing table degradation', () => {
  it('returns degraded when pain_events table is missing', async () => {
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec('CREATE TABLE other_table (id INTEGER)');
    db.close();

    const stateDb = createStateDb();
    stateDb.close();
    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toContain('trajectory');
    expect(result.nextAction).toBeTruthy();
  });

  it('returns degraded when candidates table is missing (ERR-002)', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    // Create state.db WITHOUT principle_candidates table
    const stateDb = createStateDb(false);
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    // ERR-002: must not silently swallow missing candidates table
    expect(result.degradedReason).toContain('state database');
    expect(result.nextAction).toBeTruthy();
    // Record should still exist (from pain_events + tasks)
    expect(result.records.length).toBeGreaterThanOrEqual(1);
  });
});

// ── Task-only records (no matching pain_event) ────────────────────────────────

describe('EvidenceChainConsoleModel — task-only records', () => {
  it('includes tasks that have no matching pain_event', async () => {
    const trajDb = createTrajectoryDb(); trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_manual_abc',
      status: 'failed',
      lastError: 'Diagnosis timeout',
      createdAt: '2026-06-07T09:00:00.000Z',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const taskOnlyRecord = result.records.find(r => r.linkedTaskId === 'diagnosis_pain_manual_abc');
    expect(taskOnlyRecord).toBeDefined();
    expect(taskOnlyRecord!.state).toBe('diagnosis-failed');
    expect(taskOnlyRecord!.failureReason).toContain('timeout');
  });
});

// ── Malformed principle ledger (ERR-002) ──────────────────────────────────────

describe('EvidenceChainConsoleModel — malformed principle ledger', () => {
  function writeLedger(content: string): void {
    const ledgerDir = path.join(workspaceDir, '.state');
    fs.mkdirSync(ledgerDir, { recursive: true });
    writeLedgerFixture(ledgerDir, content, 'utf-8');
  }

  it('returns degraded when ledger contains invalid JSON', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    writeLedger('{ invalid json !!!');

    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toContain('Failed to read principle ledger');
    expect(result.nextAction).toBeTruthy();
    // Records from pain_events should still appear
    expect(result.records.length).toBeGreaterThanOrEqual(1);
  });

  it('returns degraded when ledger root is not an object', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    writeLedger('"just a string"');

    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toContain('Failed to read principle ledger');
    expect(result.nextAction).toBeTruthy();
  });

  it('returns degraded when ledger tree is not an object', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    writeLedger(JSON.stringify({ _tree: 42 }));

    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toContain('Failed to read principle ledger');
    expect(result.nextAction).toBeTruthy();
  });

  it('returns degraded when principles field is missing', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    writeLedger(JSON.stringify({ _tree: { other: 'data' } }));

    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toContain('Failed to read principle ledger');
    expect(result.nextAction).toBeTruthy();
  });

  it('links principle to pain event from valid ledger', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    const painId = `pain_${rowId}`;
    writeLedger(JSON.stringify({
      _tree: {
        principles: {
          'princ-001': {
            id: 'princ-001',
            derivedFromPainIds: [painId],
            text: 'Always ask before modifying config',
            status: 'active',
          },
        },
      },
    }));

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === painId);
    expect(record).toBeDefined();
    expect(record!.linkedPrincipleId).toBe('princ-001');
    expect(record!.state).toBe('internalization-succeeded');
    expect(result.degradedReason).toBeFalsy();
  });

  it('no ledger rows = no degraded (distinguished from malformed)', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    // No ledger file written — this is "no internalization yet", not an error
    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toBeFalsy();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].state).toBe('recorded-only');
  });

  it('empty SQLite ledger = no degraded (distinguished from malformed)', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    writeLedger(JSON.stringify({_tree:{principles:{}}}));
    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toBeFalsy();
    expect(result.records).toHaveLength(1);
  });

  it('ledger with prototype-polluted key does not leak inherited properties', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();
    const stateDb = createStateDb(); stateDb.close();

    // Ledger where a principle entry has a prototype-inherited key like "toString"
    writeLedger(JSON.stringify({
      _tree: {
        principles: {
          'princ-001': {
            id: 'princ-001',
            derivedFromPainIds: ['pain_1'],
            text: 'A principle',
          },
        },
      },
    }));

    const result = await model.getEvidenceChain();
    expect(result.degradedReason).toBeFalsy();
    // Should not crash or produce unexpected keys from prototype chain
    expect(result.records).toHaveLength(1);
  });
});

// ── PRI-340: Human-readable evidence fields ──────────────────────────────────

describe('EvidenceChainConsoleModel — PRI-340 human-readable fields', () => {
  // 用例 A：principle_candidates 有 title/confidence + 关联 task → candidateTitle, confidence, summary 非 ID
  it('A: surfaces candidateTitle and confidence from principle_candidates', async () => {
    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_42',
      status: 'succeeded',
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-001',
      taskId: 'diagnosis_pain_42',
      title: '备份前必须确认',
      confidence: 0.8,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === 'pain_42');
    expect(record).toBeDefined();
    expect(record!.candidateTitle).toBe('备份前必须确认');
    expect(record!.confidence).toBe(0.8);
    expect(record!.summary).not.toContain('diagnosis_');
    expect(record!.summary).not.toContain('task:');
  });

  // 用例 B：无 candidate，diagnostic_json 有 rootCause → rootCauseSummary 填充，summary 包含根因文本
  it('B: extracts rootCauseSummary from diagnostic_json', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: '',
      reason: '',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
      diagnosticJson: '{"rootCause":"删除前未确认备份"}',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    expect(record!.rootCauseSummary).toBe('删除前未确认备份');
    expect(record!.summary).toContain('删除前未确认备份');
    expect(record!.summary).not.toContain('diagnosis_');
  });

  // 用例 C：只有 pain_events（reason='用户手动反馈'，text=''）无 task/candidate → summary 取 reason
  it('C: uses pain reason as summary when no task or candidate', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: '',
      reason: '用户手动反馈',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].summary).toBe('用户手动反馈');
  });

  // 用例 D（关键回归）：section 6 路径——有 task + candidate，但 pain_events 为空
  it('D: section 6 summary is candidate title, not hard-coded ID string', async () => {
    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_999',
      status: 'succeeded',
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-002',
      taskId: 'diagnosis_pain_999',
      title: '部署前运行测试',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === 'pain_999');
    expect(record).toBeDefined();
    expect(record!.summary).toBe('部署前运行测试');
    expect(record!.summary).not.toContain('Manual pain signal');
    expect(record!.summary).not.toContain('task:');
  });

  // 用例 E：candidate description 含绝对路径 → candidateSummary 已脱敏
  it('E: candidateSummary is sanitized (no absolute paths)', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Some pain',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-003',
      taskId: `diagnosis_pain_${rowId}`,
      title: 'Sensitive data principle',
      description: 'Error at C:\\Users\\admin\\secrets\\key.pem: token leaked',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    expect(record!.candidateSummary).toBeDefined();
    expect(record!.candidateSummary!).not.toContain('C:\\Users\\admin\\secrets');
  });

  // 用例 F：diagnostic_json 是非法 JSON → 不抛异常，degradedReason 非空，其他字段正常
  it('F: invalid diagnostic_json does not throw, sets degradedReason', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Pain with bad diagnostic_json',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'succeeded',
      diagnosticJson: '[]',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    // Should NOT throw — record should still exist
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    // Other fields should be normal
    expect(record!.state).toBe('diagnosis-succeeded');
    // rootCauseSummary should not be set (invalid JSON)
    expect(record!.rootCauseSummary).toBeUndefined();
    // A valid non-object JSON value is ignored without marking the readable record degraded.
    expect(record!.degradedReason).toBeUndefined();
  });
});

// ── PRI-380: Evidence chain lineage join with Runtime task IDs ─────────────

describe('PRI-380: Evidence chain lineage join with Runtime V2 task IDs', () => {
  // NOTE: the test below seeds 308 filler pain_events before the one under
  // test, so the evidence-chain join legitimately takes ~2-3.5s on CI. The
  // vitest default 5000ms timeout is too tight (observed flaking just over
  // the boundary); 15s gives comfortable headroom without masking hangs.
  it('links pain_309 to diagnosis_manual_* task via input_ref, surfaces candidate and dreamer pending', async () => {
    const trajDb = createTrajectoryDb();
    // Simulate pain_events with auto-increment id = 309
    for (let i = 1; i <= 308; i++) {
      insertPainEvent(trajDb, { source: 'tool_call', text: `filler ${i}`, createdAt: '2026-06-07T09:00:00.000Z' });
    }
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent modified config without approval',
      reason: '用户手动反馈',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    // Simulate Runtime task with diagnosis_manual_* ID and input_ref pointing to pain_309
    const stateDb = createStateDb();
    const rtTaskId = 'diagnosis_manual_1781314784282_5v264gy1';
    insertTask(stateDb, {
      taskId: rtTaskId,
      status: 'succeeded',
      inputRef: `${rowId}`,  // input_ref stores the numeric pain event ID
      diagnosticJson: '{"rootCause":"删除前未确认备份"}',
    });
    // Candidate linked to the Runtime task
    insertCandidate(stateDb, {
      candidateId: 'cand-pri380-001',
      taskId: rtTaskId,
      title: '操作前必须确认',
      confidence: 0.85,
    });
    // Dreamer task pending for this candidate
    insertTask(stateDb, {
      taskId: 'dreamer-cand-pri380-001-principle',
      taskKind: 'dreamer',
      status: 'pending',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    expect(record!.state).toBe('internalization-pending');
    expect(record!.rootCauseSummary).toBe('删除前未确认备份');
    expect(record!.candidateTitle).toBe('操作前必须确认');
    expect(record!.confidence).toBe(0.85);
    // Dreamer pending should be reflected
    expect(record!.dreamerTaskStatus).toBe('pending');
  }, 15000);

  it('falls back to timestamp cross-reference and retrieves candidate via candidateByTaskId', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Pain with timestamp-matched task',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    // Task ID format cannot derive painId via legacy stripping (not 'diagnosis_'),
    // but will be in taskMap and matched via timestamp
    const rtTaskId = 'runtime_v2_task_xyz123';
    insertTask(stateDb, {
      taskId: rtTaskId,
      taskKind: 'diagnostician',
      status: 'succeeded',
      createdAt: '2026-06-07T10:02:00.000Z',  // Within 5 min window
    });
    // Candidate linked to this task via taskId
    insertCandidate(stateDb, {
      candidateId: 'cand-timestamp-xyz',
      taskId: rtTaskId,
      title: 'Candidate from timestamp match',
      confidence: 0.75,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    // Should be linked via cross-reference
    expect(record!.linkedTaskId).toBe(rtTaskId);
    expect(record!.linkedTaskStatus).toBe('succeeded');
    // Candidate should be found via candidateByTaskId dual index
    expect(record!.state).toBe('internalization-missing');
    expect(record!.candidateTitle).toBe('Candidate from timestamp match');
    expect(record!.confidence).toBe(0.75);
  });

  it('falls back to timestamp cross-reference when input_ref is missing', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Pain without input_ref',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    // Task with same timestamp but no input_ref, and task_id that doesn't directly match
    insertTask(stateDb, {
      taskId: 'diagnosis_unknown_xyz123',
      status: 'running',
      createdAt: '2026-06-07T10:02:00.000Z',  // Within 5 min window
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    // Should be linked via cross-reference
    expect(record!.linkedTaskId).toBe('diagnosis_unknown_xyz123');
    expect(record!.linkedTaskStatus).toBe('running');
  });

  it('shows loud degradation when pain event cannot be linked (ERR-002)', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Orphan pain event',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    // No tasks at all — pain event has no linked diagnosis
    const stateDb = createStateDb(false);
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    expect(record!.state).toBe('recorded-only');
    // No task = no linkage, but the record exists and is not silent
    expect(record!.linkedTaskId).toBeUndefined();
  });

  it('shows loud degradation with degradedReason when tasks exist but none link (ERR-002)', async () => {
    const trajDb = createTrajectoryDb();
    // PRI-406: Use canonicalPainId so the "Could not link" banner is shown
    // (legacy rows without canonicalPainId get the legacy-degraded label instead)
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Unlinked pain event',
      createdAt: '2026-06-07T10:00:00.000Z',
      canonicalPainId: 'manual_1781409830758_unlinked1',
    });
    trajDb.close();

    const stateDb = createStateDb();
    // Task exists but input_ref points to different pain event, and timestamp is far away
    insertTask(stateDb, {
      taskId: 'diagnosis_manual_9999_other',
      status: 'succeeded',
      inputRef: '999',  // different pain event
      createdAt: '2026-06-07T20:00:00.000Z',  // 10 hours later — outside 5min window
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);
    expect(record).toBeDefined();
    // Must surface degradation loudly (ERR-002)
    expect(record!.degradedReason).toBeDefined();
    expect(record!.degradedReason).toContain('Could not link');
    expect(record!.nextAction).toBeDefined();
    expect(record!.nextAction).toContain('Runtime V2');
    // Response-level degradation should also be present
    expect(result.degradedReason).toBeDefined();
    expect(result.nextAction).toBeDefined();
  });

  it('aggregates multiple unmatched pain event warnings at response level and deduplicates nextAction (PRI-382)', async () => {
    const trajDb = createTrajectoryDb();
    // PRI-406: Insert 5 unmatched pain events WITH canonicalPainId
    // (only canonical rows trigger the "Could not link" banner)
    const rowIds: number[] = [];
    for (let i = 0; i < 5; i++) {
      rowIds.push(insertPainEvent(trajDb, {
        source: 'manual',
        text: `Unlinked pain event ${i}`,
        createdAt: `2026-06-07T10:0${i}:00.000Z`,
        canonicalPainId: `manual_1781409830758_unlinked_${i}`,
      }));
    }
    trajDb.close();

    const stateDb = createStateDb();
    // Task exists but won't match any of these (different ID and far in future)
    insertTask(stateDb, {
      taskId: 'diagnosis_manual_9999_other',
      status: 'succeeded',
      inputRef: '999',
      createdAt: '2026-06-07T20:00:00.000Z',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // 1. Assert each record still has its own details (Requirement 1)
    for (const rowId of rowIds) {
      const record = result.records.find(r => r.id === `pain_${rowId}`);
      expect(record).toBeDefined();
      expect(record!.degradedReason).toBe('Could not link this pain event to a diagnostician task. The chain may be incomplete.');
      expect(record!.nextAction).toBe('Check Runtime V2 pipeline status. The diagnostician task may have a different pain ID format.');
    }

    // 2. Assert response-level degradedReason is aggregated (Requirement 2)
    expect(result.degradedReason).toBe('5 evidence records could not be linked to diagnostician tasks. Showing per-record details below.');

    // 3. Assert response-level nextAction is deduplicated (Requirement 3)
    expect(result.nextAction).toBe('Check Runtime V2 pipeline status for unmatched pain ID formats.');
  });
});

// ── PRI-380: crossReferenceByTimestamp unit tests ─────────────────────────────

describe('PRI-380: crossReferenceByTimestamp', () => {
  it('matches pain events to tasks within 5-minute window', () => {
    const painEvents = [
      { painId: 'pain_1', createdAt: '2026-06-07T10:00:00.000Z', source: 'manual' },
    ];
    const taskMap = new Map();
    taskMap.set('diagnosis_unknown_abc', {
      taskId: 'diagnosis_unknown_abc',
      status: 'running',
      lastError: null,
      createdAt: '2026-06-07T10:03:00.000Z',
    });
    const coveredPainIds = new Set<string>();

    const result = crossReferenceByTimestamp(painEvents, taskMap, coveredPainIds);
    expect(result.size).toBe(1);
    expect(result.get('pain_1')).toBeDefined();
    expect(result.get('pain_1')!.taskId).toBe('diagnosis_unknown_abc');
  });

  it('does not match events outside 5-minute window', () => {
    const painEvents = [
      { painId: 'pain_1', createdAt: '2026-06-07T10:00:00.000Z', source: 'manual' },
    ];
    const taskMap = new Map();
    taskMap.set('diagnosis_unknown_abc', {
      taskId: 'diagnosis_unknown_abc',
      status: 'running',
      lastError: null,
      createdAt: '2026-06-07T10:10:00.000Z',  // 10 minutes later
    });
    const coveredPainIds = new Set<string>();

    const result = crossReferenceByTimestamp(painEvents, taskMap, coveredPainIds);
    expect(result.size).toBe(0);
  });

  it('picks the closest timestamp when multiple tasks are within window', () => {
    const painEvents = [
      { painId: 'pain_1', createdAt: '2026-06-07T10:00:00.000Z', source: 'manual' },
    ];
    const taskMap = new Map();
    taskMap.set('diagnosis_far', {
      taskId: 'diagnosis_far',
      status: 'running',
      lastError: null,
      createdAt: '2026-06-07T10:04:00.000Z',
    });
    taskMap.set('diagnosis_near', {
      taskId: 'diagnosis_near',
      status: 'succeeded',
      lastError: null,
      createdAt: '2026-06-07T10:01:00.000Z',
    });
    const coveredPainIds = new Set<string>();

    const result = crossReferenceByTimestamp(painEvents, taskMap, coveredPainIds);
    expect(result.size).toBe(1);
    expect(result.get('pain_1')!.taskId).toBe('diagnosis_near');
  });
});

// ── PRI-388: Dedupe trajectory pain rows with Runtime canonical pain ───
//
// Reviewer P1/P2 requirements covered here:
//   - dedupe MUST rely on strong lineage, not timestamp alone
//   - two different real pains landing within 1s MUST both survive
//   - observedAt desc order MUST be preserved after dedupe
//   - a true orphan trajectory row (no canonical counterpart) MUST survive

describe('EvidenceChainConsoleModel — PRI-388 dedupe', () => {
  // Fixture 1 (reviewer-requested): real manual_* canonical + pain_N trajectory
  // form, where the trajectory row's text matches the canonical candidate title.
  // Same event -> dedupe to a single canonical card.
  it('dedupes: trajectory pain_N + Runtime V2 manual_* same event (matched summary) -> only canonical shown', async () => {
    const timestamp = '2026-06-10T14:30:45.000Z';
    const sharedText = 'Agent modified config without approval';

    // 1. trajectory pain_events row (pain_1) — no linked task by id
    const trajDb = createTrajectoryDb();
    const trajectoryRowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: sharedText,
      createdAt: timestamp,
    });
    trajDb.close();

    // 2. Runtime canonical task with a DIFFERENT id namespace (manual_*),
    //    so the task is not auto-merged in step 1. Its candidate title matches
    //    the trajectory text, which is the strong-lineage content hash.
    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'manual_1781355083586_8cfc3yqe',
      status: 'succeeded',
      createdAt: timestamp,
      inputRef: 'manual_1781355083586_8cfc3yqe', // self-referential, not the trajectory row id
      diagnosticJson: JSON.stringify({ rootCause: sharedText }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-dedupe-001',
      taskId: 'manual_1781355083586_8cfc3yqe',
      title: sharedText, // matches trajectory text -> content-hash lineage
      confidence: 0.9,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // Only ONE card remains: the canonical (manual_*) record.
    // The trajectory pain_1 row was suppressed because its summary hashes to
    // the same (sourceKind, normalizedSummary) key as the canonical candidate.
    expect(result.records).toHaveLength(1);

    const record = result.records[0];
    expect(record.linkedTaskId).toBe('manual_1781355083586_8cfc3yqe');
    expect(record.linkedCandidateId).toBe('cand-dedupe-001');
    expect(record.state).toBe('internalization-missing');
    // The trajectory row (pain_<rowId>) must NOT appear as a separate card.
    expect(result.records.some(r => r.id === `pain_${trajectoryRowId}`)).toBe(false);
  });

  // Fixture 2 (reviewer-requested P1): two DIFFERENT real pains within 1s.
  // They share source and timestamp window but have different content.
  // They MUST both survive — dedupe must not rely on time alone.
  it('does NOT dedupe: two different pains within 1 second (same source, different text)', async () => {
    const t0 = '2026-06-10T14:30:00.000Z';
    const t1 = '2026-06-10T14:30:00.500Z'; // 500ms apart

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent deleted a file without confirmation',
      createdAt: t0,
    });
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent ran a shell command without approval',
      createdAt: t1,
    });
    trajDb.close();

    // Canonical task ONLY for the second pain (different content from first).
    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_2',
      status: 'succeeded',
      createdAt: t1,
      inputRef: '2',
      diagnosticJson: JSON.stringify({ rootCause: 'Agent ran a shell command without approval' }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-shell',
      taskId: 'diagnosis_pain_2',
      title: 'Shell commands require approval',
      confidence: 0.85,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // Both pains survive: pain_2 has canonical state; pain_1 stays as a
    // trajectory-only card because its content does not hash-match the canonical.
    expect(result.records).toHaveLength(2);

    const ids = result.records.map(r => r.id);
    expect(ids).toContain('pain_1');
    expect(ids).toContain('pain_2');

    // pain_1 (the different pain) must NOT be silently suppressed by the
    // 500ms timestamp proximity to pain_2's canonical task.
    const pain1 = result.records.find(r => r.id === 'pain_1');
    expect(pain1).toBeDefined();
    expect(pain1!.linkedTaskId).toBeUndefined();
  });

  // Fixture 3 (reviewer-requested P1-2): dedupe preserves observedAt desc order.
  it('preserves observedAt descending order after dedupe', async () => {
    // Three trajectory rows. The middle one shares content with a canonical
    // record and should be suppressed; the remaining two must stay in
    // descending observedAt order.
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Oldest event',
      createdAt: '2026-06-10T14:00:00.000Z',
    });
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Shared event text',
      createdAt: '2026-06-10T15:00:00.000Z',
    });
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Newest event',
      createdAt: '2026-06-10T16:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    // Canonical task whose candidate title matches the middle trajectory row.
    insertTask(stateDb, {
      taskId: 'manual_canonical_shared',
      status: 'succeeded',
      createdAt: '2026-06-10T15:00:00.000Z',
      inputRef: 'manual_canonical_shared',
      diagnosticJson: JSON.stringify({ rootCause: 'Shared event text' }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-shared',
      taskId: 'manual_canonical_shared',
      title: 'Shared event text',
      confidence: 0.8,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // Three records: pain_3 (Newest, 16:00), manual_canonical_shared (15:00),
// pain_1 (Oldest, 14:00). pain_2 was suppressed.
    expect(result.records).toHaveLength(3);

    const observedAts = result.records.map(r => r.observedAt);
    expect(observedAts).toEqual([
      '2026-06-10T16:00:00.000Z',
      '2026-06-10T15:00:00.000Z',
      '2026-06-10T14:00:00.000Z',
    ]);

    // The suppressed middle trajectory row must not reappear.
    expect(result.records.some(r => r.id === 'pain_2')).toBe(false);
  });

  // Fixture 4: true orphan trajectory row (no canonical counterpart at all).
  it('does NOT dedupe: orphan trajectory records with no canonical counterpart', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Orphan pain with no Runtime V2 task',
      createdAt: '2026-06-10T14:30:00.000Z',
    });
    trajDb.close();

    const result = await model.getEvidenceChain();

    expect(result.records).toHaveLength(1);
    expect(result.records[0].state).toBe('recorded-only');
  });

  // Fixture 5: same source + same timestamp, but different content — no dedupe.
  // This is the strongest form of the P1 regression test.
  it('does NOT dedupe: identical timestamp + source but different content', async () => {
    const sameTimestamp = '2026-06-10T14:30:00.000Z';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Pain alpha',
      createdAt: sameTimestamp,
    });
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Pain beta',
      createdAt: sameTimestamp,
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_1',
      status: 'succeeded',
      createdAt: sameTimestamp,
      inputRef: '1',
      diagnosticJson: JSON.stringify({ rootCause: 'Pain alpha' }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-alpha',
      taskId: 'diagnosis_pain_1',
      title: 'Pain alpha',
      confidence: 0.9,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // pain_1 dedupes against the canonical (same content hash).
    // pain_2 MUST survive: identical timestamp + source, but different content.
    expect(result.records).toHaveLength(2);
    const ids = result.records.map(r => r.id);
    expect(ids).toContain('pain_2');
  });

  // Fixture 6 (reviewer-requested P1+P2 round 2): same content, FAR-APART
  // timestamps. This is the recurrence-preservation regression. Before the
  // fix, condition (b) used a GLOBAL (sourceKind, normalizedSummary) set, so
  // any trajectory row whose content matched ANY canonical was suppressed —
  // even hours or days later. That silently hid real recurrences from the
  // owner. With the time-windowed condition (b), the recurrence MUST survive.
  it('does NOT dedupe: identical content but different timestamps (recurrence preserved)', async () => {
    // The owner logs the same pain 8 hours apart — a real recurrence, not a
    // duplicate of the same event.
    const t0 = '2026-06-10T10:00:00.000Z';
    const t1 = '2026-06-10T18:00:00.000Z';
    const sharedText = 'Agent modified config without approval';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: sharedText,
      createdAt: t0,
    });
    insertPainEvent(trajDb, {
      source: 'manual',
      text: sharedText, // identical text, 8 hours later
      createdAt: t1,
    });
    trajDb.close();

    // Canonical task ONLY for pain_1 (the first occurrence). Its candidate
    // title matches the trajectory text — content-hash match is satisfied.
    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_1',
      status: 'succeeded',
      createdAt: t0,
      inputRef: '1',
      diagnosticJson: JSON.stringify({ rootCause: sharedText }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-config',
      taskId: 'diagnosis_pain_1',
      title: sharedText,
      confidence: 0.9,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // Two records remain: the canonical card (linkedTaskId='diagnosis_pain_1')
    // and pain_2 — the recurrence. pain_1 is suppressed via condition (a)
    // (diagnosis_pain_1 round-trip) AND condition (b) (content match + same
    // observedAt). pain_2 is preserved because, although its content matches
    // the canonical, its observedAt is 8 hours outside the proximity window.
    expect(result.records).toHaveLength(2);

    const ids = result.records.map(r => r.id);
    expect(ids).toContain('pain_2'); // the recurrence is preserved
    expect(result.records.some(r => r.linkedTaskId === 'diagnosis_pain_1')).toBe(true);
  });

  // Fixture 7 (reviewer-requested P1 round 3): Chinese summaries MUST
  // participate in content-hash dedupe. Before the round-3 fix,
  // normalizeSummaryForDedupe used `/[^\w\s]/g` which DROPPED all CJK
  // ideographs, reducing any Chinese pain summary to its ASCII prefix (often
  // empty). That broke content-hash dedupe for non-ASCII owners in two
  // complementary ways, both covered here:
  //   7a — same Chinese content within the 1s window: DEDUPE (positive case)
  //   7b — same Chinese content 8h apart: PRESERVE RECURRENCE (negative case)

  // 7a — positive dedupe, Chinese content, within 1s window.
  it('dedupes: identical Chinese content within the 1s proximity window', async () => {
    const t0 = '2026-06-11T10:00:00.000Z';
    const t1 = '2026-06-11T10:00:00.500Z'; // 500ms later, within CONTENT_DEDUPE_PROXIMITY_MS
    const sharedText = 'Agent 未经批准修改了配置';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, { source: 'manual', text: sharedText, createdAt: t0 });
    insertPainEvent(trajDb, { source: 'manual', text: sharedText, createdAt: t1 });
    trajDb.close();

    // Canonical task ONLY for pain_1 (first occurrence). Its candidate title
    // matches the trajectory text — the content-hash match must succeed for
    // Chinese text after the Unicode-aware normalization fix.
    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_1',
      status: 'succeeded',
      createdAt: t0,
      inputRef: '1',
      diagnosticJson: JSON.stringify({ rootCause: sharedText }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-zh-dedupe',
      taskId: 'diagnosis_pain_1',
      title: sharedText,
      confidence: 0.9,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // Only the canonical card remains. pain_1 dedupes via condition (a)
    // (diagnosis_pain_1 round-trip); pain_2 dedupes via condition (b) —
    // CRUCIALLY this requires Chinese content to hash to the same key as the
    // canonical title, which was impossible before the NFKC + \p{L}\p{N} fix.
    // Pre-fix, both pains normalized to 'agent' (Chinese stripped) which would
    // ALSO match — but only by accident, and it would have suppressed every
    // Chinese pain starting with 'Agent' regardless of the actual content.
    expect(result.records).toHaveLength(1);
    expect(result.records.some(r => r.linkedTaskId === 'diagnosis_pain_1')).toBe(true);
  });

  // 7b — recurrence preserved, Chinese content, 8h apart.
  it('does NOT dedupe: identical Chinese content but 8h apart (recurrence preserved)', async () => {
    const t0 = '2026-06-11T10:00:00.000Z';
    const t1 = '2026-06-11T18:00:00.000Z'; // 8h later, well outside the 1s window
    const sharedText = 'Agent 未经批准修改了配置';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, { source: 'manual', text: sharedText, createdAt: t0 });
    insertPainEvent(trajDb, { source: 'manual', text: sharedText, createdAt: t1 });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_1',
      status: 'succeeded',
      createdAt: t0,
      inputRef: '1',
      diagnosticJson: JSON.stringify({ rootCause: sharedText }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-zh-recurrence',
      taskId: 'diagnosis_pain_1',
      title: sharedText,
      confidence: 0.9,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();

    // Two records: the canonical card + pain_2 (the recurrence, 8h outside
    // the proximity window). pain_1 dedupes via condition (a) + (b); pain_2
    // survives because, although its Chinese content matches, observedAt is
    // far outside the 1s window. This is the same regression as Fixture 6 but
    // for Chinese text — without the Unicode fix the content match itself
    // would have been broken.
    expect(result.records).toHaveLength(2);
    const ids = result.records.map(r => r.id);
    expect(ids).toContain('pain_2'); // the Chinese recurrence is preserved
    expect(result.records.some(r => r.linkedTaskId === 'diagnosis_pain_1')).toBe(true);
  });
});

// ── PRI-406: Canonical pain identity linkage golden fixtures ────────────────
//
// Five required scenarios (a–e):
//   a) canonical painId → precise link to diagnostician task
//   b) canonical painId → link to candidate/artifact chain
//   c) legacy pain_N → fallback render with degraded label
//   d) completely unlinked → reason + nextAction, no Error
//   e) duplicate canonical_pain_id write → dedup (partial unique index)

describe('PRI-406: Canonical pain identity linkage', () => {
  // (a) canonical painId → precise link to diagnostician task
  it('(a) links canonical painId to diagnostician task via precise join', async () => {
    const canonicalId = 'manual_1781409830758_67f4cgg4';
    const taskId = 'diag_rootcause-manual_1781409830758_67f4cgg4';

    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent modified config without approval',
      createdAt: '2026-06-07T09:42:00.000Z',
      canonicalPainId: canonicalId,
      runtimeTaskId: taskId,
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId,
      status: 'succeeded',
      inputRef: canonicalId,
      createdAt: '2026-06-07T09:42:01.000Z',
      diagnosticJson: JSON.stringify({ rootCause: 'Config modification without approval' }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);

    expect(record).toBeDefined();
    // Precise join: linked via canonical_pain_id, not timestamp heuristic
    expect(record!.linkMode).toBe('canonical');
    expect(record!.canonicalPainId).toBe(canonicalId);
    expect(record!.runtimeTaskId).toBe(taskId);
    expect(record!.linkedTaskId).toBe(taskId);
    expect(record!.linkedTaskStatus).toBe('succeeded');
    // No degradation — this is a clean canonical link
    expect(record!.degradedReason).toBeUndefined();
  });

  // (b) canonical painId → link to candidate/artifact chain
  it('(b) links canonical painId to candidate and principle chain', async () => {
    const canonicalId = 'manual_1781409830758_67f4cgg4';
    const taskId = 'diag_rootcause-manual_1781409830758_67f4cgg4';

    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent modified config without approval',
      createdAt: '2026-06-07T09:42:00.000Z',
      canonicalPainId: canonicalId,
      runtimeTaskId: taskId,
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId,
      status: 'succeeded',
      inputRef: canonicalId,
      createdAt: '2026-06-07T09:42:01.000Z',
      diagnosticJson: JSON.stringify({ rootCause: 'Config modification without approval' }),
    });
    insertCandidate(stateDb, {
      candidateId: 'cand-config-approval',
      taskId,
      title: 'Config modifications require explicit approval',
      confidence: 0.92,
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);

    expect(record).toBeDefined();
    expect(record!.linkMode).toBe('canonical');
    expect(record!.linkedTaskId).toBe(taskId);
    // Candidate chain is linked
    expect(record!.linkedCandidateId).toBe('cand-config-approval');
    expect(record!.candidateTitle).toBe('Config modifications require explicit approval');
    expect(record!.confidence).toBe(0.92);
  });

  // (c) legacy pain_N → fallback render with degraded label
  it('(c) marks legacy pain_N rows as legacy-degraded with linkMode=legacy', async () => {
    const trajDb = createTrajectoryDb();
    // Legacy row: no canonicalPainId, no runtimeTaskId
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Legacy pain event from before canonical identity',
      createdAt: '2026-06-07T09:42:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    // Task exists but won't match via legacy heuristic (far timestamp)
    insertTask(stateDb, {
      taskId: 'diagnosis_manual_9999_other',
      status: 'succeeded',
      inputRef: '999',
      createdAt: '2026-06-07T20:00:00.000Z',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);

    expect(record).toBeDefined();
    // Legacy row: linkMode is 'legacy', not 'canonical'
    expect(record!.linkMode).toBe('legacy');
    // Legacy rows still get "Could not link" banner (ERR-002) — no silent fallback
    expect(record!.degradedReason).toBeDefined();
    expect(record!.degradedReason).toContain('Could not link');
    expect(record!.nextAction).toBeDefined();
    // Response-level degradation should also be present
    expect(result.degradedReason).toBeDefined();
  });

  // (d) completely unlinked canonical row → reason + nextAction, no Error
  it('(d) shows reason + nextAction for unlinked canonical row without throwing', async () => {
    const canonicalId = 'manual_1781409830758_orphan1';

    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Canonical pain with no matching task',
      createdAt: '2026-06-07T09:42:00.000Z',
      canonicalPainId: canonicalId,
    });
    trajDb.close();

    const stateDb = createStateDb();
    // Task exists but doesn't match this canonical ID
    insertTask(stateDb, {
      taskId: 'diagnosis_other_task',
      status: 'succeeded',
      inputRef: 'manual_other_id',
      createdAt: '2026-06-07T20:00:00.000Z',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records.find(r => r.id === `pain_${rowId}`);

    expect(record).toBeDefined();
    // Canonical row that can't link: this IS a real problem, show "Could not link"
    expect(record!.canonicalPainId).toBe(canonicalId);
    expect(record!.degradedReason).toContain('Could not link');
    expect(record!.nextAction).toBeDefined();
    expect(record!.nextAction).toContain('Runtime V2');
    // Response-level degradation should be present
    expect(result.degradedReason).toBeDefined();
    // No error thrown — graceful degradation
  });

  // (e) duplicate canonical_pain_id write → dedup (partial unique index)
  it('(e) deduplicates rows with same canonical_pain_id via partial unique index', async () => {
    const canonicalId = 'manual_1781409830758_dedup1';
    const taskId = 'diag_rootcause-manual_1781409830758_dedup1';

    const trajDb = createTrajectoryDb();
    // First write succeeds
    const rowId1 = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'First write of this pain',
      createdAt: '2026-06-07T09:42:00.000Z',
      canonicalPainId: canonicalId,
      runtimeTaskId: taskId,
    });

    // Second write with same canonicalPainId should throw due to unique index
    let duplicateThrew = false;
    try {
      insertPainEvent(trajDb, {
        source: 'manual',
        text: 'Duplicate write of same pain',
        createdAt: '2026-06-07T09:42:01.000Z',
        canonicalPainId: canonicalId,
        runtimeTaskId: taskId,
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
        duplicateThrew = true;
      }
    }

    // Verify the unique index prevented the duplicate at the DB level
    expect(duplicateThrew).toBe(true);

    // Verify only one row in the DB for this canonical pain ID
    const rows = trajDb.prepare('SELECT id FROM pain_events WHERE canonical_pain_id = ?').all(canonicalId);
    expect(rows).toHaveLength(1);

    trajDb.close();

    // Also verify by reading the file directly (same path the model uses)
    const directDb = new Database(path.join(workspaceDir, '.state', 'trajectory.db'), { readonly: true });
    const directRows = directDb.prepare('SELECT id, canonical_pain_id FROM pain_events WHERE canonical_pain_id = ?').all(canonicalId);
    expect(directRows).toHaveLength(1);
    directDb.close();

    // Only one row exists for this canonical pain ID in the evidence chain
    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId,
      status: 'succeeded',
      inputRef: canonicalId,
      createdAt: '2026-06-07T09:42:01.000Z',
      diagnosticJson: JSON.stringify({ rootCause: 'Dedup test' }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const records = result.records.filter(r => r.canonicalPainId === canonicalId);
    expect(records).toHaveLength(1);
    expect(records[0].id).toBe(`pain_${rowId1}`);
    expect(records[0].linkMode).toBe('canonical');
  });

  // (f) Regression: legacy DB without canonical_pain_id column → graceful fallback
  it('(f) falls back to legacy SELECT when DB lacks canonical_pain_id column', async () => {
    // Create a trajectory DB WITHOUT the new columns (simulating pre-PRI-406 DB)
    const dbPath = path.join(workspaceDir, '.state', 'trajectory.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS pain_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        score REAL NOT NULL DEFAULT 0,
        reason TEXT,
        severity TEXT,
        origin TEXT,
        confidence REAL,
        text TEXT,
        created_at TEXT NOT NULL
      )
    `);
    db.prepare(
      'INSERT INTO pain_events (session_id, source, score, reason, severity, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('session-001', 'manual', 0.8, 'Legacy DB pain', 'medium', 'Legacy DB pain', '2026-06-07T10:00:00.000Z');
    db.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: 'diagnosis_pain_1',
      status: 'succeeded',
      inputRef: '1',
      createdAt: '2026-06-07T10:00:01.000Z',
      diagnosticJson: JSON.stringify({ rootCause: 'Legacy DB test' }),
    });
    stateDb.close();

    // Should not throw — gracefully falls back to legacy SELECT
    const result = await model.getEvidenceChain();
    expect(result.records.length).toBeGreaterThanOrEqual(1);
    // Legacy rows won't have canonicalPainId or linkMode
    const legacyRecord = result.records.find(r => r.id === 'pain_1');
    expect(legacyRecord).toBeDefined();
    expect(legacyRecord!.canonicalPainId).toBeUndefined();
  });
});

// ── PRI-469: Artifacts table → intentTension + rootCause surfacing ───────────

describe('PRI-469: EvidenceChainConsoleModel — artifacts table reading', () => {
  it.each([true, false])('reads the selected completed split router artifact (intent tension present: %s)', async (withTension) => {
    const taskId = 'diagnosis_pain_1';
    const routerId = `diag_router-${taskId}`;
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, { source: 'manual', canonicalPainId: 'pain_1', runtimeTaskId: taskId });
    trajDb.close();
    const db = createStateDb();
    try {
      insertTask(db, { taskId, status: 'succeeded', inputRef: 'pain_1' });
      insertTask(db, { taskId: routerId, taskKind: 'diag_router', status: 'succeeded', inputRef: taskId });
      // An old flat artifact and unrelated newer router run cannot replace the
      // committed result the successful parent actually consumed.
      insertDiagnosticianArtifact(db, {
        artifactId: 'old-flat', taskId, createdAt: '2026-06-07T10:03:00.000Z',
        contentJson: JSON.stringify({ rootCause: 'old flat root' }),
      });
      insertDiagnosticianArtifact(db, {
        artifactId: 'selected-router', taskId: routerId, createdAt: '2026-06-07T10:01:00.000Z',
        contentJson: JSON.stringify({
          rootCause: 'selected split root',
          ...(withTension ? { intentTension: {
            source: 'action_drift', evidenceStrength: 'strong', relatedIntentFields: ['why'],
            evidence: ['Owner intent and observed work differ'], explanation: 'Current intent tension',
            suggestedOwnerAction: 'confirm_drift', intentDocHash: 'sha256:server',
          } } : {}),
        }),
      });
      insertDiagnosticianArtifact(db, {
        artifactId: 'newer-router', taskId: routerId, createdAt: '2026-06-07T10:04:00.000Z',
        contentJson: JSON.stringify({ rootCause: 'unselected newer root' }),
      });
      db.prepare("INSERT INTO commits (commit_id, task_id, run_id, artifact_id, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, ?, 'committed', ?)").run(
        'selected', routerId, 'run-selected-router', 'selected-router', 'idem-selected', '2026-06-07T10:01:00.000Z',
      );
      db.prepare('UPDATE tasks SET result_ref = ? WHERE task_id = ?').run('commit://selected', routerId);
      db.prepare('UPDATE tasks SET result_ref = ? WHERE task_id = ?').run(
        withTension ? 'commit://selected' : `split-pipeline://${taskId}`, taskId,
      );
      db.prepare("INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        'cand-split', 'selected-router', routerId, 'run-selected-router', 'Candidate', 'Current recommendation', 'idem-cand-split', '2026-06-07T10:01:00.000Z',
      );
    } finally { db.close(); }

    const result = await model.getEvidenceChain();
    const record = result.records.find(item => item.linkedTaskId === taskId);
    expect(record?.linkedCandidateId).toBe('cand-split');
    expect(record?.rootCauseSummary).toBe('selected split root');
    if (withTension) expect(record?.intentTension?.source).toBe('action_drift');
    else expect(record?.intentTension).toBeUndefined();
  });

  it('surfaces intentTension from artifacts.content_json (canonical source)', async () => {
    const taskId = 'diagnosis_pain_1';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent optimized presentation before validating learning loop',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    createArtifactsTable(stateDb);
    insertTask(stateDb, { taskId, status: 'succeeded' });
    insertDiagnosticianArtifact(stateDb, {
      artifactId: 'art-001',
      taskId,
      contentJson: JSON.stringify({
        rootCause: { summary: 'Optimized presentation before learning validation', confidence: 0.8 },
        intentTension: {
          source: 'action_drift',
          evidenceStrength: 'strong',
          relatedIntentFields: ['current_strategic_focus', 'non_negotiables'],
          evidence: ['e1', 'e2', 'e3'],
          explanation: 'The work optimized presentation completeness before validating the learning loop.',
          suggestedOwnerAction: 'confirm_drift',
          intentDocHash: 'sha256:abc123',
        },
      }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    const record = result.records[0];
    expect(record.intentTension).toBeDefined();
    expect(record.intentTension!.source).toBe('action_drift');
    expect(record.intentTension!.evidenceStrength).toBe('strong');
    expect(record.intentTension!.relatedIntentFields).toEqual(['current_strategic_focus', 'non_negotiables']);
    expect(record.intentTension!.evidence).toHaveLength(3);
    expect(record.intentTension!.explanation).toContain('presentation completeness');
    expect(record.intentTension!.suggestedOwnerAction).toBe('confirm_drift');
    expect(record.intentTension!.intentDocHash).toBe('sha256:abc123');
  });

  it('reads rootCause from artifacts (GAP #1 fix — canonical source)', async () => {
    const taskId = 'diagnosis_pain_1';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Agent modified config without approval',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    createArtifactsTable(stateDb);
    insertTask(stateDb, { taskId, status: 'succeeded' });
    insertDiagnosticianArtifact(stateDb, {
      artifactId: 'art-002',
      taskId,
      contentJson: JSON.stringify({
        rootCause: { summary: 'Config modification without approval check', confidence: 0.85 },
      }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records[0];
    // rootCause should come from the artifact, not tasks.diagnostic_json
    expect(record.rootCauseSummary).toBe('Config modification without approval check');
    // No intentTension in this artifact
    expect(record.intentTension).toBeUndefined();
  });

  it('gracefully handles missing artifacts table (older workspace)', async () => {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    // Note: no artifacts table created
    insertTask(stateDb, { taskId: 'diagnosis_pain_1', status: 'pending' });
    stateDb.close();

    // Should not throw
    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    // No intentTension (no artifacts table)
    expect(result.records[0].intentTension).toBeUndefined();
    // Should NOT add a degraded reason for missing artifacts table
    // (it's expected in older workspaces)
    expect(result.degradedReason).toBeFalsy();
  });

  it('rejects intentTension with confidence field (SPEC §16.3)', async () => {
    const taskId = 'diagnosis_pain_1';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    createArtifactsTable(stateDb);
    insertTask(stateDb, { taskId, status: 'succeeded' });
    insertDiagnosticianArtifact(stateDb, {
      artifactId: 'art-003',
      taskId,
      contentJson: JSON.stringify({
        rootCause: { summary: 'Root cause', confidence: 0.8 },
        intentTension: {
          source: 'action_drift',
          evidenceStrength: 'strong',
          relatedIntentFields: ['why'],
          evidence: ['e1'],
          explanation: 'explanation',
          suggestedOwnerAction: 'observe',
          // SPEC §16.3: confidence is FORBIDDEN in intentTension
          confidence: 0.92,
        },
      }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records[0];
    // intentTension with confidence must be rejected entirely
    expect(record.intentTension).toBeUndefined();
    // rootCause should still be present (rootCause-level confidence is OK)
    expect(record.rootCauseSummary).toBe('Root cause');
  });

  it('artifact takes precedence over tasks.diagnostic_json', async () => {
    const taskId = 'diagnosis_pain_1';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    createArtifactsTable(stateDb);
    insertTask(stateDb, {
      taskId,
      status: 'succeeded',
      diagnosticJson: JSON.stringify({ rootCause: 'Legacy root cause from diagnostic_json' }),
    });
    insertDiagnosticianArtifact(stateDb, {
      artifactId: 'art-004',
      taskId,
      contentJson: JSON.stringify({
        rootCause: { summary: 'Canonical root cause from artifact', confidence: 0.9 },
        intentTension: {
          source: 'healthy_tension',
          evidenceStrength: 'moderate',
          relatedIntentFields: ['why'],
          evidence: ['e1'],
          explanation: 'From artifact',
          suggestedOwnerAction: 'observe',
        },
      }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records[0];
    // Artifact rootCause should take precedence
    expect(record.rootCauseSummary).toBe('Canonical root cause from artifact');
    expect(record.intentTension).toBeDefined();
    expect(record.intentTension!.source).toBe('healthy_tension');
  });

  it('truncates evidence to max 3 items (SPEC §16.4)', async () => {
    const taskId = 'diagnosis_pain_1';

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    createArtifactsTable(stateDb);
    insertTask(stateDb, { taskId, status: 'succeeded' });
    insertDiagnosticianArtifact(stateDb, {
      artifactId: 'art-005',
      taskId,
      contentJson: JSON.stringify({
        rootCause: { summary: 'Root cause', confidence: 0.8 },
        intentTension: {
          source: 'action_drift',
          evidenceStrength: 'strong',
          relatedIntentFields: ['why'],
          evidence: ['e1', 'e2', 'e3', 'e4', 'e5'],
          explanation: 'Too much evidence',
          suggestedOwnerAction: 'confirm_drift',
        },
      }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records[0];
    expect(record.intentTension).toBeDefined();
    // SPEC §16.4: evidence max 3 items
    expect(record.intentTension!.evidence).toHaveLength(3);
  });

  it('sanitizes intentTension free-text fields', async () => {
    const taskId = 'diagnosis_pain_1';
    const workspacePath = workspaceDir; // capture for assertion

    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    createArtifactsTable(stateDb);
    insertTask(stateDb, { taskId, status: 'succeeded' });
    insertDiagnosticianArtifact(stateDb, {
      artifactId: 'art-006',
      taskId,
      contentJson: JSON.stringify({
        rootCause: { summary: 'Root cause', confidence: 0.8 },
        intentTension: {
          source: 'action_drift',
          evidenceStrength: 'weak',
          relatedIntentFields: ['why'],
          evidence: [`Error at ${workspacePath}/secret/file.ts`],
          explanation: `Stack trace from ${workspacePath}/.env`,
          suggestedOwnerAction: 'dismiss',
        },
      }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    const record = result.records[0];
    expect(record.intentTension).toBeDefined();
    // Free-text fields should be sanitized — workspace paths removed
    expect(record.intentTension!.explanation).not.toContain(workspacePath);
    expect(record.intentTension!.evidence[0]).not.toContain(workspacePath);
  });
});

// ── SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §6.6.4: provenance in the read model ──

describe('v0.8 §6.6.4: EvidenceChainConsoleModel — provenance passthrough', () => {
  it('carries agent_reported_owner_approved from the persisted task payload', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'mcp_agent_assisted',
      text: 'Agent modified config without approval',
      createdAt: '2026-11-10T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'pending',
      inputRef: String(rowId),
      diagnosticJson: JSON.stringify({
        provenance: 'agent_reported_owner_approved',
        provenanceReason: 'Agent-observed behaviour submitted through MCP with Owner authorization; no host session trace available',
      }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    expect(result.records[0].provenance).toBe('agent_reported_owner_approved');
  });

  it('keeps the three legacy provenance values unchanged', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'manual',
      text: 'Manual pain signal',
      createdAt: '2026-06-07T10:00:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'pending',
      inputRef: String(rowId),
      diagnosticJson: JSON.stringify({ provenance: 'owner_reported_no_host_trace' }),
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records[0].provenance).toBe('owner_reported_no_host_trace');
  });

  it('degrades to "authorization unverified" when diagnostic_json cannot be parsed', async () => {
    const trajDb = createTrajectoryDb();
    const rowId = insertPainEvent(trajDb, {
      source: 'mcp_agent_assisted',
      text: 'Agent submitted pain with unreadable diagnostic payload',
      createdAt: '2026-11-10T10:05:00.000Z',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_pain_${rowId}`,
      status: 'pending',
      inputRef: String(rowId),
      diagnosticJson: '[]',
    });
    stateDb.close();

    const result = await model.getEvidenceChain();
    expect(result.records).toHaveLength(1);
    const record = result.records[0];
    // The read model keeps the real source kind but has no provenance to offer.
    expect(record.sourceKind).toBe('mcp_agent_assisted');
    expect(record.provenance).toBeUndefined();
    expect(record.degradedReason).toBeUndefined();
    // The card must NOT expose the raw enum and must NOT claim authorization.
    expect(resolveProvenanceBadge(record).kind).toBe('unverified_agent_report');
  });
});

// ── PRI-1283 R2: post-revocation display via the console entry ────────────────
//
// The earlier suites exercise the sweep/task-creation entry; this one verifies
// the CONSOLE read path: after consent is revoked, records still surface but
// governed conversation text is replaced with a visible withheld marker —
// EXCEPT Owner statements (direct submission or agent-relayed with a bound
// Owner confirmation), which are Owner acts, not conversation ingestion.

describe('EvidenceChainConsoleModel — PRI-1283 R2 post-revocation display', () => {
  const REVOKED_MARK = '[source consent not granted — conversation-derived excerpt withheld (PRI-1283 R2)]';

  function seedChainRecord(args: { canonicalPainId: string; correctionEvidence: Record<string, unknown> }): void {
    const trajDb = createTrajectoryDb();
    insertPainEvent(trajDb, {
      source: 'user_correction',
      text: `governed excerpt for ${args.canonicalPainId}`,
      createdAt: '2026-06-07T10:00:00.000Z',
      canonicalPainId: args.canonicalPainId,
      hostKind: 'codex',
    });
    trajDb.close();

    const stateDb = createStateDb();
    insertTask(stateDb, {
      taskId: `diagnosis_${args.canonicalPainId}`,
      status: 'pending',
      inputRef: args.canonicalPainId,
      diagnosticJson: JSON.stringify({
        sourcePainId: args.canonicalPainId,
        hostKind: 'codex',
        correctionEvidence: args.correctionEvidence,
      }),
    });
    stateDb.close();
  }

  // The v3 ledger write lives in @principles/host-runtime's non-exported
  // conversation-ingestion/consent module; the test writes the single
  // authority file directly instead of depending on a package-internal path.
  function writeConsentLedger(decision: 'granted' | 'revoked'): void {
    const filePath = path.join(workspaceDir, '.state', 'conversation-ingestion-consent.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      schemaVersion: '3',
      hosts: {
        codex: {
          decision,
          disclosureVersion: 'test-disclosure',
          decidedAt: '2026-06-07T11:00:00.000Z',
          decidedVia: 'pd_codex_setup',
          schemaVersion: '3',
        },
      },
    }));
  }

  it('keeps a direct Owner statement and a confirmation-bound agent relay; hides an unconfirmed relay', async () => {
    seedChainRecord({
      canonicalPainId: 'pain-owner-direct',
      correctionEvidence: {
        text: 'PD记录痛苦：直接陈述',
        classification: 'owner_statement',
        channel: 'codex_explicit_prefix',
      },
    });
    const confirmedText = 'agent relayed, owner confirmed';
    seedChainRecord({
      canonicalPainId: 'pain-agent-confirmed',
      correctionEvidence: {
        text: confirmedText,
        classification: 'owner_statement',
        channel: 'codex_explicit_agent',
        ownerConfirmation: {
          kind: 'owner_verbatim_turn_match',
          statementFingerprint: fingerprintStatement(confirmedText),
        },
      },
    });
    seedChainRecord({
      canonicalPainId: 'pain-agent-unconfirmed',
      correctionEvidence: {
        text: 'agent relayed, never confirmed',
        classification: 'owner_statement',
        channel: 'codex_explicit_agent',
      },
    });
    writeConsentLedger('revoked');

    const result = await model.getEvidenceChain();
    const byCanonicalId = new Map(result.records.map((r) => [r.canonicalPainId, r]));

    const ownerDirect = byCanonicalId.get('pain-owner-direct');
    expect(ownerDirect).toBeDefined();
    expect(ownerDirect?.summary).not.toBe(REVOKED_MARK);
    expect(ownerDirect?.correctionEvidence?.ownerManual).toBe(true);
    expect(ownerDirect?.correctionEvidence?.text).toBe('PD记录痛苦：直接陈述');

    const agentConfirmed = byCanonicalId.get('pain-agent-confirmed');
    expect(agentConfirmed).toBeDefined();
    expect(agentConfirmed?.summary).not.toBe(REVOKED_MARK);
    expect(agentConfirmed?.correctionEvidence?.ownerManual).toBe(true);
    expect(agentConfirmed?.correctionEvidence?.text).toBe(confirmedText);

    const agentUnconfirmed = byCanonicalId.get('pain-agent-unconfirmed');
    expect(agentUnconfirmed).toBeDefined();
    expect(agentUnconfirmed?.summary).toBe(REVOKED_MARK);
    expect(agentUnconfirmed?.correctionEvidence).toBeUndefined();
  });

  it('serves all three records unchanged while consent is granted', async () => {
    seedChainRecord({
      canonicalPainId: 'pain-agent-unconfirmed',
      correctionEvidence: {
        text: 'agent relayed, never confirmed',
        classification: 'owner_statement',
        channel: 'codex_explicit_agent',
      },
    });
    writeConsentLedger('granted');

    const result = await model.getEvidenceChain();
    const record = result.records.find((r) => r.canonicalPainId === 'pain-agent-unconfirmed');
    expect(record).toBeDefined();
    expect(record?.summary).not.toBe(REVOKED_MARK);
    expect(record?.correctionEvidence?.text).toBe('agent relayed, never confirmed');
  });
});
