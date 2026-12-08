/**
 * PRI-624 (Codex Closure Slice C): PainSignalBridge.executePendingDiagnosis —
 * the async counterpart of submitPainSignal. A worker advances an
 * already-submitted Diagnostician task WITHOUT resetting retry state
 * (unlike onPainDetected, which resets attemptCount on re-trigger).
 */
import { describe, it, expect, vi } from 'vitest';
import type { RuntimeStateManager } from '../store/runtime-state-manager.js';
import type { TaskRecord } from '../task-status.js';
import type { DiagnosticianRunnerLike } from '../pain-signal-bridge.js';
import type { CandidateIntakeService } from '../candidate-intake-service.js';
import type { LedgerAdapter } from '../candidate-intake.js';
import { PainSignalBridge } from '../pain-signal-bridge.js';
import type { RunnerResult } from '../runner/runner-result.js';

const TASK_ID = 'diagnosis_pain-1';
const PAIN_ID = 'pain-1';

/** Realistic payload as buildDiagnosticJson writes it (PRI-642: re-entry reads it). */
const DIAGNOSTIC_JSON = JSON.stringify({
  sourcePainId: PAIN_ID,
  reasonSummary: 'test pain',
  source: 'manual',
  severity: 'moderate',
  sessionIdHint: null,
  agentIdHint: null,
  provenance: 'host_context_bound',
  provenanceReason: 'Pain reported from an authenticated host session with a bound host context',
  evidence: [],
  workspaceDir: null,
});

function taskRecord(overrides: Partial<TaskRecord>): TaskRecord {
  return {
    taskId: TASK_ID,
    taskKind: 'diagnostician',
    status: 'pending',
    createdAt: '2026-08-31T00:00:00.000Z',
    updatedAt: '2026-08-31T00:00:00.000Z',
    attemptCount: 0,
    maxAttempts: 3,
    inputRef: PAIN_ID,
    diagnosticJson: DIAGNOSTIC_JSON,
    ...overrides,
  };
}

function createBridge(task: TaskRecord | null, runResult: RunnerResult) {
  const getTask = vi.fn(async () => task);
  const getCandidatesByTaskId = vi.fn(async () => []);
  const getRunsByTask = vi.fn(async () => []);
  const updateTask = vi.fn(async () => taskRecord({}));
  const stateManager = {
    getTask,
    getCandidatesByTaskId,
    getRunsByTask,
    updateTask,
  } as unknown as RuntimeStateManager;
  const run = vi.fn(async () => runResult);
  const runner: DiagnosticianRunnerLike = { run };
  const bridge = new PainSignalBridge({
    isAutoPainSubmissionAuthorized: () => true,
    stateManager,
    runner,
    intakeService: {} as CandidateIntakeService,
    ledgerAdapter: { register: vi.fn(), existsForCandidate: vi.fn(), getEntries: vi.fn() } as unknown as LedgerAdapter,
  });
  return { bridge, run, updateTask };
}

const SUCCESS: RunnerResult = { status: 'succeeded', taskId: TASK_ID, attemptCount: 1 };
const PROVIDER_FAIL: RunnerResult = { status: 'retried', taskId: TASK_ID, attemptCount: 1, errorCategory: 'timeout', failureReason: 'provider timeout' };

