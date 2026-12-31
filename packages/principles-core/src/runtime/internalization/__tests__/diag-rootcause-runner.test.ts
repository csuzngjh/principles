/**
 * DiagRootCauseRunner — Stage A V-slice tests (PRI-372).
 *
 * Stage-A evidence kept here:
 *   1. lease → succeed → writes PIArtifact
 *   2. lease → fail (validator seam) → no artifact written
 *   3. no dependency → runs standalone (first stage, contextAssembler path)
 *   4. runtime failure → no artifact, no markTaskSucceeded
 *   5. succeedTask ordering (updateRunOutput before markTaskSucceeded)
 *   6. PRI-442 Bug-B-005 "main" agentId pin — DO NOT MOVE
 *
 * Shared-template its (currentPhase transitions, wrong taskKind, taskId
 * integrity pair, storage-layer artifact write failure) were consolidated
 * into diag-runner-contract.test.ts (Test Diet Phase 2.2-B2); scaffold comes
 * from __fixtures__/diag-runner-harness.ts. Since Phase 2.2-B3-A the default
 * validator is the real TypeBox validator behind a spy; mock overrides here
 * remain only for failure injection.
 *
 * ERR entries considered:
 *   - ERR-001: Treat parsed JSON / LLM output as unknown — validator receives unknown
 *   - ERR-005: No `as` bypass — all mocks use vi.fn() with typed returns
 *   - ERR-009: Required fields fail loud — validator checks taskId match
 */
import { createHash } from 'node:crypto';
import { DiagRootCauseRunner } from '../diag-rootcause-runner.js';
import { describe, it, expect, vi } from 'vitest';
import type { RunStatus } from '../../runtime-protocol.js';
import {
  createDiagRunnerHarness,
  ROOTCAUSE_TASK_ID,
} from './__fixtures__/diag-runner-harness.js';

type MockFn = ReturnType<typeof vi.fn>;

