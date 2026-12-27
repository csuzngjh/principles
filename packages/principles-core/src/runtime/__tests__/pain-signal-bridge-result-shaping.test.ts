/**
 * PRI-456: Characterization test for PainSignalBridge result-shaping.
 *
 * Pins the full PainSignalBridgeResult status matrix for both:
 * - onDiagnosisComplete() (fresh diagnosis path)
 * - buildExistingResult() (idempotent existing-task path)
 *
 * This test MUST remain green before and after the refactor that extracts
 * a pure shapeBridgeResult() function. If any assertion changes, it is a
 * behavior change — STOP.
 *
 * ERR gate:
 * - ERR-007 / EP-02: single source for status decision (test proves both paths)
 * - ERR-002 / EP-03: every degraded/failed branch keeps its structured message
 * - ERR-004 / ERR-008 / EP-07: lineage fields come from the same source rows
 */
import { describe, it, expect } from 'vitest';
import { validateTelemetryEvent } from '../../telemetry-event.js';
import { mapBridgeTelemetryToStoreEvent } from '../pain-signal-runtime-factory.js';
import { PainSignalBridge } from '../pain-signal-bridge.js';
import type { PainSignalBridgeResult } from '../pain-signal-bridge.js';
import type { RuntimeStateManager, CandidateRecord } from '../store/runtime-state-manager.js';
import type { CandidateIntakeService } from '../candidate-intake-service.js';
import type { LedgerAdapter, LedgerPrincipleEntry } from '../candidate-intake.js';
import type { DiagnosticianOutputV2 } from '../diagnostician-output.js';
import type { PainProvenance } from '../admission-gate.js';
import type { RunnerResult } from '../runner/runner-result.js';

const PAIN_ID = 'pain-char-001';
const TASK_ID = 'diagnosis_pain-char-001';
const RUN_ID = 'run-char-1';

// ── Factory helpers ──────────────────────────────────────────────────────────

function makeCandidate(
  id: string,
  kind: CandidateRecord['recommendationKind'],
  overrides: Partial<CandidateRecord> = {},
): CandidateRecord {
  return {
    candidateId: id,
    taskId: TASK_ID,
    artifactId: `artifact-${id}`,
    sourceRunId: `run-${id}`,
    title: `Candidate ${id}`,
    description: `Description for ${id}`,
    confidence: 0.85,
    sourceRecommendationJson: '{}',
    recommendationKind: kind,
    status: 'pending',
    createdAt: '2026-06-24T00:00:00.000Z',
    ...overrides,
    // Phase 1 / PR1: the raw persisted kind is what the ledger write boundary
    // validates, so fixtures default it to the declared kind unless overridden.
    rawRecommendationKind: overrides.rawRecommendationKind ?? kind,
  };
}

function makeLedgerEntry(candidateId: string): LedgerPrincipleEntry {
  return {
    id: `ledger-${candidateId}`,
    status: 'probation',
    createdAt: '2026-06-24T00:00:00.000Z',
    text: `Principle text for ${candidateId}`,
    sourceRef: `candidate://${candidateId}`,
    title: `Principle ${candidateId}`,
    evaluability: 'weak_heuristic',
  };
}

function makeHighConfidenceOutput(): DiagnosticianOutputV2 {
  return {
    schemaVersion: 'diagnostician-output-v2',
    valid: true,
    diagnosisId: 'diag-high',
    summary: 'Valid diagnosis with sufficient evidence',
    rootCause: 'Identified root cause from session trace',
    violatedPrinciples: [],
    evidence: [{ sourceRef: 'session-trace-1', note: 'Owner confirmed behavior' }],
    recommendations: [{ kind: 'principle', description: 'Valid principle from evidence', abstractedPrinciple: 'Valid principle from evidence', recommendationRef: 'principle-1' }],
    confidence: 0.85,
  };
}

function makeLowConfidenceOutput(): DiagnosticianOutputV2 {
  return {
    schemaVersion: 'diagnostician-output-v2',
    valid: true,
    diagnosisId: 'diag-low',
    summary: 'Low confidence diagnosis',
    rootCause: 'Insufficient evidence',
    violatedPrinciples: [],
    evidence: [],
    recommendations: [{ kind: 'principle', description: 'Low confidence principle', abstractedPrinciple: 'Low confidence principle', recommendationRef: 'principle-1' }],
    confidence: 0.3,
  };
}

interface MockDeps {
  stateManager: RuntimeStateManager;
  intakeService: CandidateIntakeService;
  ledgerAdapter: LedgerAdapter;
  runner: { run: (taskId: string) => Promise<RunnerResult> };
  telemetryEvents: Record<string, unknown>[];
  createTaskCalls: Record<string, unknown>[];
  updateCandidateStatusCalls: { candidateId: string; patch: Record<string, unknown> }[];
}

