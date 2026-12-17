import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RuntimeStateManager } from '../store/runtime-state-manager.js';
import { SqliteHistoryQuery } from '../store/history/sqlite-history-query.js';
import { SqliteContextAssembler } from '../store/context/sqlite-context-assembler.js';
import { SplitDiagnosticianRunner } from '../internalization/split-diagnostician-runner.js';
import { createDiagnosticianTaskId, PainSignalBridge, evaluateAndPersistAdmissionFromStore } from '../pain-signal-bridge.js';
import { issueTargetWitness } from '../behavior-target-provenance.js';
import { submitPainCapability } from '../pain-submit-capability.js';
import { PainToPrincipleService } from '../pain-to-principle-service.js';
import { recoverTaskIdentityFromReceipt, validatePainSubmitReceipt } from '../pain-receipt-recovery.js';
import { reconcileWaitingTargetEvidenceTasks } from '../pain-target-evidence-reconcile.js';
import { pickDiagnosticianCandidate } from '../diagnostician-candidate.js';
import type { SourceMaterialHostKind } from '../source-material-authorization.js';

let ws: string;
let mgr: RuntimeStateManager;
const painId = 'mcp_1764000000030_ba000030';
const taskId = createDiagnosticianTaskId(painId);
const nowIso = '2026-12-16T00:00:00.000Z';
const allow = { isHostSourceMaterialAuthorized: () => ({ authorized: true } as const) };
const deny = { isHostSourceMaterialAuthorized: () => ({ authorized: false, reason: 'consent_revoked' } as const) };
const body = { sourceRef: 'governance_observation:codex|S|A|user_turn', note: 'independent A body' };
const leak = { sourceRef: 'governance_observation:codex|S|B|user_turn', note: 'must-not-reach-diagnosis' };

beforeEach(async () => {
  ws = mkdtempSync(join(tmpdir(), 'pd-behavior-consumers-'));
  mgr = new RuntimeStateManager({ workspaceDir: ws });
  await mgr.initialize();
});
afterEach(async () => {
  await mgr.close();
  rmSync(ws, { recursive: true, force: true });
});

async function submit(hostKind: SourceMaterialHostKind, unbound = false, target = 'A') {
  const result = await submitPainCapability({
    painId, taskId, hostKind, workspaceDir: ws, stateDir: join(ws, '.state'),
    verifyHostSession: () => unbound ? { status: 'unverified', detail: 'codex_host_metadata_missing' } : {
      status: 'verified', sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: target,
    },
  }, {
    anchorType: 'agent_instruction', anchorRef: 'AGENTS.md#safety',
    reason: 'Check the corrected action, not the reporting turn.', painType: 'user_frustration',
  });
  expect(result.status).toBe('submitted');
  return result;
}


async function submitWithUnknownOutcome(write: 'same' | 'none' | 'different' = 'same', prebound = false) {
  const differentPainId = 'mcp_1764000000031_ba000031';
  const receipt = await submitPainCapability({
    painId, taskId, hostKind: 'codex', workspaceDir: ws, stateDir: join(ws, '.state'),
    verifyHostSession: () => prebound
      ? { status: 'verified', sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: 'A' }
      : { status: 'unverified', detail: 'codex_host_metadata_missing' },
    serviceFactory: ({ workspaceDir, stateDir, ledgerAdapter }) => {
      const service = new PainToPrincipleService({
        workspaceDir, stateDir, ledgerAdapter, owner: 'pd-mcp-server', asyncMode: true, autoIntakeEnabled: false,
      });
      return { recordPain: async (data) => {
        if (write === 'same') await service.recordPain(data);
        if (write === 'different') await service.recordPain({
          ...data, painId: differentPainId, taskId: createDiagnosticianTaskId(differentPainId),
        });
        throw new Error('synthetic receipt lost before acknowledgement');
      } };
    },
  }, {
    anchorType: 'agent_instruction', anchorRef: 'AGENTS.md#safety',
    reason: 'Check the corrected action, not the reporting turn.', painType: 'user_frustration',
  });
  expect(receipt.status).toBe('submit_unconfirmed');
  const result = validatePainSubmitReceipt(receipt, { workspaceDir: ws });
  if (!result.ok) throw new Error(result.reasonCode);
  return {
    workspaceDir: ws, hostKind: 'codex' as const, receipt: result.receipt,
    identity: { sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: 'A' },
    authorization: { minimalMetadataGranted: true },
  };
}

async function current() {
  const row = await mgr.getTask(taskId);
  if (!row?.diagnosticJson) throw new Error('missing Pain');
  return row.diagnosticJson;
}
async function edit(fn: (record: Record<string, unknown>, ingress: Record<string, unknown>) => void) {
  const prior = await current();
  const record = JSON.parse(prior) as Record<string, unknown>;
  fn(record, record.painIngress as Record<string, unknown>);
  expect(await mgr.updateTaskIfDiagnosticJsonUnchanged(taskId, prior, { diagnosticJson: JSON.stringify(record) })).not.toBeNull();
}

