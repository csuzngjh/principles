import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { addPrincipleToLedger } from '../../../principle-tree-ledger.js';
import type { DiagnosticianOutputV2 } from '../../diagnostician-output.js';
import { sourceRuleWorkerRuntime } from '../../internalization/rule-policy/source-rule-runtime-services.js';
import { createRuntimeStateHandle } from '../../runtime-state-handle.js';
import type { SourceMaterialHostKind } from '../../source-material-authorization.js';
import { SqliteDiagnosticianCommitter } from '../commit/diagnostician-committer.js';
import { SqliteConnection } from '../sqlite-connection.js';

const time = '2026-12-18T07:00:00.000Z';
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const sourceRef: Record<SourceMaterialHostKind, string> = {
  codex: 'governance_observation:codex|local-fixture|turn-1|user_message',
  workbuddy: 'governance_observation:wb|local-fixture|turn-1',
  openclaw: 'governance_observation:openclaw|local-fixture|turn-1|user',
};
const principleText = 'Check the recording room before adding a recording.';
const ruleText = 'Make sure the recording room is ready before adding a recording.';

function associationCount(connection: SqliteConnection): number {
  const db = connection.getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_rule_association_facts'").get()) return 0;
  return db.prepare('SELECT COUNT(*) FROM source_rule_association_facts').pluck().get() as number;
}

async function commitDiagnosis(workspaceDir: string, host: SourceMaterialHostKind, plan: { admitted: boolean; text?: string }) {
  const reviewedText = plan.text ?? (plan.admitted ? principleText : 'Check a different recording before deleting it.');
  const handle = await createRuntimeStateHandle({ workspaceDir, readonly: false, bootstrapIfMissing: true });
  try {
    const { stateManager } = handle;
    const taskId = randomUUID();
    const runId = randomUUID();
    const ref = sourceRef[host];
    const output: DiagnosticianOutputV2 = {
      valid: true,
      diagnosisId: taskId,
      schemaVersion: 'diagnostician-output-v2',
      summary: 'A local fixture diagnosis.',
      rootCause: 'The recording room was not checked.',
      confidence: 0.92,
      violatedPrinciples: [],
      evidence: [{ sourceRef: ref, note: 'The original fixture turn.' }],
      recommendations: [
        {
          kind: 'rule', recommendationRef: 'r1', description: ruleText, triggerPattern: 'adding a recording', action: 'check first',
          principleAssociation: { status: 'linked', relation: 'implements',
            target: { type: 'recommendation_ref', recommendationRef: 'p1' }, rationale: 'Same round of diagnosis', evidenceRefs: [ref] },
        },
        { kind: 'principle', recommendationRef: 'p1', description: reviewedText, abstractedPrinciple: reviewedText },
      ],
    };
    await stateManager.createTask({ taskId, taskKind: 'diag_router', status: 'succeeded', inputRef: 'synthetic-local-episode',
      maxAttempts: 1, attemptCount: 1 });
    await stateManager.runStore.createRun({ runId, taskId, runtimeKind: 'test-double', startedAt: time, attemptNumber: 1,
      executionStatus: 'succeeded', outputPayload: JSON.stringify(output) });
    await new SqliteDiagnosticianCommitter(stateManager.connection).commit({
      taskId, runId, output, idempotencyKey: taskId, contentJson: JSON.stringify({
        ...output,
        trustedContextReceipt: {
          schemaVersion: 'router-context-v2', taskId, runId, outputSchemaRef: 'diagnostician-output', contextHash: 'same-fixture-round',
          messageDigest: digest('message'), systemPromptDigest: digest('prompt'),
          predecessorDigests: [{ artifactId: 'root', contentDigest: digest('root') }, { artifactId: 'distiller', contentDigest: digest('distill') }],
          evidenceRefs: [ref], canonicalPrinciples: { status: 'available', principles: [] },
        },
      }),
    });
    const candidates = await stateManager.getCandidatesByTaskId(taskId);
    const rule = candidates.find(candidate => candidate.rawRecommendationKind === 'rule');
    const target = candidates.find(candidate => candidate.rawRecommendationKind === 'principle');
    if (!rule || !target) throw new Error('Actual diagnostician committer did not create both candidates');
    const evaluation = await stateManager.appendAdmissionEvaluation(rule.candidateId, {
      evaluationId: randomUUID(), decision: plan.admitted ? 'admitted' : 'deferred', reason: 'synthetic_admission_fixture',
      nextAction: 'No human action', evaluatedAt: time, policyVersion: 'fixture', provenance: 'host_context_bound',
      inputEvidenceCount: 1, ownerStatementPresent: false, recommendationKind: 'rule', confidence: 0.92,
      materialFingerprint: digest(taskId), materialSummary: { inputEvidenceCount: 1, outputEvidenceCount: 1, ownerStatementPresent: false },
    });
    expect(evaluation.status).not.toBe('refused');
    return { rule, target, reviewedText };
  } finally {
    await handle.close();
  }
}

