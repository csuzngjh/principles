import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SqliteConnection,
  readStateEvidenceDisposition,
  isScribeSystemWaitTask,
  isOwnerActionableNeedsHumanReviewTask,
} from '../index.js';
import { parseAdmissionDocument } from '../store/candidate/admission-document.js';
import { SqliteTaskStore } from '../store/task/sqlite-task-store.js';

const tempDirs: string[] = [];

function createWorkspace(): { workspaceDir: string; connection: SqliteConnection } {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ev-disp-'));
  tempDirs.push(workspaceDir);
  const connection = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  return { workspaceDir, connection };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('evidence-disposition-read-model (SPEC-PD-EVIDENCE-RECOVERY-001 Batch A)', () => {
  it('uses the same successful, missing and unfinished upstream states in disposition and health', async () => {
    const { connection } = createWorkspace();
    try {
      const db = connection.getDb();
      const old = '2026-12-01T00:00:00.000Z';
      const now = '2027-01-01T00:00:00.000Z';
      const insert = db.prepare(`INSERT INTO tasks
        (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES (?, ?, ?, 'input', 0, 3, ?, ?, ?)`);
      const add = (id: string, kind: string, { status, deps, at }: { status: string; deps: string[]; at: string }) =>
        insert.run(id, kind, status, JSON.stringify({ pi_metadata: { dependencyTaskIds: deps } }), at, at);
      for (const status of ['succeeded', 'pending', 'leased', 'retry_wait', 'needs_human_review', 'failed']) {
        add('parent-' + status, 'diagnostician', { status, deps: [], at: old });
        add('child-' + status, 'artificer', { status: 'pending', deps: ['parent-' + status], at: status === 'succeeded' ? now : old });
      }
      add('child-missing', 'artificer', { status: 'pending', deps: ['parent-missing'], at: old });
      add('ready-independent', 'scribe', { status: 'pending', deps: [], at: now });
      const report = readStateEvidenceDisposition(connection, { nowIso: now });
      expect(report.items.some(item => item.subject === 'task/child-succeeded')).toBe(false);
      for (const status of ['pending', 'leased', 'retry_wait', 'needs_human_review', 'failed', 'missing']) {
        expect(report.items.find(item => item.subject === 'task/child-' + status)?.recoveryPreview?.eligible).toBe(false);
      }
      expect(report.summary.runnablePending).toBe(3); // succeeded child, independent, pending parent
      expect(report.summary.dependencyBlockedPending).toBe(6);
      expect(await new SqliteTaskStore(connection).aggregatePipelineHealth()).toMatchObject({
        pendingCount: 2, dependencyBlockedCount: 6, oldestPendingCreatedAt: now,
      });
    } finally { connection.close(); }
  });

  it('strictly validates admission processing.state enum including waiting_for_evidence', () => {
    const valid = JSON.stringify({
      schemaVersion: 1,
      evaluations: [],
      currentEvaluationId: null,
      processing: { state: 'waiting_for_evidence', attempts: 0, blockedReason: 'needs_evidence:confidence_below_threshold' },
    });
    expect(parseAdmissionDocument(valid).ok).toBe(true);

    const invalid = JSON.stringify({
      schemaVersion: 1,
      evaluations: [],
      currentEvaluationId: null,
      processing: { state: 'bogus_state', attempts: 0 },
    });
    expect(parseAdmissionDocument(invalid)).toMatchObject({ ok: false, reason: 'admission_json_processing_invalid' });
  });

  it('separates Owner-actionable items from Scribe system waits, capability gaps, dependency-blocked children, and waiting candidates', () => {
    const { connection } = createWorkspace();
    try {
      const db = connection.getDb();
      const now = '2027-01-01T08:00:00.000Z';

      // 1. Scribe system-wait task — must NOT be requires_owner.
      const scribeDiag = JSON.stringify({
        identityPreflight: { reason: 'source_rule_waiting_for_evidence', modelRequests: 0 },
        hostKind: 'openclaw',
      });
      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('scribe-c1-code_tool_hook', 'scribe', 'needs_human_review', 'in', 0, 3, ?, ?, ?)
      `).run(scribeDiag, now, now);
      expect(isScribeSystemWaitTask('scribe', scribeDiag)).toBe(true);
      expect(isOwnerActionableNeedsHumanReviewTask({ taskKind: 'scribe', diagnosticJson: scribeDiag })).toBe(false);

      // 2. Artificer missing trusted fact provider — requires_engineering, NOT requires_owner.
      const artDiag = JSON.stringify({
        pi_metadata: {
          channel: 'code_tool_hook',
          correlationId: 'c2',
          humanReviewContext: { reasonCode: 'trusted_fact_provider_absent', detail: 'design_approval' },
        },
        hostKind: 'openclaw',
      });
      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('artificer-c2-code_tool_hook', 'artificer', 'needs_human_review', 'in', 0, 3, ?, ?, ?)
      `).run(artDiag, now, now);

      // 3. Rollout dispatch refused (missing formal identity) — wait_for_change with pending completionIntent.
      const rolloutDiag = JSON.stringify({
        pi_metadata: {
          channel: 'prompt',
          correlationId: 'c3',
          humanReviewContext: { reasonCode: 'rollout_dispatch_refused', detail: 'missing' },
          completionIntent: { status: 'pending', decision: 'approve_rollout' },
        },
        hostKind: 'openclaw',
      });
      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('rollout_reviewer-c3-prompt', 'rollout_reviewer', 'needs_human_review', 'in', 1, 3, ?, ?, ?)
      `).run(rolloutDiag, now, now);

      // 4. Failed diag_rootcause + pending diag_router child.
      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, input_ref, last_error, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('diag_rootcause-p1', 'diag_rootcause', 'failed', 'p1', 'output_invalid', 3, 3, '{"evidence_ref_unbound":true}', ?, ?)
      `).run(now, now);
      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('diag_router-p1', 'diag_router', 'pending', 'p1', 0, 3, '{"pi_metadata":{"dependencyTaskIds":["diag_rootcause-p1"]}}', ?, ?)
      `).run(now, now);

      // 5. Genuine Owner-actionable evaluator decision.
      const evalDiag = JSON.stringify({
        pi_metadata: {
          channel: 'code_tool_hook',
          correlationId: 'c4',
          humanReviewContext: { reasonCode: 'evaluator_repair_budget_exhausted', detail: 'budget spent' },
        },
      });
      db.prepare(`
        INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('evaluator-c4-code_tool_hook', 'evaluator', 'needs_human_review', 'in', 2, 2, ?, ?, ?)
      `).run(evalDiag, now, now);
      expect(isOwnerActionableNeedsHumanReviewTask({ taskKind: 'evaluator', diagnosticJson: evalDiag })).toBe(true);

      const report = readStateEvidenceDisposition(connection, { nowIso: now });
      expect(report.readOnly).toBe(true);
      expect(report.summary.ownerActionRequired).toBe(1);
      expect(report.summary.dependencyBlockedPending).toBe(1);
      expect(report.summary.runnablePending).toBe(0);
      expect(report.breakdown.scribeSourceRuleWaiting).toBe(1);
      expect(report.breakdown.artificerCapabilityGaps).toBe(1);
      expect(report.breakdown.rolloutDispatchRefusedMissing).toBe(1);
      expect(report.breakdown.diagFamilyBlockedPending).toBe(1);
      expect(report.breakdown.failedTasks).toBe(1);
      expect(report.breakdown.evaluatorRolloutOwnerDecisions).toBe(1);

      const scribeItem = report.items.find((i) => i.subject === 'task/scribe-c1-code_tool_hook');
      expect(scribeItem?.disposition).not.toBe('requires_owner');
      expect(scribeItem?.ownerAction).toBeNull();

      const artItem = report.items.find((i) => i.subject === 'task/artificer-c2-code_tool_hook');
      expect(artItem?.disposition).toBe('requires_engineering');
      expect(artItem?.ownerAction).toBeNull();

      const rolloutItem = report.items.find((i) => i.subject === 'task/rollout_reviewer-c3-prompt');
      expect(rolloutItem?.disposition).toBe('wait_for_change');
      expect(rolloutItem?.recoveryPreview?.bucket).toBe('auto_recoverable');
    } finally {
      connection.close();
    }
  });
});
