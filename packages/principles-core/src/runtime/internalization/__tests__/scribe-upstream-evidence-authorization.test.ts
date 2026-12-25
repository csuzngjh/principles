/**
 * PR #2865 P1/P2 remediation — P1-2: the Scribe model boundary must never run
 * on an upstream source set it could not fully verify.
 *
 * Before the fix, `resolveFormationContext()` returning `undefined` (missing /
 * corrupt / purged dreamer artifact, a failed resolver…) silently emptied the
 * evidence sourceRef set, so `assertArtifactEvidenceAuthorized` passed without
 * seeing the material it was supposed to check — authorization failed OPEN.
 *
 * These tests drive the REAL `ScribeRunner` with a real in-memory artifact
 * store and a programmable consent port (no model). Every negative scenario
 * must prove all three of: the task fails, the reason is observable, and
 * `startRun` was never called.
 */
import { describe, it, expect, vi } from 'vitest';
import type { PDRuntimeAdapter, RunHandle, StartRunInput } from '../../runtime-protocol.js';
import type { TaskRecord } from '../../task-status.js';
import type { PIArtifactRecord, PIArtifactStore } from '../pi-artifact.js';
import type {
  SourceMaterialAuthorizationPort,
  SourceMaterialHostKind,
} from '../../source-material-authorization.js';
import type { PeerRunnerResult } from '../../runner/peer-runner-types.js';
import { ScribeRunner } from '../scribe-runner.js';
import { DefaultScribeValidator, type ScribeOutputV1 } from '../scribe-output.js';
import { MemoryPIArtifactStore } from '../pi-artifact-store.js';
import { createMinimalPITaskRecord } from '../peer-runner-contracts.js';
import { serializePITaskMetadata } from '../pitask-metadata.js';
import { resolveFormationContext } from '../formation-context.js';
import { fencedStateManager as fenced, installPIArtifactCommitMock } from '../../__tests__/fixtures/fenced-state-manager.js';

const DIAG_TASK = 'diag-p12';
const DREAMER_TASK = 'dreamer-p12';
const PHILO_TASK = 'philo-p12';
const SCRIBE_TASK = 'scribe-p12';
const DIAG_ART = 'pi-art-diag-p12';
const DREAMER_ART = 'pi-art-dreamer-p12';
const PHILO_ART = 'pi-art-philo-p12';

/** A consent-governed sourceRef (the `governance_observation:` prefix is what the gate attributes). */
const GOVERNED_CODEX_REF = 'governance_observation:codex|rollout-1|turn-1|user';
const GOVERNED_WORKBUDDY_REF = 'governance_observation:workbuddy|rollout-2|turn-2|user';