async function historical(host: SourceMaterialHostKind, target: string, ready = false) {
  await submit(host);
  await edit((record, ingress) => {
    // Reconstruct only the fields available before independent witnesses existed.
    record.painIngress = {
      version: ingress.version, origin: ingress.origin, correlation: ingress.correlation,
      verifiedHostSession: { status: 'verified', sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: target },
      evidenceClass: ready ? { status: 'available', entryCount: 1 } : ingress.evidenceClass,
    };
    record.recovery = {
      schemaVersion: 1, attemptCount: 2, lastCheckedAt: nowIso,
      receiptRef: { schemaVersion: 'pd.pain-submit-receipt.v1', capability: 'pd_submit_pain', status: 'submitted', toolCallId: 'call', receivedAt: nowIso },
      ...(ready ? { state: 'ready_for_diagnosis', reasonCode: 'target_evidence_arrived' }
        : { state: 'waiting_for_target_evidence', reasonCode: 'target_turn_text_pending' }),
    };
    if (ready) record.evidence = [leak];
  });
}

function reconcile(reads: string[], hostKind: SourceMaterialHostKind = 'codex', authorized = true) {
  return reconcileWaitingTargetEvidenceTasks({
    stateManager: mgr, nowIso, hostKind, sourceMaterialAuthorization: authorized ? allow : deny,
    readTargetTurnEvidence: (sessionId, target) => {
      reads.push(sessionId + '/' + target);
      return { status: 'available', entries: [{ ...body, sourceRef: body.sourceRef.replace('codex', hostKind === 'workbuddy' ? 'wb' : hostKind) }] };
    },
  });
}
function assemble(reads: string[], authorized = true, targetText?: string) {
  return new SqliteContextAssembler(mgr.taskStore, new SqliteHistoryQuery(mgr.connection), mgr.runStore, {
    sourceMaterialAuthorization: authorized ? allow : deny,
    trajectoryTurnReader: {
      listUserTurnsForSession: () => { reads.push('whole session'); return []; },
      listAssistantTurns: () => { reads.push('assistant history'); return []; },
      listTurnTextsForHostTurnId: (session, target, host) => {
        reads.push([host, session, target].join('/'));
        return { assistantTurns: [], userTurns: [{
          id: 1, turnIndex: 1, correctionDetected: false, correctionCue: null,
          rawExcerpt: targetText ?? (target === 'A' ? body.note : leak.note), createdAt: nowIso,
        }] };
      },
    },
  }).assemble(taskId);
}