describe('PainSignalBridge.executePendingDiagnosis (PRI-624)', () => {
  it('runs a pending submitted task exactly once without resetting attempt state', async () => {
    const { bridge, run, updateTask } = createBridge(taskRecord({ status: 'pending', attemptCount: 2 }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(TASK_ID);
    expect(updateTask).not.toHaveBeenCalled();
    // Honest existing shaping semantics: a diagnosis that produced no candidates
    // is a failed bridge outcome — asserted here so a shaping change is visible.
    expect(result.status).toBe('failed');
    expect(result.message).toBe('Diagnostician succeeded but produced no principle candidates');
    expect(result.painId).toBe(PAIN_ID);
  });

  it('succeeded task returns the existing result idempotently without invoking the runner', async () => {
    const { bridge, run } = createBridge(taskRecord({ status: 'succeeded' }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.message).toBe('Task has no principle candidates — treating as failed');
  });

  it('leased task is skipped — the existing lease wins, expired leases belong to the recovery sweep', async () => {
    const { bridge, run } = createBridge(taskRecord({ status: 'leased', leaseOwner: 'other-worker', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('skipped');
    expect(result.message).toBe('task_already_leased');
  });

  it('retry_wait inside the backoff window is skipped (retry budget preserved)', async () => {
    const { bridge, run } = createBridge(taskRecord({ status: 'retry_wait', leaseExpiresAt: new Date(Date.now() + 120_000).toISOString() }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('skipped');
    expect(result.message).toBe('retry_wait_pending');
  });

  it('retry_wait past the backoff deadline runs with the preserved attempt budget', async () => {
    const { bridge, run, updateTask } = createBridge(taskRecord({ status: 'retry_wait', attemptCount: 2, leaseExpiresAt: new Date(Date.now() - 1_000).toISOString() }), PROVIDER_FAIL);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).toHaveBeenCalledTimes(1);
    expect(updateTask).not.toHaveBeenCalled();
    expect(result.status).toBe('retried');
    expect(result.errorCategory).toBe('timeout');
  });

  it('terminal failed / needs_human_review tasks are never silently retried by a worker', async () => {
    for (const status of ['failed', 'needs_human_review'] as const) {
      const { bridge, run } = createBridge(taskRecord({ status }), SUCCESS);
      const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
      expect(run).not.toHaveBeenCalled();
      expect(result.status).toBe('skipped');
      expect(result.message).toBe(`task_${status}`);
    }
  });

  it('unknown task id fails loudly with a structured reason', async () => {
    const { bridge, run } = createBridge(null, SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.message).toBe('task_not_found');
  });

  // ── PRI-642 SPEC §9: re-entry reads persisted facts; no host-binding
  // defaults, nested/top-level mismatch rejected before the LLM. ────────────

  it('a payload without provenance uses the legacy normalization branch — never host_context_bound without a session hint', async () => {
    // No provenance, no session hint → automatic_hook (not a fabricated binding).
    const payload = JSON.stringify({ sourcePainId: PAIN_ID, source: 'write_file', evidence: [] });
    const { bridge, run } = createBridge(taskRecord({ diagnosticJson: payload }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.message).not.toContain('diagnostic_payload_invalid');

    // A rev-2 payload (painIngress block present) with missing top-level
    // provenance is a contradiction — still rejected (rc-3).
    const contradiction = JSON.stringify({
      sourcePainId: PAIN_ID,
      evidence: [],
      painIngress: {
        version: 'v1',
        origin: { kind: 'owner_manual', channel: 'openclaw_command' },
        correlation: { status: 'bound', hostKind: 'openclaw', sessionId: 'sess-1' },
        evidenceClass: { status: 'available', entryCount: 0 },
      },
    });
    const { bridge: bridge2, run: run2 } = createBridge(taskRecord({ diagnosticJson: contradiction }), SUCCESS);
    const result2 = await bridge2.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run2).not.toHaveBeenCalled();
    expect(result2.status).toBe('failed');
    expect(result2.message).toBe('diagnostic_payload_invalid:provenance_missing');
  });

  it('an unparseable payload fails loud before the runner', async () => {
    const { bridge, run } = createBridge(taskRecord({ diagnosticJson: '{not-json' }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.message).toContain('diagnostic_payload_invalid');
  });

  it('a nested painIngress.v1 block contradicting the top-level fields is rejected before the LLM (SPEC 12.2.4)', async () => {
    // Nested says unbound external CLI; top-level claims host_context_bound.
    const payload = JSON.stringify({
      sourcePainId: PAIN_ID,
      provenance: 'host_context_bound',
      sessionIdHint: null,
      evidence: [],
      painIngress: {
        version: 'v1',
        origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
        correlation: { status: 'unbound', reason: 'external_cli' },
        evidenceClass: { status: 'unavailable', reason: 'trajectory_unavailable' },
      },
    });
    const { bridge, run } = createBridge(taskRecord({ diagnosticJson: payload }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.message).toContain('ingress_payload_mismatch');
  });

  it('a consistent painIngress.v1 block is honored: persisted correlation derives the provenance', async () => {
    const entries = [{ sourceRef: 'owner_message:t1', note: 'fix it' }];
    const payload = JSON.stringify({
      sourcePainId: PAIN_ID,
      provenance: 'host_context_bound',
      sessionIdHint: 'sess-1',
      evidence: entries,
      painIngress: {
        version: 'v1',
        origin: { kind: 'owner_manual', channel: 'openclaw_command' },
        correlation: { status: 'bound', hostKind: 'openclaw', sessionId: 'sess-1' },
        evidenceClass: { status: 'available', entryCount: entries.length },
      },
    });
    const { bridge, run } = createBridge(taskRecord({ diagnosticJson: payload }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('failed'); // no candidates in this fixture
    expect(result.message).toBe('Diagnostician succeeded but produced no principle candidates');
  });

  // ── P1-1 (PR #2715 final review): background recovery boundary — the
  // re-entry path may continue authorized persisted work ONLY: never create
  // a new Pain, never upgrade provenance, never turn observation_only into
  // an authorized submission. ─────────────────────────────────────────────

  it('recovery cannot upgrade provenance: a caller-supplied value is ignored and the persisted fact wins', async () => {
    const payload = JSON.stringify({
      sourcePainId: PAIN_ID,
      provenance: 'owner_reported_no_host_trace',
      sessionIdHint: null,
      evidence: [],
    });
    const { bridge, run, updateTask } = createBridge(taskRecord({ diagnosticJson: payload }), SUCCESS);
    // A caller trying to re-label the persisted task as host-bound loses:
    // provenance comes from reentry validation of the persisted payload.
    const result = await bridge.executePendingDiagnosis({
      taskId: TASK_ID,
      provenance: 'host_context_bound',
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(updateTask).not.toHaveBeenCalled();
    // It ran the SAME persisted task — no new Pain/task is minted by recovery.
    expect(result.taskId).toBe(TASK_ID);
    expect(result.painId).toBe(PAIN_ID);
  });

  it('recovery only advances eligible persisted states — failed/leased/succeeded/unknown never gain work', async () => {
    for (const task of [
      taskRecord({ status: 'failed' }),
      taskRecord({ status: 'needs_human_review' }),
      taskRecord({ status: 'succeeded' }),
      taskRecord({ status: 'leased', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() }),
      null,
    ]) {
      const { bridge, run } = createBridge(task, SUCCESS);
      const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
      expect(run).not.toHaveBeenCalled();
      expect(result.status === 'skipped' || result.status === 'failed').toBe(true);
    }
  });

  it('legacy openclaw_context_bound spelling is normalized, not rejected', async () => {
    const payload = JSON.stringify({ sourcePainId: PAIN_ID, provenance: 'openclaw_context_bound', evidence: [] });
    const { bridge, run } = createBridge(taskRecord({ diagnosticJson: payload }), SUCCESS);
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.message).not.toContain('diagnostic_payload_invalid');
  });

  it('deterministic-invalid persisted facts move the task to needs_human_review — silent-spin regression (incident 2026-12-07)', async () => {
    // Same contradiction family as the SPEC 12.2.4 test above: nested unbound v1
    // vs contradictory top-level facts. Before the fix this returned 'failed'
    // with ZERO durable trace — the task stayed pending and every worker cycle
    // re-failed invisibly (50+ observed cycles, empty last_error, no attempts).
    const contradiction = JSON.stringify({
      sourcePainId: PAIN_ID,
      provenance: 'host_context_bound',
      sessionIdHint: null,
      evidence: [],
      painIngress: {
        version: 'v1',
        origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
        correlation: { status: 'unbound', reason: 'external_cli' },
        evidenceClass: { status: 'unavailable', reason: 'trajectory_unavailable' },
      },
    });
    const task = taskRecord({ diagnosticJson: contradiction });
    const updateTaskIfDiagnosticJsonUnchanged = vi.fn(async () => task);
    const stateManager = {
      getTask: vi.fn(async () => task),
      getCandidatesByTaskId: vi.fn(async () => []),
      getRunsByTask: vi.fn(async () => []),
      updateTask: vi.fn(async () => taskRecord({})),
      updateTaskIfDiagnosticJsonUnchanged,
    } as unknown as RuntimeStateManager;
    const run = vi.fn(async () => SUCCESS);
    const bridge = new PainSignalBridge({
      isAutoPainSubmissionAuthorized: () => true,
      stateManager,
      runner: { run },
      intakeService: {} as CandidateIntakeService,
      ledgerAdapter: { register: vi.fn(), existsForCandidate: vi.fn(), getEntries: vi.fn() } as unknown as LedgerAdapter,
    });
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(updateTaskIfDiagnosticJsonUnchanged).toHaveBeenCalledTimes(1);
    const [casTaskId, casExpected, casPatch] = updateTaskIfDiagnosticJsonUnchanged.mock.calls[0] as unknown as [
      string, string, { status: string; lastError: string; diagnosticJson: string },
    ];
    expect(casTaskId).toBe(TASK_ID);
    expect(casExpected).toBe(contradiction);
    expect(casPatch.status).toBe('needs_human_review');
    expect(casPatch.lastError).toBe('input_invalid');
    const patchedPayload = JSON.parse(casPatch.diagnosticJson) as { validationFailure?: { code?: string } };
    expect(patchedPayload.validationFailure?.code).toContain('ingress_payload_mismatch');
  });

  it('a validation-failure visibility write failure never breaks the execution path', async () => {
    const contradiction = JSON.stringify({
      sourcePainId: PAIN_ID,
      provenance: 'host_context_bound',
      sessionIdHint: null,
      evidence: [],
      painIngress: {
        version: 'v1',
        origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
        correlation: { status: 'unbound', reason: 'external_cli' },
        evidenceClass: { status: 'unavailable', reason: 'trajectory_unavailable' },
      },
    });
    const task = taskRecord({ diagnosticJson: contradiction });
    const stateManager = {
      getTask: vi.fn(async () => task),
      getCandidatesByTaskId: vi.fn(async () => []),
      getRunsByTask: vi.fn(async () => []),
      updateTask: vi.fn(async () => taskRecord({})),
      updateTaskIfDiagnosticJsonUnchanged: vi.fn(async () => { throw new Error('store unavailable'); }),
    } as unknown as RuntimeStateManager;
    const run = vi.fn(async () => SUCCESS);
    const bridge = new PainSignalBridge({
      isAutoPainSubmissionAuthorized: () => true,
      stateManager,
      runner: { run },
      intakeService: {} as CandidateIntakeService,
      ledgerAdapter: { register: vi.fn(), existsForCandidate: vi.fn(), getEntries: vi.fn() } as unknown as LedgerAdapter,
    });
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
  });

  it('unparseable diagnosticJson still transitions to needs_human_review instead of spinning forever (M0)', async () => {
    const brokenJson = '{not-valid-json';
    const task = taskRecord({ diagnosticJson: brokenJson });
    const updateTaskIfDiagnosticJsonUnchanged = vi.fn(async () => task);
    const stateManager = {
      getTask: vi.fn(async () => task),
      getCandidatesByTaskId: vi.fn(async () => []),
      getRunsByTask: vi.fn(async () => []),
      updateTask: vi.fn(async () => taskRecord({})),
      updateTaskIfDiagnosticJsonUnchanged,
    } as unknown as RuntimeStateManager;
    const run = vi.fn(async () => SUCCESS);
    const bridge = new PainSignalBridge({
      isAutoPainSubmissionAuthorized: () => true,
      stateManager,
      runner: { run },
      intakeService: {} as CandidateIntakeService,
      ledgerAdapter: { register: vi.fn(), existsForCandidate: vi.fn(), getEntries: vi.fn() } as unknown as LedgerAdapter,
    });
    const result = await bridge.executePendingDiagnosis({ taskId: TASK_ID });
    expect(run).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(result.errorCategory).toBe('input_invalid');
    expect(updateTaskIfDiagnosticJsonUnchanged).toHaveBeenCalledTimes(1);
    const [, casExpected, casPatch] = updateTaskIfDiagnosticJsonUnchanged.mock.calls[0] as unknown as [
      string, string, { status: string; lastError: string; diagnosticJson: string },
    ];
    expect(casExpected).toBe(brokenJson);
    expect(casPatch.status).toBe('needs_human_review');
    expect(casPatch.lastError).toBe('input_invalid');
    const parsed = JSON.parse(casPatch.diagnosticJson) as { rawInvalidDiagnosticJson?: string; validationFailure?: { code?: string } };
    expect(parsed.rawInvalidDiagnosticJson).toBe(brokenJson);
    expect(parsed.validationFailure?.code).toContain('diagnostic_payload_invalid');
  });
});
