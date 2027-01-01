import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRuntimeStateHandle,
  getDefaultPdConfig,
  pickDiagnosticianCandidate,
  SqliteContextAssembler,
  SqliteHistoryQuery,
} from '@principles/core/runtime';
import { applyTrajectorySchemaBase } from '@principles/core/runtime/trajectory-schema';
import { openCoreSqliteDatabase, safeCloseCoreSqliteDatabase } from '@principles/core/runtime/sqlite-open';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  recordObservationOpportunity,
} from '@principles/core/runtime/forward-evidence';
import { addPrincipleToLedger, type LedgerPrinciple } from '@principles/core/principle-tree-ledger';
import { runInternalizationConsumerCycle } from '../src/internalization-consumer-cycle.js';
import { loadPdConfigForPlugin } from '../src/pd-config.js';
import { runSucceededDiagnosisPostProcessing, reconcileWaitingForEvidenceCandidates } from '../src/diagnosis-post-processing.js';
import { admitOwnerApprovedInboxCandidate } from '../src/pain-inbox.js';
import { ensureGovernanceSchema, recordConversationIngestionConsent } from '../src/index.js';
import { ensureGovernanceAdmissionSchema } from '../src/governance-admission-storage.js';
import { readPluginCorrection } from '../src/plugin-trajectory-turn-store.js';
import { createGovernanceTrajectoryTurnReader } from '../src/governance-trajectory-turn-reader.js';
import { tryCloseObservationOpportunityWhenAuthorized } from '../src/forward-observation.js';
import { createWorkspaceSourceRuleEvidence } from '../src/workspace-source-rule-evidence.js';
import { createConsentLedgerSourceMaterialAuthorization } from '../src/source-material-authorization.js';

const dirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeMinimalConfig(workspaceDir: string, diagnosticianEnabled = false): void {
  const pdDir = path.join(workspaceDir, '.pd');
  fs.mkdirSync(pdDir, { recursive: true });
  const cfg = getDefaultPdConfig();
  cfg.internalAgents.agents.diagnostician.enabled = diagnosticianEnabled;
  fs.writeFileSync(path.join(pdDir, 'config.yaml'), JSON.stringify(cfg, null, 2), 'utf8');
}