describe('P0 Consumer: a verified session never proves what was corrected', () => {
  for (const host of ['codex', 'workbuddy', 'openclaw'] as const) {
    for (const target of ['B', 'C']) {
      it(host + ' rejects an old ' + target + ' twice without reading or writing it', async () => {
        await historical(host, target);
        const old = await current();
        const reads: string[] = [];
        for (let i = 0; i < 2; i++) {
          const report = await reconcile(reads, host);
          expect(reads).toEqual([]);
          expect(report).toMatchObject({ flipped: 0, backfilled: 0, stillWaiting: 1 });
          expect(report.errors.join(' ')).toContain('target_identity_unverified');
          expect(await current()).toBe(old);
        }
      });
    }
    it(host + ' exact A survives reopen; the worker promotes only once and context uses its sealed A', async () => {
      await submit(host);
      await mgr.close();
      mgr = new RuntimeStateManager({ workspaceDir: ws });
      await mgr.initialize();
      const reads: string[] = [];
      expect(await reconcile(reads, host)).toMatchObject({ flipped: 1, backfilled: 1 });
      const after = await current();
      expect(await reconcile(reads, host)).toMatchObject({ flipped: 0, backfilled: 0 });
      expect(reads).toEqual(['S/A']);
      expect(await current()).toBe(after);
      const ctx = await assemble(reads);
      expect(reads).toEqual(['S/A']);
      expect(ctx.conversationWindow.map((e) => e.text)).toEqual([body.note]);
    });
  }
  it('a trusted receipt attests A on the original task, even when its text arrives later', async () => {
    const submitted = await submit('codex', true);
    const result = validatePainSubmitReceipt({
      schemaVersion: 'pd.pain-submit-receipt.v1', capability: 'pd_submit_pain', status: 'submitted',
      painId, taskId, workspaceDir: ws, sessionAssociation: submitted.sessionAssociation,
    }, { workspaceDir: ws });
    if (!result.ok) throw new Error('fixture receipt invalid');
    const options = {
      workspaceDir: ws, hostKind: 'codex' as const, receipt: result.receipt,
      identity: { sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: 'A' },
      authorization: { minimalMetadataGranted: true },
    };
    expect((await recoverTaskIdentityFromReceipt(options)).status).toBe('recovered');
    const original = await current();
    expect((await recoverTaskIdentityFromReceipt(options)).status).toBe('already_bound');
    expect(await current()).toBe(original);
    const reads: string[] = [];
    expect(await reconcile(reads)).toMatchObject({ flipped: 1, backfilled: 1 });
    expect(reads).toEqual(['S/A']);
    expect(await current()).toContain('"toolCallId":"call"');
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId });
  });
  it('old ready B cannot supply cached text, an exact read, session fallback or source trace', async () => {
    await historical('codex', 'B', true);
    const before = await current();
    const reads: string[] = [];
    const ctx = await assemble(reads);
    expect(reads).toEqual([]);
    expect(ctx.conversationWindow).toEqual([]);
    expect(JSON.stringify(ctx)).not.toContain(leak.note);
    expect(await current()).toBe(before);
  });
  it('old ready C is never selected or manually executed even with an available evidence class', async () => {
    await historical('codex', 'C', true);
    const before = await current();
    const bridge = new PainSignalBridge({
      workspaceDir: ws, stateManager: mgr, runner: { run: async () => { throw new Error('legacy execution'); } },
      intakeService: {} as never, ledgerAdapter: {} as never,
    });
    expect(await bridge.executePendingDiagnosis({ taskId })).toMatchObject({ status: 'skipped' });
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toBeNull();
    expect(await current()).toBe(before);
  });
  it('an explicit Owner correction survives but cannot turn a stale target into evidence', async () => {
    await historical('codex', 'B', true);
    await edit((record) => {
      record.correctionEvidence = { text: 'Here is the actual owner correction', channel: 'cli_owner_statement', classification: 'owner_statement' };
      record.anchor = { type: 'owner_expectation', ref: 'The owner explicitly requested review.' };
    });
    const reads: string[] = [];
    const ctx = await assemble(reads);
    expect(ctx.diagnosisTarget.correctionEvidence?.text).toBe('Here is the actual owner correction');
    expect(reads).toEqual([]);
    expect(JSON.stringify(ctx)).not.toContain(leak.note);
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId });
  });
  it('denial after a valid A blocks new trajectory reads and stored excerpts', async () => {
    await submit('codex');
    expect(await reconcile([])).toMatchObject({ flipped: 1 });
    const reads: string[] = [];
    const ctx = await assemble(reads, false);
    expect(reads).toEqual([]);
    expect(JSON.stringify(ctx)).not.toContain(body.note);
  });
  it('a denied worker cannot even request body A', async () => {
    await submit('codex');
    const reads: string[] = [];
    expect(await reconcile(reads, 'codex', false)).toMatchObject({ flipped: 0, blocked: 1 });
    expect(reads).toEqual([]);
  });
  for (const field of ['workspace', 'session', 'target', 'requested', 'call', 'submission', 'pain', 'host', 'source', 'proof'] as const) {
    it('does not follow an inconsistent ' + field + ' field', async () => {
      await submit('codex');
      await edit((record, ingress) => {
        const verified = ingress.verifiedHostSession as Record<string, unknown>;
        switch (field) {
          case 'workspace': record.workspaceDir = join(ws, 'foreign'); break;
          case 'session': verified.sessionId = 'other'; record.sessionIdHint = 'other'; break;
          case 'target': verified.targetTurnId = 'B'; break;
          case 'requested': ingress.requestedTargetTurnId = 'B'; break;
          case 'call': verified.toolCallId = 'different-call'; break;
          case 'submission': verified.submissionTurnId = 'B'; break;
          case 'pain': record.sourcePainId = 'other'; break;
          case 'host': record.hostKind = 'openclaw'; break;
          case 'source': record.source = 'automatic_hook'; break;
          case 'proof': ingress.targetWitness = { version: 1, source: 'host_adapter', digest: 'forged' }; break;
        }
      });
      const before = await current();
      const reads: string[] = [];
      await reconcile(reads, field === 'host' ? 'openclaw' : 'codex');
      await assemble(reads);
      expect(reads).toEqual([]);
      expect(await current()).toBe(before);
    });
  }

  it('a stale ready record cannot starve a subsequent ordinary Pain when the picker limit is one', async () => {
    await historical('codex', 'B', true);
    await mgr.createTask({
      taskId: 'diagnosis_zclean', taskKind: 'diagnostician', inputRef: 'zclean', status: 'pending',
      attemptCount: 0, maxAttempts: 3, diagnosticJson: JSON.stringify({ source: 'automatic_hook' }),
    });
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId: 'diagnosis_zclean' });
  });
  it('an old ready C is blocked before creating a split run or consuming lease generation', async () => {
    await historical('codex', 'C', true);
    const before = await mgr.getTask(taskId);
    const runner = new SplitDiagnosticianRunner({
      stateManager: mgr, rootCauseRunner: {} as never, distillerRunner: {} as never, routerRunner: {} as never,
      committer: {} as never,
    });
    expect(await runner.run(taskId)).toMatchObject({ status: 'failed', failureReason: 'target_identity_unverified' });
    expect(await mgr.getTask(taskId)).toEqual(before);
    expect(await mgr.getRunsByTask(taskId)).toHaveLength(0);
  });
  it('rechecks the scope inside lease acquisition if the fresh row becomes old B', async () => {
    await submit('codex');
    await reconcile([]);
    const acquire = mgr.acquireLeaseDetailed.bind(mgr);
    mgr.acquireLeaseDetailed = async (options) => {
      await edit((_row, ingress) => {
        (ingress.verifiedHostSession as Record<string, unknown>).targetTurnId = 'B';
      });
      return acquire(options);
    };
    const runner = new SplitDiagnosticianRunner({
      stateManager: mgr, rootCauseRunner: {} as never, distillerRunner: {} as never, routerRunner: {} as never,
      committer: {} as never,
    });
    const result = await runner.run(taskId);
    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('target_identity_unverified');
    expect((await mgr.getTask(taskId))?.status).toBe('pending');
    expect(await mgr.getRunsByTask(taskId)).toHaveLength(0);
  });
  it('replay as a post-diagnosis candidate cannot approve an old B even through the preview path', async () => {
    await historical('codex', 'B', true);
    const prior = await current();
    expect(await evaluateAndPersistAdmissionFromStore(mgr, [], {
      taskId, persist: false, sourceMaterialAuthorization: allow,
    })).toMatchObject({ ok: false, reason: 'target_identity_unverified' });
    expect(await current()).toBe(prior);
  });
  it('replay after a genuine A with text changed to B must not leak B or read again', async () => {
    await submit('codex');
    await reconcile([]);
    await edit((row) => { row.evidence = [leak]; });
    const reads: string[] = [];
    const ctx = await assemble(reads);
    expect(JSON.stringify(ctx)).not.toContain(leak.note);
    expect(reads).toEqual([]);
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toBeNull();
  });
  it('a missing authorization port prevents a scoped read, not only the write', async () => {
    await submit('codex');
    const before = await current();
    let reads = 0;
    const report = await reconcileWaitingTargetEvidenceTasks({
      stateManager: mgr, nowIso, hostKind: 'codex',
      readTargetTurnEvidence: () => { reads++; return { status: 'available', entries: [body] }; },
    });
    expect(reads).toBe(0);
    expect(report.errors.join(' ')).toContain('authorization_unavailable');
    expect(await current()).toBe(before);
  });
  it('refuses a body supplied for an unrelated host and turn by a miswired exact reader', async () => {
    await submit('workbuddy');
    const before = await current();
    const report = await reconcileWaitingTargetEvidenceTasks({
      stateManager: mgr, nowIso, hostKind: 'workbuddy', sourceMaterialAuthorization: allow,
      readTargetTurnEvidence: () => ({ status: 'available', entries: [leak] }),
    });
    expect(report).toMatchObject({ flipped: 0, backfilled: 0, stillWaiting: 1 });
    expect(await current()).toBe(before);
  });

  it('old B cannot jump directly into diagnosis completion', async () => {
    await historical('codex', 'B', true);
    const bridge = new PainSignalBridge({
      workspaceDir: ws, stateManager: mgr, runner: {} as never,
      intakeService: {} as never, ledgerAdapter: {} as never,
    });
    const before = await current();
    const result = await bridge.onDiagnosisComplete({
      taskId, painId, provenance: 'agent_reported_owner_approved', diagnosticianOutput: undefined,
    });
    expect(result).toMatchObject({ status: 'skipped', message: 'target_identity_unverified' });
    expect(await current()).toBe(before);
  });
  it('a body cannot be swapped while retaining the exact same A reference', async () => {
    await submit('codex');
    await reconcile([]);
    await edit((row) => { row.evidence = [{ ...body, note: leak.note }]; });
    const reads: string[] = [];
    const ctx = await assemble(reads);
    expect(JSON.stringify(ctx)).not.toContain(leak.note);
    expect(reads).toEqual([]);
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toBeNull();
  });
  it('deleting the only captured body and its class does not certify ready status', async () => {
    await submit('codex');
    await reconcile([]);
    await edit((row, ingress) => { row.evidence = []; delete ingress.evidenceClass; });
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toBeNull();
  });
});

