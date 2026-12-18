/**
 * owner_brief rows next to the readers that scan every pi_artifacts row (S6).
 *
 * Rollback and coexistence need: a stored owner_brief row must not change what
 * these readers report. Real SQLite, real baseline schema, synthetic data.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InternalizationChainIntegrityReadModel } from '../../../internalization-chain-integrity-read-model.js';
import { SqliteConnection } from '../../../store/sqlite-connection.js';
import { SqlitePIArtifactStore } from '../../../store/artifact/sqlite-pi-artifact-store.js';
import { createPITaskDiagnosticJson } from '../../pitask-metadata.js';
import type { PIArtifactRecord } from '../../pi-artifact.js';

let tempDir: string;
let workspaceDir: string;

const NOW = '2026-12-17T10:00:00.000Z';

function seedTask(connection: SqliteConnection, taskId: string, taskKind: string): void {
  const diagnosticJson = createPITaskDiagnosticJson({
    dependencyTaskIds: [], channel: 'prompt', timeoutMs: 30_000, inputArtifactRefs: [], outputArtifactRefs: [],
  });
  connection.getDb().prepare(`INSERT INTO tasks
    (task_id, task_kind, status, created_at, updated_at, attempt_count, max_attempts, diagnostic_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(taskId, taskKind, 'succeeded', NOW, NOW, 1, 3, diagnosticJson);
}

/** A succeeded task owns a succeeded run in production; the integrity model flags a succeeded task without one. */
function seedSucceededRun(connection: SqliteConnection, taskId: string): void {
  connection.getDb().prepare(`INSERT INTO runs
    (run_id, task_id, runtime_kind, execution_status, started_at, ended_at, attempt_number, created_at, updated_at)
    VALUES (?, ?, 'test-double', 'succeeded', ?, ?, 1, ?, ?)`).run(`run-${taskId}`, taskId, NOW, NOW, NOW, NOW);
}

function briefRecord(taskId: string): PIArtifactRecord {
  return {
    artifactId: `pi-art-${taskId}`,
    artifactKind: 'owner_brief',
    sourceTaskId: taskId,
    lineageArtifactIds: [],
    validationStatus: 'validated',
    contentJson: JSON.stringify({ schemaVersion: 1, kind: 'owner_brief' }),
    createdAt: NOW,
    updatedAt: NOW,
  };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-brief-readers-'));
  workspaceDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function check() {
  const { generatedAt: _ignored, ...result } = new InternalizationChainIntegrityReadModel({ workspaceDir }).check();
  return result;
}

describe('pi_artifacts store: an unknown-to-old-code kind round-trips as plain data', () => {
  it('stores and reads an owner_brief row, preserving the kind string', async () => {
    const connection = new SqliteConnection({ workspaceDir, readonly: false });
    seedTask(connection, 'brief-task-1', 'owner_brief');
    const store = new SqlitePIArtifactStore(connection);
    await store.upsertArtifact(briefRecord('brief-task-1'));
    const [row] = await store.listBySourceTaskId('brief-task-1');
    expect(row?.artifactKind).toBe('owner_brief');
    expect(row?.validationStatus).toBe('validated');
    expect(row?.sourcePrincipleId).toBeUndefined();
    expect(row?.lineageArtifactIds).toEqual([]);
    connection.close();
  });
});

describe('InternalizationChainIntegrityReadModel', () => {
  it('reports exactly the same result with or without a brief task and its single owner_brief row', async () => {
    const connection = new SqliteConnection({ workspaceDir, readonly: false });
    seedTask(connection, 'dreamer-1', 'dreamer');
    seedSucceededRun(connection, 'dreamer-1');
    connection.close();
    const before = check();

    const writer = new SqliteConnection({ workspaceDir, readonly: false });
    seedTask(writer, 'brief-task-1', 'owner_brief');
    seedSucceededRun(writer, 'brief-task-1');
    await new SqlitePIArtifactStore(writer).upsertArtifact(briefRecord('brief-task-1'));
    writer.close();

    const after = check();
    expect(after.brokenLinks).toEqual(before.brokenLinks);
    expect(after.overallStatus).toBe(before.overallStatus);
    expect(after.chainSummaries.totalPIArtifacts).toBe(before.chainSummaries.totalPIArtifacts + 1);
  });

  // Characterisation: this is why a brief task is never reopened. The duplicate
  // check keys on (source task, kind) and ignores revision_epoch, so a second
  // epoch of the same brief row would be reported as a duplicate.
  it('would report pi_artifact_duplicate if one brief task held two rows (so briefs are never reopened)', () => {
    const connection = new SqliteConnection({ workspaceDir, readonly: false });
    seedTask(connection, 'brief-task-1', 'owner_brief');
    const insert = connection.getDb().prepare(`INSERT INTO pi_artifacts
      (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at, revision_epoch)
      VALUES (?, 'owner_brief', 'brief-task-1', '[]', 'validated', '{}', ?, ?, ?)`);
    insert.run('brief-epoch-0', NOW, NOW, 0);
    insert.run('brief-epoch-1', NOW, NOW, 1);
    connection.close();
    const result = check();
    expect(result.brokenLinks.map((b) => b.type)).toContain('pi_artifact_duplicate');
  });
});
