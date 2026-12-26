/** Real split diagnosis, persisted stage retry-after, and cold continuation.
 * Only the external model transport is replaced by fixed synthetic replies.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

vi.mock('@earendil-works/pi-ai/compat', () => ({
  getModel: vi.fn(),
  getProviders: vi.fn(() => ['openrouter', 'anthropic', 'openai', 'google']),
  completeSimple: vi.fn(),
}));

import { getModel, completeSimple } from '@earendil-works/pi-ai/compat';
import { PiAiRuntimeAdapter } from '../../adapter/pi-ai-runtime-adapter.js';
import { computeEffectivePdConfig } from '../../config/pd-config-effective.js';
import { RuntimeStateManager } from '../../store/runtime-state-manager.js';
import { SqliteDiagnosticianCommitter } from '../../store/commit/diagnostician-committer.js';
import { SqliteContextAssembler } from '../../store/context/sqlite-context-assembler.js';
import { SqliteHistoryQuery } from '../../store/history/sqlite-history-query.js';
import { PainSignalBridge } from '../../pain-signal-bridge.js';
import { CandidateIntakeService } from '../../candidate-intake-service.js';
import { PrincipleTreeLedgerAdapter } from '../../adapter/principle-tree-ledger-adapter.js';
import { addPrincipleToLedger } from '../../../principle-tree-ledger.js';
import type { LedgerPrinciple } from '../../types/ledger-store.js';
import { DiagRootCauseRunner } from '../diag-rootcause-runner.js';
import { DiagDistillerRunner } from '../diag-distiller-runner.js';
import { DiagRouterRunner } from '../diag-router-runner.js';
import { SplitDiagnosticianRunner } from '../split-diagnostician-runner.js';
import { DefaultDiagRootCauseValidator } from '../../diagnostician/diag-rootcause-output.js';
import { DefaultDiagDistillerValidator } from '../../diagnostician/diag-distiller-output.js';
import {
  readRouterContextReceipt,
  type RouterContextReceipt,
} from '../router-context-evidence.js';
import { MOCK_ROOT_CAUSE_OUTPUTS, MOCK_DISTILLER_OUTPUTS, MOCK_ROUTER_OUTPUTS } from '../../adapter/split-pipeline-fixtures.js';
import type { StoreEventEmitter } from '../../store/event-emitter.js';

const OWNER = 'test-receipt-restart-owner';
const RUNTIME_KIND = 'pi-ai';
const PAIN_ID = 'pain-receipt-restart';
const PARENT_TASK_ID = `diagnosis_${PAIN_ID}`;
const ROUTER_TASK_ID = `diag_router-${PARENT_TASK_ID}`;
const ROOTCAUSE_TASK_ID = `diag_rootcause-${PARENT_TASK_ID}`;
const DISTILLER_TASK_ID = `diag_distiller-${PARENT_TASK_ID}`;
const SEEDED_PRINCIPLE_ID = '22222222-2222-4222-8222-222222222222';
const PROFILE_LAYER = 'PROFILE-LAYER: always answer with terse JSON.';

const mockGetModel = getModel as ReturnType<typeof vi.fn>;
const mockComplete = completeSimple as ReturnType<typeof vi.fn>;

function makeAssistantMessage(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
    role: 'assistant' as const,
    stopReason: 'stop' as const,
    api: 'openai-completions',
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-4',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: Date.now(),
  };
}

function makePrinciple(id: string): LedgerPrinciple {
  return {
    id, version: 1, text: 'Limit blast radius', triggerPattern: '', action: '',
    status: 'active', priority: 'P2', scope: 'general', evaluability: 'weak_heuristic',
    valueScore: 0, adherenceRate: 0, painPreventedCount: 0, derivedFromPainIds: [],
    ruleIds: [], conflictsWithPrincipleIds: [],
    createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:00.000Z',
  };
}

describe.each(['healthy', 'root throttled', 'root exhausted', 'hard quota', 'unauthorized', 'warm retry', 'cold retry', 'budget'] as const)('persisted split diagnosis retry: %s', (mode) => {
  const terminalRoot = mode === 'root exhausted' || mode === 'hard quota' || mode === 'unauthorized';
  let tmpDir = '';
  let receipt: RouterContextReceipt;
  let routerRunCount = 0;
  let parentTerminal = '';
  let pendingRouter = '';
  let clockOffset = 0;
  let providerCalls = 0;
  let retryDueAt = 0;
  let retryObservedAt = 0;

  beforeAll(async () => {
    vi.stubEnv('TEST_API_KEY', 'test-key-123');
    mockGetModel.mockReturnValue({ id: 'anthropic/claude-sonnet-4' });
    vi.clearAllMocks();

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-receipt-restart-int-'));
    const ledgerStateDir = path.join(tmpDir, '.state');
    fs.mkdirSync(ledgerStateDir, { recursive: true });
    addPrincipleToLedger(ledgerStateDir, makePrinciple(SEEDED_PRINCIPLE_ID));

    const cold = mode === 'cold retry';
    const throttled = mode === 'root throttled';
    const budget = mode === 'budget';
    const stagedClockStart = performance.now();
    const open = async () => {
      const manager = new RuntimeStateManager({ workspaceDir: tmpDir, retryPolicyConfig: { baseDelayMs: terminalRoot || throttled ? 30 : 650, maxDelayMs: 4000, jitterFactor: 0 } });
      await manager.initialize();
      return manager;
    };
    let manager = await open();
    const build = (stateManager: RuntimeStateManager) => {
      const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: ledgerStateDir });
      const committer = new SqliteDiagnosticianCommitter(stateManager.connection);
      const contextAssembler = new SqliteContextAssembler(
        stateManager.taskStore,
        new SqliteHistoryQuery(stateManager.connection),
        stateManager.runStore,
        { trajectoryTurnReader: { listUserTurnsForSession: vi.fn().mockReturnValue([]), listAssistantTurns: vi.fn().mockReturnValue([]) } },
      );

      const runtimeAdapter = new PiAiRuntimeAdapter({
        provider: 'openrouter',
        model: 'anthropic/claude-sonnet-4',
        apiKeyEnv: 'TEST_API_KEY',
        outputPathStrategy: 'free_form_only',
        systemPrompt: PROFILE_LAYER,
      });

      const eventEmitter = { emitTelemetry: vi.fn() } as Pick<StoreEventEmitter, 'emitTelemetry'>;
      // MIN_REPAIR_BUDGET_MS coupling: the adapter fires ONE in-run
      // structured-output repair request for an invalid reply only when the
      // run deadline leaves >= MIN_REPAIR_BUDGET_MS (1000 ms,
      // pi-ai-runtime-adapter.ts). At timeoutMs === 1000 the mocked transport
      // is instantaneous, so `runDeadlineAt - Date.now()` was 1000 or 999
      // depending on whether the wall clock ticked once — a same-millisecond
      // race that nondeterministically added provider call #4 INSIDE the
      // failing run and reshuffled the call-order script below. 900 ms is
      // strictly below the threshold, so the repair path is unreachable in
      // every mode. Do not raise these values back to >= 1000.
      const options = { owner: OWNER, runtimeKind: RUNTIME_KIND, pollIntervalMs: 10, timeoutMs: 900, effectiveConfig: computeEffectivePdConfig(null) };
        const rootCauseRunner = new DiagRootCauseRunner(
          { stateManager, runtimeAdapter, eventEmitter, artifactStore: stateManager.piArtifactStore, validator: new DefaultDiagRootCauseValidator(), contextAssembler },
          options,
        );
        const distillerRunner = new DiagDistillerRunner(
          { stateManager, runtimeAdapter, eventEmitter, artifactStore: stateManager.piArtifactStore, validator: new DefaultDiagDistillerValidator() },
          options,
        );
        const routerRunner = new DiagRouterRunner(
          { stateManager, runtimeAdapter, eventEmitter, artifactStore: stateManager.piArtifactStore, committer, trustedPrincipleSource: ledgerAdapter },
          options,
        );
        // perStageTimeoutMs: 900 — same MIN_REPAIR_BUDGET_MS rule as `options`
        // above: the budget mode must stop after the first invalid Stage C
        // reply with exactly three provider calls, never after an extra
        // nondeterministic in-run repair request.
        const splitRunner = new SplitDiagnosticianRunner({ rootCauseRunner, distillerRunner, routerRunner, stateManager, committer, ...(cold ? { leaseTtlMs: 250, heartbeatIntervalMs: 50 } : {}), ...(budget ? { perStageTimeoutMs: 900, parentBudgetMs: 3000, monotonicClock: () => performance.now() + clockOffset } : {}) });
        const intakeService = new CandidateIntakeService({ stateManager, ledgerAdapter });
        return new PainSignalBridge({ stateManager, runner: splitRunner, intakeService, ledgerAdapter, autoIntakeEnabled: true, workspaceDir: tmpDir, isAutoPainSubmissionAuthorized: () => true });
    };
    // Deterministic provider: Stage A → B → C in call order. The distiller's
    // source artifact id is read back from the real store at call time, exactly
    // like production.
    mockComplete.mockImplementation(async () => {
      providerCalls++;
      if (mode === 'hard quota' || mode === 'unauthorized') {
        const errorMessage = mode === 'hard quota' ? '429: insufficient_quota' : '401: unauthorized';
        return { ...makeAssistantMessage(''), stopReason: 'error', errorMessage };
      }
      if (mode === 'root exhausted' || (throttled && providerCalls === 1)) {
        return { ...makeAssistantMessage(''), stopReason: 'error', errorMessage: '429: requests per minute quota exceeded' };
      }
      const stageCall = providerCalls - (throttled ? 1 : 0);
      if (stageCall === 1) {
        if (throttled) retryObservedAt = Date.now();
        return makeAssistantMessage(JSON.stringify({
          ...MOCK_ROOT_CAUSE_OUTPUTS.R6,
          diagnosisId: 'diag-restart-001',
          taskId: ROOTCAUSE_TASK_ID,
        }));
      }
      if (stageCall === 2) {
        const stageAArtifacts = await manager.piArtifactStore.listBySourceTaskId(ROOTCAUSE_TASK_ID);
        const stageAArtifactId = stageAArtifacts[0]?.artifactId;
        if (!stageAArtifactId) throw new Error('stage A artifact missing before stage B');
        return makeAssistantMessage(JSON.stringify({
          ...MOCK_DISTILLER_OUTPUTS.R6,
          taskId: DISTILLER_TASK_ID,
          sourceRootCauseArtifactId: stageAArtifactId,
        }));
      }
      if ((stageCall === 3 && mode !== 'healthy' && !throttled) || (cold && providerCalls === 4)) {
        return makeAssistantMessage(JSON.stringify({ invalidFixture: true }));
      }
      if (stageCall === (cold ? 5 : 4)) {
        retryObservedAt = Date.now();
        const [first] = await manager.getRunsByTask(ROUTER_TASK_ID);
        if (!first || first.executionStatus !== 'failed') throw new Error('no real failed Stage C run');
      }
      if (stageCall > (cold ? 5 : 4)) throw new Error('unexpected repeated model call');
      const { rootCause: _rootCause, evidence: _evidence, confidence: _confidence, ...routerDecision } = MOCK_ROUTER_OUTPUTS.R6;
      return makeAssistantMessage(JSON.stringify({
        ...routerDecision,
        diagnosisId: 'diag-restart-001',
      }));
    });

    const writeRetryWait = manager.markTaskRetryWait.bind(manager);
    vi.spyOn(manager, 'markTaskRetryWait').mockImplementation(async (...args) => {
      const written = await writeRetryWait(...args);
      if (args[0] === (throttled ? ROOTCAUSE_TASK_ID : ROUTER_TASK_ID) && typeof written.leaseExpiresAt === 'string') {
        retryDueAt = Date.parse(written.leaseExpiresAt);
        // Budget arithmetic (deterministic, not timing luck): the child's
        // durable retry-after is backoff(attempt 2) = 1300 ms, while an
        // implementation that RECOMPUTES backoff from the policy uses
        // backoff(attempt 1) = 650 ms (jitter 0). Shifting the monotonic clock
        // so ~1000 ms of parent budget remain puts the remaining budget
        // BETWEEN the two values: honoring the persisted deadline cannot fit
        // the wait and must stop (failed, one run, zero further calls), while
        // a policy-recomputing implementation sleeps only 650 ms and starts a
        // second stage run. That gap is what makes the budget case a real
        // witness against the pre-fix runner.
        if (budget) clockOffset = 2000 - (performance.now() - stagedClockStart);
      }
      return written;
    });

    const bridge = build(manager);
    const send = () => bridge.onPainDetected({
      painId: PAIN_ID,
      painType: 'tool_failure',
      source: 'test-source',
      reason: 'test reason',
      evidence: [{ sourceRef: 'owner_reported:cli', note: 'evidence note' }],
    });
    if (cold) {
      const abruptStop = new Error('simulated worker interruption just after durable C retry_wait');
      const get = manager.getTask.bind(manager);
      vi.spyOn(manager, 'getTask').mockImplementation(async (id) => {
        if (id === ROUTER_TASK_ID && retryDueAt > 0 && providerCalls === 4) throw abruptStop;
        return get(id);
      });
      await expect(send()).rejects.toBe(abruptStop);
      expect(providerCalls).toBe(4);
      expect((await get(ROUTER_TASK_ID))?.status).toBe('retry_wait');
      const initialParent = await get(PARENT_TASK_ID);
      expect(initialParent?.status).toBe('leased');
      expect(initialParent?.leaseExpiresAt).toEqual(expect.any(String));
      manager.close();
      // Move only the cold recovery clock. Parent expiry and backoff still
      // come from the real SQLite writer; host scheduling speed is irrelevant.
      const movePast = (iso: string | undefined) => {
        if (typeof iso !== 'string') throw new Error('missing durable deadline');
        vi.setSystemTime(Date.parse(iso) + 1);
      };
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      let resumed: Awaited<ReturnType<PainSignalBridge['executePendingDiagnosis']>>;
      try {
        movePast(initialParent?.leaseExpiresAt);
        manager = await open();
        expect(await manager.runRecoverySweep()).toMatchObject({ recovered: 1, errors: [] });
        const recoveredParent = await manager.getTask(PARENT_TASK_ID);
        expect(recoveredParent?.status).toBe('retry_wait');
        movePast(recoveredParent?.leaseExpiresAt);
        // The ordering "parent resumable BEFORE the child's durable retry-after"
        // is constructed, not hoped for from heartbeat timing: the sweep wrote
        // the parent's retry_wait deadline as backoff(attempt 2) = 1300 ms past
        // an expired lease (TTL 250 ms), while the child's retry-after above was
        // rewritten by the SECOND failing Stage C attempt as backoff(attempt 3)
        // = 2600 ms — an arithmetic gap of ~1000 ms. If a product or fixture
        // change breaks that ordering, fail HERE with both persisted deadlines
        // instead of later with a mysterious negative wait.
        expect(Date.now()).toBeLessThan(retryDueAt);

        const beforeRetryMs = retryDueAt - Date.now() - 1;
        expect(beforeRetryMs).toBeGreaterThan(0);
        const readTask = manager.getTask.bind(manager);
        let reachedRouter: (() => void) | undefined;
        const routerRead = new Promise<void>((resolve) => { reachedRouter = resolve; });
        const coldRead = vi.spyOn(manager, 'getTask').mockImplementation(async (id) => {
          const row = await readTask(id);
          if (id === ROUTER_TASK_ID) reachedRouter?.();
          return row;
        });
        try {
          const reopenedBridge = build(manager);
          const resumedWork = reopenedBridge.executePendingDiagnosis({ taskId: PARENT_TASK_ID });
          await Promise.race([routerRead, resumedWork]);
          await vi.advanceTimersByTimeAsync(beforeRetryMs);
          // The meaningful invariant is "no third stage EXECUTION started
          // before the durable deadline": still exactly the two failed Stage C
          // runs (one per failing attempt), the child still cooling, and no
          // extra provider traffic. Provider-call counts alone cannot express
          // this — the run rows are the persisted witness.
          expect(providerCalls).toBe(4);
          expect((await readTask(ROUTER_TASK_ID))?.status).toBe('retry_wait');
          expect((await manager.getRunsByTask(ROUTER_TASK_ID)).length).toBe(2);
          await vi.advanceTimersByTimeAsync(50);
          resumed = await resumedWork;
        } finally {
          coldRead.mockRestore();
        }
      } finally {
        vi.useRealTimers();
      }
      expect((await manager.getTask(PARENT_TASK_ID))?.status).toBe('succeeded');
      expect(resumed.candidateIds.length).toBeGreaterThan(0);
    } else {
      await send();
    }

    if (terminalRoot) {
      manager.close();
      return;
    }
    if (budget) {
      parentTerminal = (await manager.getTask(PARENT_TASK_ID))?.status ?? '';
      pendingRouter = (await manager.getTask(ROUTER_TASK_ID))?.status ?? '';
      routerRunCount = (await manager.getRunsByTask(ROUTER_TASK_ID)).length;
      expect(await manager.getCandidatesByTaskId(PARENT_TASK_ID)).toHaveLength(0);
      manager.close();
      return;
    }
    expect((await manager.getTask(ROUTER_TASK_ID))?.status).toBe('succeeded');

    const routerArtifacts = await manager.piArtifactStore.listBySourceTaskId(ROUTER_TASK_ID);
    const [routerArtifact] = routerArtifacts;
    if (!routerArtifact) throw new Error('missing persisted router artifact');
    const parsedEnvelope: unknown = JSON.parse(routerArtifact.contentJson);
    if (parsedEnvelope === null || typeof parsedEnvelope !== 'object') throw new Error('invalid router envelope');
    const receiptNode = Reflect.get(parsedEnvelope, 'trustedContextReceipt');
    if (typeof receiptNode !== 'object' || receiptNode === null) throw new Error('missing trustedContextReceipt');
    const runIdForRead = Reflect.get(receiptNode, 'runId');
    if (typeof runIdForRead !== 'string') throw new Error('receipt runId missing');
    const read = readRouterContextReceipt(parsedEnvelope, { taskId: ROUTER_TASK_ID, runId: runIdForRead });
    if (read.status !== 'available') throw new Error(`receipt unreadable: ${read.reason}`);
    ({receipt} = read);

    manager.close();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* Windows may hold the closed SQLite handle briefly */ }
  });


  const testName = terminalRoot ? 'stops at the allowed attempt without starting downstream work' : mode === 'budget'
    ? 'stops without a second request when the stored backoff cannot fit the parent budget'
    : 'preserves the retry deadline, a single commit, and the exact candidate identities on replay';
  it(testName, async () => {
    if (mode === 'budget') {
      expect(providerCalls).toBe(3);
      expect(parentTerminal).toBe('failed');
      expect(pendingRouter).toBe('retry_wait');
      expect(routerRunCount).toBe(1);
      expect(retryDueAt).toBeGreaterThan(0);
      return;
    }
    const reopened = new RuntimeStateManager({ workspaceDir: tmpDir });
    await reopened.initialize();
    try {
      if (terminalRoot) {
        const root = await reopened.getTask(ROOTCAUSE_TASK_ID);
        const expected = mode === 'root exhausted' ? root?.maxAttempts : 1;
        expect(expected).toBe(mode === 'root exhausted' ? 3 : 1);
        expect(root).toMatchObject({ status: 'failed', attemptCount: expected });
        expect(providerCalls).toBe(expected);
        const runs = await reopened.getRunsByTask(ROOTCAUSE_TASK_ID);
        expect(runs.map((run) => [run.executionStatus, run.errorCategory])).toEqual(
          Array.from({length: providerCalls}, () => ['failed', mode === 'root exhausted' ? 'rate_limit' : 'input_invalid']),
        );
        expect((await reopened.getTask(PARENT_TASK_ID))?.status).toBe('failed');
        expect(await reopened.getRunsByTask(DISTILLER_TASK_ID)).toHaveLength(0);
        expect(await reopened.getRunsByTask(ROUTER_TASK_ID)).toHaveLength(0);
        expect(await reopened.getCandidatesByTaskId(PARENT_TASK_ID)).toHaveLength(0);
        return;
      }
      const expectedCalls = mode === 'healthy' ? 3 : mode === 'cold retry' ? 5 : 4;
      expect(providerCalls).toBe(expectedCalls);
      for (const id of [ROOTCAUSE_TASK_ID, DISTILLER_TASK_ID]) {
        const runs = await reopened.getRunsByTask(id);
        if (mode === 'root throttled' && id === ROOTCAUSE_TASK_ID) {
          expect(runs).toHaveLength(2);
          expect(runs[0]).toMatchObject({ executionStatus: 'failed', errorCategory: 'rate_limit' });
        } else {
          expect(runs).toHaveLength(1);
        }
        expect(runs.at(-1)?.executionStatus).toBe('succeeded');
      }
      const routerRuns = await reopened.getRunsByTask(ROUTER_TASK_ID);
      expect(routerRuns).toHaveLength(mode === 'root throttled' ? 1 : expectedCalls - 2);
      expect(routerRuns.at(-1)).toMatchObject({ runId: receipt.runId, executionStatus: 'succeeded' });
      const db = reopened.connection.getDb();
      const commits = db.prepare('SELECT commit_id, run_id FROM commits WHERE task_id = ?').all(ROUTER_TASK_ID);
      expect(commits).toHaveLength(1);
      expect(commits[0]).toMatchObject({ run_id: receipt.runId });
      const candidates = await reopened.getCandidatesByTaskId(PARENT_TASK_ID);
      expect(candidates.length).toBeGreaterThan(0);
      expect(candidates.every((candidate) => candidate.sourceRunId === receipt.runId)).toBe(true);
      const noRunner = { run: vi.fn(async () => { throw new Error('cold replay unexpectedly called the diagnosis runner'); }) };
      const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(tmpDir, '.state') });
      const intakeService = new CandidateIntakeService({ stateManager: reopened, ledgerAdapter });
      const bridge = new PainSignalBridge({ stateManager: reopened, runner: noRunner, intakeService, ledgerAdapter, autoIntakeEnabled: false, workspaceDir: tmpDir });
      const replay = await bridge.executePendingDiagnosis({ taskId: PARENT_TASK_ID });
      expect(replay).toMatchObject({ status: 'succeeded', candidateIds: candidates.map((candidate) => candidate.candidateId) });
      expect(noRunner.run).not.toHaveBeenCalled();
      expect(db.prepare('SELECT commit_id, run_id FROM commits WHERE task_id = ?').all(ROUTER_TASK_ID)).toEqual(commits);
      expect((await reopened.getCandidatesByTaskId(PARENT_TASK_ID)).map((candidate) => candidate.candidateId)).toEqual(candidates.map((candidate) => candidate.candidateId));
      if (expectedCalls > 3) {
        expect(retryDueAt).toBeGreaterThan(0);
        expect(retryObservedAt).toBeGreaterThanOrEqual(retryDueAt);
      }
    } finally {
      reopened.close();
    }
  });
});