describe('09 Consumer: exact unconfirmed receipt and canonical target snapshot', () => {
  it('reconciles one confirmed original task after restart while keeping raw submit_unconfirmed', async () => {
    const opts = await submitWithUnknownOutcome();
    expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({
      status: 'recovered', disposition: {
        state: 'waiting_for_target_evidence', receiptRef: { status: 'submit_unconfirmed', toolCallId: 'call' },
      },
    });
    const recovered = JSON.parse(await current());
    const originalRef = recovered.recovery.receiptRef;
    await mgr.close();
    mgr = new RuntimeStateManager({ workspaceDir: ws });
    await mgr.initialize();
    const reads: string[] = [];
    expect(await reconcile(reads)).toMatchObject({ flipped: 1, backfilled: 1 });
    expect(reads).toEqual(['S/A']);
    const after = await current();
    expect(JSON.parse(after).recovery.receiptRef).toEqual(originalRef);
    expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({ status: 'already_bound' });
    expect(await reconcile(reads)).toMatchObject({ flipped: 0 });
    expect(await current()).toBe(after);
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId, inputRef: painId });
    expect((await assemble(reads)).conversationWindow.map(e => e.text)).toEqual([body.note]);
    expect(reads).toEqual(['S/A']);
  });
  for (const missing of ['none', 'different'] as const) {
    it('does not recover an unconfirmed receipt when the same root was not found: ' + missing, async () => {
      const opts = await submitWithUnknownOutcome(missing);
      expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({
        status: 'rejected', reasonCode: 'submit_unconfirmed_task_not_found',
      });
      const reads: string[] = [];
      await reconcile(reads);
      expect(reads).toEqual([]);
      expect(await mgr.getTask(taskId)).toBeNull();
    });
  }
  it('does not attest the right task id with a different Pain root in its body', async () => {
    const opts = await submitWithUnknownOutcome();
    await edit((row) => { row.sourcePainId = 'different_pain_root'; });
    const before = await current();
    expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({
      status: 'rejected', reasonCode: 'submit_unconfirmed_root_mismatch',
    });
    expect(await current()).toBe(before);
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toBeNull();
  });
  for (const changed of ['old unconfirmed', 'receipt status', 'receipt time', 'receipt capability', 'receipt call', 'receipt absent'] as const) {
    it('blocks a durable confirmation whose ' + changed + ' is not the exact receipt', async () => {
      const opts = await submitWithUnknownOutcome();
      expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({ status: 'recovered' });
      await edit((row, ingress) => {
        const recovery = row.recovery as Record<string, unknown>;
        const receipt = recovery.receiptRef as Record<string, unknown>;
        switch (changed) {
          case 'old unconfirmed':
            ingress.targetWitness = issueTargetWitness('receipt_adapter', {
              workspaceDir: ws, painId, taskId, hostKind: 'codex', sessionId: 'S',
              submissionTurnId: 'C', toolCallId: 'call', targetTurnId: 'A',
            });
            break;
          case 'receipt status': receipt.status = 'submitted'; break;
          case 'receipt time': receipt.receivedAt = '2026-12-17T00:00:00.000Z'; break;
          case 'receipt capability': receipt.capability = 'another_tool'; break;
          case 'receipt call': receipt.toolCallId = 'other-call'; break;
          case 'receipt absent': delete recovery.receiptRef; break;
        }
      });
      const before = await current();
      const reads: string[] = [];
      expect(await reconcile(reads)).toMatchObject({ flipped: 0, stillWaiting: 1 });
      expect(reads).toEqual([]);
      expect(await current()).toBe(before);
    });
  }
  it('admits exactly confirmed ready evidence found by the original recovery, without another read', async () => {
    const opts = await submitWithUnknownOutcome();
    const reads: string[] = [];
    const recovered = await recoverTaskIdentityFromReceipt({
      ...opts, sourceMaterialAuthorization: allow,
      readTargetTurnEvidence: (session, turn) => {
        reads.push(session + '/' + turn);
        return { status: 'available', entries: [body] };
      },
    });
    expect(recovered).toMatchObject({
      status: 'recovered', disposition: {
        state: 'ready_for_diagnosis', receiptRef: { status: 'submit_unconfirmed', toolCallId: 'call' },
      },
    });
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId });
    expect((await assemble(reads, true, leak.note)).conversationWindow.map(e => e.text)).toEqual([body.note]);
    expect(reads).toEqual(['S/A']);
  });
  it('reconfirms the same root after a failed compare-and-set instead of keeping a stale lookup', async () => {
    const opts = await submitWithUnknownOutcome();
    const racer = new RuntimeStateManager({ workspaceDir: ws });
    await racer.initialize();
    const update = racer.updateTaskIfDiagnosticJsonUnchanged.bind(racer);
    let writes = 0;
    racer.updateTaskIfDiagnosticJsonUnchanged = async (...args) => {
      if (++writes === 1) await edit((row) => { row.sourcePainId = 'other_root_after_lookup'; });
      return update(...args);
    };
    expect(await recoverTaskIdentityFromReceipt({
      ...opts, managerFactory: async () => racer,
    })).toMatchObject({ status: 'rejected', reasonCode: 'submit_unconfirmed_root_mismatch' });
    expect(writes).toBe(1);
    const row = JSON.parse(await current());
    expect(row.sourcePainId).toBe('other_root_after_lookup');
    expect(row.recovery?.receiptRef).toBeUndefined();
    expect(row.painIngress.targetWitness).toBeUndefined();
  });
  it('quarantines conflicting later data without rewriting the original receipt status', async () => {
    const opts = await submitWithUnknownOutcome();
    expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({ status: 'recovered' });
    const originalRef = JSON.parse(await current()).recovery.receiptRef;
    expect(await recoverTaskIdentityFromReceipt({
      ...opts,
      receipt: { ...opts.receipt, status: 'submitted' },
      identity: { ...opts.identity, targetTurnId: 'B' },
    })).toMatchObject({ status: 'rejected', reasonCode: 'target_turn_identity_conflict' });
    const held = JSON.parse(await current()).recovery;
    expect(held).toMatchObject({ state: 'waiting_for_receipt', receiptRef: originalRef });
    const reads: string[] = [];
    await reconcile(reads);
    expect(reads).toEqual([]);
  });
  it('retains the raw receipt for a same-call prebound target before the worker sees it', async () => {
    const opts = await submitWithUnknownOutcome('same', true);
    expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({ status: 'already_bound' });
    const bound = JSON.parse(await current());
    expect(bound.recovery.receiptRef).toMatchObject({ status: 'submit_unconfirmed', toolCallId: 'call' });
    expect(bound.painIngress.verifiedHostSession).toMatchObject({ sessionId: 'S', targetTurnId: 'A' });
    const reads: string[] = [];
    expect(await reconcile(reads)).toMatchObject({ flipped: 1, backfilled: 1 });
    expect(reads).toEqual(['S/A']);
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId });
  });
  it('does not resurrect an exactly named root whose target material was purged', async () => {
    const opts = await submitWithUnknownOutcome();
    await edit((row) => { row.sourceRevocation = { codex: { reason: 'consent_revoked' } }; });
    const before = await current();
    let reads = 0;
    expect(await recoverTaskIdentityFromReceipt({
      ...opts, sourceMaterialAuthorization: allow,
      readTargetTurnEvidence: () => { reads++; return { status: 'available', entries: [body] }; },
    })).toMatchObject({ status: 'rejected', reasonCode: 'submit_unconfirmed_source_revoked' });
    expect(reads).toBe(0);
    expect(await current()).toBe(before);
  });
  it('preserves an unrelated note while appending the missing target snapshot', async () => {
    const ordinary = { sourceRef: 'owner_reported:distinct-note', note: 'Independent observation remains intact.' };
    await submit('codex');
    await edit((row, ingress) => {
      row.evidence = [ordinary];
      ingress.evidenceClass = { status: 'available', entryCount: 1 };
    });
    expect(await reconcile([])).toMatchObject({ flipped: 1, backfilled: 1 });
    expect(JSON.parse(await current()).evidence).toEqual([ordinary, body]);
    const reads: string[] = [];
    const ctx = await assemble(reads, true, leak.note);
    expect(ctx.diagnosisTarget.evidence).toEqual([{ ...ordinary, visibility: 'post_hoc_owner_clarification' }, body]);
    expect(ctx.conversationWindow.map(e => e.text)).toEqual([body.note]);
    expect(reads).toEqual([]);
  });
  it('a contradictory duplicate in the trusted exact-read response cannot become canonical', async () => {
    await submit('codex');
    const before = await current();
    const report = await reconcileWaitingTargetEvidenceTasks({
      stateManager: mgr, nowIso, hostKind: 'codex', sourceMaterialAuthorization: allow,
      readTargetTurnEvidence: () => ({ status: 'available', entries: [body, { ...body, note: 'Changed text at the same canonical reference' }] }),
    });
    expect(report).toMatchObject({ flipped: 0, backfilled: 0, stillWaiting: 1 });
    expect(report.errors.join(' ')).toContain('target_evidence_read_invalid_entries');
    expect(await current()).toBe(before);
  });
  it('does not grant read authority through a confirmed receipt after revocation', async () => {
    const opts = await submitWithUnknownOutcome();
    expect(await recoverTaskIdentityFromReceipt(opts)).toMatchObject({ status: 'recovered' });
    const reads: string[] = [];
    expect(await reconcile(reads, 'codex', false)).toMatchObject({ blocked: 1, flipped: 0 });
    expect(reads).toEqual([]);
    expect(JSON.parse(await current()).recovery).toMatchObject({
      state: 'blocked_by_source_material_consent', receiptRef: { status: 'submit_unconfirmed', toolCallId: 'call' },
    });
    expect((await assemble(reads, false)).conversationWindow).toEqual([]);
    expect(reads).toEqual([]);
  });
  it('never sends a rewritten exact turn over the old canonical body, and retains Owner narrative', async () => {
    const canonical = 'Follow the review checklist before merging. '.repeat(6) + 'Important final sentence of the sealed action.';
    await submit('codex');
    await edit((row) => {
      row.reasonSummary = 'Independent reason summary from the report.';
      row.correctionEvidence = {
        text: 'Owner separately explained the consequence.',
        channel: 'cli_owner_statement', classification: 'owner_statement',
      };
    });
    const stored = await reconcileWaitingTargetEvidenceTasks({
      stateManager: mgr, nowIso, hostKind: 'codex', sourceMaterialAuthorization: allow,
      readTargetTurnEvidence: () => ({ status: 'available', entries: [{ ...body, note: canonical }] }),
    });
    expect(stored).toMatchObject({ flipped: 1, backfilled: 1 });
    const before = await current();
    const reads: string[] = [];
    for (let i = 0; i < 2; i++) {
      const ctx = await assemble(reads, true, 'rewritten original A at the same source reference');
      expect(ctx.conversationWindow.map(e => e.text)).toContain(canonical);
      expect(ctx.diagnosisTarget).toMatchObject({
        reasonSummary: 'Independent reason summary from the report.',
        correctionEvidence: { text: 'Owner separately explained the consequence.' },
        evidence: [{ sourceRef: body.sourceRef, note: canonical.slice(0, 200) }],
      });
      expect(JSON.stringify(ctx)).not.toContain('rewritten original A');
    }
    expect(reads).toEqual([]);
    expect(await current()).toBe(before);
  });
  it('does not fill an absent sealed target with fresh trajectory text', async () => {
    await submit('codex');
    const reads: string[] = [];
    const ctx = await assemble(reads, true, leak.note);
    expect(reads).toEqual([]);
    expect(ctx.conversationWindow).toEqual([]);
    expect(JSON.stringify(ctx)).not.toContain(leak.note);
  });
  it('keeps ordinary non-MCP narrative on its existing path', async () => {
    await mgr.createTask({
      taskId, inputRef: painId, taskKind: 'diagnostician', status: 'pending', attemptCount: 0, maxAttempts: 3,
      diagnosticJson: JSON.stringify({
        workspaceDir: ws, source: 'automatic_hook', sourcePainId: painId, sessionIdHint: 'S', hostKind: 'codex',
        reasonSummary: 'Original non-MCP narrative',
        evidence: [{ sourceRef: 'owner_reported:notes', note: 'A distinct legitimate note.' }],
      }),
    });
    const reads: string[] = [];
    const ctx = await assemble(reads);
    expect(reads).toContain('whole session');
    expect(ctx.diagnosisTarget).toMatchObject({
      reasonSummary: 'Original non-MCP narrative',
      evidence: [{ sourceRef: 'owner_reported:notes', note: 'A distinct legitimate note.' }],
    });
  });
});


