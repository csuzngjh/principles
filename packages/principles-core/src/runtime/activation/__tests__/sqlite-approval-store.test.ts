import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SqliteApprovalQueueStore } from '../sqlite-approval-store.js';
import { SqliteConnection } from '../../store/sqlite-connection.js';
import { computeArtifactDigest, verifyPiArtifactRowDigest } from '../promotion-evidence-snapshot.js';
import path from 'path';
import os from 'os';
import fs from 'fs';

function createTestConnection(): SqliteConnection {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-test-approval-'));
  return new SqliteConnection(tmpDir);
}

function readArtifactRow(db: ReturnType<SqliteConnection['getDb']>, artifactId: string): Record<string, unknown> {
  const row: unknown = db.prepare('SELECT * FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
  if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error(`missing artifact row: ${artifactId}`);
  return Object.fromEntries(Object.entries(row));
}

describe('SqliteApprovalQueueStore', () => {
  let connection = null as unknown as SqliteConnection;
  let store = null as unknown as SqliteApprovalQueueStore;

  beforeEach(() => {
    connection = createTestConnection();
    store = new SqliteApprovalQueueStore(connection);
    // P1-3: Seed parent records for FK validation (task + pi_artifacts)
    // Each artifact uses a distinct source_task_id to satisfy the unique index
    // idx_pi_artifacts_idempotency (source_task_id, artifact_kind).
    const db = connection.getDb();
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-1', 'diagnosis', 'pending', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO tasks (task_id, task_kind, status, created_at, updated_at) VALUES ('task-2', 'diagnosis', 'pending', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES ('art-1', 'principle', 'task-1', '[]', 'pending', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES ('art-2', 'principle', 'task-2', '[]', 'pending', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
  });

  afterEach(() => {
    connection?.close();
  });

  it('enqueue creates a pending record', async () => {
    const record = await store.enqueue({
      artifactId: 'art-1',
      channel: 'code_tool_hook',
      riskLevel: 'high',
      confidence: 0.8,
    }, '2026-05-18T00:00:00Z');
    expect(record.approvalId).toBeTruthy();
    expect(record.status).toBe('pending');
    expect(record.artifactId).toBe('art-1');
    expect(record.channel).toBe('code_tool_hook');
    expect(record.riskLevel).toBe('high');
    expect(record.confidence).toBe(0.8);
  });

  it('does not return a malformed stored risk as a valid re-enqueue', () => {
    const input = { artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' } as const;
    const original = store.enqueueSync(input, '2026-05-18T00:00:00Z');
    const db = connection.getDb();
    // SQLite permits a BLOB even in a TEXT column. An existing damaged row
    // must not be cast to an ApprovalRecord or silently overwritten.
    const damagedRisk = Buffer.from('corrupt-risk');
    db.prepare('UPDATE approvals SET risk_level = ? WHERE approval_id = ?').run(damagedRisk, original.approvalId);
    expect(() => store.enqueueSync(input, '2026-05-19T00:00:00Z')).toThrow('ApprovalQueue enqueue failed: invalid row');
    expect(db.prepare('SELECT risk_level, status FROM approvals WHERE approval_id = ?').get(original.approvalId))
      .toEqual({ risk_level: damagedRisk, status: 'pending' });
  });

  it('getById returns the record', async () => {
    const created = await store.enqueue({
      artifactId: 'art-1',
      channel: 'skill',
      riskLevel: 'medium',
    }, '2026-05-18T00:00:00Z');
    const found = await store.getById(created.approvalId);
    expect(found).not.toBeNull();
    const { artifactId } = found as typeof found & {};
    expect(artifactId).toBe('art-1');
  });

  it('getById returns null for missing record', async () => {
    const found = await store.getById('nonexistent');
    expect(found).toBeNull();
  });

  it('listPending returns only pending records', async () => {
    await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    await store.enqueue({ artifactId: 'art-2', channel: 'code_tool_hook', riskLevel: 'critical' }, '2026-05-18T00:00:00Z');
    const pending = await store.listPending();
    expect(pending).toHaveLength(2);
  });

  it('listPending filters by channel', async () => {
    await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    await store.enqueue({ artifactId: 'art-2', channel: 'prompt', riskLevel: 'critical' }, '2026-05-18T00:00:00Z');
    const pending = await store.listPending({ channel: 'code_tool_hook' });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.channel).toBe('code_tool_hook');
  });

  it('approve changes status to approved', async () => {
    const created = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    const result = await store.approve(created.approvalId, 'user-1', 'LGTM');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record.status).toBe('approved');
      expect(result.record.decidedBy).toBe('user-1');
      expect(result.record.decisionNote).toBe('LGTM');
    }
  });

  it('binds an owner approval to the exact current artifact snapshot', async () => {
    const created = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    const db = connection.getDb();
    const result = await store.approve(created.approvalId, 'user-1', 'LGTM');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const expectedDigest = computeArtifactDigest({
      artifactId: 'art-1',
      artifactKind: 'principle',
      sourceTaskId: 'task-1',
      lineageArtifactIds: [],
      validationStatus: 'pending',
      contentJson: '{}',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    expect(result.record.artifactDigest).toBe(expectedDigest);
    expect(db.prepare('SELECT artifact_digest FROM approvals WHERE approval_id = ?').get(created.approvalId))
      .toEqual({ artifact_digest: expectedDigest });
    const approvedDigest = result.record.artifactDigest;
    expect(typeof approvedDigest).toBe('string');
    if (typeof approvedDigest !== 'string') return;

    // A copied/forged RuleCode marker cannot make changed artifact content inherit the old approval.
    db.prepare("UPDATE pi_artifacts SET content_json = '{\"ruleHostInputContract\":{\"version\":1}}' WHERE artifact_id = 'art-1'").run();
    const changedArtifact = readArtifactRow(db, 'art-1');
    const changedContent = changedArtifact.content_json;
    expect(typeof changedContent).toBe('string');
    if (typeof changedContent !== 'string') return;
    expect(verifyPiArtifactRowDigest(changedArtifact, changedContent, approvedDigest).outcome)
      .toBe('tampered');
  });

  it('keeps legacy approvals with a null artifact digest unbound', async () => {
    const created = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    const db = connection.getDb();
    db.prepare('UPDATE approvals SET status = ?, artifact_digest = NULL WHERE approval_id = ?').run('approved', created.approvalId);

    const legacy = await store.getById(created.approvalId);
    expect(legacy?.status).toBe('approved');
    expect(legacy?.artifactDigest).toBeUndefined();
    expect(verifyPiArtifactRowDigest(
      readArtifactRow(db, 'art-1'),
      '{}',
      legacy?.artifactDigest ?? null,
    ).outcome).toBe('no_binding');
  });

  it('does not approve or bind when the current artifact snapshot is malformed', async () => {
    const created = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    const db = connection.getDb();
    db.prepare("UPDATE pi_artifacts SET lineage_artifact_ids = 'not-json' WHERE artifact_id = 'art-1'").run();

    await expect(store.approve(created.approvalId, 'user-1')).rejects.toThrow();
    expect(db.prepare('SELECT status, artifact_digest FROM approvals WHERE approval_id = ?').get(created.approvalId))
      .toEqual({ status: 'pending', artifact_digest: null });
  });

  it('reject changes status to rejected', async () => {
    const created = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    const result = await store.reject(created.approvalId, 'user-1', 'dangerous');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.record.status).toBe('rejected');
      expect(result.record.rejectionReason).toBe('dangerous');
    }
  });

  it('approve returns error for already-approved record', async () => {
    const created = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    await store.approve(created.approvalId, 'user-1');
    const result = await store.approve(created.approvalId, 'user-2');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('already_decided');
    }
  });

  it('approve returns not_found for missing record', async () => {
    const result = await store.approve('nonexistent', 'user-1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('not_found');
    }
  });

  it('enqueue is idempotent for same artifact+channel', async () => {
    const r1 = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    const r2 = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-19T00:00:00Z');
    expect(r1.approvalId).toBe(r2.approvalId);
    expect(r1.requestedAt).toBe(r2.requestedAt);
    expect(r1.requestedAt).toBe('2026-05-18T00:00:00Z');
    const pending = await store.listPending();
    expect(pending).toHaveLength(1);
  });

  it('listPending filters by riskLevel', async () => {
    await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    await store.enqueue({ artifactId: 'art-2', channel: 'code_tool_hook', riskLevel: 'critical' }, '2026-05-18T00:00:00Z');
    const pending = await store.listPending({ riskLevel: 'critical' });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.channel).toBe('code_tool_hook');
  });

  it('reject returns error for already-rejected record', async () => {
    const created = await store.enqueue({ artifactId: 'art-1', channel: 'code_tool_hook', riskLevel: 'high' }, '2026-05-18T00:00:00Z');
    await store.reject(created.approvalId, 'user-1', 'dangerous');
    const result = await store.reject(created.approvalId, 'user-2', 'also bad');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe('already_decided');
    }
  });

  describe('resetToPending', () => {
    it('rolls back approved record to pending and clears decision fields', async () => {
      const created = await store.enqueue({ artifactId: 'art-1', channel: 'prompt', riskLevel: 'low' }, '2026-05-18T00:00:00Z');
      await store.approve(created.approvalId, 'user-1', 'looks good');
      const result = await store.resetToPending(created.approvalId);
      expect(result.ok).toBe(true);
      const fresh = await store.getById(created.approvalId);
      expect(fresh?.status).toBe('pending');
      expect(fresh?.decidedAt).toBeUndefined();
      expect(fresh?.decidedBy).toBeUndefined();
    });

    it('returns not_found for missing record', async () => {
      const result = await store.resetToPending('nonexistent');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('not_found');
    });

    it('returns not_approved for pending record', async () => {
      const created = await store.enqueue({ artifactId: 'art-1', channel: 'prompt', riskLevel: 'low' }, '2026-05-18T00:00:00Z');
      const result = await store.resetToPending(created.approvalId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('not_approved');
    });

    it('allows re-approval after rollback', async () => {
      const created = await store.enqueue({ artifactId: 'art-1', channel: 'prompt', riskLevel: 'low' }, '2026-05-18T00:00:00Z');
      await store.approve(created.approvalId, 'user-1', 'first');
      await store.resetToPending(created.approvalId);
      const reApprove = await store.approve(created.approvalId, 'user-2', 'retry');
      expect(reApprove.ok).toBe(true);
      if (reApprove.ok) {
        expect(reApprove.record.status).toBe('approved');
        expect(reApprove.record.decidedBy).toBe('user-2');
      }
    });
  });
});