describe('DiagRootCauseRunner V-slice', () => {
  it('records actual adapter request digests and detects evidence drift without conflating prompt-only changes', async () => {
    const run = async (text: string, coreGrounding: boolean) => {
      const h = createDiagRunnerHarness('rootcause');
      h.deps._contextAssembler.assemble.mockResolvedValue({
        sourceRefs: ['ref-1', 'ref-2', 'owner_reported:cli'],
        conversationWindow: [{ role: 'user', text, ts: '2026-01-01T00:00:00Z' }],
        trajectorySummary: '',
        painSignal: { painId: 'pain-001', painType: 'tool_failure', source: 'test', reason: 'test reason', score: 70 },
      });
      const runner = new DiagRootCauseRunner(h.deps, { ...h.options, coreGrounding });
      expect((await runner.run(ROOTCAUSE_TASK_ID)).status).toBe('succeeded');
      const request = vi.mocked(h.deps.runtimeAdapter.startRun).mock.calls[0]?.[0];
      expect(request).toBeDefined();
      const update = vi.mocked(h.deps.stateManager.runStore.updateRun).mock.calls.find(([, patch]) => typeof patch.inputPayload === 'string');
      const raw = update?.[1]?.inputPayload;
      expect(typeof raw).toBe('string');
      const payload = JSON.parse(raw ?? "");
      expect(payload.finalRequestDigest).toBe(`sha256:${createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex')}`);
      expect(payload.sharedEvidenceDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
      return { payload, request };
    };
    const a = await run('ordinary evidence A', true);
    const replay = await run('ordinary evidence A', true);
    const promptOnly = await run('ordinary evidence A', false);
    const changedEvidence = await run('ordinary evidence B', true);
    expect(a.payload.sharedEvidenceDigest).toBe(replay.payload.sharedEvidenceDigest);
    expect(a.payload.sharedEvidenceDigest).toBe(promptOnly.payload.sharedEvidenceDigest);
    expect(a.payload.finalRequestDigest).not.toBe(promptOnly.payload.finalRequestDigest);
    expect(a.payload.sharedEvidenceDigest).not.toBe(changedEvidence.payload.sharedEvidenceDigest);
    expect(a.payload.timePointProjectionDigest).not.toBe(changedEvidence.payload.timePointProjectionDigest);
  });
  it.each(['copy', 'wrong-role', 'guessed-prefix'])('binds actual rendered row citations through Stage A (%s)', async (mode) => {
    const h = createDiagRunnerHarness('rootcause');
    const ts = '2026-01-01T00:00:00Z';
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1'], diagnosisTarget: { evidence: [] },
      conversationWindow: [{ role: 'user', ts, text: 'Please fix the actual error' }],
    });
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockImplementation(async () => {
      const req = vi.mocked(h.deps.runtimeAdapter.startRun).mock.calls[0]?.[0];
      if (typeof req?.inputPayload !== 'string') throw new Error('Stage A request did not contain serialized input');
      const input = JSON.parse(req.inputPayload);
      expect(input).not.toHaveProperty('context');
      const copied = input.conversationWindow[0]?.sourceRef;
      expect(copied).toBe(`owner_message:${ts}`);
      const ref = mode === 'copy' ? copied : mode === 'wrong-role' ? `agent_turn:${ts}` : `user_message:${ts}`;
      return { payload: h.makeOutput({
        evidence: [{ sourceRef: ref, note: 'recorded user correction' }],
        causalChain: [{ why: 1, statement: 'recorded error', evidenceRefs: [ref] }],
      }) };
    });
    const result = await h.runner.run(ROOTCAUSE_TASK_ID);
    const artifacts = await h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID);
    if (mode === 'copy') {
      expect(result.status).toBe('succeeded');
      expect(artifacts).toHaveLength(1);
      const update = vi.mocked(h.deps.stateManager.runStore.updateRun).mock.calls.find(([, patch]) => typeof patch.inputPayload === 'string');
      const recorded = JSON.parse(update?.[1]?.inputPayload ?? '{}');
      expect(recorded.orderedEvidenceIds).toContain(`owner_message:${ts}`);
      expect(recorded.conversationWindow[0].sourceRef).toBe(`owner_message:${ts}`);
      expect(recorded.timePointProjectionDigest).toBe(recorded.sharedEvidenceDigest);
    } else {
      expect(result.failureReason).toContain('evidence_ref_unbound');
      expect(artifacts).toHaveLength(0);
    }
  });

  it('lease → succeed → writes PIArtifact', async () => {
    const h = createDiagRunnerHarness('rootcause');

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.status).toBe('succeeded');
    expect(result.taskId).toBe(ROOTCAUSE_TASK_ID);
    expect(result.artifactId).toBeDefined();

    // Verify PIArtifact was written
    const artifacts = await h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.artifactKind).toBe('principle');
    expect(artifacts[0]?.sourceTaskId).toBe(ROOTCAUSE_TASK_ID);

    // Verify markTaskSucceeded called with diag-rootcause:// resultRef
    expect(h.deps._stateManager.markTaskSucceeded).toHaveBeenCalledWith(
      ROOTCAUSE_TASK_ID,
      expect.stringContaining('diag-rootcause://'),
      expect.objectContaining({ taskId: ROOTCAUSE_TASK_ID, leaseGeneration: 1 }),
      expect.any(String),
    );

    // Verify updateRunOutput called before markTaskSucceeded
    expect(h.deps._stateManager.updateRunOutput).toHaveBeenCalledWith(
      h.runId,
      expect.any(String),
      expect.objectContaining({ taskId: ROOTCAUSE_TASK_ID, leaseGeneration: 1 }),
    );
  });

  it('lease → fail → no artifact written', async () => {
    const h = createDiagRunnerHarness('rootcause');
    // Make validator reject the output
    (h.deps._validator.validate).mockResolvedValue({
      valid: false,
      errors: ['taskId mismatch'],
      errorCategory: 'output_invalid',
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.status).toBe('failed');

    // No artifact written
    const artifacts = await h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID);
    expect(artifacts).toHaveLength(0);

    // No markTaskSucceeded
    expect(h.deps._stateManager.markTaskSucceeded).not.toHaveBeenCalled();

    // No updateRunOutput (validation failed before succeedTask)
    expect(h.deps._stateManager.updateRunOutput).not.toHaveBeenCalled();
  });

  it('PRI-1059: rejects a copied prompt example whose evidence refs are unbound', async () => {
    const h = createDiagRunnerHarness('rootcause');
    const forged = {
      ...h.makeOutput(),
      diagnosisId: 'example',
      summary: 'example',
      rootCause: 'People: Example root cause',
      rootCauseCategory: 'People',
      causalChain: [{ why: 1, statement: 'example', evidenceRefs: ['example'] }],
      evidence: [{ sourceRef: 'example', note: 'example' }],
      confidence: 0.5,
    };
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({ payload: forged });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('evidence_ref_unbound');
    expect(result.failureReason).toContain('evidence[0].sourceRef');
    expect(h.deps._stateManager.markTaskSucceeded).not.toHaveBeenCalled();
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(0);
  });

  it('PRI-1059: rejects a fabricated ref in causalChain even when evidence[] is real', async () => {
    const h = createDiagRunnerHarness('rootcause');
    const valid = h.makeOutput();
    const causalChain = (valid.causalChain as Record<string, unknown>[]).map((entry, index) => ({
      ...entry,
      evidenceRefs: index === 0 ? ['fabricated:ref'] : entry.evidenceRefs,
    }));
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: { ...valid, causalChain },
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.status).toBe('failed');
    expect(result.failureReason).toContain('causalChain[0].evidenceRefs[0]');
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(0);
  });

  it('rejects a conversation citation removed by the Stage A prompt budget', async () => {
    const h = createDiagRunnerHarness('rootcause');
    const conversationWindow = Array.from({ length: 31 }, (_, i) => ({
      ts: new Date(1700000000000 + i * 1000).toISOString(), role: 'assistant', text: 'reply',
    }));
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1', 'ref-2', 'owner_reported:cli'], diagnosisTarget: { evidence: [] }, conversationWindow,
    });
    const sourceRef = `agent_turn:${conversationWindow[30]?.ts}`;
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: { ...h.makeOutput(), evidence: [{ sourceRef, note: 'not sent' }] },
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);
    expect(result.failureReason).toContain('evidence_ref_unbound');
    expect(result.failureReason).toContain(sourceRef);
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(0);
  });

  it.each(['unavailable', 'clipped', 'dropped', 'complete', 'revoked'])('checks the pinned OpenClaw reply before invocation (%s)', async mode => {
    const h = createDiagRunnerHarness('rootcause', {
      sourceMaterialAuthorization: {
        isHostSourceMaterialAuthorized: (host: string) => host === 'openclaw' && mode !== 'revoked'
          ? { authorized: true }
          : { authorized: false, reason: 'consent_revoked' },
      },
    });
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1', 'ref-2', 'owner_reported:cli', mode === 'dropped' ? 'x'.repeat(90000) : 'ref-3'],
      diagnosisTarget: {
        hostKind: 'openclaw', source: 'user_correction', evidence: [],
        correctionEvidence: { text: 'Please verify the result', referencesAssistantTurnId: 7 },
      },
      ambiguityNotes: mode === 'unavailable' ? ['correction_target_unavailable: verify original session'] : [],
      conversationWindow: mode === 'unavailable' ? [] : [{
        ts: '2026-10-30T13:22:05.000Z', role: 'assistant', text: mode === 'clipped' ? 'a'.repeat(2001) : 'I searched',
      }],
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);
    if (mode === 'complete') {
      expect(h.deps._runtimeAdapter.startRun).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('succeeded');
      return;
    }
    const expectedReason = mode === 'revoked' ? 'source_authorization_revoked'
      : mode === 'unavailable' ? 'correction_target_unavailable' : 'correction_target_incomplete';
    expect(result.failureReason).toContain(expectedReason);
    expect(h.deps._runtimeAdapter.startRun).not.toHaveBeenCalled();
    expect(h.deps._stateManager.markTaskSucceeded).not.toHaveBeenCalled();
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(0);
  });

  it('PRI-1059: accepts owner_correction only when the context carries the Owner words', async () => {
    const h = createDiagRunnerHarness('rootcause');
    h.deps._contextAssembler.assemble.mockResolvedValue({
      sourceRefs: ['ref-1', 'ref-2'],
      conversationWindow: [],
      diagnosisTarget: { correctionEvidence: { text: 'Do not give me unverified answers' } },
    });
    const valid = h.makeOutput();
    const causalChain = (valid.causalChain as Record<string, unknown>[]).map((entry) => ({
      ...entry,
      evidenceRefs: ['owner_correction'],
    }));
    (h.deps._runtimeAdapter.fetchOutput as MockFn).mockResolvedValue({
      payload: {
        ...valid,
        causalChain,
        evidence: [{ sourceRef: 'owner_correction', note: 'Do not give me unverified answers' }],
      },
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.status).toBe('succeeded');
    await expect(h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID)).resolves.toHaveLength(1);
  });

  it('no dependency → runs standalone (first stage)', async () => {
    // The default rootcause self task has no dependencies (first stage in pipeline)
    const h = createDiagRunnerHarness('rootcause');

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    // Should succeed without needing predecessor artifacts
    expect(result.status).toBe('succeeded');
    expect(result.artifactId).toBeDefined();

    // ContextAssembler was called (rootcause uses it for pain context)
    expect(h.deps._contextAssembler.assemble).toHaveBeenCalledWith(ROOTCAUSE_TASK_ID);
  });

  it('runtime failure → no artifact, no markTaskSucceeded', async () => {
    const h = createDiagRunnerHarness('rootcause');
    // Make the runtime adapter return a failed status
    const failedStatus: RunStatus = { status: 'failed', runId: h.runId };
    (h.deps._runtimeAdapter.pollRun as MockFn).mockResolvedValue(failedStatus);

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);

    expect(result.status).toBe('failed');

    // No artifact written
    const artifacts = await h.deps.artifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID);
    expect(artifacts).toHaveLength(0);

    // No markTaskSucceeded
    expect(h.deps._stateManager.markTaskSucceeded).not.toHaveBeenCalled();
  });

  it('succeedTask calls updateRunOutput before markTaskSucceeded', async () => {
    const h = createDiagRunnerHarness('rootcause');
    const callOrder: string[] = [];
    (h.deps._stateManager.updateRunOutput as MockFn).mockImplementation(() => {
      callOrder.push('updateRunOutput');
      return Promise.resolve();
    });
    (h.deps._stateManager.markTaskSucceeded as MockFn).mockImplementation(() => {
      callOrder.push('markTaskSucceeded');
      return Promise.resolve();
    });

    const result = await h.runner.run(ROOTCAUSE_TASK_ID);
    expect(result.status).toBe('succeeded');
    expect(callOrder).toEqual(['updateRunOutput', 'markTaskSucceeded']);
  });

  // PRI-442 Bug-B-005 (revised): split pipeline stages must use 'main' (the
  // default OpenClaw agent) as agentId, not the internal stage name nor the
  // PD-internal 'diagnostician' constant. The OpenClaw CLI rejects unknown
  // agent IDs with "Unknown agent id".
  it('PRI-442 Bug-B-005: uses "main" agentId for OpenClaw CLI (not internal stage name nor PD-internal "diagnostician")', async () => {
    const h = createDiagRunnerHarness('rootcause');

    await h.runner.run(ROOTCAUSE_TASK_ID);

    // startRun must be called with agentId 'main', NOT 'diag_rootcause' nor 'diagnostician'
    expect(h.deps._runtimeAdapter.startRun).toHaveBeenCalledTimes(1);
    const startRunCalls = (h.deps._runtimeAdapter.startRun as MockFn).mock.calls;
    expect(startRunCalls.length).toBeGreaterThan(0);
    const startRunCall = startRunCalls[0]?.[0] as { agentSpec: { agentId: string }; outputSchemaRef: string };
    expect(startRunCall.agentSpec.agentId).toBe('main');
    // outputSchemaRef still distinguishes the stage (PRI-1139: canonical
    // version-neutral spelling)
    expect(startRunCall.outputSchemaRef).toBe('diag-rootcause-output');
  });
});
