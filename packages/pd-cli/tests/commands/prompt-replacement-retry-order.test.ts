import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  SqliteConnection, SqliteApprovalQueueStore, SqlitePIArtifactStore,
  PrincipleTreeLedgerAdapter, ActivationDispatcher, SqliteActivationStateStore,
  ApprovalCompletionService, PromptWriter, buildOwnerRevisionArtifact,
} from '@principles/core/runtime';
import { buildActivePrinciplePromptContext } from '@principles/host-runtime';
import { Command } from 'commander';
import { handleRuntimeActivationDeactivate, registerRuntimeActivationApproveCommand } from '../../src/commands/runtime-activation.js';

const TEXT = {
  v1: 'Before editing shared files, read the current requirements.',
  v2: 'Before editing shared files, read the requirements and confirm the expected behavior.',
  v3: 'Before editing shared files, read the requirements and verify the production callers.',
};
const OWNER = 'Synthetic Owner';
let workspace: string;
let sql: SqliteConnection;
let log: ReturnType<typeof vi.spyOn>;
let id: string;
let v1: string;
let previousStdout: typeof console.log;
const BEFORE = Date.parse('2026-12-22T15:00:00.000Z');

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-prompt-retry-order-'));
  fs.mkdirSync(path.join(workspace, '.state'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.pd'), { recursive: true });
  previousStdout = console.log;
  sql = new SqliteConnection({ workspaceDir: workspace });
  sql.getDb();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BEFORE);
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  id = randomUUID();
  v1 = 'pi-art-scribe-audit-v1';
  new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspace, '.state') }).writeProbationEntry({
    id, title: 'Confirm requirements', text: TEXT.v1,
    triggerPattern: 'before_tool_call', action: 'read the requirements',
    status: 'probation', evaluability: 'weak_heuristic', sourceRef: 'candidate://fixture-v1',
    createdAt: new Date().toISOString(),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.exitCode = 0;
  sql.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function snapshot() {
  return {
    approvals: sql.getDb().prepare('SELECT approval_id, artifact_id, status, decided_by, decided_at FROM approvals ORDER BY decided_at, approval_id').all(),
    all: sql.getDb().prepare("SELECT artifact_id, activation_id, deactivated_at FROM activations WHERE channel='prompt' ORDER BY activated_at, activation_id").all(),
    live: sql.getDb().prepare("SELECT artifact_id, activation_id FROM activations WHERE channel='prompt' AND deactivated_at IS NULL").all(),
    supersedes: sql.getDb().prepare("SELECT decision_id, artifact_id, owner_id, decided_at FROM activation_decisions WHERE decision='supersede' ORDER BY decided_at, decision_id").all(),
  };
}
async function enqueue(artifactId: string) {
  const approvalStore = new SqliteApprovalQueueStore(sql);
  const dispatcher = new ActivationDispatcher(new SqlitePIArtifactStore(sql), new SqliteActivationStateStore(sql),
    { approvalQueueStore: approvalStore, writers: [new PromptWriter()] });
  const result = await dispatcher.dispatch({ artifactId, channel: 'prompt', rolloutDecision: 'require_approval',
    confirm: true, now: new Date().toISOString(), actor: { kind: 'system', source: 'rollout_reviewer' } });
  expect(result).toMatchObject({ decision: 'queued_for_approval', approvalId: expect.any(String) });
  if (result.decision !== 'queued_for_approval') throw new Error('pending admission required');
  return result.approvalId;
}
async function putV1() {
  const now = new Date().toISOString();
  await new SqlitePIArtifactStore(sql).upsertArtifact({
    artifactId: v1, artifactKind: 'principle', sourceTaskId: 'scribe-audit-old', sourcePrincipleId: id, lineageArtifactIds: [],
    validationStatus: 'validated', createdAt: now, updatedAt: now, contentJson: JSON.stringify({
      taskId: 'scribe-audit-old', sourcePhilosopherArtifactId: 'pi-art-phil-audit',
      principleDraft: {
        title: 'Read requirements', statement: TEXT.v1, rationale: 'Shared requirements must be confirmed.',
        applicability: ['shared files'], antiPatterns: ['assuming requirements'], confidence: 0.9,
      },
      intentContract: {
        ownerIntent: 'confirm intended changes', targetBehavior: 'read the requirements before editing',
        forbiddenBehavior: 'editing shared files without reading requirements',
        evidenceSource: 'synthetic-request', validationExpectation: 'look for the requirements before an edit',
      },
      sourceTrace: { philosopherArtifactId: 'pi-art-phil-audit' }, risks: [], generatedAt: now,
    }),
  });
}
async function putUnanchored(artifactId: string, taskId: string, statement: string, lineage: string[]) {
  // A scribe-shaped prompt artifact: `pi-art-<taskId>` identity WITHOUT the
  // `-ownerrev-<uuid>` task suffix, so it is NOT bound by the revision
  // builder — its only reviewed-base proof is its own lineage references.
  const now = new Date().toISOString();
  await new SqlitePIArtifactStore(sql).upsertArtifact({
    artifactId, artifactKind: 'principle', sourceTaskId: taskId, sourcePrincipleId: id, lineageArtifactIds: lineage,
    validationStatus: 'validated', createdAt: now, updatedAt: now, contentJson: JSON.stringify({
      taskId, sourcePhilosopherArtifactId: 'pi-art-phil-audit',
      principleDraft: {
        title: 'Read requirements', statement, rationale: 'Shared requirements must be confirmed.',
        applicability: ['shared files'], antiPatterns: ['assuming requirements'], confidence: 0.9,
      },
      intentContract: {
        ownerIntent: 'confirm intended changes', targetBehavior: 'read the requirements before editing',
        forbiddenBehavior: 'editing shared files without reading requirements',
        evidenceSource: 'synthetic-request', validationExpectation: 'look for the requirements before an edit',
      },
      sourceTrace: { philosopherArtifactId: 'pi-art-phil-audit' }, risks: [], generatedAt: now,
    }),
  });
  return artifactId;
}
async function revise(oldId: string, newStatement: string) {
  const store = new SqlitePIArtifactStore(sql);
  const oldArtifact = await store.getArtifactById(oldId);
  if (!oldArtifact) throw new Error('missing earlier artifact');
  const now = new Date().toISOString();
  const result = await buildOwnerRevisionArtifact({
    oldArtifact, newStatement, editedBy: OWNER, now,
  });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  if (!result.ok) throw new Error(result.error);
  await store.upsertArtifact({
    ...result.draft, artifactKind: 'principle', validationStatus: 'validated', createdAt: now, updatedAt: now,
  });
  return result.draft.artifactId;
}
async function approve(approvalId: string, ...opts: string[]) {
  log.mockClear(); process.exitCode = 0;
  const cli = new Command().exitOverride();
  registerRuntimeActivationApproveCommand(cli.command('activation'));
  await cli.parseAsync(['node', 'pd', 'activation', 'approve', '--workspace', workspace, '--json',
    '--approval-id', approvalId, '--decided-by', OWNER, ...opts]);
  expect(log).toHaveBeenCalledTimes(1);
  return JSON.parse(String(log.mock.calls[0]![0]));
}
async function render(artifactId: string, text: string) {
  const result = await buildActivePrinciplePromptContext({ workspaceDir: workspace });
  expect(result.artifactIds).toEqual([artifactId]);
  expect(result.additionalContext).toContain(text);
  expect(result.additionalContext).toContain('authority="owner"');
  expect(result.principleIds).toEqual([id]);
  const otherText = Object.values(TEXT).filter(s => s !== text);
  for (const item of otherText) expect(result.additionalContext).not.toContain(item);
  return { activationId: result.activationIds[0], artifactId: result.artifactIds[0], authoritativeText: text };
}
function cold() {
  sql.close();
  sql = new SqliteConnection({ workspaceDir: workspace, bootstrapIfMissing: false });
  sql.getDb();
}

describe('ordinary prompt approval after a durable owner decision and storage interruption', () => {
  it.each(['no-intervening-approval', 'newer-owner-approved-v3', 'two-approvals-same-clock'] as const)('%s', async lane => {
    await putV1();
    const a1 = await enqueue(v1);
    const first = await approve(a1);
    expect(first).toMatchObject({ ok: true, decision: 'activated' });
    expect(await render(v1, TEXT.v1)).toMatchObject({ activationId: first.activationId });

    vi.setSystemTime(BEFORE + 1000);
    const v2 = await revise(v1, TEXT.v2);
    const a2 = await enqueue(v2);
    expect(await approve(a2, '--retry-activation')).toMatchObject({ ok: false, reason: 'revision_intent_review_required' });
    expect(snapshot().approvals).toContainEqual(expect.objectContaining({ approval_id: a2, status: 'pending', decided_by: null }));
    sql.getDb().exec("CREATE TRIGGER audit_abort_supersede BEFORE INSERT ON activation_decisions WHEN NEW.decision = 'supersede' BEGIN SELECT RAISE(ABORT,'synthetic transient storage interruption'); END");
    const interrupted = await approve(a2, '--confirm-intent');
    expect(interrupted).toMatchObject({ ok: false, activationReason: 'prompt_replacement_failed' });
    const fault = snapshot();
    expect(fault.approvals).toContainEqual(expect.objectContaining({ approval_id: a2, status: 'approved', decided_by: OWNER, decided_at: new Date(BEFORE + 1000).toISOString() }));
    expect(fault.live).toEqual([{ artifact_id: v1, activation_id: first.activationId }]);
    expect(fault.all).toHaveLength(1);
    expect(fault.supersedes).toHaveLength(0);
    expect(await render(v1, TEXT.v1)).toMatchObject({ activationId: first.activationId });
    sql.getDb().exec('DROP TRIGGER audit_abort_supersede');
    cold();

    let priorNewer: { artifactId: string; activationId: string; approvalId: string } | undefined;
    if (lane !== 'no-intervening-approval') {
      vi.setSystemTime(BEFORE + (lane === 'two-approvals-same-clock' ? 1000 : 2000));
      const v3 = await revise(v1, TEXT.v3);
      const a3 = await enqueue(v3);
      const later = await approve(a3, '--confirm-intent');
      expect(later).toMatchObject({ ok: true, decision: 'activated' });
      expect(await render(v3, TEXT.v3)).toMatchObject({ activationId: later.activationId });
      priorNewer = { artifactId: v3, activationId: later.activationId, approvalId: a3 };
      expect(snapshot().supersedes).toEqual([expect.objectContaining({ artifact_id: v1, owner_id: OWNER })]);
      cold();
    }

    const immediatelyBefore = snapshot();
    vi.setSystemTime(BEFORE + 3000);
    const retry = await approve(a2, '--retry-activation');
    const data = snapshot();
    const built = await buildActivePrinciplePromptContext({ workspaceDir: workspace });
    previousStdout(JSON.stringify({ lane, stage: 'cold-retry', earlierVersion: v2, newerVersion: priorNewer?.artifactId ?? null,
      retry, lives: data.live, auditTargets: data.supersedes, actualPlainPromptArtifactIds: built.artifactIds,
      v1Injected: built.additionalContext.includes(TEXT.v1), v2Injected: built.additionalContext.includes(TEXT.v2),
      v3Injected: built.additionalContext.includes(TEXT.v3) }));
    if (priorNewer) {
      expect(data.live).toEqual([{ artifact_id: priorNewer.artifactId, activation_id: priorNewer.activationId }]);
      expect(data).toEqual(immediatelyBefore);
      expect(retry).toMatchObject({ ok: false, reason: 'prompt_replacement_refused: prompt_replacement_reviewed_base_changed' });
      expect(await render(priorNewer.artifactId, TEXT.v3)).toMatchObject({ activationId: priorNewer.activationId });
      cold();
      expect(await approve(a2, '--retry-activation')).toEqual(retry);
      expect(snapshot()).toEqual(immediatelyBefore);

      // Independently exercise the shared completion service with the genuine old
      // approved receipt; it must not turn an explicit differently reviewed
      // live target into permission to replace it.
      const approvalStore = new SqliteApprovalQueueStore(sql);
      const state = new SqliteActivationStateStore(sql);
      const dispatcher = new ActivationDispatcher(new SqlitePIArtifactStore(sql), state, {
        approvalQueueStore: approvalStore, writers: [new PromptWriter()],
      });
      const completion = await new ApprovalCompletionService(approvalStore, dispatcher, state).completeApproval({
        approvalId: a2, actor: { kind: 'human', userId: OWNER }, now: new Date().toISOString(),
        supersedeActivationId: priorNewer.activationId, supersedeArtifactId: priorNewer.artifactId,
      });
      expect(completion).toMatchObject({ ok: true, decision: { decision: 'refused', reason: 'prompt_replacement_reviewed_base_changed' } });
      expect(snapshot()).toEqual(immediatelyBefore);
      const currentV2 = await new SqlitePIArtifactStore(sql).getArtifactById(v2);
      if (currentV2 === null) throw new Error('missing original approved revision');
      const now = new Date().toISOString();
      const writerPlan = await new PromptWriter().activate({
        artifactId: v2, channel: 'prompt', principleId: id, idempotencyKey: v2 + '::prompt', now,
      }, currentV2);
      await expect(state.replacePromptActivation({
        newRecord: { ...writerPlan, artifactId: v2, channel: 'prompt', idempotencyKey: v2 + '::prompt',
          activatedAt: now, deactivatedAt: null },
        supersededActivationId: priorNewer.activationId, supersededArtifactId: priorNewer.artifactId,
        decidedBy: OWNER, decidedAt: now, reasonCode: 'prompt_revision_replacement', note: 'known stale original approval',
      })).rejects.toThrow('prompt_replacement_reviewed_base_changed');
      expect(snapshot()).toEqual(immediatelyBefore);

      // The Owner can still explicitly choose the old content by reviewing a
      // different new artifact, now built from the actual current basis (v3).
      vi.setSystemTime(BEFORE + 4000);
      const v4 = await revise(priorNewer.artifactId, TEXT.v2);
      expect(v4).not.toBe(v2);
      const a4 = await enqueue(v4);
      const rollback = await approve(a4, '--confirm-intent');
      expect(rollback).toMatchObject({ ok: true, decision: 'activated' });
      expect(await render(v4, TEXT.v2)).toMatchObject({ activationId: rollback.activationId });
      const newState = snapshot();
      expect(newState.supersedes).toEqual([...immediatelyBefore.supersedes, expect.objectContaining({ artifact_id: priorNewer.artifactId, owner_id: OWNER })]);
      cold();
      const retiredRetry = await approve(priorNewer.approvalId, '--retry-activation');
      expect(retiredRetry).toMatchObject({ ok: false, reason: 'prompt_replacement_refused: prompt_replacement_reviewed_base_changed' });
      expect(snapshot()).toEqual(newState);
      if (lane === 'newer-owner-approved-v3') {
        // A separate normal stop works as before. The historic v1 receipt still
        // cannot revive its definitively superseded artifact when nothing is live.
        log.mockClear(); process.exitCode = 0;
        await handleRuntimeActivationDeactivate({ workspace, activationId: rollback.activationId, json: true });
        expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ ok: true, activationId: rollback.activationId });
        const stopped = snapshot();
        expect(stopped.live).toEqual([]);
        cold();
        const revived = await approve(a1, '--retry-activation');
        expect(revived).toMatchObject({ ok: false, activationReason: 'activation_record_failed' });
        expect(revived.activationNextAction).toContain('cause=prompt_replacement_reviewed_base_changed');
        expect(snapshot()).toEqual(stopped);
        expect((await buildActivePrinciplePromptContext({ workspaceDir: workspace })).artifactIds).toEqual([]);
      }
      previousStdout(JSON.stringify({ lane, bothStaleRetriesRefused: true, sharedCompletionRefused: true, sqliteStalePairRefused: true,
        freshOwnerRollbackAllowed: true, retiredReplayRefused: true, v3StayedUntilNewDecision: true }));
      return;
    }
    expect(retry).toMatchObject({ ok: true, decision: 'activated', approvalId: a2 });
    expect(data.approvals).toEqual(fault.approvals);
    expect(data.live).toEqual([{ artifact_id: v2, activation_id: retry.activationId }]);
    expect(data.supersedes).toEqual([expect.objectContaining({ artifact_id: v1, owner_id: OWNER })]);
    const stable = await render(v2, TEXT.v2);
    cold();
    const repeat = await approve(a2, '--retry-activation');
    expect(repeat).toMatchObject({ ok: true, decision: 'already_activated', activationId: retry.activationId });
    expect(snapshot()).toEqual(data);
    expect(await render(v2, TEXT.v2)).toEqual(stable);
  });
});