describe('10 Consumer: early receipt confirmation never lodges a contradictory snapshot', () => {
  for (const wrong of ['different A/B reference', 'two bodies at the same A reference'] as const) {
    it('keeps invalid early evidence waiting: ' + wrong, async () => {
      const raw = await submit('codex', true);
      const validated = validatePainSubmitReceipt(raw, { workspaceDir: ws });
      if (!validated.ok) throw new Error(validated.reasonCode);
      const opts = {
        workspaceDir: ws, hostKind: 'codex' as const, receipt: validated.receipt,
        identity: { sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: 'A' },
        authorization: { minimalMetadataGranted: true }, sourceMaterialAuthorization: allow,
      };
      const bad = wrong === 'different A/B reference' ? [leak] : [body, { ...body, note: leak.note }];
      const invalid = await recoverTaskIdentityFromReceipt({
        ...opts, readTargetTurnEvidence: () => ({ status: 'available', entries: bad }),
      });
      expect(invalid).toMatchObject({
        status: 'recovered', disposition: { state: 'waiting_for_target_evidence', reasonCode: 'target_turn_evidence_invalid' },
      });
      expect(JSON.parse(await current()).evidence).toEqual([]);
      expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toBeNull();
      expect(await recoverTaskIdentityFromReceipt({
        ...opts, readTargetTurnEvidence: () => ({ status: 'available', entries: [body] }),
      })).toMatchObject({ status: 'already_bound' });
      expect(JSON.parse(await current()).evidence).toEqual([body]);
      expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId });
    });
  }
  async function preboundOwner(knownTarget = false) {
    const receipt = await submitPainCapability({
      painId, taskId, hostKind: 'codex', workspaceDir: ws, stateDir: join(ws, '.state'),
      verifyHostSession: () => ({ status: 'verified', sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call',
        ...(knownTarget ? { targetTurnId: 'A' } : {}) }),
    }, {
      anchorType: 'owner_expectation', anchorRef: 'The Owner needs an independent review.',
      reason: 'Owner recorded a separate instruction to review the action.', painType: 'user_frustration',
    });
    expect(receipt.status).toBe('submitted');
    const validated = validatePainSubmitReceipt(receipt, { workspaceDir: ws });
    if (!validated.ok) throw new Error(validated.reasonCode);
    return {
      workspaceDir: ws, hostKind: 'codex' as const, receipt: validated.receipt,
      identity: { sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: 'A' },
      authorization: { minimalMetadataGranted: true }, sourceMaterialAuthorization: allow,
    };
  }

  it('appends a verified A to the prebound Owner note without replacing it or the original receipt', async () => {
    const opts = await preboundOwner();
    const note = { sourceRef: 'owner_reported:original', note: 'Owner explicitly wrote this note.' };
    await edit((row, ingress) => {
      row.evidence = [note];
      ingress.evidenceClass = { status: 'available', entryCount: 1 };
    });
    const before = JSON.parse(await current());
    const read = vi.fn(() => ({ status: 'available' as const, entries: [body] }));
    expect(await recoverTaskIdentityFromReceipt({ ...opts, readTargetTurnEvidence: read }))
      .toMatchObject({ status: 'already_bound' });
    expect(read.mock.calls).toEqual([['S', 'A']]);
    const stored = await current();
    const joined = JSON.parse(stored);
    expect(joined).toMatchObject({
      anchor: before.anchor, reasonSummary: before.reasonSummary, sessionIdHint: 'S', evidence: [note, body],
      painIngress: { evidenceClass: { status: 'available', entryCount: 2 }, verifiedHostSession: { sessionId: 'S', submissionTurnId: 'C', toolCallId: 'call', targetTurnId: 'A' } },
      recovery: { state: 'ready_for_diagnosis', receiptRef: { status: 'submitted', toolCallId: 'call' } },
    });
    expect(await recoverTaskIdentityFromReceipt({ ...opts, readTargetTurnEvidence: read }))
      .toMatchObject({ status: 'already_bound' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(await current()).toBe(stored);
  });
  it('fills the already proven target on a pending, independently admissible task without changing its witness', async () => {
    const opts = await preboundOwner(true);
    await edit((row) => {
      row.recovery = { schemaVersion: 1, state: 'ready_for_diagnosis', attemptCount: 1,
        lastCheckedAt: nowIso, resolvedAt: nowIso, reasonCode: 'independent_owner_content' };
    });
    const before = JSON.parse(await current());
    const read = vi.fn(() => ({ status: 'available' as const, entries: [body] }));
    expect(await recoverTaskIdentityFromReceipt({ ...opts, readTargetTurnEvidence: read }))
      .toMatchObject({ status: 'already_bound' });
    expect(read.mock.calls).toEqual([['S', 'A']]);
    const after = JSON.parse(await current());
    expect(after.painIngress.targetWitness).toEqual(before.painIngress.targetWitness);
    expect(after).toMatchObject({ anchor: before.anchor, reasonSummary: before.reasonSummary, evidence: [body],
      recovery: { state: 'ready_for_diagnosis', receiptRef: { status: 'submitted', toolCallId: 'call' } } });
  });

  it('does not read or promote over a malformed original receipt reference', async () => {
    const opts = await preboundOwner();
    await edit((row) => {
      row.recovery = { schemaVersion: 1, state: 'waiting_for_target_evidence', attemptCount: 1,
        lastCheckedAt: nowIso, reasonCode: 'target_turn_text_pending',
        receiptRef: { schemaVersion: 'pd.pain-submit-receipt.v1', capability: 'pd_submit_pain',
          status: 'submitted', toolCallId: 'call', receivedAt: 'not-a-timestamp' } };
    });
    const before = await current();
    const read = vi.fn(() => ({ status: 'available' as const, entries: [body] }));
    expect(await recoverTaskIdentityFromReceipt({ ...opts, readTargetTurnEvidence: read }))
      .toMatchObject({ status: 'rejected', reasonCode: 'receipt_reference_invalid' });
    expect(read).not.toHaveBeenCalled();
    expect(await current()).toBe(before);
  });
  async function expectOnlyMinimalTargetProofAdded(before: string): Promise<string> {
    const stored = await current();
    const { recovery, painIngress, ...otherFields } = JSON.parse(stored);
    const { targetWitness, verifiedHostSession, ...otherIngress } = painIngress;
    const { targetTurnId, ...existingSession } = verifiedHostSession;
    // Nothing but the newly proven minimal identity and its original
    // receipt is added. With no authorized body, all pre-existing notes,
    // narrative and evidence classification stay byte-for-byte in meaning.
    expect({ ...otherFields, painIngress: { ...otherIngress, verifiedHostSession: existingSession } })
      .toEqual(JSON.parse(before));
    expect(targetTurnId).toBe('A');
    expect(targetWitness).toMatchObject({ version: 1, source: 'receipt_adapter' });
    expect(recovery).toMatchObject({
      state: 'ready_for_diagnosis', reasonCode: 'target_turn_identity_confirmed',
      receiptRef: { status: 'submitted', toolCallId: 'call' },
    });
    return stored;
  }
  for (const denied of [true, false]) {
    it('does not lock independent Owner content when optional target material when optional target material is ' + (denied ? 'revoked' : 'absent'), async () => {
      const opts = await preboundOwner();
      const before = await current();
      const read = vi.fn(() => ({ status: 'not_found' as const }));
      expect(await recoverTaskIdentityFromReceipt({
        ...opts, sourceMaterialAuthorization: denied ? deny : allow, readTargetTurnEvidence: read,
      })).toMatchObject({ status: 'already_bound' });
      expect(read).toHaveBeenCalledTimes(denied ? 0 : 1);
      const stored = await expectOnlyMinimalTargetProofAdded(before);
      await recoverTaskIdentityFromReceipt({
        ...opts, sourceMaterialAuthorization: denied ? deny : allow, readTargetTurnEvidence: read,
      });
      expect(await current()).toBe(stored);
      expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId });
    });
  }
  it('revocation between read and write does not persist optional target text or block the Owner path', async () => {
    const opts = await preboundOwner();
    const before = await current();
    let hasRead = false;
    const read = vi.fn(() => { hasRead = true; return { status: 'available' as const, entries: [body] }; });
    expect(await recoverTaskIdentityFromReceipt({
      ...opts, sourceMaterialAuthorization: { isHostSourceMaterialAuthorized: () => hasRead
        ? { authorized: false, reason: 'consent_revoked' } : { authorized: true } },
      readTargetTurnEvidence: read,
    })).toMatchObject({ status: 'already_bound' });
    expect(read).toHaveBeenCalledTimes(1);
    await expectOnlyMinimalTargetProofAdded(before);
    expect(await pickDiagnosticianCandidate(mgr, 1, nowIso)).toMatchObject({ taskId });
  });
});