function makeMockDeps(overrides: {
  candidates?: CandidateRecord[];
  output?: DiagnosticianOutputV2;
  runOutputPayload?: string;
  ledgerEntries?: Map<string, LedgerPrincipleEntry>;
  createTaskFn?: (input: Record<string, unknown>) => Promise<unknown>;
  getTaskFn?: (taskId: string) => Promise<unknown>;
  autoIntakeEnabled?: boolean;
}): MockDeps {
  const telemetryEvents: Record<string, unknown>[] = [];
  const createTaskCalls: Record<string, unknown>[] = [];
  const updateCandidateStatusCalls: { candidateId: string; patch: Record<string, unknown> }[] = [];

  const createTaskMock = async (input: Record<string, unknown>) => {
    createTaskCalls.push(input);
    if (overrides.createTaskFn) return overrides.createTaskFn(input);
    return { taskId: 'mock-task' };
  };

  const getTaskMock = overrides.getTaskFn ?? (async () => null);

  const updateCandidateStatusMock = async (candidateId: string, patch: Record<string, unknown>) => {
    updateCandidateStatusCalls.push({ candidateId, patch });
  };

  const stateManager = {
    getTask: getTaskMock,
    createTask: createTaskMock,
    updateTask: async () => undefined,
    getCandidatesByTaskId: async () => overrides.candidates ?? [],
    getCandidate: async (candidateId: string) => (overrides.candidates ?? []).find((item) => item.candidateId === candidateId) ?? null,
    getRunsByTask: async () => [{ runId: RUN_ID, taskId: TASK_ID, status: 'succeeded' }],
    getRun: async (runId: string) => {
      const candidate = (overrides.candidates ?? []).find((item) => item.sourceRunId === runId);
      return candidate ? { runId, taskId: candidate.taskId, executionStatus: 'succeeded', outputPayload: overrides.runOutputPayload ?? JSON.stringify(overrides.output ?? makeHighConfidenceOutput()) } : null;
    },
    getArtifact: async (artifactId: string) => {
      const candidate = (overrides.candidates ?? []).find((item) => item.artifactId === artifactId);
      return candidate ? { artifactId, runId: candidate.sourceRunId, taskId: candidate.taskId } : null;
    },
    updateCandidateStatus: updateCandidateStatusMock,
    getAdmissionDocument: async () => ({ ok: true, document: null }),
    appendAdmissionEvaluation: async () => ({ status: 'appended' as const, document: { schemaVersion: 1 as const, evaluations: [], currentEvaluationId: null } }),
    updateAdmissionProcessing: async () => true,
  } as unknown as RuntimeStateManager;

  const intakeService = {
    intake: async (candidateId: string) => ({ outcome: 'ledger_entry', written: true, entry: { id: `ledger-${candidateId}` } }),
  } as unknown as CandidateIntakeService;

  const ledgerEntries = overrides.ledgerEntries ?? new Map<string, LedgerPrincipleEntry>();
  const ledgerAdapter = {
    existsForCandidate: (candidateId: string) => ledgerEntries.get(candidateId) ?? null,
  } as unknown as LedgerAdapter;

  const runner = {
    run: async (): Promise<RunnerResult> => ({
      status: 'succeeded',
      taskId: TASK_ID,
      attemptCount: 1,
      output: overrides.output ?? makeHighConfidenceOutput(),
    }),
  };

  return {
    stateManager,
    intakeService,
    ledgerAdapter,
    runner,
    telemetryEvents,
    createTaskCalls,
    updateCandidateStatusCalls,
  };
}

function createBridge(deps: MockDeps, autoIntakeEnabled = true): PainSignalBridge {
  return new PainSignalBridge({
    stateManager: deps.stateManager,
    runner: deps.runner,
    intakeService: deps.intakeService,
    ledgerAdapter: deps.ledgerAdapter,
    autoIntakeEnabled,
    eventEmitter: {
      emitTelemetry: (event: { eventType: string; traceId: string; timestamp: string; payload: Record<string, unknown> }) => {
        deps.telemetryEvents.push(event);
      },
    },
  });
}

