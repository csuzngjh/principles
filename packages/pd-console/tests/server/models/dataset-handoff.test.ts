/**
 * SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §10 — the dataset handoff
 * mapping and its CONSUMER CONTRACT. The REAL builder against REAL stores
 * (production schema helpers); the five SPEC negatives (ID 冲突 / 时间错位 /
 * 缺项 / 同源重复 / 测试污染) are pinned against the validator directly, and the
 * builder's self-check (a snapshot that fails its own invariants degrades to
 * empty + a marked generatedAt, never ships broken) is proven with a real
 * corrupted store.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { applyTrajectorySchemaBase, SqliteConnection, SqliteDiagnosticianCommitter } from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { readGovernanceAdmissionCounts } from '@principles/host-runtime';
import { buildDatasetHandoffSnapshot, validateHandoffSnapshot, type HandoffRow, type HandoffSnapshot } from '../../../src/server/models/DatasetHandoffModel.js';

const NOW = new Date('2026-12-29T12:00:00.000Z');
const tempDirs: string[] = [];

function createWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-handoff-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // Windows: SQLite handles may release a beat after close — bounded retry.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
  }
});

function trajectoryDb(workspaceDir: string): Database.Database {
  fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspaceDir)), { recursive: true });
  const db = new Database(resolveTrajectoryDbPath(workspaceDir));
  applyTrajectorySchemaBase(db);
  db.close();
  expect(readGovernanceAdmissionCounts({ workspaceDir }).ok).toBe(true); // converge the admission schema
  return new Database(resolveTrajectoryDbPath(workspaceDir));
}

function stateDb(workspaceDir: string): void {
  const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  conn.getDb();
  conn.close();
}

/** A complete healthy chain for one pain: observation → admission → pain → task → artifact → approval → activation. */
function seedCompleteChain(dir: string, db: Database.Database, label: string, at: string, split = false): string {
  const rollout = db
    .prepare('INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('codex', `rollout-${label}`, `sess-${label}`, at, at);
  db.prepare(
    `INSERT INTO governance_observations (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source_order, source, completeness, observed_at)
     VALUES (?, 'codex', ?, ?, ?, 'user_turn', ?, 1, 'transcript', 'complete', ?)`,
  ).run(Number(rollout.lastInsertRowid), `rollout-${label}`, `sess-${label}`, `turn-${label}`, `obs-${label}`, at);
  const painId = `pain_host_${label}`;
  db.prepare(
    `INSERT INTO governance_signal_admissions (host_kind, logical_observation_key, rollout_identity, root_session_id, signal_kind, decision, canonical_pain_id, created_at, updated_at)
     VALUES ('codex', ?, ?, ?, 'user_correction', 'admitted', ?, ?, ?)`,
  ).run(`obs-${label}`, `rollout-${label}`, `sess-${label}`, painId, at, at);
  db.prepare('INSERT INTO pain_events (session_id, source, score, canonical_pain_id, runtime_task_id, host_kind, created_at) VALUES (?, ?, 1, ?, ?, ?, ?)')
    .run(`sess-${label}`, 'user_correction', painId, `task-${label}`, 'codex', at);

  stateDb(dir);
  const state = new Database(resolveStateDbPath(dir));
  state.prepare("INSERT INTO tasks (task_id, task_kind, status, input_ref, created_at, updated_at) VALUES (?, 'diagnostician', 'completed', ?, ?, ?)").run(`task-${label}`, painId, at, at);
  // One real run per task: the handoff counts attempts from `runs`, and the
  // candidate's source_run_id foreign key requires it to exist.
  state.prepare("INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at) VALUES (?, ?, 'pi-ai', 'completed', ?, ?, ?)").run(`run-${label}`, `task-${label}`, at, at, at);
  if (split) {
    const routerId = `router-${label}`;
    const routerRunId = `router-run-${label}`;
    state.prepare("INSERT INTO tasks (task_id, task_kind, status, input_ref, created_at, updated_at) VALUES (?, 'diag_router', 'succeeded', ?, ?, ?)").run(routerId, `task-${label}`, at, at);
    state.prepare("INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at) VALUES (?, ?, 'pi-ai', 'succeeded', ?, ?, ?)").run(routerRunId, routerId, at, at, at);
    // Both preceding split stages are durable siblings with input_ref=parent,
    // as SplitDiagnosticianRunner.ensureSubTask writes them. One stage retries.
    for (const [kind, attempts] of [['diag_rootcause', 2], ['diag_distiller', 1]] as const) {
      const stage = `${kind}-${label}`;
      state.prepare("INSERT INTO tasks (task_id, task_kind, status, input_ref, created_at, updated_at) VALUES (?, ?, 'succeeded', ?, ?, ?)").run(stage, kind, `task-${label}`, at, at);
      for (let attempt = 1; attempt <= attempts; attempt++) {
        state.prepare("INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at) VALUES (?, ?, 'pi-ai', ?, ?, ?, ?)").run(`${stage}-${attempt}`, stage, attempt === attempts ? 'succeeded' : 'failed', at, at, at);
      }
    }
    // Normal split output writer, not a guessed candidate row. Parent has an
    // unrelated artifact (e.g. earlier diagnostic stage), not its own candidate.
    state.prepare("INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES (?, ?, ?, 'diagnostician_output', '{}', ?)").run(`parent-artifact-${label}`, `run-${label}`, `task-${label}`, at);
    const connection = new SqliteConnection(dir);
    try {
      const committed = new SqliteDiagnosticianCommitter(connection).commitSync({
        taskId: routerId, runId: routerRunId, idempotencyKey: `router-commit-${label}`,
        output: { schemaVersion: 'diagnostician-output-v2', valid: true, diagnosisId: `diagnosis-${label}`, summary: 'synthetic', rootCause: 'synthetic', violatedPrinciples: [], evidence: [{ sourceRef: 'trace', note: 'evidence' }], recommendations: [{ kind: 'principle', description: 'synthetic principle', abstractedPrinciple: 'synthetic principle', recommendationRef: 'principle' }], confidence: 0.9 },
      });
      expect(committed.candidateCount).toBe(1);
      // Seed the downstream approval record; this test verifies its read path,
      // not the separate Owner approval producer.
      state.prepare('INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, requested_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(`apr-${label}`, committed.artifactId, 'prompt', 'low', 'approved', at, at);
    } finally {
      connection.close();
      state.close();
    }
    return painId;
  }
  // The base artifacts row is the FK target every later link references.
  state.prepare("INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES (?, ?, ?, 'rule', '{}', ?)").run(`artifact-${label}`, `run-${label}`, `task-${label}`, at);
  state.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES (?, 'rule', ?, '[]', 'validated', '{}', ?, ?)").run(`artifact-${label}`, `task-${label}`, at, at);
  state.prepare("INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, idempotency_key, status, created_at) VALUES (?, ?, ?, ?, 't', 'd', ?, 'pending', ?)").run(`cand-${label}`, `artifact-${label}`, `task-${label}`, `run-${label}`, `idem-cand-${label}`, at);
  state.prepare('INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, requested_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(`apr-${label}`, `artifact-${label}`, 'prompt', 'low', 'approved', at, at);
  // No activation in this fixture: an activation without a LEDGER principle is
  // exactly the contract violation 缺项 exists to refuse — the ledger-bound
  // variant is a follow-up once the dataset consumer lands (see PR notes).
  state.close();
  return painId;
}

const rowOf = (snapshot: HandoffSnapshot, painId: string): HandoffRow => {
  const row = snapshot.rows.find((candidate) => candidate.canonicalPainId === painId);
  if (row === undefined) throw new Error(`row not found: ${painId}`);
  return row;
};

describe('DatasetHandoffModel (§10 只读映射 + 消费者契约)', () => {
  it('follows multiple Dreamer seeds across tasks and includes inbox approvals', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    const at = NOW.toISOString();
    const painId = seedCompleteChain(dir, db, 'a1', at);
    db.prepare("UPDATE governance_signal_admissions SET decision='inbox_approved'").run();
    db.close();
    const state = new Database(resolveStateDbPath(dir));
    try {
      state.prepare("UPDATE tasks SET input_ref='upstream'").run();
      state.prepare("INSERT INTO principle_candidates SELECT " + state.prepare("PRAGMA table_info(principle_candidates)").all()
        .map((col: {name: string}) => ['candidate_id','idempotency_key'].includes(col.name) ? "'second'" : col.name).join(',') + " FROM principle_candidates").run();
      for (const candidateId of ['cand-a1','second']) {
        state.prepare("INSERT INTO tasks (task_id,task_kind,status,input_ref,diagnostic_json,created_at,updated_at) VALUES (?, 'dreamer','completed','other',?,?,?)")
          .run(candidateId, JSON.stringify({sourcePainId:painId,candidateId}),at,at);
      }
      state.prepare("UPDATE pi_artifacts SET source_task_id='cand-a1'").run();
      state.prepare("INSERT INTO artifacts (artifact_id,run_id,task_id,artifact_kind,content_json,created_at) VALUES ('product','run-a1','task-a1','rule','{}',?)").run(at);
      state.prepare("INSERT INTO pi_artifacts (artifact_id,artifact_kind,source_task_id,lineage_artifact_ids,validation_status,content_json,created_at,updated_at) VALUES ('product','rule','task-a1','[]','validated',?,?,?)")
        .run(JSON.stringify({sourceTrace:{dreamerArtifactId:'artifact-a1'}}),at,at);
      state.prepare("UPDATE approvals SET artifact_id='product'").run();
      state.prepare("INSERT INTO principles (id,status,created_at,updated_at) VALUES ('p1','active',?,?)").run(at,at);
      state.prepare("UPDATE pi_artifacts SET source_principle_id='p1' WHERE artifact_id='product'").run();
      state.prepare("INSERT INTO activations (activation_id,idempotency_key,artifact_id,channel,action,target_ref,activated_at) VALUES ('act1','k1','product','prompt','activate','test',?)").run(at);
    } finally { state.close(); }
    const row = rowOf(buildDatasetHandoffSnapshot(dir, NOW), painId);
    expect(row.candidates[0]?.outcomes).toContainEqual(expect.objectContaining({
      artifactId:'product',principleId:'p1',approvalStatus:'approved',activations:expect.arrayContaining([expect.objectContaining({activationId:expect.any(String)})])
    }));
    expect(row.admittedCorrection?.logicalObservationKey).toBe('obs-a1');
    expect(row.candidates.map(c => c.candidateId)).toEqual(['cand-a1','second']);
    expect(row.candidateId).toBeNull();
  });

  it('locates the whole chain by native id — host, trajectory order, pain, task, candidate, approval, activation, delivery; principle comes from the LEDGER and its absence is a recorded gap', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    const painId = seedCompleteChain(dir, db, 'a1', '2026-12-29T10:00:00.000Z');
    db.close();

    const snapshot = buildDatasetHandoffSnapshot(dir, NOW);
    expect(snapshot.rows).toHaveLength(1);
    const row = rowOf(snapshot, painId);
    expect(row.hostKind).toBe('codex');
    expect(row.trajectory).toMatchObject({ rolloutIdentity: 'rollout-a1', orderedObservations: 1, unorderedObservations: 0 });
    expect(row.firstVisibleAt).toBe('2026-12-29T10:00:00.000Z');
    expect(row.admittedCorrection).toMatchObject({ logicalObservationKey: 'obs-a1' });
    expect(row.tasks).toEqual([{ taskId: 'task-a1', status: 'completed', attempts: 1 }]);
    expect(row.candidateId).toBe('cand-a1');
    expect(row.approvalStatus).toBe('approved');
    // No ledger binding and no activation in this fixture: the principle link
    // stays an honest null-gap and the activation is simply absent.
    expect(row.principleId).toBeNull();
    expect(row.activation).toBeNull();
    expect(row.deliveries).toBe(0);
    expect(validateHandoffSnapshot(snapshot)).toEqual([]);
  });

  it('follows the real split diagnostician commit and counts the router attempts', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    const painId = seedCompleteChain(dir, db, 'split', '2026-12-29T10:00:00.000Z', true);
    db.close();
    const state = new Database(resolveStateDbPath(dir));
    const candidate: unknown = state.prepare('SELECT candidate_id, task_id FROM principle_candidates').get();
    state.close();
    expect(candidate).toMatchObject({ task_id: 'router-split', candidate_id: expect.any(String) });
    const row = rowOf(buildDatasetHandoffSnapshot(dir, NOW), painId);
    expect(row.candidateId).toEqual(expect.any(String));
    expect(candidate).toMatchObject({ candidate_id: row.candidateId });
    expect(row.approvalStatus).toBe('approved');
    expect(row.tasks).toHaveLength(4);
    expect(row.tasks).toEqual(expect.arrayContaining([
      { taskId: 'diag_rootcause-split', status: 'succeeded', attempts: 2 },
      { taskId: 'diag_distiller-split', status: 'succeeded', attempts: 1 },
      { taskId: 'task-split', status: 'completed', attempts: 1 },
      { taskId: 'router-split', status: 'succeeded', attempts: 1 },
    ]));
  });

  it('does not choose arbitrary artifacts or multiple candidate identities', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    const painId = seedCompleteChain(dir, db, 'multiple', '2026-12-29T10:00:00.000Z');
    db.close();
    const state = new Database(resolveStateDbPath(dir));
    state.prepare("INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES ('other', 'run-multiple', 'task-multiple', 'diagnostician_output', '{}', ?)").run(NOW.toISOString());
    expect(rowOf(buildDatasetHandoffSnapshot(dir, NOW), painId).candidateId).toBe('cand-multiple');
    state.prepare("INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, idempotency_key, status, created_at) VALUES ('other-candidate', 'other', 'task-multiple', 'run-multiple', 't', 'd', 'other-idem', 'pending', ?)").run(NOW.toISOString());
    state.close();
    const row = rowOf(buildDatasetHandoffSnapshot(dir, NOW), painId);
    expect(row.candidateId).toBeNull();
    expect(row.approvalStatus).toBeNull();
    expect(row.gaps).toContain('candidate_ambiguous');
  });

  it('uses host-scoped rollout counts and root-session environment versions', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    const at = '2026-12-29T10:00:00.000Z';
    const painId = seedCompleteChain(dir, db, 'scope', at);
    const otherRollout = db.prepare('INSERT INTO governance_rollouts (host_kind, rollout_identity, root_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('workbuddy', 'rollout-scope', 'sess-scope', at, at);
    db.prepare(`INSERT INTO governance_observations (rollout_row_id, host_kind, rollout_identity, root_session_id, host_turn_id, kind, logical_key, source_order, source, completeness, observed_at)
      VALUES (?, 'workbuddy', 'rollout-scope', 'sess-scope', 'other-turn', 'user_turn', 'other-observation', NULL, 'test-fixture', 'complete', ?)`).run(Number(otherRollout.lastInsertRowid), at);
    for (const [host, version] of [['codex', '1.2.3'], ['workbuddy', '9.9.9']]) {
      db.prepare(`INSERT INTO environment_snapshots (session_id, capture_kind, host_kind, host_version, capture_schema_version, captured_at, payload_json, payload_sha256)
        VALUES ('sess-scope', 'before_tool_call', ?, ?, 'pd-environment-snapshot.v2', ?, '{}', 'synthetic')`).run(host, version, at);
    }
    db.close();
    const row = rowOf(buildDatasetHandoffSnapshot(dir, NOW), painId);
    expect(row.trajectory).toEqual({ rolloutIdentity: 'rollout-scope', orderedObservations: 1, unorderedObservations: 0 });
    expect(row.hostVersion).toBe('1.2.3');
    expect(row.drillMarker).toBe(false);
  });

  it('missing approval is a recorded GAP, not a hidden hole — and never a contract violation', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    const painId = seedCompleteChain(dir, db, 'g1', '2026-12-29T10:00:00.000Z');
    db.close();
    const state = new Database(resolveStateDbPath(dir));
    state.prepare('DELETE FROM approvals').run();
    state.close();

    const snapshot = buildDatasetHandoffSnapshot(dir, NOW);
    const row = rowOf(snapshot, painId);
    expect(row.approvalStatus).toBeNull();
    expect(row.gaps).toContain('approval_missing');
    expect(validateHandoffSnapshot(snapshot)).toEqual([]);
  });

  it('test-origin evidence is MARKED (演练标记), never silently included', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    const painId = seedCompleteChain(dir, db, 't1', '2026-12-29T10:00:00.000Z');
    db.prepare("UPDATE governance_observations SET source = 'test-fixture' WHERE logical_key = 'obs-t1'").run();
    db.close();

    const row = rowOf(buildDatasetHandoffSnapshot(dir, NOW), painId);
    expect(row.drillMarker).toBe(true);
    expect(row.sourceSummary).toContain('test-fixture');
  });

  it('the builder self-check: a store whose OWN rows break the contract degrades to an empty marked snapshot (rc-9)', () => {
    const dir = createWorkspace();
    const db = trajectoryDb(dir);
    // Time misalignment via corrupted rows: the admission marker claims a time
    // BEFORE the pain's first-visible timestamp — a chain the consumer
    // contract refuses, so the mapping must refuse to ship it.
    seedCompleteChain(dir, db, 'd1', '2026-12-29T10:00:00.000Z');
    db.prepare("UPDATE governance_signal_admissions SET updated_at = '2026-12-28T10:00:00.000Z' WHERE logical_observation_key = 'obs-d1'").run();
    db.close();

    const snapshot = buildDatasetHandoffSnapshot(dir, NOW);
    expect(snapshot.rows).toEqual([]);
    expect(snapshot.generatedAt).toContain('handoff_invalid:1');
  });

  it('empty workspace: an honest empty mapping, never a fabricated row', () => {
    const dir = createWorkspace();
    trajectoryDb(dir).close();
    const snapshot = buildDatasetHandoffSnapshot(dir, NOW);
    expect(snapshot.rows).toEqual([]);
    expect(validateHandoffSnapshot(snapshot)).toEqual([]);
  });
});