function writeLedgerWithPrinciple(workspaceDir: string, id: string, candidateId: string, status: 'candidate' | 'active' | 'archived' = 'active'): void {
  const stateDir = path.join(workspaceDir, '.state');
  fs.mkdirSync(stateDir, { recursive: true });
  const now = '2027-01-01T00:00:00.000Z';
  const principle: LedgerPrinciple = {
    id,
    version: 1,
    text: 'Verify before mutating',
    triggerPattern: 'before write',
    action: 'verify first',
    status,
    priority: 'P1',
    scope: 'general',
    evaluability: 'manual_only',
    valueScore: 0,
    adherenceRate: 0,
    painPreventedCount: 0,
    derivedFromPainIds: [candidateId],
    ruleIds: [],
    conflictsWithPrincipleIds: [],
    createdAt: now,
    updatedAt: now,
  };
  addPrincipleToLedger(stateDir, principle);
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SPEC-PD-EVIDENCE-RECOVERY-001 Round 2 production-path regressions', () => {
  it('R2-1: rollout_reviewer auto-recovery parses pi_metadata.humanReviewContext, clears expired leases, skips active leases & archived targets, and paginates past unresolved rows', async () => {
    const workspaceDir = mkTmp('pd-r2-rollout-');
    writeMinimalConfig(workspaceDir);
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    const db = handle.stateManager.connection.getDb();
    try {
      // Seed 6 desensitized replicas of the exact real OpenClaw rollout_reviewer NHR rows:
      // 5 carry expired leases, 1 carries null lease; all store humanReviewContext inside pi_metadata.
      const resolvedIds = [
        { cid: 'c-real-1', pid: '11111111-1111-4111-8111-111111111101', expiredLease: true },
        { cid: 'c-real-2', pid: '11111111-1111-4111-8111-111111111102', expiredLease: true },
        { cid: 'c-real-3', pid: '11111111-1111-4111-8111-111111111103', expiredLease: true },
        { cid: 'c-real-4', pid: '11111111-1111-4111-8111-111111111104', expiredLease: true },
        { cid: 'c-real-5', pid: '11111111-1111-4111-8111-111111111105', expiredLease: true },
        { cid: 'c-real-6', pid: '11111111-1111-4111-8111-111111111106', expiredLease: false },
      ];
      const activeLeaseCid = 'c-active-lease';
      const archivedTargetCid = 'c-archived-target';
      const now = '2027-01-01T00:00:00.000Z';

      // Build ledger with 6 active principles + 1 active-lease principle + 1 archived principle
      const stateDir = path.join(workspaceDir, '.state');
      fs.mkdirSync(stateDir, { recursive: true });
      for (const r of resolvedIds) {
        addPrincipleToLedger(stateDir, {
          id: r.pid, version: 1, text: `Principle ${r.cid}`, triggerPattern: 't', action: 'a',
          status: 'active', priority: 'P1', scope: 'general', evaluability: 'manual_only',
          valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [r.cid],
          ruleIds: [], conflictsWithPrincipleIds: [], createdAt: now, updatedAt: now,
        });
      }
      addPrincipleToLedger(stateDir, {
        id: '11111111-1111-4111-8111-111111111107', version: 1, text: 'Active lease', triggerPattern: 't', action: 'a',
        status: 'active', priority: 'P1', scope: 'general', evaluability: 'manual_only',
        valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [activeLeaseCid],
        ruleIds: [], conflictsWithPrincipleIds: [], createdAt: now, updatedAt: now,
      });
      addPrincipleToLedger(stateDir, {
        id: '11111111-1111-4111-8111-111111111108', version: 1, text: 'Archived', triggerPattern: 't', action: 'a',
        status: 'archived', priority: 'P1', scope: 'general', evaluability: 'manual_only',
        valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [archivedTargetCid],
        ruleIds: [], conflictsWithPrincipleIds: [], createdAt: now, updatedAt: now,
      });

      const insertRollout = (taskId: string, cid: string, updatedAt: string, leaseOwner: string | null, leaseExpiresAt: string | null) => {
        const diag = JSON.stringify({
          pi_metadata: {
            dependencyTaskIds: [],
            channel: 'prompt',
            pipelineMode: 'full_chain',
            timeoutMs: 300000,
            inputArtifactRefs: [],
            outputArtifactRefs: [],
            parentTaskId: `eval-${cid}`,
            correlationId: cid,
            rejectionCount: 0,
            runnerDecision: 'approve_rollout',
            completionIntent: { decision: 'approve_rollout', sourceRunId: `run_${taskId}_1`, revisionEpoch: 0, status: 'pending' },
            humanReviewContext: {
              reasonCode: 'rollout_dispatch_refused',
              sourceRunId: `run_${taskId}_1`,
              sourceArtifactId: `pi-art-${taskId}`,
              sourceArtifactHash: 'a'.repeat(64),
              revisionEpoch: 0,
              detail: 'missing',
              createdAt: updatedAt,
            },
          },
        });
        db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, lease_owner, lease_expires_at, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
          VALUES (?, 'rollout_reviewer', 'needs_human_review', ?, ?, ?, 1, 3, ?, ?, ?)`)
          .run(taskId, cid, leaseOwner, leaseExpiresAt, diag, updatedAt, updatedAt);
      };

      // Insert 10 unresolved rows ahead of the 6 resolved rows to verify cursor pagination (no starvation!)
      for (let i = 0; i < 10; i += 1) {
        insertRollout(`rollout_reviewer-unres-${i}-prompt`, `c-unres-${i}`, `2026-12-01T00:00:0${i}.000Z`, null, null);
      }
      // Insert active lease & archived target
      insertRollout('rollout_reviewer-active-lease-prompt', activeLeaseCid, '2026-12-10T00:00:00.000Z', 'other-worker', '2099-01-01T00:00:00.000Z');
      insertRollout('rollout_reviewer-archived-prompt', archivedTargetCid, '2026-12-11T00:00:00.000Z', null, null);
      // Insert the 6 real-shaped resolvable rows
      resolvedIds.forEach((r, idx) => {
        insertRollout(
          `rollout_reviewer-${r.cid}-prompt`,
          r.cid,
          `2026-12-1${idx + 2}T00:00:00.000Z`,
          r.expiredLease ? 'service-host-worker' : null,
          r.expiredLease ? '2026-12-16T11:35:11.840Z' : null,
        );
      });
    } finally {
      await handle.close();
    }

    const events: { event: string; payload: string }[] = [];
    const ports = {
      owner: 'test-worker',
      logLabel: 'Test',
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      emitEvent: (event: string, payload: string) => { events.push({ event, payload }); },
    };

    // Run 3 bounded cycles so cursor advances past the 10 unresolved rows and reaches all 6 real-shaped rows.
    await runInternalizationConsumerCycle(workspaceDir, ports);
    await runInternalizationConsumerCycle(workspaceDir, ports);
    await runInternalizationConsumerCycle(workspaceDir, ports);

    const check = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const db2 = check.stateManager.connection.getDb();
      for (let i = 1; i <= 6; i += 1) {
        const row = db2.prepare(`SELECT status, lease_owner, lease_expires_at, diagnostic_json FROM tasks WHERE task_id = ?`)
          .get(`rollout_reviewer-c-real-${i}-prompt`) as { status: string; lease_owner: string | null; lease_expires_at: string | null; diagnostic_json: string };
        expect(row.status).toBe('pending');
        expect(row.lease_owner).toBeNull();
        expect(row.lease_expires_at).toBeNull();
        // completionIntent MUST be preserved for zero-LLM dispatch
        expect(JSON.parse(row.diagnostic_json).pi_metadata.completionIntent.status).toBe('pending');
      }
      // Active lease MUST NOT be reopened
      const activeRow = db2.prepare(`SELECT status FROM tasks WHERE task_id = 'rollout_reviewer-active-lease-prompt'`).get() as { status: string };
      expect(activeRow.status).toBe('needs_human_review');
      // Archived target principle MUST NOT be reopened
      const archivedRow = db2.prepare(`SELECT status FROM tasks WHERE task_id = 'rollout_reviewer-archived-prompt'`).get() as { status: string };
      expect(archivedRow.status).toBe('needs_human_review');
    } finally {
      await check.close();
    }
  });

  it('R2-2: waiting_for_evidence never expires purely by created_at age, reopens at most once on real evidence change, and preserves Owner decisions', async () => {
    const workspaceDir = mkTmp('pd-r2-wfe-');
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    try {
      const db = handle.stateManager.connection.getDb();
      const oldIso = '2026-01-01T00:00:00.000Z';
      const nowIso = '2027-01-01T00:00:00.000Z';
      db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
        VALUES ('t-old', 'diagnostician', 'succeeded', 'p-old', 0, 3, ?, ?, ?)`).run(
        JSON.stringify({ sourcePainId: 'p-old', evidence: [{ sourceRef: 'ev-1', note: 'initial' }] }),
        oldIso,
        oldIso,
      );
      db.prepare(`INSERT INTO runs (run_id, task_id, runtime_kind, attempt_number, started_at, ended_at, execution_status, created_at, updated_at)
        VALUES ('r-old', 't-old', 'pi-ai', 1, ?, ?, 'succeeded', ?, ?)`).run(oldIso, oldIso, oldIso, oldIso);
      db.prepare(`INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at)
        VALUES ('a-old', 'r-old', 't-old', 'diagnosis', '{}', ?)`).run(oldIso);

      // 1) Very old candidate (>365d) with unchanged material: MUST stay waiting_for_evidence (never expire purely by created_at!)
      db.prepare(`INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, source_recommendation_json, idempotency_key, recommendation_kind, status, admission_json, created_at)
        VALUES ('c-aged', 'a-old', 't-old', 'r-old', 'aged', 'd', '{}', 'idem-aged', 'rule', 'pending', ?, ?)`).run(
        JSON.stringify({
          schemaVersion: 1,
          evaluations: [{
            evaluationId: 'ae-1', decision: 'needs_evidence', reason: 'confidence_below_threshold', nextAction: 'wait',
            evaluatedAt: oldIso, policyVersion: 'v1', provenance: 'test',
            inputEvidenceCount: 1, ownerStatementPresent: false, recommendationKind: 'rule', confidence: 0.4,
            materialFingerprint: 'fp-old',
          }],
          processing: { state: 'waiting_for_evidence', attempts: 0, blockedReason: 'needs_evidence:confidence_below_threshold' },
        }),
        oldIso,
      );

      // 2) Candidate with an existing Owner decision: MUST NEVER be reopened automatically
      db.prepare(`INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, source_recommendation_json, idempotency_key, recommendation_kind, status, admission_json, created_at)
        VALUES ('c-owner-decided', 'a-old', 't-old', 'r-old', 'decided', 'd', '{}', 'idem-owner', 'prompt', 'pending', ?, ?)`).run(
        JSON.stringify({
          schemaVersion: 1,
          evaluations: [],
          ownerDecisions: [{ decisionId: 'od-1', decision: 'create', executionStatus: 'pending', ownerId: 'owner-1', identitySource: 'env', reason: 'ok', recordedAt: nowIso }],
          processing: { state: 'waiting_for_evidence', attempts: 0, blockedReason: 'prompt_target_principle_missing' },
        }),
        nowIso,
      );
      writeLedgerWithPrinciple(workspaceDir, '22222222-2222-4222-8222-222222222222', 'c-owner-decided', 'active');

      // First pass: establishes baseline material fingerprint; neither expires nor overrides owner decision.
      const r1 = reconcileWaitingForEvidenceCandidates(workspaceDir, handle, Date.parse('2027-01-01T12:00:00.000Z'));
      expect(r1.expired).toBe(0);
      expect(r1.reopened).toBe(0);
      const agedAfter1 = JSON.parse((db.prepare(`SELECT admission_json FROM principle_candidates WHERE candidate_id='c-aged'`).get() as { admission_json: string }).admission_json);
      expect(agedAfter1.processing.state).toBe('waiting_for_evidence');

      // Now real evidence changes on the source task -> should reopen c-aged ONCE
      db.prepare(`UPDATE tasks SET diagnostic_json = ?, updated_at = ? WHERE task_id = 't-old'`).run(
        JSON.stringify({
          sourcePainId: 'p-old',
          evidence: [
            { sourceRef: 'ev-1', note: 'initial' },
            { sourceRef: 'tool_call:99', note: 'new verified native tool evidence' },
          ],
        }),
        nowIso,
      );
      db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, created_at, updated_at, lease_owner, lease_expires_at)
        VALUES ('diag_router-t-old','diag_router','leased','t-old',1,3,?,?,'active-worker','2099-01-01T00:00:00Z')`).run(oldIso, oldIso);
      expect(reconcileWaitingForEvidenceCandidates(workspaceDir, handle).reopened).toBe(0);
      db.exec("UPDATE tasks SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL WHERE task_id='diag_router-t-old'");
      db.exec(`CREATE TRIGGER reject_round BEFORE UPDATE OF status ON tasks
        WHEN NEW.task_kind='diagnostician' BEGIN SELECT RAISE(ABORT,'test interrupted queue'); END`);
      expect(() => reconcileWaitingForEvidenceCandidates(workspaceDir, handle)).toThrow('test interrupted queue');
      const events: string[] = [];
      await runSucceededDiagnosisPostProcessing({
        workspaceDir, owner: 'recovery-test', effectiveConfig: loadPdConfigForPlugin(workspaceDir).effective,
        sourceMaterialAuthorization: createConsentLedgerSourceMaterialAuthorization(workspaceDir),
        emitEvent: (name, detail) => { if (name === 'POST_PROCESSING') events.push(detail); },
      });
      expect(events).toContainEqual(expect.stringContaining('evidence_reconciliation_failed'));
      expect(await handle.stateManager.getTask('t-old')).toMatchObject({ status: 'succeeded' });
      db.exec('DROP TRIGGER reject_round');
      const r2 = reconcileWaitingForEvidenceCandidates(workspaceDir, handle, Date.parse('2027-01-01T12:05:00.000Z'));
      expect(r2.reopened).toBe(1);
      const agedAfter2 = JSON.parse((db.prepare(`SELECT admission_json FROM principle_candidates WHERE candidate_id='c-aged'`).get() as { admission_json: string }).admission_json);
      expect(agedAfter2.processing.state).toBe('waiting_for_evidence');
      expect(reconcileWaitingForEvidenceCandidates(workspaceDir, handle).reopened).toBe(0);
      const queued = db.prepare("SELECT input_ref, diagnostic_json FROM tasks WHERE task_kind='diagnostician' AND status='pending'").all();
      expect(queued).toEqual([{ input_ref: 'p-old', diagnostic_json: expect.stringContaining('tool_call:99') }]);

      expect(await handle.stateManager.getTask('diag_router-t-old')).toMatchObject({ status: 'pending' });
      expect(await pickDiagnosticianCandidate(handle.stateManager, 10, nowIso)).toMatchObject({
        inputRef: 'p-old', taskKind: 'diagnostician', status: 'pending',
      });
      db.exec("UPDATE tasks SET status='succeeded' WHERE task_id='t-old'");
      // Removing or reordering references and changing notes cannot spend another diagnosis.
      for (const refs of [['tool_call:99'], ['tool_call:99', 'ev-1']]) {
        db.prepare("UPDATE tasks SET diagnostic_json = ? WHERE task_id='t-old'").run(JSON.stringify({
          sourcePainId: 'p-old', evidence: refs.map(sourceRef => ({ sourceRef, note: 'edited' })),
        }));
        expect(reconcileWaitingForEvidenceCandidates(workspaceDir, handle).reopened).toBe(0);
      }
      // Owner-decided candidate stayed untouched
      const ownerAfter = JSON.parse((db.prepare(`SELECT admission_json FROM principle_candidates WHERE candidate_id='c-owner-decided'`).get() as { admission_json: string }).admission_json);
      expect(ownerAfter.processing.state).toBe('waiting_for_evidence');
    } finally {
      await handle.close();
    }
  });

  it('does not reopen a missing principle until the ledger resolves it and fingerprints the whole diagnostic parent row', async () => {
    const workspaceDir = mkTmp('pd-r2-wfe-eligibility-');
    const h = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    try {
      const db = h.stateManager.connection.getDb();
      const now = '2027-01-01T00:00:00.000Z';
      const insertTask = db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at) VALUES (?, ?, 'succeeded', ?, 0, 3, ?, ?, ?)`);
      insertTask.run('parent', 'diagnostician', 'pain', null, now, now);
      insertTask.run('child', 'diag_router', 'parent', JSON.stringify({ evidence: ['child-only-evidence'] }), now, now);
      db.prepare(`INSERT INTO runs (run_id, task_id, runtime_kind, attempt_number, started_at, ended_at, execution_status, created_at, updated_at) VALUES ('run', 'child', 'pi-ai', 1, ?, ?, 'succeeded', ?, ?)`).run(now, now, now, now);
      db.prepare(`INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES ('art','run','child','diagnosis','{}',?)`).run(now);
      const parentFingerprint = createHash('sha256').update(JSON.stringify({ sourceTaskStatus: 'succeeded', evidencePayload: null, resolvedPrincipleId: null, resolvedPrincipleEligible: false })).digest('hex');
      const insertCandidate = db.prepare(`INSERT INTO principle_candidates (candidate_id,artifact_id,task_id,source_run_id,title,description,source_recommendation_json,idempotency_key,recommendation_kind,status,admission_json,created_at) VALUES (?, 'art','child','run','pending','d','{}',?,'prompt','pending',?,?)`);
      for (const [id, blockedReason] of [['needs-evidence', 'needs_evidence:claim_evidence_insufficient'], ['needs-principle', 'prompt_target_principle_missing']]) {
        insertCandidate.run(id,id,JSON.stringify({ schemaVersion:1,evaluations:[],processing:{state:'waiting_for_evidence',attempts:0,blockedReason,lastObservedEvidenceFingerprint:parentFingerprint} }),now);
      }
      const state = (id: string) => JSON.parse((db.prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?').get(id) as {admission_json:string}).admission_json).processing;
      expect(reconcileWaitingForEvidenceCandidates(workspaceDir,h).reopened).toBe(0);
      db.prepare('UPDATE tasks SET diagnostic_json=? WHERE task_id=?').run(JSON.stringify({ evidence: ['new-parent-evidence'] }), 'parent');
      expect(reconcileWaitingForEvidenceCandidates(workspaceDir,h).reopened).toBe(1);
      expect(state('needs-evidence').state).toBe('not_started');
      expect(state('needs-principle').blockedReason).toBe('prompt_target_principle_missing');
      expect(state('needs-principle').state).toBe('waiting_for_evidence');
      expect(state('needs-principle').lastObservedEvidenceFingerprint).not.toBe(parentFingerprint);
      expect(reconcileWaitingForEvidenceCandidates(workspaceDir,h).reopened).toBe(0);
      writeLedgerWithPrinciple(workspaceDir,'33333333-3333-4333-8333-333333333333','needs-principle');
      expect(reconcileWaitingForEvidenceCandidates(workspaceDir,h).reopened).toBe(1);
      expect(state('needs-principle').state).toBe('not_started');
      expect(reconcileWaitingForEvidenceCandidates(workspaceDir,h).reopened).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('R2-3: OpenClaw Pain Inbox approval restores verified assistant turn + native tool_calls without guessing latest call, and keeps prose path when anchor missing', async () => {
    const workspaceDir = mkTmp('pd-r2-inbox-');
    writeMinimalConfig(workspaceDir, true);
    recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'r2-3',
    });
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    await handle.close();

    const trajPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(trajPath), { recursive: true });
    const db = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: false });
    try {
      applyTrajectorySchemaBase(db, { views: true });
      ensureGovernanceSchema(db);
      ensureGovernanceAdmissionSchema(db);
      db.prepare(`INSERT INTO sessions (session_id, started_at, updated_at) VALUES ('s-oc-1', '2027-01-01T00:00:00.000Z', '2027-01-01T00:05:00.000Z')`).run();
      db.prepare(`INSERT INTO assistant_turns (id, session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
        VALUES (10, 's-oc-1', 'run-target', 'p', 'm', 'did target', 'did target', '{}', '{}', '2027-01-01T00:01:00.000Z')`).run();
      db.prepare(`INSERT INTO assistant_turns (id, session_id, run_id, provider, model, raw_text, sanitized_text, usage_json, empathy_signal_json, created_at)
        VALUES (11, 's-oc-1', 'run-later', 'p', 'm', 'did later', 'did later', '{}', '{}', '2027-01-01T00:04:00.000Z')`).run();
      db.prepare(`INSERT INTO user_turns (id, session_id, turn_index, raw_text, raw_excerpt, correction_detected, references_assistant_turn_id, created_at)
        VALUES (20, 's-oc-1', 2, 'you ran the wrong command', 'you ran the wrong command', 1, 10, '2027-01-01T00:02:00.000Z')`).run();
      db.prepare(`INSERT INTO user_turns (id, session_id, turn_index, raw_text, raw_excerpt, correction_detected, references_assistant_turn_id, created_at)
        VALUES (21, 's-oc-1', 3, 'general prose reminder', 'general prose reminder', 1, NULL, '2027-01-01T00:05:00.000Z')`).run();
      db.prepare(`INSERT INTO tool_calls (id, host_kind, session_id, turn_id, tool_name, tool_use_id, outcome, params_json, created_at)
        VALUES (501, 'openclaw', 's-oc-1', 'run-target', 'exec', 'tu-target', 'success', '{"command":"git push"}', '2027-01-01T00:00:45.000Z')`).run();
      db.prepare(`INSERT INTO tool_calls (id, host_kind, session_id, turn_id, tool_name, tool_use_id, outcome, params_json, created_at)
        VALUES (502, 'openclaw', 's-oc-1', 'run-later', 'exec', 'tu-later', 'success', '{"command":"ls"}', '2027-01-01T00:03:45.000Z')`).run();
      db.prepare(`INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, references_assistant_turn_id, created_at)
        VALUES ('conf-anchored', 's-oc-1', 20, 'occ-1', 'you ran the wrong command', '[]', 'user_correction', 'pending', 'inbox_candidate', 10, '2027-01-01T00:02:01.000Z')`).run();
      db.prepare(`INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, references_assistant_turn_id, created_at)
        VALUES ('conf-unanchored', 's-oc-1', 21, 'occ-2', 'general prose reminder', '[]', 'user_correction', 'pending', 'inbox_candidate', NULL, '2027-01-01T00:05:01.000Z')`).run();
    } finally {
      safeCloseCoreSqliteDatabase(db);
    }

    const resAnchored = await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: 'oc:conf-anchored' });
    expect(resAnchored.ok).toBe(true);
    if (!resAnchored.ok) throw new Error('expected resAnchored.ok');
    expect(resAnchored.disposition).toBe('inbox_approved');
    expect(resAnchored.diagnosticianTaskId).toBeTruthy();
    if (!resAnchored.diagnosticianTaskId) throw new Error('expected diagnosticianTaskId');

    const stateHandle = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const task = await stateHandle.stateManager.getTask(resAnchored.diagnosticianTaskId);
      expect(task).not.toBeNull();
      const diag = JSON.parse(task!.diagnosticJson ?? '{}') as { correctionEvidence?: { turnIndex?: number; referencesAssistantTurnId?: number } };
      expect(diag.correctionEvidence?.turnIndex).toBe(2);
      expect(diag.correctionEvidence?.referencesAssistantTurnId).toBe(10);

      const auth = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
      const assembler = new SqliteContextAssembler(
        stateHandle.stateManager.taskStore,
        new SqliteHistoryQuery(stateHandle.stateManager.connection),
        stateHandle.stateManager.runStore,
        {
          trajectoryTurnReader: createGovernanceTrajectoryTurnReader({ workspaceDir, sourceMaterialAuthorization: auth }),
          sourceMaterialAuthorization: auth,
        },
      );
      const ctx = await assembler.assemble(resAnchored.diagnosticianTaskId);
      const toolEntries = ctx.conversationWindow.filter((e) => e.role === 'tool');
      expect(toolEntries.map((e) => e.toolCallRowId)).toEqual([501]);
    } finally {
      await stateHandle.close();
    }

    // Unanchored confirmation still succeeds for prose learning without guessing run-later / tool 502!
    const resUnanchored = await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: 'oc:conf-unanchored' });
    expect(resUnanchored.ok).toBe(true);
    if (!resUnanchored.ok) throw new Error('expected resUnanchored.ok');
    expect(resUnanchored.disposition).toBe('inbox_approved');
    expect(resUnanchored.diagnosticianTaskId).toBeTruthy();
    if (!resUnanchored.diagnosticianTaskId) throw new Error('expected diagnosticianTaskId');
    const stateHandle2 = await createRuntimeStateHandle({ workspaceDir, readonly: true, bootstrapIfMissing: false });
    try {
      const task2 = await stateHandle2.stateManager.getTask(resUnanchored.diagnosticianTaskId);
      const diag2 = JSON.parse(task2!.diagnosticJson ?? '{}') as { correctionEvidence?: { referencesAssistantTurnId?: number } };
      expect(diag2.correctionEvidence?.referencesAssistantTurnId).toBeUndefined();
    } finally {
      await stateHandle2.close();
    }
  });

  it('R2-6: truncated tool_call set (51 rows, or budget-cropped) NEVER claims uniqueIdentity or emits single toolCallRowId', () => {
    const workspaceDir = mkTmp('pd-r2-trunc-');
    const trajPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(trajPath), { recursive: true });
    const db = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: false });
    try {
      db.exec(`
        CREATE TABLE user_turns (id INTEGER PRIMARY KEY, session_id TEXT, turn_index INTEGER, references_assistant_turn_id INTEGER, created_at TEXT, raw_text TEXT, raw_excerpt TEXT, correction_detected INTEGER);
        CREATE TABLE assistant_turns (id INTEGER PRIMARY KEY, session_id TEXT, run_id TEXT, created_at TEXT, sanitized_text TEXT);
        CREATE TABLE tool_calls (id INTEGER PRIMARY KEY, host_kind TEXT, session_id TEXT, turn_id TEXT, tool_name TEXT, tool_use_id TEXT, outcome TEXT, error_message TEXT, params_json TEXT, created_at TEXT);
        CREATE TABLE observation_opportunities (id INTEGER PRIMARY KEY, tool_call_rowid INTEGER, correlation_status TEXT, conflict_count INTEGER, invalid_reason TEXT);
      `);
      db.prepare(`INSERT INTO assistant_turns VALUES (10, 's1', 'run-big', '2027-01-01T00:05:00.000Z', 'reply')`).run();
      db.prepare(`INSERT INTO user_turns VALUES (20, 's1', 2, 10, '2027-01-01T00:06:00.000Z', 'wrong', 'wrong', 1)`).run();
      // 1 eligible call + 50 post-correction calls = 51 total -> triggers LIMIT 51 truncation!
      db.prepare(`INSERT INTO tool_calls VALUES (1, 'openclaw', 's1', 'run-big', 'exec', 'tu-1', 'success', NULL, '{}', '2027-01-01T00:01:00.000Z')`).run();
      for (let i = 2; i <= 51; i += 1) {
        db.prepare(`INSERT INTO tool_calls VALUES (?, 'openclaw', 's1', 'run-big', 'exec', ?, 'success', NULL, '{}', '2027-01-01T00:07:00.000Z')`)
          .run(i, `tu-${i}`);
      }
    } finally {
      safeCloseCoreSqliteDatabase(db);
    }
    const res = readPluginCorrection(workspaceDir, { sessionId: 's1', turnIndex: 2, replyId: 10, openclawSourceAuthorized: true });
    expect(res.toolCallsTruncated).toBe(true);
    // MUST NOT treat the surviving 1 row from a truncated 51-row set as uniqueIdentity!
    expect(res.turnToolCalls?.some((c) => c.uniqueIdentity)).toBe(false);
  });

  it('R2-7: tryCloseObservationOpportunityWhenAuthorized verifies actual DB state (never reports closed:true on missing DB, 0 matches, or INDETERMINATE) and late Pain invalidates NO_PAIN_SIGNAL', async () => {
    const workspaceDir = mkTmp('pd-r2-close-');
    // (a) Missing DB -> closed MUST be false!
    const missing = tryCloseObservationOpportunityWhenAuthorized({
      workspaceDir, hostKind: 'openclaw', sessionId: 's1', turnId: 't1',
    });
    expect(missing.closed).toBe(false);
    expect(missing.reason).toBe('trajectory_db_missing');

    // (b) Existing DB with 0 matching opportunities -> closed MUST be false!
    const trajPath = resolveTrajectoryDbPath(workspaceDir);
    fs.mkdirSync(path.dirname(trajPath), { recursive: true });
    const db = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: false });
    try {
      applyTrajectorySchemaBase(db, { views: true });
      ensureGovernanceSchema(db);
      ensureGovernanceAdmissionSchema(db);
    } finally {
      safeCloseCoreSqliteDatabase(db);
    }
    const noMatch = tryCloseObservationOpportunityWhenAuthorized({
      workspaceDir, hostKind: 'openclaw', sessionId: 's1', turnId: 't-none',
    });
    expect(noMatch.closed).toBe(false);
    expect(noMatch.reason).toBe('no_matching_opportunity');

    // (c) Matching opportunity with candidate-only stop -> becomes INDETERMINATE, NOT closed:true!
    const db2 = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: true });
    try {
      recordObservationOpportunity(db2, {
        hostKind: 'openclaw',
        openClawPre: { sessionId: 's1', runId: 't1', toolCallId: 'tc-1' },
        sessionId: 's1',
        turnId: 't1',
        toolCallId: 'tc-1',
        toolName: 'exec',
        params: {},
        workspaceDir,
        preReceivedAt: '2027-01-01T00:00:00.000Z',
      });
    } finally {
      safeCloseCoreSqliteDatabase(db2);
    }
    const indeterminate = tryCloseObservationOpportunityWhenAuthorized({
      workspaceDir, hostKind: 'openclaw', sessionId: 's1', turnId: 't1',
    });
    expect(indeterminate.closed).toBe(false);
    expect(indeterminate.reason).toBe('indeterminate_pain_settlement_unproven');

    // (d) Late Pain via approvePainInboxItem invalidates prior CLOSED / NO_PAIN_SIGNAL observation
    writeMinimalConfig(workspaceDir, true);
    recordConversationIngestionConsent(workspaceDir, 'openclaw', {
      decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'r2-7',
    });
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    await handle.close();
    const db3 = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: true });
    try {
      db3.prepare(`UPDATE observation_opportunities SET close_state = 'CLOSED', behavior_classification = 'NO_PAIN_SIGNAL' WHERE host_session_id = 's1'`).run();
      ensureGovernanceSchema(db3);
      ensureGovernanceAdmissionSchema(db3);
      db3.prepare(`INSERT INTO sessions (session_id, started_at, updated_at) VALUES ('s1', '2027-01-01T00:00:00.000Z', '2027-01-01T00:05:00.000Z')`).run();
      db3.prepare(`INSERT INTO user_turns (id, session_id, turn_index, raw_text, raw_excerpt, correction_detected, created_at)
        VALUES (30, 's1', 1, 'late correction', 'late correction', 1, '2027-01-01T00:02:00.000Z')`).run();
      db3.prepare(`INSERT INTO signal_confirmations (id, session_id, user_turn_rowid, occurrence_id, excerpt, terms_json, suggested_type, status, resolution, created_at)
        VALUES ('conf-late', 's1', 30, 'occ-late', 'late correction', '[]', 'user_correction', 'pending', 'inbox_candidate', '2027-01-01T00:02:01.000Z')`).run();
    } finally {
      safeCloseCoreSqliteDatabase(db3);
    }
    const lateRes = await admitOwnerApprovedInboxCandidate({ workspaceDir, itemId: 'oc:conf-late' });
    expect(lateRes.ok).toBe(true);
    const db4 = openCoreSqliteDatabase(trajPath, { readonly: true, fileMustExist: true });
    try {
      const opp = db4.prepare(`SELECT close_state, behavior_classification FROM observation_opportunities WHERE host_session_id = 's1'`).get() as { close_state: string; behavior_classification: string };
      expect(opp.behavior_classification).toBe('INVALIDATED');
      expect(opp.close_state).toBe('INDETERMINATE');
    } finally {
      safeCloseCoreSqliteDatabase(db4);
    }
  });

  it('R2-5: source_rule diagnostics distinguish missing table, native host ambiguity, non-unique tool call, duplicate tool_use_id, and missing row (never classifying structural error as temporary wait)', async () => {
    const workspaceDir = mkTmp('pd-r2-srcrule-');
    const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
    try {
      const ev = createWorkspaceSourceRuleEvidence(workspaceDir, handle.stateManager.connection);
      const fakeFact = {
        schema: 'source-rule-association-fact-v1' as const,
        candidateId: 'cand-missing',
        taskId: 't-1',
        runId: 'r-1',
        artifactId: 'a-1',
        principleId: '11111111-1111-4111-8111-111111111111',
        principleVersion: 1,
        principleDigest: 'a'.repeat(64),
        sourceDigest: 'b'.repeat(64),
      };
      // Without matching artifact/candidate -> native_scope_missing (structural/prose-only, not temporary wait)
      const resMissing = ev.assessDraftQuality(fakeFact);
      expect(resMissing).toMatchObject({ ok: false, reason: 'native_scope_missing' });

      // Seed real artifact + candidate with valid router-context-v2 receipt to test each distinct failure class:
      const db = handle.stateManager.connection.getDb();
      const now = '2027-01-01T00:00:00.000Z';
      const pid = '33333333-3333-4333-8333-333333333333';
      writeLedgerWithPrinciple(workspaceDir, pid, 'cand-sr', 'active');
      const seedCase = (suffix: string, evidenceRefs: string[]) => {
        const tid = `t-${suffix}`, rid = `r-${suffix}`, aid = `a-${suffix}`, cid = `c-${suffix}`;
        const rec = {
          kind: 'rule',
          recommendationRef: `r-${suffix}`,
          description: 'check before mutating',
          triggerPattern: 'before write',
          action: 'check first',
          principleAssociation: {
            status: 'linked',
            relation: 'implements',
            target: { type: 'recommendation_ref', recommendationRef: 'p1' },
            rationale: 'linked in fixture',
            evidenceRefs,
          },
        };
        const envelope = {
          valid: true,
          diagnosisId: tid,
          schemaVersion: 'diagnostician-output-v2',
          summary: 'fixture diagnosis',
          rootCause: 'fixture root cause',
          confidence: 0.9,
          violatedPrinciples: [],
          evidence: evidenceRefs.map((ref) => ({ sourceRef: ref, note: 'fixture ref' })),
          recommendations: [rec],
          trustedContextReceipt: {
            schemaVersion: 'router-context-v2',
            taskId: tid,
            runId: rid,
            outputSchemaRef: 'diagnostician-output',
            contextHash: `ctx-${suffix}`,
            messageDigest: 'a'.repeat(64),
            systemPromptDigest: 'b'.repeat(64),
            predecessorDigests: [
              { artifactId: 'root', contentDigest: 'c'.repeat(64) },
              { artifactId: 'distiller', contentDigest: 'd'.repeat(64) },
            ],
            evidenceRefs,
            canonicalPrinciples: { status: 'available', principles: [] },
          },
        };
        db.prepare(`INSERT INTO tasks (task_id, task_kind, status, input_ref, attempt_count, max_attempts, diagnostic_json, created_at, updated_at)
          VALUES (?, 'diagnostician', 'succeeded', ?, 0, 3, '{}', ?, ?)`).run(tid, `p-${suffix}`, now, now);
        db.prepare(`INSERT INTO runs (run_id, task_id, runtime_kind, attempt_number, started_at, ended_at, execution_status, created_at, updated_at)
          VALUES (?, ?, 'pi-ai', 1, ?, ?, 'succeeded', ?, ?)`).run(rid, tid, now, now, now, now);
        db.prepare(`INSERT INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at)
          VALUES (?, ?, ?, 'diagnosis', ?, ?)`).run(aid, rid, tid, JSON.stringify(envelope), now);
        db.prepare(`INSERT INTO principle_candidates (candidate_id, artifact_id, task_id, source_run_id, title, description, source_recommendation_json, idempotency_key, recommendation_kind, status, created_at)
          VALUES (?, ?, ?, ?, 't', 'd', ?, ?, 'rule', 'pending', ?)`).run(cid, aid, tid, rid, JSON.stringify(rec), `idem-${suffix}`, now);
        return { ...fakeFact, candidateId: cid, taskId: tid, runId: rid, artifactId: aid, principleId: pid };
      };

      const ocRef = 'governance_observation:openclaw|s1|turn-1|user';
      const cdxRef = 'governance_observation:codex|s2|turn-1|user_message';

      // (a) Mixed hosts -> native_host_ambiguous
      const factAmbigHost = seedCase('ambighost', [ocRef, cdxRef, 'tool_call:101']);
      expect(ev.assessDraftQuality(factAmbigHost)).toMatchObject({ ok: false, reason: 'native_host_ambiguous' });

      // (b) Multiple tool_call refs on one host -> native_tool_call_not_unique
      const factMulti = seedCase('multi', [ocRef, 'tool_call:101', 'tool_call:102']);
      expect(ev.assessDraftQuality(factMulti)).toMatchObject({ ok: false, reason: 'native_tool_call_not_unique' });

      // (c) Without OpenClaw consent -> source_material_unauthorized!
      const factUnauth = seedCase('unauth', [ocRef, 'tool_call:101']);
      expect(ev.assessDraftQuality(factUnauth)).toMatchObject({ ok: false, reason: 'source_material_unauthorized' });

      // Grant OpenClaw consent to verify storage / row / identity distinctions
      recordConversationIngestionConsent(workspaceDir, 'openclaw', {
        decision: 'granted', decidedVia: 'owner_directive', disclosureVersion: 'test-v1', evidenceRef: 'r2-5',
      });

      // (d) Single tool_call ref, trajectory DB exists WITHOUT tool_calls table -> schema_table_missing!
      const trajPath = resolveTrajectoryDbPath(workspaceDir);
      fs.mkdirSync(path.dirname(trajPath), { recursive: true });
      const emptyTraj = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: false });
      try { emptyTraj.exec('CREATE TABLE dummy_only (id INTEGER PRIMARY KEY)'); } finally { safeCloseCoreSqliteDatabase(emptyTraj); }
      const factNoTable = seedCase('notable', [ocRef, 'tool_call:101']);
      expect(ev.assessDraftQuality(factNoTable)).toMatchObject({ ok: false, reason: 'schema_table_missing' });

      // (e) Trajectory DB has tool_calls table, but row 999 does not exist -> native_row_missing!
      fs.unlinkSync(trajPath);
      const traj2 = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: false });
      try { applyTrajectorySchemaBase(traj2, { views: true }); } finally { safeCloseCoreSqliteDatabase(traj2); }
      const factRowMissing = seedCase('rowmiss', [ocRef, 'tool_call:999']);
      expect(ev.assessDraftQuality(factRowMissing)).toMatchObject({ ok: false, reason: 'native_row_missing' });

      // (f) Row 777 exists, but duplicate tool_use_id in same session -> native_identity_ambiguous!
      const traj3 = openCoreSqliteDatabase(trajPath, { readonly: false, fileMustExist: true });
      try {
        traj3.prepare(`INSERT INTO tool_calls (id, host_kind, session_id, project_dir, turn_id, tool_name, tool_use_id, outcome, params_json, created_at)
          VALUES (777, 'openclaw', 's-dup', ?, 't1', 'exec', 'tu-dup', 'success', '{}', '2027-01-01T00:00:00.000Z')`).run(workspaceDir);
        traj3.prepare(`INSERT INTO tool_calls (id, host_kind, session_id, project_dir, turn_id, tool_name, tool_use_id, outcome, params_json, created_at)
          VALUES (778, 'openclaw', 's-dup', ?, 't1', 'exec', 'tu-dup', 'success', '{}', '2027-01-01T00:00:01.000Z')`).run(workspaceDir);
      } finally { safeCloseCoreSqliteDatabase(traj3); }
      const factDup = seedCase('dup', [ocRef, 'tool_call:777']);
      expect(ev.assessDraftQuality(factDup)).toMatchObject({ ok: false, reason: 'native_identity_ambiguous' });

      // (g) Pure prose/conversation refs (no governance host ref, no tool_call ref) -> native_scope_missing (prose-only), NOT native_host_ambiguous!
      const factProseOnly = seedCase('prose', ['owner_correction', 'agent_turn:2026-12-20T15:57:25.136Z']);
      expect(ev.assessDraftQuality(factProseOnly)).toMatchObject({ ok: false, reason: 'native_scope_missing' });

      // (h) Unmigrated readonly state.db lacking optional owner_reviewed_rule_boundaries table -> must NOT falsely report schema_table_missing!
      db.exec('DROP TABLE IF EXISTS owner_reviewed_rule_boundaries');
      expect(ev.assessDraftQuality(factProseOnly)).toMatchObject({ ok: false, reason: 'native_scope_missing' });
      expect(ev.assessDraftQuality(factRowMissing)).toMatchObject({ ok: false, reason: 'native_row_missing' });
    } finally {
      await handle.close();
    }
  });
});