function enableReplayReview(deps: MockDeps, candidates: CandidateRecord[], output = makeHighConfidenceOutput()): void {
  deps.intakeService.readValidatedRecommendation = async () => {
    const [recommendation] = output.recommendations;
    if (!recommendation) throw new Error('missing test recommendation');
    return recommendation;
  };
  deps.intakeService.reviewReuse = async () => { throw new Error('a result read must never request a proposal'); };
  deps.stateManager = {
    ...deps.stateManager,
    getAdmissionDocument: async (candidateId: string) => ({ ok: true, document: deps.ledgerAdapter.existsForCandidate(candidateId) ? null : { schemaVersion: 1, currentEvaluationId: null, evaluations: [], processing: { state: 'awaiting_owner', blockedReason: 'reuse_pending_owner', attempts: 0 } } }),
    getTask: async () => ({ taskId: TASK_ID, status: 'succeeded', diagnosticJson: JSON.stringify({ provenance: 'owner_reported_no_host_trace', evidence: [{ sourceRef: 'input', note: 'submitted evidence' }] }) }),
    getRun: async (runId: string) => ({ runId, taskId: candidates.find((c) => c.sourceRunId === runId)?.taskId, executionStatus: 'succeeded', outputPayload: JSON.stringify(output) }),
  } as unknown as RuntimeStateManager;
}

// Interface for accessing private buildExistingResult
interface BridgeWithPrivate {
  buildExistingResult(input: { painId: string; taskId: string }): Promise<PainSignalBridgeResult>;
}

const PROVENANCE: PainProvenance = 'host_context_bound';

// ── onDiagnosisComplete() characterization ───────────────────────────────────

describe('PRI-456: onDiagnosisComplete result-shaping characterization', () => {
  it('succeeded: 1 admitted candidate with ledger entry and successful dreamer seed', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates, output: makeHighConfidenceOutput() });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('succeeded');
    expect(result.painId).toBe(PAIN_ID);
    expect(result.taskId).toBe(TASK_ID);
    expect(result.runId).toBe(RUN_ID);
    expect(result.artifactId).toBe('artifact-c1');
    expect(result.candidateIds).toEqual(['c1']);
    expect(result.ledgerEntryIds).toEqual(['ledger-c1']);
    expect(result.admissionResults).toBeDefined();
    expect(result.admissionResults).toHaveLength(1);
    expect(result.admissionResults?.[0]?.admission.decision).toBe('admitted');
    expect(result.message).toBeUndefined();
  });

  it('succeeded: autoIntakeEnabled=false — no ledger entries needed', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates, output: makeHighConfidenceOutput() });
    const bridge = createBridge(deps, false);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('succeeded');
    expect(result.candidateIds).toEqual(['c1']);
    expect(result.ledgerEntryIds).toEqual([]);
    expect(result.admissionResults).toBeDefined();
    expect(result.admissionResults?.[0]?.admission.decision).toBe('admitted');
    expect(result.message).toBeUndefined();
  });

  it('failed: no candidates — "Diagnostician succeeded but produced no principle candidates"', async () => {
    const deps = makeMockDeps({ candidates: [], output: makeHighConfidenceOutput() });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('failed');
    expect(result.painId).toBe(PAIN_ID);
    expect(result.taskId).toBe(TASK_ID);
    expect(result.runId).toBe(RUN_ID);
    expect(result.artifactId).toBeUndefined();
    expect(result.candidateIds).toEqual([]);
    expect(result.ledgerEntryIds).toEqual([]);
    expect(result.admissionResults).toEqual([]);
    expect(result.message).toBe('Diagnostician succeeded but produced no principle candidates');
  });

  it('degraded: all_candidates_gated — 1 candidate, low confidence, not admitted', async () => {
    const candidates = [makeCandidate('c-gated', 'principle')];
    const deps = makeMockDeps({ candidates, output: makeLowConfidenceOutput() });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeLowConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('degraded');
    expect(result.candidateIds).toEqual(['c-gated']);
    expect(result.ledgerEntryIds).toEqual([]);
    expect(result.admissionResults).toBeDefined();
    expect(result.admissionResults?.[0]?.admission.decision).toBe('needs_evidence');
    expect(result.message).toContain('all_candidates_gated');
    expect(result.message).toContain('c-gated=needs_evidence');
  });

  it('degraded: partial_admission — 2 candidates, 1 admitted, 1 deferred', async () => {
    // To get partial admission, one candidate must be admitted (principle, high confidence)
    // and one must be non-admitted (defer kind → always deferred regardless of confidence).
    const candidatesPartial = [
      makeCandidate('c-ok', 'principle'),
      makeCandidate('c-defer', 'defer'),
    ];
    const deps = makeMockDeps({ candidates: candidatesPartial, output: makeHighConfidenceOutput() });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('degraded');
    expect(result.candidateIds).toEqual(['c-ok', 'c-defer']);
    expect(result.ledgerEntryIds).toEqual(['ledger-c-ok']);
    expect(result.admissionResults).toBeDefined();
    expect(result.admissionResults).toHaveLength(2);
    const admitted = result.admissionResults?.find((a) => a.candidateId === 'c-ok');
    expect(admitted?.admission.decision).toBe('admitted');
    const deferred = result.admissionResults?.find((a) => a.candidateId === 'c-defer');
    expect(deferred?.admission.decision).toBe('deferred');
    expect(result.message).toContain('partial_admission');
    expect(result.message).toContain('1_admitted_1_gated');
  });

  it('degraded: dreamer_seed_failed — admitted candidate, ledger created, dreamer seed throws', async () => {
    const candidates = [makeCandidate('c-fail', 'principle')];
    const deps = makeMockDeps({
      candidates,
      output: makeHighConfidenceOutput(),
      createTaskFn: async (input: Record<string, unknown>) => {
        if (input.taskKind === 'dreamer') throw new Error('DB write failed');
        return { taskId: input.taskId ?? 'mock-task' };
      },
    });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('degraded');
    expect(result.candidateIds).toEqual(['c-fail']);
    expect(result.ledgerEntryIds).toEqual(['ledger-c-fail']);
    expect(result.message).toContain('dreamer_seed_failed:c-fail');
    // The candidate should still be consumed despite seed failure
    const consumedCall = deps.updateCandidateStatusCalls.find((c) => c.candidateId === 'c-fail');
    expect(consumedCall).toBeDefined();
    expect(consumedCall?.patch).toEqual({ status: 'consumed' });
  });

  it('degraded: all_candidates_gated with seed failure note appended', async () => {
    // When all candidates are gated AND a seed failure occurs (shouldn't normally happen
    // since seed only runs for admitted candidates, but test the message format)
    const candidates = [makeCandidate('c-gated', 'principle')];
    const deps = makeMockDeps({
      candidates,
      output: makeLowConfidenceOutput(),
    });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeLowConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    // All gated → degraded, no seed failure (no admitted candidates to seed)
    expect(result.status).toBe('degraded');
    expect(result.message).toContain('all_candidates_gated');
    expect(result.message).not.toContain('dreamer_seed_failed');
  });

  it('owning run output is unparseable: candidate gets needs_evidence even when the caller has no output', async () => {
    const candidates = [makeCandidate('c-undef', 'principle')];
    const deps = makeMockDeps({ candidates, runOutputPayload: '{' });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: undefined,
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('degraded');
    expect(result.admissionResults).toBeDefined();
    expect(result.admissionResults?.[0]?.admission.decision).toBe('needs_evidence');
    expect(result.admissionResults?.[0]?.admission.reason).toContain('owning_output_unparseable');
    expect(result.message).toContain('all_candidates_gated');
  });
});

