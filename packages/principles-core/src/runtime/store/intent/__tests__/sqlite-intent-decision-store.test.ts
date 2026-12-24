/**
 * SqliteIntentDecisionStore tests (PRI-470).
 *
 * Verifies idempotency, snapshot storage, evidence truncation, ordering, and
 * summary aggregation against a real SQLite database.
 *
 * ERR checklist:
 * - EP-01 / ERR-001, ERR-005: store treats DB rows as unknown and validates via guards
 * - EP-03 / ERR-002: write failures throw (fail loud), never silent
 * - EP-07 / ERR-015, ERR-018: idempotency distinguishes current vs recorded state
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { SqliteConnection } from '../../sqlite-connection.js';
import { SqliteIntentDecisionStore } from '../sqlite-intent-decision-store.js';
import { serializePITaskMetadata } from '../../../internalization/pitask-metadata.js';
import type { IntentDecisionInput } from '../../../intent/intent-decision-record.js';

function createTestConnection(): SqliteConnection {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-test-intent-decision-'));
  return new SqliteConnection(tmpDir);
}

function makeInput(overrides: Partial<IntentDecisionInput> = {}): IntentDecisionInput {
  return {
    id: 'rec-' + Math.random().toString(36).slice(2, 8),
    painId: 'pain-1',
    taskId: 'task-1',
    runId: 'run-1',
    intentDocHash: 'sha256:abc',
    source: 'action_drift',
    evidenceStrength: 'moderate',
    relatedIntentFields: ['why'],
    ownerAction: 'confirm_drift',
    evidenceRefs: ['ref-1', 'ref-2'],
    ...overrides,
  };
}

describe('SqliteIntentDecisionStore', () => {
  let connection = null as unknown as SqliteConnection;
  let store = null as unknown as SqliteIntentDecisionStore;

  beforeEach(() => {
    connection = createTestConnection();
    // Touch getDb() so the schema (including intent_decisions) is initialized.
    connection.getDb();
    store = new SqliteIntentDecisionStore(connection);
  });

  afterEach(() => {
    connection?.close();
  });

  describe('record()', () => {
    it('creates a new record with correct fields', async () => {
      const input = makeInput({ id: 'rec-new' });
      const result = await store.record(input);
      expect(result.created).toBe(true);
      expect(result.record.id).toBe('rec-new');
      expect(result.record.painId).toBe('pain-1');
      expect(result.record.taskId).toBe('task-1');
      expect(result.record.source).toBe('action_drift');
      expect(result.record.evidenceStrength).toBe('moderate');
      expect(result.record.relatedIntentFields).toEqual(['why']);
      expect(result.record.ownerAction).toBe('confirm_drift');
      expect(result.record.evidenceRefs).toEqual(['ref-1', 'ref-2']);
      expect(result.record.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('is idempotent when same painId + intentDocHash + ownerAction is resubmitted', async () => {
      const input = makeInput({ id: 'rec-first', painId: 'pain-1', intentDocHash: 'sha256:abc', ownerAction: 'confirm_drift' });
      const first = await store.record(input);
      expect(first.created).toBe(true);

      // Same idempotency key, different id — must return the existing record.
      const replay = await store.record(makeInput({ id: 'rec-second', painId: 'pain-1', intentDocHash: 'sha256:abc', ownerAction: 'confirm_drift' }));
      expect(replay.created).toBe(false);
      expect(replay.record.id).toBe('rec-first');
    });

    it('does NOT treat different ownerAction as idempotent', async () => {
      await store.record(makeInput({ id: 'rec-a', painId: 'pain-1', intentDocHash: 'sha256:abc', ownerAction: 'confirm_drift' }));
      const second = await store.record(makeInput({ id: 'rec-b', painId: 'pain-1', intentDocHash: 'sha256:abc', ownerAction: 'observe' }));
      expect(second.created).toBe(true);
      expect(second.record.id).toBe('rec-b');
    });

    it('with null painId uses taskId-based idempotency', async () => {
      const input = makeInput({
        id: 'rec-task-1',
        painId: undefined,
        taskId: 'task-X',
        intentDocHash: 'sha256:xyz',
        ownerAction: 'dismiss',
      });
      const first = await store.record(input);
      expect(first.created).toBe(true);

      const replay = await store.record(makeInput({
        id: 'rec-task-2',
        painId: undefined,
        taskId: 'task-X',
        intentDocHash: 'sha256:xyz',
        ownerAction: 'dismiss',
      }));
      expect(replay.created).toBe(false);
      expect(replay.record.id).toBe('rec-task-1');
    });

    it('with null painId and null intentDocHash still idempotency-checks via IS operator', async () => {
      await store.record(makeInput({
        id: 'rec-null-1', painId: undefined, taskId: 'task-Y', intentDocHash: undefined, ownerAction: 'observe',
      }));
      const replay = await store.record(makeInput({
        id: 'rec-null-2', painId: undefined, taskId: 'task-Y', intentDocHash: undefined, ownerAction: 'observe',
      }));
      expect(replay.created).toBe(false);
      expect(replay.record.id).toBe('rec-null-1');
    });

    it('truncates evidence to max 3 items', async () => {
      const input = makeInput({ id: 'rec-trunc', evidenceRefs: ['r1', 'r2', 'r3', 'r4', 'r5'] });
      const result = await store.record(input);
      expect(result.record.evidenceRefs).toEqual(['r1', 'r2', 'r3']);
    });

    it('stores immutable snapshots matching the decision-time values', async () => {
      const input = makeInput({
        id: 'rec-snap',
        source: 'intent_suspect',
        evidenceStrength: 'strong',
        relatedIntentFields: ['why', 'desired_outcome'],
        evidenceRefs: ['e1', 'e2'],
      });
      const result = await store.record(input);
      // Read the raw row to verify snapshot columns exist and match.
      const row = connection.getDb().prepare('SELECT source_snapshot, evidence_strength_snapshot, related_intent_fields_snapshot, evidence_refs_snapshot FROM intent_decisions WHERE id = ?').get(result.record.id) as {
        source_snapshot: string;
        evidence_strength_snapshot: string;
        related_intent_fields_snapshot: string;
        evidence_refs_snapshot: string;
      };
      expect(row.source_snapshot).toBe('intent_suspect');
      expect(row.evidence_strength_snapshot).toBe('strong');
      expect(JSON.parse(row.related_intent_fields_snapshot)).toEqual(['why', 'desired_outcome']);
      expect(JSON.parse(row.evidence_refs_snapshot)).toEqual(['e1', 'e2']);
    });

    it('persists the optional note when provided', async () => {
      const result = await store.record(makeInput({ id: 'rec-note', note: 'owner note text' }));
      const row = connection.getDb().prepare('SELECT note FROM intent_decisions WHERE id = ?').get(result.record.id) as { note: string | null };
      expect(row.note).toBe('owner note text');
    });
  });

  describe('getById()', () => {
    it('returns the record when found', async () => {
      const created = await store.record(makeInput({ id: 'rec-get' }));
      const found = await store.getById('rec-get');
      expect(found).not.toBeNull();
      expect(found?.id).toBe('rec-get');
      expect(found?.source).toBe(created.record.source);
    });

    it('returns null when not found', async () => {
      const found = await store.getById('does-not-exist');
      expect(found).toBeNull();
    });
  });

  describe('listByPainId()', () => {
    it('returns records ordered by createdAt DESC', async () => {
      await store.record(makeInput({ id: 'r1', painId: 'pain-list', ownerAction: 'confirm_drift' }));
      await new Promise((r) => setTimeout(r, 10));
      await store.record(makeInput({ id: 'r2', painId: 'pain-list', ownerAction: 'observe', intentDocHash: 'sha256:other' }));
      const list = await store.listByPainId('pain-list');
      expect(list).toHaveLength(2);
      expect(list[0]?.id).toBe('r2');
      expect(list[1]?.id).toBe('r1');
    });

    it('returns empty array for unknown painId', async () => {
      const list = await store.listByPainId('unknown');
      expect(list).toEqual([]);
    });
  });

  describe('listByTaskId()', () => {
    it('returns records ordered by createdAt DESC', async () => {
      await store.record(makeInput({ id: 't1', taskId: 'task-list', painId: 'p1', intentDocHash: 'h1', ownerAction: 'confirm_drift' }));
      await new Promise((r) => setTimeout(r, 10));
      await store.record(makeInput({ id: 't2', taskId: 'task-list', painId: 'p2', intentDocHash: 'h2', ownerAction: 'observe' }));
      const list = await store.listByTaskId('task-list');
      expect(list).toHaveLength(2);
      expect(list[0]?.id).toBe('t2');
      expect(list[1]?.id).toBe('t1');
    });

    it('returns empty array for unknown taskId', async () => {
      const list = await store.listByTaskId('unknown');
      expect(list).toEqual([]);
    });
  });

  describe('getSummary()', () => {
    it('returns all-zero counts and null lastDecisionAt when no records exist', async () => {
      const summary = await store.getSummary();
      expect(summary.lastDecisionAt).toBeNull();
      expect(summary.counts).toEqual({
        confirm_drift: 0,
        revise_intent: 0,
        observe: 0,
        dismiss: 0,
        promote_to_principle: 0,
        promote_to_rulehost: 0,
      });
    });

    it('returns counts per ownerAction and the most recent lastDecisionAt', async () => {
      await store.record(makeInput({ id: 's1', painId: 'p1', intentDocHash: 'h1', ownerAction: 'confirm_drift' }));
      await store.record(makeInput({ id: 's2', painId: 'p2', intentDocHash: 'h2', ownerAction: 'confirm_drift' }));
      await store.record(makeInput({ id: 's3', painId: 'p3', intentDocHash: 'h3', ownerAction: 'observe' }));
      const summary = await store.getSummary();
      expect(summary.counts.confirm_drift).toBe(2);
      expect(summary.counts.observe).toBe(1);
      expect(summary.counts.dismiss).toBe(0);
      expect(summary.counts.revise_intent).toBe(0);
      expect(summary.counts.promote_to_principle).toBe(0);
      expect(summary.counts.promote_to_rulehost).toBe(0);
      expect(summary.lastDecisionAt).not.toBeNull();
    });
  });

  // ── PRI-471: updateFollowUp() (SPEC §22.1.4) ─────────────────────────────
  describe('updateFollowUp()', () => {
    it('writes patchProposalId and returns the updated record', async () => {
      const created = await store.record(makeInput({ id: 'rec-patch', ownerAction: 'revise_intent' }));
      expect(created.record.patchProposalId).toBeUndefined();

      const updated = await store.updateFollowUp('rec-patch', { patchProposalId: 'patch-rec-patch' });
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      expect(updated.record.id).toBe('rec-patch');
      expect(updated.record.patchProposalId).toBe('patch-rec-patch');
      // Unchanged fields stay intact.
      expect(updated.record.ownerAction).toBe('revise_intent');
      expect(updated.record.source).toBe('action_drift');
    });

    it('writes resultingCandidateId and returns the updated record', async () => {
      const created = await store.record(makeInput({ id: 'rec-link', ownerAction: 'confirm_drift' }));
      expect(created.record.resultingCandidateId).toBeUndefined();

      const updated = await store.updateFollowUp('rec-link', { resultingCandidateId: 'cand-001' });
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      expect(updated.record.resultingCandidateId).toBe('cand-001');
      // Other follow-up fields remain unset.
      expect(updated.record.resultingRuleCandidateId).toBeUndefined();
      expect(updated.record.patchProposalId).toBeUndefined();
    });

    it('writes resultingRuleCandidateId independently', async () => {
      await store.record(makeInput({ id: 'rec-rule', ownerAction: 'promote_to_rulehost' }));
      const updated = await store.updateFollowUp('rec-rule', { resultingRuleCandidateId: 'rule-cand-9' });
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      expect(updated.record.resultingRuleCandidateId).toBe('rule-cand-9');
      expect(updated.record.resultingCandidateId).toBeUndefined();
    });

    it('refuses to re-bind an already bound candidate (P0-3 / P1-4)', async () => {
      await store.record(makeInput({ id: 'rec-rebind', ownerAction: 'confirm_drift' }));
      const first = await store.updateFollowUp('rec-rebind', { resultingCandidateId: 'cand-A' });
      expect(first.ok).toBe(true);

      const second = await store.updateFollowUp('rec-rebind', { resultingCandidateId: 'cand-B' });
      expect(second.ok).toBe(false);
      if (second.ok) return;
      expect(second.reason).toBe('candidate_already_bound');

      // The original binding is untouched in the database.
      const fresh = await store.getById('rec-rebind');
      expect(fresh?.resultingCandidateId).toBe('cand-A');
    });

    it('treats a repeated bind of the SAME candidate as idempotent', async () => {
      await store.record(makeInput({ id: 'rec-same', ownerAction: 'confirm_drift' }));
      await store.updateFollowUp('rec-same', { resultingCandidateId: 'cand-A' });
      const again = await store.updateFollowUp('rec-same', { resultingCandidateId: 'cand-A' });
      expect(again.ok).toBe(true);
      if (!again.ok) return;
      expect(again.record.resultingCandidateId).toBe('cand-A');
    });

    it('reports decision_not_found when the record does not exist', async () => {
      const result = await store.updateFollowUp('does-not-exist', { patchProposalId: 'p-x' });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe('decision_not_found');
    });

    it('returns the existing record unchanged when patch has no fields', async () => {
      await store.record(makeInput({ id: 'rec-empty', ownerAction: 'observe' }));
      const result = await store.updateFollowUp('rec-empty', {});
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.record.id).toBe('rec-empty');
      expect(result.record.patchProposalId).toBeUndefined();
      expect(result.record.resultingCandidateId).toBeUndefined();
      expect(result.record.resultingRuleCandidateId).toBeUndefined();
    });

    it('only updates fields present in the patch (leaves others unchanged)', async () => {
      await store.record(makeInput({ id: 'rec-multi', ownerAction: 'confirm_drift' }));
      // First follow-up: set patchProposalId
      await store.updateFollowUp('rec-multi', { patchProposalId: 'patch-1' });
      // Second follow-up: set resultingCandidateId — patchProposalId must persist
      const updated = await store.updateFollowUp('rec-multi', { resultingCandidateId: 'cand-A' });
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      expect(updated.record.patchProposalId).toBe('patch-1');
      expect(updated.record.resultingCandidateId).toBe('cand-A');
    });

    it('persists the follow-up fields across a fresh read (EP-07 / ERR-015)', async () => {
      // Write the patch
      await store.record(makeInput({ id: 'rec-persist', ownerAction: 'revise_intent' }));
      await store.updateFollowUp('rec-persist', { patchProposalId: 'patch-persist' });

      // Read the row fresh — the field MUST be persisted, not just in-memory.
      const fresh = await store.getById('rec-persist');
      expect(fresh?.patchProposalId).toBe('patch-persist');

      // Also verify the raw DB column was written.
      const row = connection.getDb().prepare(
        'SELECT patch_proposal_id, resulting_candidate_id, resulting_rule_candidate_id FROM intent_decisions WHERE id = ?',
      ).get('rec-persist') as {
        patch_proposal_id: string | null;
        resulting_candidate_id: string | null;
        resulting_rule_candidate_id: string | null;
      };
      expect(row.patch_proposal_id).toBe('patch-persist');
      expect(row.resulting_candidate_id).toBeNull();
      expect(row.resulting_rule_candidate_id).toBeNull();
    });
  });

  // P0-2 (PR #2652): the contract artifact is resolved from PERSISTED lineage —
  // Pain → Diagnosis Task → Candidate → internalization tasks → Scribe artifact.
  describe('contract lineage resolution', () => {
    const NOW = '2026-11-14T00:00:00.000Z';

    function seedTask(taskId: string, taskKind: string, spec: { dependencyTaskIds?: string[]; diagnostic?: Record<string, unknown> } = {}): void {
      connection.getDb().prepare(
        "INSERT INTO tasks (task_id, task_kind, status, diagnostic_json, created_at, updated_at) VALUES (?, ?, 'succeeded', ?, ?, ?)",
      ).run(taskId, taskKind, JSON.stringify({ ...spec.diagnostic, dependencyTaskIds: spec.dependencyTaskIds ?? [] }), NOW, NOW);
    }

    function seedArtifact(artifactId: string, sourceTaskId: string, intentHash: string): void {
      connection.getDb().prepare(
        "INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES (?, 'principle', ?, '[]', 'pending', ?, ?, ?)",
      ).run(artifactId, sourceTaskId, JSON.stringify({ intentContract: { strategicIntent: { contentHash: intentHash, capturedAt: NOW } } }), NOW, NOW);
    }

    beforeEach(() => {
      const db = connection.getDb();
      seedTask('diag-1', 'diagnostician');
      db.prepare("INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at) VALUES ('run-1', 'diag-1', 'internal', 'succeeded', ?, ?, ?)").run(NOW, NOW, NOW);
      db.prepare("INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES ('legacy-art-1', 'run-1', 'diag-1', 'principle', '{}', ?)").run(NOW);
      db.prepare(
        "INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, idempotency_key, created_at) VALUES ('cand-1', 'legacy-art-1', 'diag-1', 'run-1', 't', 'd', 'idem-cand-1', ?)",
      ).run(NOW);
      db.prepare(
        "INSERT INTO pain_diagnoses (id, pain_id, task_id, diagnosis_id, category, root_cause, created_at) VALUES ('pd-1', 'pain-1', 'diag-1', 'dx-1', 'Design', 'rc', ?)",
      ).run(NOW);
      seedTask('dreamer-1', 'dreamer', { dependencyTaskIds: ['diag-1'], diagnostic: { candidateId: 'cand-1' } });
      seedTask('philosopher-1', 'philosopher', { dependencyTaskIds: ['dreamer-1'] });
      seedTask('scribe-1', 'scribe', { dependencyTaskIds: ['philosopher-1'] });
      seedArtifact('pi-scribe-1', 'scribe-1', 'sha256:server');
    });

    function seedCurrentLineage(split: boolean, nested: boolean) {
      const db = connection.getDb();
      const painId = 'pain-current';
      const parent = 'diagnosis_pain-current';
      const ownerTask = split ? `diag_router-${parent}` : parent;
      const candidateId = 'cand-current';
      seedTask(parent, 'diagnostician');
      if (split) {
        seedTask(ownerTask, 'diag_router');
        db.prepare('UPDATE tasks SET input_ref = ? WHERE task_id = ?').run(parent, ownerTask);
      }
      db.prepare("INSERT INTO runs (run_id, task_id, runtime_kind, execution_status, started_at, created_at, updated_at) VALUES ('run-current', ?, 'internal', 'succeeded', ?, ?, ?)").run(ownerTask, NOW, NOW, NOW);
      db.prepare("INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES ('art-current', 'run-current', ?, 'diagnostician_output', '{}', ?)").run(ownerTask, NOW);
      db.prepare("INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, idempotency_key, created_at) VALUES (?, 'art-current', ?, 'run-current', 't', 'd', 'idem-current', ?)").run(candidateId, ownerTask, NOW);
      db.prepare("INSERT INTO pain_diagnoses (id, pain_id, task_id, diagnosis_id, category, root_cause, artifact_id, created_at) VALUES ('pd-current', ?, ?, 'dx-current', 'Design', 'rc', 'art-current', ?)").run(painId, parent, NOW);
      const chain = [
        { task: 'dreamer-current', kind: 'dreamer', dependency: ownerTask },
        { task: 'philosopher-current', kind: 'philosopher', dependency: 'dreamer-current' },
        { task: 'scribe-current', kind: 'scribe', dependency: 'philosopher-current' },
      ];
      for (const { task, kind, dependency } of chain) {
        seedTask(task, kind, { dependencyTaskIds: [dependency] });
        if (nested) {
          db.prepare('UPDATE tasks SET diagnostic_json = ? WHERE task_id = ?').run(serializePITaskMetadata({
            dependencyTaskIds: [dependency], channel: 'prompt', pipelineMode: 'full_chain',
            timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [],
          }), task);
        }
      }
      seedArtifact('pi-scribe-current', 'scribe-current', 'sha256:current-server');
      return { painId, taskId: parent, candidateId };
    }

    it.each([
      { split: true, nested: false },
      { split: false, nested: true },
      { split: true, nested: true },
    ])('resolves actual stored lineage (split=$split, nested=$nested)', async ({ split, nested }) => {
      const input = seedCurrentLineage(split, nested);
      const result = await store.record(makeInput({ id: 'rec-current', ...input, intentDocHash: 'sha256:client-submitted' }));
      expect(result.created).toBe(true);
      expect(result.record.contractDigest).toBeTruthy();
      expect(result.record.intentDocHash).toBe('sha256:current-server');
      expect(result.record.resultingCandidateId).toBe(input.candidateId);
    });

    it('does not bind a split candidate when the stored parent belongs to another pain', async () => {
      const input = seedCurrentLineage(true, true);
      const result = await store.record(makeInput({ ...input, id: 'rec-wrong-parent', painId: 'pain-1' }));
      expect(result.record.contractDigest).toBeUndefined();
      expect(result.record.resultingCandidateId).toBeUndefined();
    });

    it('does not fall back to a legacy dependency array when canonical metadata exists but has no edge', async () => {
      const input = seedCurrentLineage(true, true);
      const db = connection.getDb();
      const metadata = serializePITaskMetadata({
        dependencyTaskIds: [], channel: 'prompt', pipelineMode: 'full_chain',
        timeoutMs: 300_000, inputArtifactRefs: [], outputArtifactRefs: [],
      });
      db.prepare("UPDATE tasks SET diagnostic_json = ? WHERE task_id = 'dreamer-current'").run(
        JSON.stringify({ ...JSON.parse(metadata), dependencyTaskIds: [`diag_router-${input.taskId}`] }),
      );
      const result = await store.record(makeInput({ ...input, id: 'rec-canonical-empty' }));
      expect(result.record.contractDigest).toBeUndefined();
      expect(result.record.resultingCandidateId).toBeUndefined();
    });

    it('resolves the artifact through candidate lineage and ignores the client hash', async () => {
      const result = await store.record(makeInput({
        id: 'rec-lineage',
        painId: 'pain-1',
        taskId: 'diag-1',
        candidateId: 'cand-1',
        intentDocHash: 'sha256:client-submitted',
      }));
      expect(result.created).toBe(true);
      expect(result.record.contractDigest).toBeTruthy();
      expect(result.record.intentDocHash).toBe('sha256:server');
      expect(result.record.resultingCandidateId).toBe('cand-1');
    });

    it('refuses the digest when the candidate is not linked to the named pain', async () => {
      const result = await store.record(makeInput({
        id: 'rec-cross-pain',
        painId: 'pain-other',
        taskId: 'diag-1',
        candidateId: 'cand-1',
      }));
      expect(result.record.contractDigest).toBeUndefined();
      expect(result.record.resultingCandidateId).toBeUndefined();
    });

    it('fails closed when the lineage holds more than one contract artifact', async () => {
      seedTask('scribe-2', 'scribe', { dependencyTaskIds: ['philosopher-1'] });
      seedArtifact('pi-scribe-2', 'scribe-2', 'sha256:server-2');
      const result = await store.record(makeInput({
        id: 'rec-ambiguous',
        painId: 'pain-1',
        taskId: 'diag-1',
        candidateId: 'cand-1',
      }));
      expect(result.record.contractDigest).toBeUndefined();
      expect(result.record.resultingCandidateId).toBeUndefined();
    });

    it('rejects an explicitly named artifact that is outside the named lineage', async () => {
      // A contract artifact from a DIFFERENT pain must not become a credential.
      seedTask('diag-other', 'diagnostician');
      seedTask('scribe-other', 'scribe', { dependencyTaskIds: ['diag-other'] });
      seedArtifact('pi-scribe-other', 'scribe-other', 'sha256:other-pain');
      const result = await store.record(makeInput({
        id: 'rec-forged-artifact',
        painId: 'pain-1',
        taskId: 'diag-1',
        candidateId: 'cand-1',
        artifactId: 'pi-scribe-other',
      }));
      expect(result.record.contractDigest).toBeUndefined();
    });
  });
});
