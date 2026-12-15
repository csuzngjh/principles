/**
 * Internalization Kernel Exhaustive Matrix (SPEC-PD-FORMAL-VERIFICATION-002 §4.2, I2/I3)
 *
 * Compares production decision functions against the zero-import reference
 * (helpers/internalization-reference.ts) over the full finite input matrices.
 * Every disagreement is a FINDING: the test fails listing all of them, and each
 * must be triaged with an intent decision — never resolved by back-fitting the
 * reference to production.
 */
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import type { TaskRecord } from '../../task-status.js';
import type { PITaskRecord } from '../peer-runner-contracts.js';
import { validateInternalizationTaskReady } from '../internalization-state-machine.js';
import { decideInternalizationTransition } from '../internalization-transition-decision.js';
import {
  ALL_TASK_STATUSES,
  referenceReadinessGate,
  referenceTransitionArbitration,
  type DepView,
  type TaskStatus,
} from './helpers/internalization-reference.js';

// ── Fixture builders ─────────────────────────────────────────────────────────

function piTask(status: TaskStatus, deps: string[], leaseExpiresAt?: string): PITaskRecord {
  return {
    taskId: 'matrix-task',
    taskKind: 'dreamer',
    status,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    attemptCount: 0,
    maxAttempts: 3,
    dependencyTaskIds: deps,
    channel: 'prompt',
    timeoutMs: 60000,
    inputArtifactRefs: [],
    outputArtifactRefs: [],
    rejectionCount: 0,
    ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
  };
}

function depTask(taskId: string, status: TaskStatus): TaskRecord {
  return {
    taskId,
    taskKind: 'philosopher',
    status,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    attemptCount: 0,
    maxAttempts: 3,
  };
}

const NOW_MS = new Date('2026-06-01T00:00:00.000Z').getTime();
const PAST_ISO = '2026-01-01T00:00:00.000Z';
const FUTURE_ISO = '2027-01-01T00:00:00.000Z';

// ── I2 readiness gate matrix ─────────────────────────────────────────────────

/**
 * Matrix axes:
 *   taskStatus      — all 6 statuses
 *   backoff         — elapsed / notElapsed / absent (only meaningful for retry_wait)
 *   dependency view — missing, or present in any of the 6 statuses
 *
 * The reference decides backoff purely from (status, backoffElapsed) because
 * isRetryWaitBackoffElapsed returns true for non-retry_wait statuses and for
 * absent/unparseable deadlines; the matrix covers those interpretations by
 * construction.
 */
describe('I2 — validateInternalizationTaskReady equals reference over exhaustive matrix', () => {
  const depViews: { label: string; view: DepView; make: (id: string) => TaskRecord | null }[] = [
    { label: 'missing', view: { kind: 'missing' }, make: () => null },
    ...ALL_TASK_STATUSES.map((status): { label: string; view: DepView; make: (id: string) => TaskRecord | null } => ({
      label: `present:${status}`,
      view: { kind: 'present', status },
      make: (id: string) => depTask(id, status),
    })),
  ];

  const backoffCases = [
    { label: 'elapsed', elapsed: true, iso: PAST_ISO },
    { label: 'notElapsed', elapsed: false, iso: FUTURE_ISO },
    { label: 'absent', elapsed: true, iso: undefined },
  ];

  const disagreements: string[] = [];
  let cases = 0;

  for (const taskStatus of ALL_TASK_STATUSES) {
    for (const backoff of backoffCases) {
      for (const depView of depViews) {
        cases += 1;
        const depId = 'dep-1';
        const record = depView.make(depId);
        const deps = record ? [record] : [];
        const task = piTask(taskStatus, [depId], backoff.iso);
        const production = validateInternalizationTaskReady(task, deps, NOW_MS);
        const reference = referenceReadinessGate({
          taskStatus,
          backoffElapsed: backoff.elapsed,
          dependencies: [depView.view],
        });
        if (production.decision !== reference) {
          disagreements.push(
            `status=${taskStatus} backoff=${backoff.label} dep=${depView.label}: production=${production.decision} reference=${reference}`,
          );
        }
      }
    }
  }

  it(`single-dependency matrix (${cases} cases) has zero disagreements`, () => {
    expect(disagreements).toEqual([]);
  });

  it('two-dependency combinations: decision matches reference including mixed missing+failed precedence', () => {
    const pairDisagreements: string[] = [];
    const presentViews = depViews;
    for (const a of presentViews) {
      for (const b of presentViews) {
        const ids: [string, string] = ['dep-a', 'dep-b'];
        const rows = [a.make(ids[0]), b.make(ids[1])].filter((r): r is TaskRecord => r !== null);
        const task = piTask('pending', ids);
        const production = validateInternalizationTaskReady(task, rows, NOW_MS);
        const reference = referenceReadinessGate({
          taskStatus: 'pending',
          backoffElapsed: true,
          dependencies: [a.view, b.view],
        });
        if (production.decision !== reference) {
          pairDisagreements.push(`depA=${a.label} depB=${b.label}: production=${production.decision} reference=${reference}`);
        }
      }
    }
    expect(pairDisagreements).toEqual([]);
  });

  it('property: random dependency lists never disagree (fast-check)', () => {
    const depViewArb = fc.oneof(
      fc.constant({ kind: 'missing' }),
      fc.constantFrom(...ALL_TASK_STATUSES).map((status): DepView => ({ kind: 'present', status })),
    );
    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_TASK_STATUSES),
        fc.array(depViewArb, { minLength: 0, maxLength: 5 }),
        (taskStatus, views) => {
          const ids = views.map((_, i) => `dep-${i}`);
          const rows = views
            .map((v, i) => (v.kind === 'present' ? depTask(`dep-${i}`, v.status) : null))
            .filter((r): r is TaskRecord => r !== null);
          const task = piTask(taskStatus, ids);
          const production = validateInternalizationTaskReady(task, rows, NOW_MS);
          const reference = referenceReadinessGate({ taskStatus, backoffElapsed: true, dependencies: views });
          expect(production.decision).toBe(reference);
          // I2 safety corollary: proceed implies every dependency resolved to succeeded
          if (production.decision === 'proceed') {
            expect(rows).toHaveLength(views.length);
            for (const row of rows) expect(row.status).toBe('succeeded');
          }
        },
      ),
      { numRuns: 600 },
    );
  });
});