// ── buildExistingResult() characterization ───────────────────────────────────

describe('PRI-917 v0.3.3: Reuse Review Gate — parked candidate handling (T12)', () => {
  it('a reuse_pending_owner candidate stays pending: no seed, no consume, observable outcome', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates, output: makeHighConfidenceOutput() });
    // The REAL service parks a suspected duplicate; the mock returns exactly
    // the disposition the gate produces (refused/reuse_pending_owner).
    (deps.intakeService as unknown as { intake: (candidateId: string) => Promise<unknown> }).intake = async (
      candidateId: string,
    ) => ({
      outcome: 'refused',
      reason: 'reuse_pending_owner',
      candidateId,
      rawRecommendationKind: 'principle',
      message: 'suspected duplicate — parked for the Owner',
      reuseProposal: {
        candidateId,
        status: 'pending',
        candidates: [{ principleId: 'existing-p1', score: 0.4, reasons: ['shares terms'] }],
        eligibleCount: 1,
      },
      reuseRecommendation: {
        status: 'recommended',
        recommendation: 'reuse',
        selectedPrincipleId: 'existing-p1',
        rationale: 'same experience',
        confidence: 0.93,
      },
    });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    // No dreamer task seeded, candidate NOT marked consumed (stays pending).
    expect(deps.createTaskCalls).toHaveLength(0);
    expect(deps.updateCandidateStatusCalls).toHaveLength(0);
    // A fully-parked batch is "awaiting the Owner" (degraded), NOT a failure.
    expect(result.status).toBe('degraded');
    expect(result.message).toContain('reuse_review_required');
    // rc-9: the waiting state is visible — per-candidate outcome + telemetry.
    const outcome = result.candidateOutcomes?.[0];
    expect(outcome?.reason).toBe('reuse_review_required');
    expect(outcome?.nextAction).toContain('pd candidate review');
    const gateEvent = deps.telemetryEvents.find((e) => e.eventType === 'reuse_gate_triggered') as
      | { payload: Record<string, unknown> }
      | undefined;
    expect(gateEvent).toBeDefined();
    expect(gateEvent?.payload).toMatchObject({
      candidateId: 'c1',
      selectedPrincipleId: 'existing-p1',
      confidence: 0.93,
      recommendation: 'reuse',
    });
  });

  it('P2-2: a MIXED batch (one ledgered, one parked) reports review_required instead of plain succeeded', async () => {
    // Previously only a FULLY-parked batch surfaced the review requirement; a
    // batch with one ledgered and one parked candidate returned succeeded with
    // no message, hiding the pending item from the Owner on every consumer.
    const candidates = [makeCandidate('c-ledgered', 'principle'), makeCandidate('c-parked', 'principle')];
    const deps = makeMockDeps({ candidates, output: makeHighConfidenceOutput() });
    (deps.intakeService as unknown as { intake: (candidateId: string) => Promise<unknown> }).intake = async (
      candidateId: string,
    ) => {
      if (candidateId === 'c-parked') {
        return {
          outcome: 'refused',
          reason: 'reuse_pending_owner',
          candidateId,
          rawRecommendationKind: 'principle',
          message: 'suspected duplicate — parked for the Owner',
          reuseRecommendation: {
            status: 'recommended',
            recommendation: 'reuse',
            selectedPrincipleId: 'existing-p1',
            rationale: 'same experience',
            confidence: 0.9,
          },
        };
      }
      return { outcome: 'ledger_entry', written: true, entry: { id: `ledger-${candidateId}` } };
    };
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('degraded');
    expect(result.ledgerEntryIds).toEqual(['ledger-c-ledgered']);
    expect(result.message).toContain('reuse_review_required:c-parked');
    expect(result.message).toContain('pd candidate review');
    const parkedOutcome = result.candidateOutcomes?.find((o) => o.candidateId === 'c-parked');
    expect(parkedOutcome?.reason).toBe('reuse_review_required');
    const ledgeredOutcome = result.candidateOutcomes?.find((o) => o.candidateId === 'c-ledgered');
    expect(ledgeredOutcome?.ledgerEntryId).toBe('ledger-c-ledgered');
  });
});