describe('unanchored prompt approvals prove the version they replace', () => {
  it('still replaces the lineage-proven live predecessor when it is the reviewed base', async () => {
    await putV1();
    const a1 = await enqueue(v1);
    const first = await approve(a1);
    expect(first).toMatchObject({ ok: true, decision: 'activated' });
    expect(await render(v1, TEXT.v1)).toMatchObject({ activationId: first.activationId });

    vi.setSystemTime(BEFORE + 1000);
    const u2 = await putUnanchored('pi-art-scribe-u2', 'scribe-u2', TEXT.v2, [v1]);
    const a2 = await enqueue(u2);
    const result = await approve(a2, '--confirm-intent');
    expect(result).toMatchObject({ ok: true, decision: 'activated' });
    const data = snapshot();
    expect(data.live).toEqual([{ artifact_id: u2, activation_id: result.activationId }]);
    expect(data.supersedes).toEqual([expect.objectContaining({ artifact_id: v1, owner_id: OWNER })]);
    expect(await render(u2, TEXT.v2)).toMatchObject({ activationId: result.activationId });
    cold();

    const repeat = await approve(a2, '--retry-activation');
    expect(repeat).toMatchObject({ ok: true, decision: 'already_activated', activationId: result.activationId });
    expect(snapshot()).toEqual(data);
    expect(await render(u2, TEXT.v2)).toMatchObject({ activationId: result.activationId });
  });

  it('refuses a stale sibling retry instead of replacing the newer explicitly approved version', async () => {
    await putV1();
    const a1 = await enqueue(v1);
    const first = await approve(a1);
    expect(first).toMatchObject({ ok: true, decision: 'activated' });

    vi.setSystemTime(BEFORE + 1000);
    const u2 = await putUnanchored('pi-art-scribe-u2', 'scribe-u2', TEXT.v2, [v1]);
    const a2 = await enqueue(u2);
    expect(await approve(a2, '--retry-activation')).toMatchObject({ ok: false, reason: 'revision_intent_review_required' });
    sql.getDb().exec("CREATE TRIGGER audit_abort_supersede BEFORE INSERT ON activation_decisions WHEN NEW.decision = 'supersede' BEGIN SELECT RAISE(ABORT,'synthetic transient storage interruption'); END");
    const interrupted = await approve(a2, '--confirm-intent');
    expect(interrupted).toMatchObject({ ok: false, activationReason: 'prompt_replacement_failed' });
    const fault = snapshot();
    expect(fault.live).toEqual([{ artifact_id: v1, activation_id: first.activationId }]);
    expect(fault.supersedes).toHaveLength(0);
    sql.getDb().exec('DROP TRIGGER audit_abort_supersede');
    cold();

    vi.setSystemTime(BEFORE + 2000);
    const u3 = await putUnanchored('pi-art-scribe-u3', 'scribe-u3', TEXT.v3, [v1]);
    const a3 = await enqueue(u3);
    const later = await approve(a3, '--confirm-intent');
    expect(later).toMatchObject({ ok: true, decision: 'activated' });
    expect(await render(u3, TEXT.v3)).toMatchObject({ activationId: later.activationId });
    const stable = snapshot();
    cold();

    vi.setSystemTime(BEFORE + 3000);
    const retry = await approve(a2, '--retry-activation');
    expect(retry).toMatchObject({ ok: false, reason: 'prompt_replacement_refused: prompt_replacement_reviewed_base_changed' });
    expect(snapshot()).toEqual(stable);
    cold();
    expect(await approve(a2, '--retry-activation')).toEqual(retry);
    expect(snapshot()).toEqual(stable);

    // The same stale pair is refused at the transaction boundary: replaying
    // the sibling receipt must not retire the newer live version.
    const state = new SqliteActivationStateStore(sql);
    const currentU2 = await new SqlitePIArtifactStore(sql).getArtifactById(u2);
    if (currentU2 === null) throw new Error('missing stale approved revision');
    const now = new Date().toISOString();
    const writerPlan = await new PromptWriter().activate({
      artifactId: u2, channel: 'prompt', principleId: id, idempotencyKey: `${u2}::prompt`, now,
    }, currentU2);
    await expect(state.replacePromptActivation({
      newRecord: { ...writerPlan, artifactId: u2, channel: 'prompt', idempotencyKey: `${u2}::prompt`,
        activatedAt: now, deactivatedAt: null },
      supersededActivationId: later.activationId, supersededArtifactId: u3,
      decidedBy: OWNER, decidedAt: now, reasonCode: 'prompt_revision_replacement', note: 'stale sibling replay',
    })).rejects.toThrow('prompt_replacement_reviewed_base_changed');
    expect(snapshot()).toEqual(stable);

    // The shared completion service carries the structured cause (rc-9) and
    // preserves the newer live version.
    const approvalStore = new SqliteApprovalQueueStore(sql);
    const dispatcher = new ActivationDispatcher(new SqlitePIArtifactStore(sql), state, {
      approvalQueueStore: approvalStore, writers: [new PromptWriter()],
    });
    const completion = await new ApprovalCompletionService(approvalStore, dispatcher, state).completeApproval({
      approvalId: a2, actor: { kind: 'human', userId: OWNER }, now: new Date().toISOString(),
      supersedeActivationId: later.activationId, supersededArtifactId: u3,
    });
    expect(completion).toMatchObject({ ok: true, decision: { decision: 'refused', reason: 'prompt_replacement_failed' } });
    if (!completion.ok || completion.decision.decision !== 'refused') throw new Error('expected a structured refusal');
    expect(completion.decision.nextAction).toContain('cause=prompt_replacement_reviewed_base_changed');
    expect(snapshot()).toEqual(stable);
  });
});
