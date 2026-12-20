/**
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §3.2 / §4.1 / §5.2 / §5.3 — property-based
 * invariants for `cue-state` (identity lifecycle) and `cue-feedback` (shared
 * feedback ledger, idempotent replay, conservation, revocation, isolation).
 *
 * `fast-check` resolves from the hoisted workspace root (same pattern as
 * `fact-assembler.property.test.ts`).
 */
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase } from '@principles/core/runtime';
import { assignCueIdentities } from '../src/cue-state.js';
import {
  readCueFeedbackStats,
  recordCueFeedback,
  removeCueFeedbackByEvidence,
  removeCueFeedbackByHosts,
  type CueAttributedMatch,
  type CueDetectionFacts,
  type CueVerdict,
  type CueVerdictSourceKind,
} from '../src/cue-feedback.js';

const NOW = new Date('2026-12-19T00:00:00.000Z');
const NUM_RUNS = 35;

function createTempWorkspace(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, '.state'), { recursive: true });
  const sqlite = new Database(path.join(dir, '.state', 'trajectory.db'));
  applyTrajectorySchemaBase(sqlite);
  sqlite.close();
  return dir;
}

function removeWorkspace(dir: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Windows handle release can lag briefly.
    }
  }
}

interface GeneratedFeedbackEvent {
  readonly detectionKey: string;
  readonly hostKind: 'codex' | 'openclaw' | 'workbuddy';
  readonly targetId: 'target-a' | 'target-b';
  readonly detection: CueDetectionFacts | null;
  readonly sourceKind: CueVerdictSourceKind;
  readonly evidenceRef: string;
  readonly verdict: CueVerdict;
}

const CUE_IDS = ['cue-alpha', 'cue-beta', 'cue-gamma'] as const;

const attributionArb: fc.Arbitrary<readonly CueAttributedMatch[]> = fc
  .uniqueArray(fc.constantFrom(...CUE_IDS), { minLength: 0, maxLength: 3 })
  .map((ids) =>
    ids.map((cueId, idx): CueAttributedMatch => ({
      cueId,
      start: idx * 5,
      end: idx * 5 + 3,
    })),
  );

const detectionFactsArb = (detectionKey: string, hostKind: 'codex' | 'openclaw' | 'workbuddy'): fc.Arbitrary<CueDetectionFacts | null> =>
  fc.oneof(
    { weight: 1, arbitrary: fc.constant(null) },
    {
      weight: 4,
      arbitrary: attributionArb.map((attribution): CueDetectionFacts => ({
        detectionKey,
        hostKind,
        recalled: attribution.length > 0,
        storeRevision: 1,
        attribution,
      })),
    },
  );

const verdictArb: fc.Arbitrary<CueVerdict> = fc.constantFrom('positive', 'negative', 'unknown');
const hostKindArb: fc.Arbitrary<'codex' | 'openclaw' | 'workbuddy'> = fc.constantFrom('codex', 'openclaw', 'workbuddy');

/**
 * Generate a sequence of feedback deliveries with consistent per-(detectionKey)
 * detection facts and at most one owner_semantic delivery per detectionKey (so
 * permutation order is well-defined and never subject to last-write-wins owner
 * conflict).
 */
const feedbackBatchArb: fc.Arbitrary<readonly GeneratedFeedbackEvent[]> = fc
  .integer({ min: 1, max: 6 })
  .chain((numDetections) => {
    const detArbs = Array.from({ length: numDetections }, (_, detIdx) =>
      fc
        .tuple(
          hostKindArb,
          fc.constantFrom<'target-a' | 'target-b'>('target-a', 'target-b'),
        )
        .chain(([hostKind, targetId]) => {
          const detectionKey = `det-${detIdx}`;
          return fc.tuple(
            detectionFactsArb(detectionKey, hostKind),
            fc.boolean(), // include owner_semantic?
            verdictArb,
            fc.array(verdictArb, { minLength: 1, maxLength: 3 }), // classifier records
          ).map(([detection, hasOwner, ownerVerdict, classifierVerdicts]): GeneratedFeedbackEvent[] => {
            const events: GeneratedFeedbackEvent[] = [];
            if (hasOwner) {
              events.push({
                detectionKey,
                hostKind,
                targetId,
                detection,
                sourceKind: 'owner_semantic',
                evidenceRef: `owner:${detectionKey}`,
                verdict: ownerVerdict,
              });
            }
            classifierVerdicts.forEach((verdict, clsIdx) => {
              events.push({
                detectionKey,
                hostKind,
                targetId,
                detection,
                sourceKind: 'classifier',
                evidenceRef: `cls:${detectionKey}:${clsIdx}`,
                verdict,
              });
            });
            return events;
          });
        }),
    );
    return fc.tuple(...detArbs).map((groups) => groups.flat());
  });

function deliver(workspaceDir: string, domain: string, event: GeneratedFeedbackEvent): void {
  const res = recordCueFeedback({
    workspaceDir,
    domain,
    target: { id: event.targetId, active: true },
    source: { kind: event.sourceKind, evidenceRef: event.evidenceRef },
    verdict: event.verdict,
    detection: event.detection,
    now: NOW,
  });
  expect(res.ok).toBe(true);
}