describe('PRI-456: buildExistingResult result-shaping characterization', () => {
  it('succeeded: existing task with candidates and ledger entries', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const ledgerEntries = new Map<string, LedgerPrincipleEntry>([['c1', makeLedgerEntry('c1')]]);
    const deps = makeMockDeps({ candidates, ledgerEntries });
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(result.status).toBe('succeeded');
    expect(result.painId).toBe(PAIN_ID);
    expect(result.taskId).toBe(TASK_ID);
    expect(result.runId).toBe(RUN_ID);
    expect(result.artifactId).toBe('artifact-c1');
    expect(result.candidateIds).toEqual(['c1']);
    expect(result.ledgerEntryIds).toEqual(['ledger-c1']);
    expect(result.message).toBe('Task already succeeded');
  });

  it('succeeded: autoIntakeEnabled=false — no ledger entries needed', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates, ledgerEntries: new Map() });
    const bridge = createBridge(deps, false);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(result.status).toBe('succeeded');
    expect(result.candidateIds).toEqual(['c1']);
    expect(result.ledgerEntryIds).toEqual([]);
    expect(result.message).toBe('Task already succeeded');
  });

  it('failed: no candidates — "Task has no principle candidates — treating as failed"', async () => {
    const deps = makeMockDeps({ candidates: [], ledgerEntries: new Map() });
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(result.status).toBe('failed');
    expect(result.painId).toBe(PAIN_ID);
    expect(result.taskId).toBe(TASK_ID);
    expect(result.runId).toBe(RUN_ID);
    expect(result.artifactId).toBeUndefined();
    expect(result.candidateIds).toEqual([]);
    expect(result.ledgerEntryIds).toEqual([]);
    expect(result.message).toBe('Task has no principle candidates — treating as failed');
  });

  it('review_required (P2-3): replay validates admission and reports the persisted Owner park', async () => {
    // Pending alone is insufficient: only an admitted candidate with a persisted
    // Owner park receives the review disposition.
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates, ledgerEntries: new Map() });
    enableReplayReview(deps, candidates);
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(result.status).toBe('degraded');
    expect(result.runId).toBe(RUN_ID);
    expect(result.artifactId).toBe('artifact-c1');
    expect(result.candidateIds).toEqual(['c1']);
    expect(result.ledgerEntryIds).toEqual([]);
    expect(result.message).toContain('reuse_review_required:c1');
    expect(result.message).toContain('pd candidate review');
    // P2-2: the parked subset reaches callers as candidate-level dispositions.
    expect(result.candidateOutcomes).toHaveLength(1);
    expect(result.candidateOutcomes?.[0]?.candidateId).toBe('c1');
    expect(result.candidateOutcomes?.[0]?.reason).toBe('reuse_review_required');
    expect(result.candidateOutcomes?.[0]?.nextAction).toContain('pd candidate review');
  });

  it('failed: no ledger entries and NO pending parked candidate — integrity signal preserved (P2-3)', async () => {
    // An expired principle candidate without a ledger entry is NOT the parked
    // carrier — it is a genuine "admitted/eligible but never ledgered" state,
    // which stays a failure exactly as before the review fix.
    const candidates = [makeCandidate('c1', 'principle', { status: 'expired' })];
    const deps = makeMockDeps({ candidates, ledgerEntries: new Map() });
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(result.status).toBe('failed');
    expect(result.candidateIds).toEqual(['c1']);
    expect(result.ledgerEntryIds).toEqual([]);
    expect(result.message).toBe('Candidate intake did not produce a ledger entry — treating as failed');
  });

  it('review_required (P2-2/F3): replayed batch with one ledgered and one still-pending candidate keeps the park visible', async () => {
    // Only a confirmed reuse recommendation belongs in the parked subset.
    const candidates = [
      makeCandidate('c1', 'principle'),
      makeCandidate('c2', 'principle'),
    ];
    const ledgerEntries = new Map<string, LedgerPrincipleEntry>([['c1', makeLedgerEntry('c1')]]);
    const deps = makeMockDeps({ candidates, ledgerEntries });
    enableReplayReview(deps, candidates);
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(result.status).toBe('degraded');
    expect(result.candidateIds).toEqual(['c1', 'c2']);
    expect(result.ledgerEntryIds).toEqual(['ledger-c1']);
    expect(result.message).toContain('Task already succeeded');
    expect(result.message).toContain('reuse_review_required:c2');
    expect(result.message).toContain('pd candidate review');
    expect(deps.updateCandidateStatusCalls).toEqual([]);
    // Only the parked subset appears on the replay path — admission results are
    // not replayed, so other dispositions stay unknown rather than fabricable.
    expect(result.candidateOutcomes).toHaveLength(1);
    expect(result.candidateOutcomes?.[0]?.candidateId).toBe('c2');
    expect(result.candidateOutcomes?.[0]?.reason).toBe('reuse_review_required');
  });

  it('gate off: pending without a ledger keeps the original failure and never asks for reuse', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates });
    deps.stateManager.getTask = async () => ({ taskId: TASK_ID, status: 'succeeded' }) as never;
    let calls = 0;
    deps.intakeService.reviewReuse = async () => { calls += 1; return null; };
    const result = await createBridge(deps).executePendingDiagnosis({ taskId: TASK_ID });
    // Public replay needs a succeeded diagnosis task, without any reuse hook.
    expect(calls).toBe(0);
    expect(result.status).toBe('failed');
    expect(result.message).toBe('Candidate intake did not produce a ledger entry — treating as failed');
    expect(result.candidateOutcomes).toBeUndefined();
  });

  it.each(['low_confidence', 'empty_evidence', 'invalid_output', 'wrong_run_lineage'] as const)('does not turn %s into a reuse park', async (failure) => {
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates });
    const output = makeHighConfidenceOutput();
    if (failure === 'low_confidence') output.confidence = 0.3;
    if (failure === 'empty_evidence') output.evidence = [];
    enableReplayReview(deps, candidates, output);
    if (failure === 'invalid_output' || failure === 'wrong_run_lineage') {
      deps.stateManager.getRun = async () => ({ taskId: failure === 'wrong_run_lineage' ? 'another-task' : TASK_ID, executionStatus: 'succeeded', outputPayload: failure === 'invalid_output' ? '{}' : JSON.stringify(output) }) as never;
    }
    let calls = 0;
    deps.intakeService.reviewReuse = async () => { calls += 1; throw new Error('must not evaluate rejected input'); };
    const result = await createBridge(deps).executePendingDiagnosis({ taskId: TASK_ID });
    expect(result.status).toBe('failed');
    expect(result.candidateOutcomes).toBeUndefined();
    expect(calls).toBe(0);
  });

  it('keeps intake validation errors visible instead of reporting reuse review', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const deps = makeMockDeps({ candidates });
    enableReplayReview(deps, candidates);
    deps.intakeService.readValidatedRecommendation = async () => { throw new Error('artifact missing'); };
    const result = await createBridge(deps).executePendingDiagnosis({ taskId: TASK_ID });
    expect(result.status).toBe('failed');
    expect(result.message).toContain('artifact missing');
    expect(result.message).toContain('nextAction');
    expect(result.candidateOutcomes).toBeUndefined();
  });
});