// ── I3 transition arbitration matrix ─────────────────────────────────────────

describe('I3 — decideInternalizationTransition equals reference over exhaustive matrix', () => {
  const RUNNER_KINDS = [
    'dreamer',
    'philosopher',
    'scribe',
    'artificer',
    'evaluator',
    'rollout_reviewer',
    'diag_rootcause',
    'diag_distiller',
    'diag_router',
    'policy_refiner',
  ] as const;

  const VERDICTS: (string | undefined)[] = [
    undefined,
    'approved',
    'needs_revision',
    'rejected',
    'approve_rollout',
    'reject',
    'garbage_verdict',
    '',
  ];

  const disagreements: string[] = [];
  let cases = 0;

  for (const taskKind of RUNNER_KINDS) {
    for (const taskStatus of ALL_TASK_STATUSES) {
      for (const runnerDecision of VERDICTS) {
        for (const isRepairTask of [false, true]) {
          for (const adversarialReplayFailed of [false, true]) {
            for (const provenanceRecovery of [false, true]) {
              cases += 1;
              const production = decideInternalizationTransition({
                taskKind,
                taskStatus,
                ...(runnerDecision !== undefined ? { runnerDecision } : {}),
                isRepairTask,
                revisionCount: 0,
                ...(adversarialReplayFailed ? { adversarialReplayFailed: true } : {}),
                ...(provenanceRecovery ? { ownerGoldenTraceProvenanceRecoveryRequired: true } : {}),
              });
              const reference = referenceTransitionArbitration({
                taskKind,
                taskStatus,
                runnerDecision,
                isRepairTask,
                adversarialReplayFailed,
                ownerGoldenTraceProvenanceRecoveryRequired: provenanceRecovery,
              });
              if (production.kind !== reference) {
                disagreements.push(
                  `kind=${taskKind} status=${taskStatus} verdict=${String(runnerDecision)} repair=${isRepairTask} replay=${adversarialReplayFailed} prov=${provenanceRecovery}: production=${production.kind} reference=${reference}`,
                );
              }
            }
          }
        }
      }
    }
  }

  it(`full arbitration matrix (${cases} cases) has zero disagreements`, () => {
    expect(disagreements).toEqual([]);
  });

  it('safety corollaries hold over the matrix', () => {
    for (const taskKind of RUNNER_KINDS) {
      for (const taskStatus of ALL_TASK_STATUSES) {
        for (const runnerDecision of VERDICTS) {
          const decision = decideInternalizationTransition({
            taskKind,
            taskStatus,
            ...(runnerDecision !== undefined ? { runnerDecision } : {}),
            isRepairTask: false,
            revisionCount: 0,
          });
          // Non-succeeded never advances
          if (taskStatus !== 'succeeded') {
            expect(decision.kind).not.toBe('ADVANCE');
          }
          // Evaluator advances ONLY on approved; rollout ONLY on approve_rollout
          if (taskKind === 'evaluator' && decision.kind === 'ADVANCE') {
            expect(runnerDecision).toBe('approved');
          }
          if (taskKind === 'rollout_reviewer' && decision.kind === 'ADVANCE') {
            expect(runnerDecision).toBe('approve_rollout');
          }
          // Decision runners fail closed on absent/invalid verdicts
          if (
            taskStatus === 'succeeded'
            && (taskKind === 'evaluator' || taskKind === 'rollout_reviewer')
            && (runnerDecision === undefined || runnerDecision === 'garbage_verdict' || runnerDecision === '')
          ) {
            expect(decision.kind).toBe('BLOCKED_MISSING_VERDICT');
          }
        }
      }
    }
  });
});