function intakeTarget(workspaceDir: string, candidateId: string, text: string) {
  addPrincipleToLedger(join(workspaceDir, '.state'), {
    id: randomUUID(), version: 1, text, status: 'candidate', triggerPattern: '', action: '',
    priority: 'P1', scope: 'general', evaluability: 'deterministic', valueScore: 0, adherenceRate: 0,
    painPreventedCount: 0, derivedFromPainIds: [candidateId], ruleIds: [], conflictsWithPrincipleIds: [],
    createdAt: time, updatedAt: time,
  });
}

describe('committed structural rule evidence recovery', () => {
  it.each(['codex', 'workbuddy', 'openclaw'] as const)('revisits a late ledger target without a Scribe or forward observation on %s', async host => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-test-reconcile-rule-'));
    const qualify = vi.fn(() => false);
    try {
      const rows = await commitDiagnosis(workspaceDir, host, { admitted: true });
      const denied = await commitDiagnosis(workspaceDir, host, { admitted: false });
      const unrelatedWorkspace = mkdtempSync(join(tmpdir(), 'pd-test-reconcile-rule-other-'));
      try {
        intakeTarget(unrelatedWorkspace, rows.target.candidateId, rows.reviewedText);
        intakeTarget(workspaceDir, denied.target.candidateId, denied.reviewedText);
        const runMaintenance = (authorized: boolean) => {
          const connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
          try {
            const result = sourceRuleWorkerRuntime.maintain({
              connection, sourceMaterialAuthorization: {
                isHostSourceMaterialAuthorized: seen => authorized && seen === host
                  ? { authorized: true }
                  : { authorized: false, reason: 'consent_not_granted' },
              },
              requeueVerifiedScribes: false, qualifySourceRule: qualify,
            });
            expect(result.recoveryFailed).toBe(false);
            const db = connection.getDb();
            expect(db.prepare("SELECT COUNT(*) FROM tasks WHERE task_kind IN ('scribe','artificer')").pluck().get()).toBe(0);
            expect(db.prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0);
            expect(db.prepare('SELECT COUNT(*) FROM activations').pluck().get()).toBe(0);
            return associationCount(connection);
          } finally { connection.close(); }
        };
        expect(runMaintenance(true)).toBe(0); // exact principle exists only in the other workspace
        intakeTarget(workspaceDir, rows.target.candidateId, rows.reviewedText);
        expect(runMaintenance(false)).toBe(0);
        for (let i = 0; i < 4; i++) runMaintenance(true);
        expect(runMaintenance(true)).toBe(1);
        expect(runMaintenance(true)).toBe(1);
        expect(qualify).not.toHaveBeenCalled();
        const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
        try {
          const fact: unknown = connection.getDb().prepare('SELECT candidate_id, fact_json FROM source_rule_association_facts').get();
          expect(fact).toMatchObject({ candidate_id: rows.rule.candidateId });
        } finally { connection.close(); }
      } finally { rmSync(unrelatedWorkspace, { recursive: true, force: true }); }
    } finally { rmSync(workspaceDir, { recursive: true, force: true }); }
  });
  it('advances and keeps both pages when a persisted legacy admission has unreadable bytes at the end of the first batch', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-test-reconcile-rule-cursor-'));
    try {
      const batch = [];
      for (let i = 0; i < 10; i++) {
        batch.push(await commitDiagnosis(workspaceDir, 'codex', { admitted: true, text: 'Recording-room fixture number ' + i }));
      }
      batch.sort((left, right) => left.rule.candidateId < right.rule.candidateId ? -1 : 1);
      const [unreadable, , late] = batch.slice(7);
      if (!unreadable || !late) throw new Error('Fixture did not produce the source candidates');
      for (const row of batch.slice(0, 9)) {
        intakeTarget(workspaceDir, row.target.candidateId, row.reviewedText);
      }
      const writer = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
      const unreadableBytes = Buffer.from('legacy unreadable admission');
      try {
        writer.getDb().prepare('UPDATE principle_candidates SET admission_json = ? WHERE candidate_id = ?').run(unreadableBytes, unreadable.rule.candidateId);
      } finally { writer.close(); }

      const wakeAfterRestart = (count: number) => {
        const connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
        try {
          const result = sourceRuleWorkerRuntime.maintain({
            connection, sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => ({ authorized: true }) },
          });
          expect(result.recoveryFailed).toBe(false);
          expect(associationCount(connection)).toBe(count);
          expect(connection.getDb().prepare('SELECT admission_json FROM principle_candidates WHERE candidate_id = ?')
            .pluck().get(unreadable.rule.candidateId)).toEqual(unreadableBytes);
        } finally { connection.close(); }
      };

      wakeAfterRestart(7); // the malformed final entry cannot undo this batch
      wakeAfterRestart(8); // the next row already has its ledger target
      intakeTarget(workspaceDir, late.target.candidateId, late.reviewedText);
      wakeAfterRestart(8); // finishes prior sweep and clears the cursor
      wakeAfterRestart(9); // still proof-based, not a queue or model replay
      wakeAfterRestart(9);
    } finally { rmSync(workspaceDir, { recursive: true, force: true }); }
  });

  it('recovers exactly once when a second real connection contends before the first commit', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'pd-test-reconcile-rule-contention-'));
    try {
      const rows = await commitDiagnosis(workspaceDir, 'codex', { admitted: true });
      intakeTarget(workspaceDir, rows.target.candidateId, rows.reviewedText);
      const first = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
      // The nested rival runs synchronously while the first IMMEDIATE transaction
      // is held; real SQLite contention must fail, not wait for its own caller.
      const second = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false, busyTimeoutMs: 25 });
      let raced: { recoveryFailed: boolean; facts: number } | undefined;
      const other = { connection: second, sourceMaterialAuthorization: {
        isHostSourceMaterialAuthorized: () => ({ authorized: true as const }),
      } };
      try {
        const outcome = sourceRuleWorkerRuntime.maintain({ connection: first, sourceMaterialAuthorization: {
          isHostSourceMaterialAuthorized: () => {
            if (!raced) {
              const { recoveryFailed } = sourceRuleWorkerRuntime.maintain(other);
              raced = { recoveryFailed, facts: associationCount(second) };
            }
            return { authorized: true };
          },
        } });
        expect(raced).toEqual({ recoveryFailed: true, facts: 0 });
        expect(outcome.recoveryFailed).toBe(false);
        expect(sourceRuleWorkerRuntime.maintain(other).recoveryFailed).toBe(false);
        expect(associationCount(second)).toBe(1);
        expect(second.getDb().prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0);
        expect(second.getDb().prepare('SELECT COUNT(*) FROM activations').pluck().get()).toBe(0);
      } finally { first.close(); second.close(); }
    } finally { rmSync(workspaceDir, { recursive: true, force: true }); }
  });

});