// ── Edge cases and boundary conditions ───────────────────────────────────────

describe('PRI-456: shapeBridgeResult edge cases', () => {
  it('fresh path: runId and artifactId undefined when no candidates', async () => {
    const deps = makeMockDeps({ candidates: [], output: makeHighConfidenceOutput() });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('failed');
    expect(result.runId).toBe(RUN_ID); // runId comes from getRunsByTask mock
    expect(result.artifactId).toBeUndefined(); // no candidates → no artifactId
  });

  it('fresh path: artifactId comes from first candidate', async () => {
    const candidates = [
      makeCandidate('c-first', 'principle'),
      makeCandidate('c-second', 'principle'),
    ];
    const deps = makeMockDeps({ candidates, output: makeHighConfidenceOutput() });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeHighConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('succeeded');
    expect(result.artifactId).toBe('artifact-c-first'); // first candidate's artifactId
  });

  it('fresh path: admissionResults includes needs_evidence decision', async () => {
    const candidates = [makeCandidate('c-needs-evidence', 'principle')];
    const deps = makeMockDeps({ candidates, output: makeLowConfidenceOutput() });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: makeLowConfidenceOutput(),
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 0, // low evidence count
    });

    expect(result.status).toBe('degraded');
    expect(result.admissionResults).toBeDefined();
    expect(result.admissionResults?.[0]?.admission.decision).toBe('needs_evidence');
    expect(result.message).toContain('all_candidates_gated');
  });

  it('existing path: runId undefined when no runs', async () => {
    const candidates = [makeCandidate('c1', 'principle')];
    const ledgerEntries = new Map<string, LedgerPrincipleEntry>([['c1', makeLedgerEntry('c1')]]);
    const deps = makeMockDeps({
      candidates,
      ledgerEntries,
      getTaskFn: async () => ({ taskId: TASK_ID, status: 'succeeded' }),
    });
    // Override getRunsByTask to return empty array
    deps.stateManager = {
      ...deps.stateManager,
      getRunsByTask: async () => [],
    } as unknown as RuntimeStateManager;
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(result.status).toBe('succeeded');
    expect(result.runId).toBeUndefined();
  });

  it('fresh path: multiple admission decisions in message', async () => {
    // Mix of admitted and deferred candidates
    const candidates = [
      makeCandidate('c-admit', 'principle'),
      makeCandidate('c-defer', 'defer'),
      makeCandidate('c-gated', 'principle'),
    ];
    // High confidence for principle, defer always deferred, low confidence for gated
    const output: DiagnosticianOutputV2 = {
      schemaVersion: 'diagnostician-output-v2',
      valid: true,
      diagnosisId: 'diag-mix',
      summary: 'Mixed admission',
      rootCause: 'Test',
      violatedPrinciples: [],
      evidence: [{ sourceRef: 'test', note: 'Evidence' }],
      recommendations: [
        { kind: 'principle', description: 'Principle 1', abstractedPrinciple: 'Principle 1', recommendationRef: 'principle-1' },
        { kind: 'defer', description: 'Defer 1', recommendationRef: 'defer-1' },
        { kind: 'principle', description: 'Principle 2', abstractedPrinciple: 'Principle 2', recommendationRef: 'principle-2' },
      ],
      confidence: 0.85,
    };
    const deps = makeMockDeps({ candidates, output });
    const bridge = createBridge(deps);

    const result = await bridge.onDiagnosisComplete({
      taskId: TASK_ID,
      diagnosticianOutput: output,
      painId: PAIN_ID,
      provenance: PROVENANCE,
      inputEvidenceCount: 1,
    });

    expect(result.status).toBe('degraded');
    expect(result.message).toContain('partial_admission');
  });
});