function artifact(artifactId: string, sourceTaskId: string, content: unknown): PIArtifactRecord {
  return {
    artifactId,
    artifactKind: 'principle',
    sourceTaskId,
    lineageArtifactIds: [],
    validationStatus: 'pending',
    contentJson: typeof content === 'string' ? content : JSON.stringify(content),
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function diagnosisContent(evidence: { sourceRef: string; note: string }[]): Record<string, unknown> {
  return {
    valid: true,
    diagnosisId: 'diag-p12',
    summary: 'Edited config without asking',
    rootCause: 'Assumption: assumed the edit was pre-authorized',
    violatedPrinciples: [],
    evidence,
    recommendations: [{ kind: 'principle', description: 'Confirm before editing.' }],
    confidence: 0.85,
  };
}

const DREAMER_CONTENT = {
  valid: true,
  taskId: DREAMER_TASK,
  candidates: [
    {
      candidateIndex: 0,
      badDecision: 'Edited the config silently.',
      betterDecision: 'Ask the Owner before editing.',
      rationale: 'The Owner wants to be asked.',
      confidence: 0.9,
      riskLevel: 'low',
      strategicPerspective: 'explicit confirmation',
    },
  ],
  sourcePainId: 'pain-p12',
  contextRefs: ['ref-pain-p12'],
  generatedAt: '2026-12-01T10:01:00.000Z',
};

function philosopherContent(namesDreamer = true): Record<string, unknown> {
  return {
    taskId: PHILO_TASK,
    ...(namesDreamer ? { sourceDreamerArtifactId: DREAMER_ART } : {}),
    thesis: 'Config edits require explicit Owner consent.',
    principleCandidate: { title: 'Confirm config mutations', rationale: 'R', scope: 'S', confidence: 0.9 },
    risks: [],
    generatedAt: '2026-12-01T10:02:00.000Z',
  };
}

function scribeOutput(): ScribeOutputV1 {
  return {
    taskId: SCRIBE_TASK,
    sourcePhilosopherArtifactId: PHILO_ART,
    principleDraft: {
      title: 'Confirm config mutations with Owner',
      statement: 'Before modifying workspace configuration files, request explicit Owner confirmation.',
      rationale: 'Prevents unauthorized configuration drift.',
      applicability: ['Workspace configuration edits'],
      antiPatterns: ['Editing config files silently without confirmation'],
      confidence: 0.9,
    },
    sourceTrace: { philosopherArtifactId: PHILO_ART, dreamerArtifactId: DREAMER_ART },
    risks: ['Additional confirmation turn.'],
    generatedAt: '2026-12-01T10:06:00.000Z',
    intentContract: {
      ownerIntent: 'Require explicit confirmation before editing configuration.',
      targetBehavior: 'Ask before modifying config files.',
      forbiddenBehavior: 'Editing config files without confirmation.',
      evidenceSource: 'the source Philosopher principle candidate',
      validationExpectation: 'Generated rules require prior confirmation.',
    },
    executionConditions: { version: 1, requiredFacts: [] },
  };
}

function piTask(
  taskId: string,
  kind: Parameters<typeof createMinimalPITaskRecord>[1],
  shape: { readonly status: TaskRecord['status']; readonly dependencyTaskIds: string[] },
): TaskRecord {
  const { status } = shape;
  return {
    ...createMinimalPITaskRecord(taskId, kind, 'prompt'),
    status,
    attemptCount: status === 'pending' ? 0 : 1,
    diagnosticJson: serializePITaskMetadata({
      dependencyTaskIds: shape.dependencyTaskIds,
      channel: 'prompt',
      timeoutMs: 60_000,
      inputArtifactRefs: [],
      outputArtifactRefs: [],
    }),
  };
}

interface ChainOptions {
  /** `false` → the dreamer task has NO diagnostic dependency: the diagnosis is legitimately absent (case A). */
  withDiagnosticStage?: boolean;
  diagnosisStatus?: TaskRecord['status'];
  diagnosisArtifact?: 'present' | 'missing' | 'corrupt' | 'empty-object';
  dreamerArtifact?: 'present' | 'missing' | 'corrupt' | 'empty-object';
  /** Corrupt the DREAMER TASK row's `diagnosticJson` (its dependency list becomes unreadable — review F4). */
  dreamerMetadataCorrupt?: boolean;
  /**
   * Remove the DIAG task ROW while the dreamer still DECLARES the dependency
   * (review F5): the stage kind cannot be attributed from the row, only from
   * what the dependency produced.
   */
  dependencyRowMissing?: boolean;
  /**
   * Extra dependency task IDs declared on the dreamer task (PR #2872 round-3
   * multi-dependency F5 regression: unreadable sibling artifacts must never be
   * skipped after finding one diagnostic artifact or a readable diagnostic dep).
   */
  extraDependencies?: readonly {
    readonly taskId: string;
    readonly taskRow?: TaskRecord;
    readonly artifactId?: string;
    readonly artifactContent?: unknown;
  }[];
  philosopherNamesDreamer?: boolean;
  withDreamerTaskRow?: boolean;
  diagnosisEvidence?: { sourceRef: string; note: string }[];
  dreamerContextRefs?: string[];
  /** Programmed store behaviour between reads (deletion mid-read, transient read failure). */
  storeHooks?: {
    onGetById?: (artifactId: string, readNumber: number) => Error | undefined;
    /** Return `true` to purge the artifact right AFTER this read (deleted mid-read). */
    purgeAfterGetById?: (artifactId: string, readNumber: number) => boolean;
    onListBySourceTask?: (sourceTaskId: string, readNumber: number) => Error | undefined;
    /** Deterministically override what THIS list read returns (e.g. a concurrent content swap). */
    listOverride?: (sourceTaskId: string, readNumber: number) => readonly PIArtifactRecord[] | undefined;
    /** Return the artifact ids to purge right AFTER this read (deleted mid-read). */
    purgeAfterListBySourceTask?: (sourceTaskId: string, readNumber: number) => readonly string[];
  };
  /** Called on every `getTask`; used to flip consent during the runner's last async read. */
  onGetTask?: (taskId: string, readNumber: number) => void;
}

interface Chain {
  readonly run: () => Promise<PeerRunnerResult<ScribeOutputV1, 'waiting'>>;
  readonly startRun: ReturnType<typeof vi.fn>;
  readonly emitTelemetry: ReturnType<typeof vi.fn>;
  readonly events: (suffix: string) => Record<string, unknown>[];
  readonly revoke: (host: SourceMaterialHostKind) => void;
  readonly authorize: (host: SourceMaterialHostKind) => void;
  readonly store: PIArtifactStore;
  readonly markTaskFailed: ReturnType<typeof vi.fn>;
}

function buildChain(options: ChainOptions = {}): Chain {
  const base = new MemoryPIArtifactStore();
  const evidence = options.diagnosisEvidence ?? [{ sourceRef: 'tool_call:edit-1', note: 'wrote config.yaml' }];
  const dreamerArtifact = options.dreamerArtifact ?? 'present';
  const diagnosisArtifact = options.diagnosisArtifact ?? 'present';

  // Seeding is synchronous from the runner's point of view: every read below
  // awaits the corresponding seed first, so no test depends on microtask order.
  const seeds: Promise<unknown>[] = [];
  seeds.push(base.upsertArtifact(artifact(PHILO_ART, PHILO_TASK, philosopherContent(options.philosopherNamesDreamer !== false))));
  if (dreamerArtifact !== 'missing') {
    seeds.push(base.upsertArtifact(artifact(
      DREAMER_ART,
      DREAMER_TASK,
      dreamerArtifact === 'corrupt'
        ? '{"valid": true, "taskId": "dreamer-p12", "candidates": ['
        : dreamerArtifact === 'empty-object'
          ? {}
          : { ...DREAMER_CONTENT, contextRefs: options.dreamerContextRefs ?? DREAMER_CONTENT.contextRefs },
    )));
  }
  if (diagnosisArtifact !== 'missing') {
    seeds.push(base.upsertArtifact(artifact(
      DIAG_ART,
      DIAG_TASK,
      diagnosisArtifact === 'corrupt'
        ? 'not json at all'
        : diagnosisArtifact === 'empty-object'
          ? {}
          : diagnosisContent(evidence),
    )));
  }
  for (const extra of options.extraDependencies ?? []) {
    if (extra.artifactId !== undefined && extra.artifactContent !== undefined) {
      seeds.push(base.upsertArtifact(artifact(extra.artifactId, extra.taskId, extra.artifactContent)));
    }
  }

  const readCounts = { get: new Map<string, number>(), list: new Map<string, number>() };
  const next = (counter: Map<string, number>, key: string): number => {
    const value = (counter.get(key) ?? 0) + 1;
    counter.set(key, value);
    return value;
  };
  /** Artifacts deleted after an earlier read — the in-memory store has no delete op. */
  const purged = new Set<string>();
  const store: PIArtifactStore = {
    createArtifact: (record) => base.createArtifact(record),
    upsertArtifact: (record) => base.upsertArtifact(record),
    getArtifactById: async (artifactId) => {
      await Promise.all(seeds);
      const readNumber = next(readCounts.get, artifactId);
      const error = options.storeHooks?.onGetById?.(artifactId, readNumber);
      if (error !== undefined) throw error;
      const record = purged.has(artifactId) ? null : await base.getArtifactById(artifactId);
      if (options.storeHooks?.purgeAfterGetById?.(artifactId, readNumber) === true) purged.add(artifactId);
      return record;
    },
    listBySourceTaskId: async (sourceTaskId) => {
      await Promise.all(seeds);
      const readNumber = next(readCounts.list, sourceTaskId);
      const error = options.storeHooks?.onListBySourceTask?.(sourceTaskId, readNumber);
      if (error !== undefined) throw error;
      const override = options.storeHooks?.listOverride?.(sourceTaskId, readNumber);
      if (override !== undefined) return [...override];
      const records = (await base.listBySourceTaskId(sourceTaskId)).filter((record) => !purged.has(record.artifactId));
      for (const id of options.storeHooks?.purgeAfterListBySourceTask?.(sourceTaskId, readNumber) ?? []) purged.add(id);
      return records;
    },
    listLineage: (artifactId) => base.listLineage(artifactId),
    updateValidationStatus: (artifactId, validationStatus) => base.updateValidationStatus(artifactId, validationStatus),
  };

  const withDiagnosticStage = options.withDiagnosticStage !== false;
  const dreamerDeps = [
    ...(withDiagnosticStage ? [DIAG_TASK] : []),
    ...(options.extraDependencies ?? []).map((dep) => dep.taskId),
  ];
  const tasks = new Map<string, TaskRecord>([
    [SCRIBE_TASK, piTask(SCRIBE_TASK, 'scribe', { status: 'leased', dependencyTaskIds: [PHILO_TASK] })],
    [PHILO_TASK, piTask(PHILO_TASK, 'philosopher', { status: 'succeeded', dependencyTaskIds: [DREAMER_TASK] })],
    ...(options.withDreamerTaskRow === false
      ? []
      : [[DREAMER_TASK, options.dreamerMetadataCorrupt === true
        ? { ...piTask(DREAMER_TASK, 'dreamer', { status: 'succeeded', dependencyTaskIds: dreamerDeps }), diagnosticJson: 'not pi metadata at all' }
        : piTask(DREAMER_TASK, 'dreamer', { status: 'succeeded', dependencyTaskIds: dreamerDeps })] as [string, TaskRecord]]),
    ...(withDiagnosticStage && options.dependencyRowMissing !== true
      ? [[DIAG_TASK, piTask(DIAG_TASK, 'diag_router', { status: options.diagnosisStatus ?? 'succeeded', dependencyTaskIds: [] })] as [string, TaskRecord]]
      : []),
    ...(options.extraDependencies ?? [])
      .filter((dep): dep is typeof dep & { readonly taskRow: TaskRecord } => dep.taskRow !== undefined)
      .map((dep): [string, TaskRecord] => [dep.taskId, dep.taskRow]),
  ]);

  const authorizedHosts = new Set<SourceMaterialHostKind>(['codex', 'workbuddy', 'openclaw']);
  const consent: SourceMaterialAuthorizationPort = {
    isHostSourceMaterialAuthorized: (host) =>
      authorizedHosts.has(host) ? { authorized: true } : { authorized: false, reason: 'consent_revoked' },
  };

  const taskReads = new Map<string, number>();
  const markTaskFailed = vi.fn().mockResolvedValue(undefined);
  const stateManager = fenced({
    acquireLease: vi.fn().mockResolvedValue(tasks.get(SCRIBE_TASK)),
    getTask: vi.fn(async (id: string) => {
      const readNumber = next(taskReads, id);
      options.onGetTask?.(id, readNumber);
      return tasks.get(id) ?? null;
    }),
    getRunsByTask: vi.fn().mockResolvedValue([{ runId: 'run-scribe-p12', taskId: SCRIBE_TASK }]),
    getValidRunsByTaskTolerant: vi.fn().mockResolvedValue({
      runs: [{ runId: 'run-scribe-p12', taskId: SCRIBE_TASK }],
      degradedRuns: [],
    }),
    updateRunOutput: vi.fn().mockResolvedValue(undefined),
    markTaskSucceeded: vi.fn().mockResolvedValue(undefined),
    markTaskFailed,
    markTaskRetryWait: vi.fn().mockResolvedValue(undefined),
    getRetryPolicy: vi.fn().mockReturnValue({ shouldRetry: () => false }),
  });

  const startRun = vi.fn(async (_input: StartRunInput): Promise<RunHandle> => ({
    runId: 'run-scribe-p12',
    runtimeKind: 'test-double',
    startedAt: '2026-12-01T10:05:00.000Z',
  }));
  const runtimeAdapter = {
    kind: () => 'test-double',
    getCapabilities: () => ({
      supportsStreaming: false,
      supportsCancellation: false,
      supportsStructuredOutput: true,
      maxTimeoutMs: 60_000,
    }),
    healthCheck: async () => ({ healthy: true }),
    startRun: async (input: StartRunInput): Promise<RunHandle> => startRun(input),
    pollRun: vi.fn().mockResolvedValue({ status: 'succeeded', runId: 'run-scribe-p12' }),
    fetchOutput: vi.fn().mockResolvedValue({ payload: scribeOutput() }),
    cancelRun: vi.fn().mockResolvedValue(undefined),
  } as unknown as PDRuntimeAdapter;
  const emitTelemetry = vi.fn().mockReturnValue(true);

  installPIArtifactCommitMock(stateManager, store);
  const runner = new ScribeRunner(
    {
      stateManager,
      runtimeAdapter,
      eventEmitter: { emitTelemetry },
      validator: new DefaultScribeValidator(),
      artifactStore: store,
      sourceMaterialAuthorization: consent,
    },
    { owner: 'test', runtimeKind: 'test-double', pollIntervalMs: 10, timeoutMs: 5_000 },
  );

  return {
    run: () => runner.run(SCRIBE_TASK),
    startRun,
    emitTelemetry,
    events: (suffix) => emitTelemetry.mock.calls
      .map((call) => call[0] as { eventType?: string; payload?: Record<string, unknown> })
      .filter((event) => event.eventType === `scribe_${suffix}`)
      .map((event) => event.payload ?? {}),
    revoke: (host) => {
      authorizedHosts.delete(host);
    },
    authorize: (host) => {
      authorizedHosts.add(host);
    },
    store,
    markTaskFailed,
  };
}

/** The three properties every negative scenario must prove. */
async function expectFailClosed(chain: Chain, expectedReasonFragment: string): Promise<PeerRunnerResult<ScribeOutputV1, 'waiting'>> {
  const result = await chain.run();
  // 1. the task FAILED (never a silent success, never a retry loop on a permanent input error) …
  expect(result.status).toBe('failed');
  expect(result.errorCategory).toBe('input_invalid');
  // 2. … with an OBSERVABLE reason (result + telemetry) …
  expect(result.failureReason).toContain(expectedReasonFragment);
  expect(chain.events('run_failed')).toHaveLength(1);
  expect(JSON.stringify(chain.events('run_failed'))).toContain(expectedReasonFragment);
  // 3. … and the model boundary was never crossed.
  expect(chain.startRun).toHaveBeenCalledTimes(0);
  // Safe stop: nothing derived from unverified input was persisted.
  expect(await chain.store.listBySourceTaskId(SCRIBE_TASK)).toHaveLength(0);
  return result;
}

describe('P1-2: Scribe upstream-evidence authorization fails closed', () => {
  // ── Positive controls: the gate only blocks when something is actually wrong ──

  it('positive control: a complete, authorized chain runs exactly once', async () => {
    const chain = buildChain();
    const result = await chain.run();
    expect(result.status, result.failureReason).toBe('succeeded');
    expect(chain.startRun).toHaveBeenCalledTimes(1);
  });

  it('regression: a legitimately absent optional diagnosis (dreamer has no diagnostic dependency) is NOT blocked', async () => {
    const chain = buildChain({ withDiagnosticStage: false, diagnosisArtifact: 'missing' });
    const result = await chain.run();
    expect(result.status, result.failureReason).toBe('succeeded');
    expect(chain.startRun).toHaveBeenCalledTimes(1);
    expect(chain.events('run_failed')).toHaveLength(0);
  });

  it('positive control: a revoked governed ref in the diagnosis is blocked when the chain is complete', async () => {
    const chain = buildChain({ diagnosisEvidence: [{ sourceRef: GOVERNED_CODEX_REF, note: 'excerpt' }] });
    chain.revoke('codex');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_CODEX_REF);
  });

  // ── B: a stage the topology requires cannot be verified ──

  it('dreamer artifact MISSING → fail closed', async () => {
    const chain = buildChain({ dreamerArtifact: 'missing' });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain("dreamer_artifact");
    expect(result.failureReason).toContain(DREAMER_ART);
    expect(result.failureReason).toContain('missing or purged');
    expect(result.failureReason).toContain('nextAction:');
    // The cause is also observable through the formation resolver's own event.
    expect(chain.events('formation_dreamer_artifact_missing')).toHaveLength(1);
  });

  it('dreamer artifact UNPARSEABLE → fail closed', async () => {
    const chain = buildChain({ dreamerArtifact: 'corrupt' });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_artifact');
    expect(result.failureReason).toContain('not a readable JSON object');
  });

  it('REQUIRED diagnosis artifact MISSING (diagnostic stage succeeded) → fail closed, never degraded to "no diagnosis"', async () => {
    const chain = buildChain({ diagnosisArtifact: 'missing' });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('diagnosis_artifact');
    expect(result.failureReason).toContain(`diag_router:${DIAG_TASK}`);
  });

  it('REQUIRED diagnosis artifact UNPARSEABLE → fail closed', async () => {
    const chain = buildChain({ diagnosisArtifact: 'corrupt' });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('diagnosis_artifact');
    expect(result.failureReason).toContain(DIAG_ART);
  });

  it('a diagnostic stage that belongs to the chain but did NOT succeed → its evidence cannot be verified → fail closed', async () => {
    for (const status of ['failed', 'pending', 'retry_wait'] as const) {
      const chain = buildChain({ diagnosisStatus: status, diagnosisArtifact: 'missing' });
      const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
      expect(result.failureReason).toContain('diagnostic_stage');
      expect(result.failureReason).toContain(`diag_router:${DIAG_TASK}`);
    }
  });

  it('the dreamer TASK row is not resolvable → the diagnosis expectation cannot be established → fail closed', async () => {
    const chain = buildChain({ withDreamerTaskRow: false });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_task');
  });

  it('the philosopher artifact names no dreamer → the dreamer evidence cannot be located → fail closed', async () => {
    const chain = buildChain({ philosopherNamesDreamer: false });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('philosopher_artifact');
    expect(result.failureReason).toContain('sourceDreamerArtifactId');
  });

  it('FormationContext recovery failure (resolver throws once) → fail closed even though the artifacts re-read fine', async () => {
    let threwOnce = false;
    const chain = buildChain({
      storeHooks: {
        onListBySourceTask: (sourceTaskId) => {
          // The formation resolver's read of the diagnosis fails; the verification re-read succeeds.
          if (sourceTaskId === DIAG_TASK && !threwOnce) {
            threwOnce = true;
            return new Error('transient store failure');
          }
          return undefined;
        },
      },
    });
    // Positive control: the resolver really did fail (its own rc-9 event).
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('formation_context');
    expect(chain.events('formation_context_failed')).toHaveLength(1);
  });

  // ── The read window itself ──

  it('dreamer artifact deleted MID-READ (after the resolver read it, before verification) → fail closed', async () => {
    const chain = buildChain({
      storeHooks: {
        purgeAfterGetById: (artifactId, readNumber) => artifactId === DREAMER_ART && readNumber === 1,
      },
    });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_artifact');
    expect(result.failureReason).toContain('missing or purged');
  });

  it('diagnosis artifact deleted MID-READ → fail closed', async () => {
    const chain = buildChain({
      storeHooks: {
        purgeAfterListBySourceTask: (sourceTaskId, readNumber) =>
          sourceTaskId === DIAG_TASK && readNumber === 1 ? [DIAG_ART] : [],
      },
    });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('diagnosis_artifact');
    expect(result.failureReason).toContain('missing or purged');
  });

  it('a store that throws during verification → fail closed (the error is never swallowed into an empty ref set)', async () => {
    const chain = buildChain({
      storeHooks: {
        onGetById: (artifactId) =>
          artifactId === DREAMER_ART ? new Error('disk I/O error') : undefined,
      },
    });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_artifact');
    expect(result.failureReason).toContain('could not be read');
  });

  // ── Partial verification is no verification ──

  it('only ONE of several sources unverifiable (dreamer fine, diagnosis corrupt) → the whole run fails closed', async () => {
    const chain = buildChain({ diagnosisArtifact: 'corrupt' });
    await expectFailClosed(chain, 'diagnosis_artifact');
  });

  // ── Second round (PR #2872 review F3/F4/F5): structural corruption ──

  it('F3: a required diagnosis artifact that is a JSON OBJECT but violates its stage contract ({}) → fail closed', async () => {
    const chain = buildChain({ diagnosisArtifact: 'empty-object' });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('diagnosis_artifact');
    expect(result.failureReason).toContain('violates its stage output contract');
  });

  it('F3: a dreamer artifact that is a JSON OBJECT but violates its contract ({}) → fail closed', async () => {
    const chain = buildChain({ dreamerArtifact: 'empty-object' });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_artifact');
    expect(result.failureReason).toContain('candidates/contextRefs');
  });

  it('F3 regression: lawful EMPTY evidence / candidates arrays are NOT a contract violation', async () => {
    const chain = buildChain({ diagnosisEvidence: [] });
    const result = await chain.run();
    expect(result.status, result.failureReason).toBe('succeeded');
    expect(chain.startRun).toHaveBeenCalledTimes(1);
  });

  it('F4: an unreadable dreamer metadata cannot prove the dependency list → fail closed (never the "legitimately absent" branch)', async () => {
    const chain = buildChain({ dreamerMetadataCorrupt: true });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('dreamer_task');
    expect(result.failureReason).toContain('metadata is unreadable');
  });

  it('F5: a dependency row that is MISSING but produced a readable diagnostic artifact is attributed and still GATED (revocation blocks)', async () => {
    const chain = buildChain({ dependencyRowMissing: true, diagnosisEvidence: [{ sourceRef: GOVERNED_CODEX_REF, note: 'excerpt' }] });
    chain.revoke('codex');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_CODEX_REF);
  });

  it('F5: a dependency row that is MISSING with a corrupt artifact → fail closed (cannot attribute its stage)', async () => {
    const chain = buildChain({ dependencyRowMissing: true, diagnosisArtifact: 'corrupt' });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('diagnosis_artifact');
    expect(result.failureReason).toContain('not a readable JSON object');
  });

  it('F5: a dependency row that is MISSING with NO artifact → provably zero contribution → lawful-absent degrade', async () => {
    const chain = buildChain({ dependencyRowMissing: true, diagnosisArtifact: 'missing' });
    const result = await chain.run();
    expect(result.status, result.failureReason).toBe('succeeded');
    expect(chain.startRun).toHaveBeenCalledTimes(1);
    expect(chain.events('run_failed')).toHaveLength(0);
  });

  it('F5 multi-dep: a SECOND unreadable dependency with a corrupt artifact is NOT skipped after the first valid diagnostic artifact → fail closed', async () => {
    const chain = buildChain({
      dependencyRowMissing: true,
      diagnosisEvidence: [{ sourceRef: 'tool_call:clean-1', note: 'first unreadable dep valid' }],
      extraDependencies: [
        { taskId: 'diag-unreadable-2', artifactId: 'pi-art-unreadable-2', artifactContent: 'not json at all' },
      ],
    });
    const result = await expectFailClosed(chain, 'source_authorization_unverifiable');
    expect(result.failureReason).toContain('pi-art-unreadable-2');
    expect(result.failureReason).toContain('not a readable JSON object');
  });

  it('F5 multi-dep: a SECOND unreadable dependency carrying a revoked governed ref is STILL gated after the first clean unreadable dependency', async () => {
    const chain = buildChain({
      dependencyRowMissing: true,
      diagnosisEvidence: [{ sourceRef: 'tool_call:clean-1', note: 'first unreadable dep clean' }],
      extraDependencies: [
        {
          taskId: 'diag-unreadable-revoked',
          artifactId: 'pi-art-unreadable-revoked',
          artifactContent: diagnosisContent([{ sourceRef: GOVERNED_CODEX_REF, note: 'revoked in second unreadable dep' }]),
        },
      ],
    });
    chain.revoke('codex');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_CODEX_REF);
  });

  it('F5 multi-dep: a readable succeeded diagnostic dependency does NOT mask a revoked ref carried by a coexisting unreadable dependency artifact', async () => {
    const chain = buildChain({
      dependencyRowMissing: false,
      diagnosisEvidence: [{ sourceRef: 'tool_call:clean-readable', note: 'readable diagnostic dep is clean' }],
      extraDependencies: [
        {
          taskId: 'diag-sibling-unreadable',
          artifactId: 'pi-art-sibling-unreadable',
          artifactContent: diagnosisContent([{ sourceRef: GOVERNED_WORKBUDDY_REF, note: 'revoked in unreadable sibling dep' }]),
        },
      ],
    });
    chain.revoke('workbuddy');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_WORKBUDDY_REF);
  });

  it('only ONE of several authorized sources revoked (codex allowed, workbuddy revoked) → blocked', async () => {
    const chain = buildChain({
      diagnosisEvidence: [
        { sourceRef: GOVERNED_CODEX_REF, note: 'codex excerpt' },
        { sourceRef: GOVERNED_WORKBUDDY_REF, note: 'workbuddy excerpt' },
      ],
    });
    chain.revoke('workbuddy');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_WORKBUDDY_REF);
  });

  it('a governed ref carried ONLY by the dreamer contextRefs is still verified', async () => {
    const chain = buildChain({ dreamerContextRefs: [GOVERNED_CODEX_REF, 'ref-pain-p12'] });
    chain.revoke('codex');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_CODEX_REF);
  });

  // ── Sources beyond the prompt budget ──

  it('a revoked ref beyond the prompt truncation point is still verified (RAW artifact, not the bounded projection)', async () => {
    // 40 evidence entries; the governed revoked ref is the LAST one, far beyond
    // the 8-entry projection the Scribe prompt can carry.
    const evidence = [
      ...Array.from({ length: 39 }, (_, i) => ({ sourceRef: `tool_call:step-${i}`, note: `preparatory step ${i} ${'x'.repeat(40)}` })),
      { sourceRef: GOVERNED_CODEX_REF, note: 'the revoked excerpt, far beyond the prompt budget' },
    ];
    const chain = buildChain({ diagnosisEvidence: evidence });

    // Positive control: the BOUNDED formation context the prompt carries really
    // does not contain the governed ref any more.
    const store = new MemoryPIArtifactStore();
    await store.upsertArtifact(artifact(DIAG_ART, DIAG_TASK, diagnosisContent(evidence)));
    await store.upsertArtifact(artifact(DREAMER_ART, DREAMER_TASK, DREAMER_CONTENT));
    const bounded = await resolveFormationContext({
      sourceDreamerArtifactId: DREAMER_ART,
      artifactStore: store,
      lookupTask: async (id) => (id === DREAMER_TASK
        ? { taskKind: 'dreamer', status: 'succeeded', dependencyTaskIds: [DIAG_TASK] }
        : id === DIAG_TASK
          ? { taskKind: 'diag_router', status: 'succeeded', dependencyTaskIds: [] }
          : null),
      emitEvent: vi.fn(),
      taskId: SCRIBE_TASK,
    });
    expect(bounded?.sourceDiagnosis?.evidence.map((entry) => entry.sourceRef)).not.toContain(GOVERNED_CODEX_REF);

    chain.revoke('codex');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_CODEX_REF);
  });

  // ── The last async read before startRun ──

  it('authorization revoked DURING the last async read (revision-feedback lookup) → still blocked before startRun', async () => {
    let flipped = false;
    const chain = buildChain({
      diagnosisEvidence: [{ sourceRef: GOVERNED_CODEX_REF, note: 'excerpt' }],
      onGetTask: (taskId, readNumber) => {
        // 1st getTask(scribe) is buildContext; the next one is resolveRevisionFeedback inside invokeRuntime.
        if (taskId === SCRIBE_TASK && readNumber >= 2 && !flipped) {
          flipped = true;
          chain.revoke('codex');
        }
      },
    });
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(flipped).toBe(true);
    expect(result.failureReason).toContain(GOVERNED_CODEX_REF);
  });

  it('the observable reason names ids and causes, never evidence text', async () => {
    const SECRET_NOTE = 'OWNER-CONFIDENTIAL EXCERPT 7f3a';
    // Revoked governed ref whose NOTE is confidential: the reason may cite the
    // sourceRef (an identifier) but never the excerpt.
    const revoked = buildChain({ diagnosisEvidence: [{ sourceRef: GOVERNED_CODEX_REF, note: SECRET_NOTE }] });
    revoked.revoke('codex');
    const revokedResult = await expectFailClosed(revoked, 'source_authorization_revoked');
    expect(revokedResult.failureReason).toContain(GOVERNED_CODEX_REF);
    expect(revokedResult.failureReason).not.toContain(SECRET_NOTE);
    expect(JSON.stringify(revoked.emitTelemetry.mock.calls)).not.toContain(SECRET_NOTE);

    // Unverifiable stage while a readable sibling artifact carries the confidential note.
    const unverifiable = buildChain({
      dreamerArtifact: 'corrupt',
      diagnosisEvidence: [{ sourceRef: 'tool_call:edit-1', note: SECRET_NOTE }],
    });
    const unverifiableResult = await expectFailClosed(unverifiable, 'source_authorization_unverifiable');
    expect(unverifiableResult.failureReason).toContain('nextAction:');
    expect(unverifiableResult.failureReason).not.toContain(SECRET_NOTE);
    expect(JSON.stringify(unverifiable.emitTelemetry.mock.calls)).not.toContain(SECRET_NOTE);
  });

  it('content swapped BETWEEN the formation read and the verification read cannot hide a revoked ref: the gate set unifies both reads', async () => {
    // The resolver's read (first) sees the revoked version and its ref feeds
    // the PROMPT's formation context; a concurrent writer swaps in a clean
    // copy before the verification re-read. The gate set includes the
    // formation context's own refs, so the revoked material from the FIRST
    // read is still verified — the model never runs.
    const cleanCopy = artifact(DIAG_ART, DIAG_TASK, diagnosisContent([{ sourceRef: 'tool_call:clean', note: 'swapped-in clean copy' }]));
    let diagListReads = 0;
    const chain = buildChain({
      diagnosisEvidence: [{ sourceRef: GOVERNED_CODEX_REF, note: 'revoked excerpt (resolver-read version)' }],
      storeHooks: {
        listOverride: (sourceTaskId, readNumber) => {
          if (sourceTaskId !== DIAG_TASK) return undefined;
          diagListReads = readNumber;
          if (readNumber === 1) {
            // Deterministic swap: read #1 still returns the revoked version;
            // every later read sees the clean copy.
            void chain.store.upsertArtifact(cleanCopy);
            return [artifact(DIAG_ART, DIAG_TASK, diagnosisContent([{ sourceRef: GOVERNED_CODEX_REF, note: 'revoked excerpt (resolver-read version)' }]))];
          }
          return undefined;
        },
      },
    });
    chain.revoke('codex');
    const result = await expectFailClosed(chain, 'source_authorization_revoked');
    expect(result.failureReason).toContain(GOVERNED_CODEX_REF);
    expect(diagListReads).toBeGreaterThanOrEqual(2);
  });
});