function statsFor(workspaceDir: string, domain: string, targetId: string) {
  const res = readCueFeedbackStats({ workspaceDir, domain, targetId });
  if (!res.ok) throw new Error(`readCueFeedbackStats failed: ${res.reason}`);
  return res.stats;
}

describe('AdaptiveCueEngine §5.2 · cue-state identity lifecycle property invariants', () => {
  let sharedWs: string;
  let runSeq = 0;

  beforeAll(() => {
    sharedWs = createTempWorkspace('pd-prop-cue-state-');
  });

  afterAll(() => {
    removeWorkspace(sharedWs);
  });

  it('active terms keep stable cueIds, retired-then-readded terms always mint fresh cueIds, and repeated assignments are no-ops', () => {
    const termPool = ['这是错的', '搞错了', '重做', '不对', 'you are wrong'] as const;
    const stepsArb = fc.array(
      fc.uniqueArray(fc.constantFrom(...termPool), { minLength: 0, maxLength: 5 }),
      { minLength: 1, maxLength: 8 },
    );

    fc.assert(
      fc.property(stepsArb, (steps) => {
        runSeq += 1;
        const domain = `dom-state-${runSeq}`;
        const targetId = 'correction';
        let activeMap = new Map<string, string>();
        const allEverSeenIds = new Set<string>();

        for (const terms of steps) {
          const res = assignCueIdentities({
            workspaceDir: sharedWs,
            domain,
            targetId,
            terms,
            now: NOW,
          });
          expect(res.ok).toBe(true);
          if (!res.ok) return;

          const nextWanted = new Set<string>(terms);
          let expectedMinted = 0;
          let expectedRetired = 0;

          for (const term of nextWanted) {
            const assignedId = res.ids[term];
            expect(typeof assignedId).toBe('string');
            const prevId = activeMap.get(term);
            if (prevId !== undefined) {
              // Active term keeps its exact identity
              expect(assignedId).toBe(prevId);
            } else {
              // Newly added or re-added after retirement MUST get a never-seen cueId
              expectedMinted += 1;
              expect(assignedId !== undefined && !allEverSeenIds.has(assignedId)).toBe(true);
              if (assignedId !== undefined) allEverSeenIds.add(assignedId);
            }
          }
          for (const oldTerm of activeMap.keys()) {
            if (!nextWanted.has(oldTerm)) expectedRetired += 1;
          }

          expect(res.minted).toBe(expectedMinted);
          expect(res.retired).toBe(expectedRetired);
          expect(Object.keys(res.ids).sort()).toEqual([...nextWanted].sort());

          // Idempotent repeat of the exact same active set changes nothing
          const repeat = assignCueIdentities({
            workspaceDir: sharedWs,
            domain,
            targetId,
            terms,
            now: NOW,
          });
          expect(repeat.ok).toBe(true);
          if (repeat.ok) {
            expect(repeat.minted).toBe(0);
            expect(repeat.retired).toBe(0);
            expect(repeat.ids).toEqual(res.ids);
          }

          const nextActive = new Map<string, string>();
          for (const term of nextWanted) {
            const id = res.ids[term];
            if (id !== undefined) nextActive.set(term, id);
          }
          activeMap = nextActive;
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe('AdaptiveCueEngine §3.2/§4.1/§5.3 · cue-feedback ledger property invariants', () => {
  let sharedWs: string;
  let runSeq = 0;

  beforeAll(() => {
    sharedWs = createTempWorkspace('pd-prop-cue-feedback-');
  });

  afterAll(() => {
    removeWorkspace(sharedWs);
  });

  it('replay idempotency and permutation invariance: duplicating and shuffling deliveries yields identical counts and per-cue stats', () => {
    fc.assert(
      fc.property(
        feedbackBatchArb,
        fc.integer({ min: 1, max: 1000 }),
        (events, seed) => {
          runSeq += 1;
          const domainA = `dom-replay-a-${runSeq}`;
          const domainB = `dom-replay-b-${runSeq}`;

          for (const ev of events) deliver(sharedWs, domainA, ev);

          // Deterministic Fisher-Yates shuffle + duplicate every even-indexed event
          const replayed: GeneratedFeedbackEvent[] = [...events, ...events.filter((_, i) => i % 2 === 0)];
          let state = seed;
          for (let i = replayed.length - 1; i > 0; i -= 1) {
            state = (state * 1103515245 + 12345) & 0x7fffffff;
            const j = state % (i + 1);
            const tmp = replayed[i];
            const swap = replayed[j];
            if (tmp && swap) {
              replayed[i] = swap;
              replayed[j] = tmp;
            }
          }
          for (const ev of replayed) deliver(sharedWs, domainB, ev);

          for (const targetId of ['target-a', 'target-b'] as const) {
            const a = statsFor(sharedWs, domainA, targetId);
            const b = statsFor(sharedWs, domainB, targetId);
            expect(b.counts).toEqual(a.counts);
            expect(b.cues).toEqual(a.cues);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('conservation law, unknown-verdict safety, and multi-hit cue attribution neutrality', () => {
    fc.assert(
      fc.property(feedbackBatchArb, (events) => {
        runSeq += 1;
        const domain = `dom-conserve-${runSeq}`;
        for (const ev of events) deliver(sharedWs, domain, ev);

        for (const targetId of ['target-a', 'target-b'] as const) {
          const targetEvents = events.filter((e) => e.targetId === targetId);
          // Only deliveries bound to an original detection persist a row;
          // null detections return unknown without writing (§3.2).
          const distinctPersistedKeys = new Set(
            targetEvents
              .filter((e) => e.detection !== null)
              .map((e) => e.detection?.detectionKey ?? ''),
          );
          const stats = statsFor(sharedWs, domain, targetId);
          const total =
            stats.counts.tp +
            stats.counts.fp +
            stats.counts.miss +
            stats.counts.tn +
            stats.counts.unknown +
            stats.counts.excluded;
          expect(total).toBe(distinctPersistedKeys.size);

          // If all deliveries for this target were `unknown`, zero decided outcomes may exist
          if (targetEvents.every((e) => e.verdict === 'unknown')) {
            expect(stats.counts.tp).toBe(0);
            expect(stats.counts.fp).toBe(0);
            expect(stats.counts.miss).toBe(0);
            expect(stats.counts.tn).toBe(0);
          }

          // If every recalled detection for this target had >= 2 hits, per-cue tp/fp must stay 0
          const allRecalledMultiHit = targetEvents
            .filter((e) => e.detection !== null && e.detection.recalled)
            .every((e) => (e.detection?.attribution.length ?? 0) >= 2);
          if (allRecalledMultiHit) {
            for (const cue of Object.values(stats.cues)) {
              expect(cue.tp).toBe(0);
              expect(cue.fp).toBe(0);
            }
          }
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('revoking any subset of evidenceRefs leaves the exact same decided outcomes and per-cue stats as if those records had never been delivered', () => {
    fc.assert(
      fc.property(
        feedbackBatchArb,
        fc.array(fc.boolean(), { minLength: 1, maxLength: 30 }),
        (events, revokeMask) => {
          const wsRevoked = createTempWorkspace('pd-prop-revoke-a-');
          const wsClean = createTempWorkspace('pd-prop-revoke-b-');
          try {
            const domain = 'dom-revoke';
            const allRefs = [...new Set(events.map((e) => e.evidenceRef))];
            const revokedRefs = allRefs.filter((_, idx) => revokeMask[idx % revokeMask.length] === true);
            const revokedSet = new Set(revokedRefs);

            for (const ev of events) deliver(wsRevoked, domain, ev);
            const removed = removeCueFeedbackByEvidence({
              workspaceDir: wsRevoked,
              evidenceRefs: revokedRefs,
              now: NOW,
            });
            expect(removed.ok).toBe(true);

            for (const ev of events) {
              if (!revokedSet.has(ev.evidenceRef)) deliver(wsClean, domain, ev);
            }

            for (const targetId of ['target-a', 'target-b'] as const) {
              const a = statsFor(wsRevoked, domain, targetId);
              const b = statsFor(wsClean, domain, targetId);
              // Decided counts (tp/fp/miss/tn/excluded) and per-cue stats must match exactly
              expect(a.counts.tp).toBe(b.counts.tp);
              expect(a.counts.fp).toBe(b.counts.fp);
              expect(a.counts.miss).toBe(b.counts.miss);
              expect(a.counts.tn).toBe(b.counts.tn);
              expect(a.counts.excluded).toBe(b.counts.excluded);
              expect(a.cues).toEqual(b.cues);
            }
          } finally {
            removeWorkspace(wsRevoked);
            removeWorkspace(wsClean);
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it('multi-target and multi-host isolation: removing one host leaves other hosts intact and never leaks across targets', () => {
    fc.assert(
      fc.property(
        feedbackBatchArb,
        hostKindArb,
        (events, hostToRemove) => {
          const wsActual = createTempWorkspace('pd-prop-host-a-');
          const wsExpected = createTempWorkspace('pd-prop-host-b-');
          try {
            const domain = 'dom-host-iso';
            const linkedEvents = events.filter((e) => e.detection !== null);
            for (const ev of linkedEvents) deliver(wsActual, domain, ev);

            const removed = removeCueFeedbackByHosts({
              workspaceDir: wsActual,
              hostKinds: [hostToRemove],
            });
            expect(removed.ok).toBe(true);

            for (const ev of linkedEvents) {
              if (ev.hostKind !== hostToRemove) deliver(wsExpected, domain, ev);
            }

            for (const targetId of ['target-a', 'target-b'] as const) {
              const actual = statsFor(wsActual, domain, targetId);
              const expected = statsFor(wsExpected, domain, targetId);
              expect(actual.counts).toEqual(expected.counts);
              expect(actual.cues).toEqual(expected.cues);
            }
          } finally {
            removeWorkspace(wsActual);
            removeWorkspace(wsExpected);
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});