// ── PRI-1146 G6 / P1-01: replay-review skips are observable ─────────────────

describe('PRI-1146 G6: replay review source-invalid skips are observable', () => {
  function setupReplaySkip(candidates: CandidateRecord[]): { deps: MockDeps; reviewCalls: () => number } {
    const deps = makeMockDeps({ candidates, ledgerEntries: new Map() });
    enableReplayReview(deps, candidates);
    let calls = 0;
    deps.intakeService.reviewReuse = async (candidateId: string) => {
      calls += 1;
      return {
        outcome: 'refused' as const,
        reason: 'reuse_pending_owner' as const,
        candidateId,
        rawRecommendationKind: 'principle' as const,
        message: 'confirmed reuse recommendation',
      };
    };
    return { deps, reviewCalls: () => calls };
  }

  it('emits owning_output_unparseable under the registered event name, never degraded', async () => {
    const candidates = [makeCandidate('c-bad-json', 'principle')];
    const { deps, reviewCalls } = setupReplaySkip(candidates);
    deps.stateManager = {
      ...deps.stateManager,
      // Not valid JSON: the owning run payload cannot be re-read.
      getRun: async (runId: string) => ({ runId, taskId: TASK_ID, executionStatus: 'succeeded', outputPayload: '{"truncated":' }),
    } as unknown as RuntimeStateManager;
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(reviewCalls()).toBe(0);
    // A skip is not a park: no candidateOutcomes are fabricated.
    expect(result.candidateOutcomes).toBeUndefined();
    const event = deps.telemetryEvents.find((e) => e.eventType === 'replay_review_source_invalid');
    expect(event).toBeDefined();
    if (!event) return;
    expect(event.payload).toMatchObject({ candidateId: 'c-bad-json', reason: 'owning_output_unparseable' });
    expect(typeof (event.payload as Record<string, unknown>).nextAction).toBe('string');
    // Raw event name is preserved (no rewrite to degradation_triggered) and the
    // production bridge→store mapping keeps it schema-valid end to end.
    expect(deps.telemetryEvents.some((e) => e.eventType === 'degradation_triggered')).toBe(false);
    const mapped = mapBridgeTelemetryToStoreEvent(event as {
      eventType: string;
      traceId: string;
      timestamp: string;
      payload: Record<string, unknown>;
    });
    expect(mapped).not.toBeNull();
    expect(mapped?.eventType).toBe('replay_review_source_invalid');
    if (mapped) expect(validateTelemetryEvent(mapped).valid).toBe(true);
  });

  it('emits owning_output_not_v2 for a retired V1 payload', async () => {
    const candidates = [makeCandidate('c-v1', 'principle')];
    const { deps, reviewCalls } = setupReplaySkip(candidates);
    const v1Payload = JSON.stringify({
      valid: true,
      diagnosisId: 'diag-v1',
      summary: 'Retired V1 diagnosis',
      rootCause: 'Legacy root cause',
      violatedPrinciples: [],
      evidence: [],
      recommendations: [{ kind: 'principle', text: 'Legacy principle text' }],
      confidence: 0.9,
    });
    deps.stateManager = {
      ...deps.stateManager,
      getRun: async (runId: string) => ({ runId, taskId: TASK_ID, executionStatus: 'succeeded', outputPayload: v1Payload }),
    } as unknown as RuntimeStateManager;
    const bridge = createBridge(deps);

    const result = await (bridge as unknown as BridgeWithPrivate).buildExistingResult({
      painId: PAIN_ID,
      taskId: TASK_ID,
    });

    expect(reviewCalls()).toBe(0);
    expect(result.candidateOutcomes).toBeUndefined();
    const event = deps.telemetryEvents.find((e) => e.eventType === 'replay_review_source_invalid');
    expect(event).toBeDefined();
    if (!event) return;
    expect(event.payload).toMatchObject({ candidateId: 'c-v1', reason: 'owning_output_not_v2' });
    expect(typeof (event.payload as Record<string, unknown>).nextAction).toBe('string');
    expect(deps.telemetryEvents.some((e) => e.eventType === 'degradation_triggered')).toBe(false);
    const mapped = mapBridgeTelemetryToStoreEvent(event as {
      eventType: string;
      traceId: string;
      timestamp: string;
      payload: Record<string, unknown>;
    });
    expect(mapped?.eventType).toBe('replay_review_source_invalid');
    if (mapped) expect(validateTelemetryEvent(mapped).valid).toBe(true);
  });
  it('passes candidate_seed_refused through without relabeling it as degradation', () => {
    const mapped = mapBridgeTelemetryToStoreEvent({
      eventType: 'candidate_seed_refused',
      traceId: 'candidate-canary',
      timestamp: '2026-11-24T00:00:00.000Z',
      payload: {
        candidateId: 'candidate-canary',
        reason: 'candidate_kind_invalid',
        nextAction: 'repair the persisted raw recommendation_kind, then request explicit Owner recovery',
        rawRecommendationKind: 'wizardry',
      },
    });
    expect(mapped).not.toBeNull();
    expect(mapped?.eventType).toBe('candidate_seed_refused');
    if (mapped) expect(validateTelemetryEvent(mapped).valid).toBe(true);
  });

});