describe('validateHandoffSnapshot — the five SPEC consumer negatives', () => {
  const baseRow = (over: Partial<HandoffRow> = {}): HandoffRow => ({
    canonicalPainId: 'pain-1',
    hostKind: 'codex',
    hostVersion: null,
    trajectory: null,
    firstVisibleAt: '2026-12-29T10:00:00.000Z',
    admittedCorrection: { logicalObservationKey: 'obs-1', admittedAt: '2026-12-29T10:01:00.000Z' },
    tasks: [],
    candidates: [],
    candidateId: null,
    approvalStatus: null,
    principleId: null,
    activation: null,
    deliveries: 0,
    followUpOpportunities: 0,
    gaps: [],
    drillMarker: false,
    sourceSummary: 'trajectory:rollout-1',
    ...over,
  });
  const snapshotOf = (rows: HandoffRow[]): HandoffSnapshot =>
    ({ schemaVersion: 'pd.datasetHandoff.v1', workspace: 'synthetic', generatedAt: '2026-12-29T12:00:00.000Z', rows });

  it('ID 冲突: the same canonical id on two rows is rejected', () => {
    const problems = validateHandoffSnapshot(snapshotOf([baseRow(), baseRow()]));
    expect(problems.some((problem) => problem.code === 'id_conflict')).toBe(true);
  });

  it('时间错位: an admission earlier than firstVisibleAt is rejected', () => {
    const problems = validateHandoffSnapshot(snapshotOf([baseRow({ admittedCorrection: { logicalObservationKey: 'obs-1', admittedAt: '2026-12-29T09:00:00.000Z' } })]));
    expect(problems.some((problem) => problem.code === 'time_misaligned')).toBe(true);
  });

  it('缺项: a candidate without approval and without a recorded gap is rejected', () => {
    const problems = validateHandoffSnapshot(snapshotOf([baseRow({ candidateId: 'cand-1' })]));
    expect(problems.some((problem) => problem.code === 'missing_item')).toBe(true);
    expect(validateHandoffSnapshot(snapshotOf([baseRow({ candidateId: 'cand-1', gaps: ['approval_missing'] })])).some((problem) => problem.code === 'missing_item')).toBe(false);
  });

  it('缺项: an activation without a principle is rejected', () => {
    const problems = validateHandoffSnapshot(snapshotOf([baseRow({ activation: { activationId: 'act-1', version: 1 } })]));
    expect(problems.some((problem) => problem.code === 'missing_item')).toBe(true);
  });

  it('同源重复: one admission key mapped to two pains is rejected', () => {
    const problems = validateHandoffSnapshot(snapshotOf([
      baseRow({ canonicalPainId: 'pain-1' }),
      baseRow({ canonicalPainId: 'pain-2', firstVisibleAt: '2026-12-29T11:00:00.000Z' }),
    ]));
    expect(problems.some((problem) => problem.code === 'same_source_duplicate')).toBe(true);
  });

  it('测试污染: unmarked test-origin evidence is rejected; the marked form passes', () => {
    const unmarked = baseRow({ sourceSummary: 'trajectory:rollout-1+test-fixture' });
    expect(validateHandoffSnapshot(snapshotOf([unmarked])).some((problem) => problem.code === 'test_contamination')).toBe(true);
    const marked = baseRow({ sourceSummary: 'trajectory:rollout-1+test-fixture', drillMarker: true });
    expect(validateHandoffSnapshot(snapshotOf([marked])).some((problem) => problem.code === 'test_contamination')).toBe(false);
  });
});
