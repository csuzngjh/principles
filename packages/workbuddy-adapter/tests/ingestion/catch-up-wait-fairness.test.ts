/**
 * Cross-cycle fairness of the WorkBuddy catch-up's waiting-session scan
 * (SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1) — the two scheduling
 * defects the independent review of PR #3350 confirmed at `ca7b3b2d5`.
 *
 * P1 — the waiting keys were read through a FIXED window (`ORDER BY key
 *      LIMIT 32`, no cursor) and every narrowing step (checkpointed sessions,
 *      one target per session, the cycle budget) ran after it. A session
 *      behind 32 unworkable keys never entered the window: its correction
 *      could wait out the whole 24h deadline without a single attempt.
 * P2 — with a single slot the cycle gave it to the wait queue on even clock
 *      ticks only, and rotated inside the queue by that same tick:
 *      `A → checkpoint → A → checkpoint …` — B was never selected. A clock
 *      tick also aliases with the scheduler interval (120s by default, up to
 *      30 days): one parity can own every cycle.
 *
 * Every case drives the production entry (`catchUpWorkbuddyIngestion`) over
 * the real workspace of the shared fixture, at a FROZEN clock, so no
 * time-derived rotation can pass by coincidence. Two observation channels,
 * each for what it proves:
 * - "workable" sessions have a readable transcript: the outcome is the
 *   transcript actually being ingested (the correction's evidence landing);
 * - "refused" sessions have a transcript the path check REFUSES (the only
 *   replacement in this file). They never leave the waiting set and never
 *   gain a checkpoint, so a cycle's warnings name exactly the sessions it
 *   SELECTED — which is what fairness is about: not how many were processed,
 *   but whether every continuously workable waiting session gets its turn.
 *
 * Reproduced against the code before the fix: 14 of these 15 cases failed.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWorkbuddyNativeTriggerKey } from '@principles/host-runtime';
import { cleanupTempDirs } from '../helpers/workbench.js';
import {
  appendTurn, checkpoint, cycle, makeFixture, observedTexts, scanCursorRow, sessionId, stateDbPath, unworkable, wait, workable, writeTranscript,
} from './catch-up-wait-fixture.js';

const REFUSAL_REASON = 'transcript_path_outside_projects_root';

const refusal = vi.hoisted(() => ({ sessions: new Set<string>() }));
// Listed sessions are "located but refused" (as a path resolving outside the
// projects root would be); every other transcript takes the real check.
vi.mock('../../src/ingestion/transcript-path.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/ingestion/transcript-path.js')>();
  return {
    ...actual,
    validateWorkbuddyTranscriptPath: (transcriptPath: string, projectsRoot: string) => (
      refusal.sessions.has(transcriptPath.split(/[\\/]/).pop()?.slice(0, -'.jsonl'.length) ?? '')
        ? { ok: false, reason: REFUSAL_REASON, nextAction: 'the transcript is not inside the WorkBuddy projects root.' }
        : actual.validateWorkbuddyTranscriptPath(transcriptPath, projectsRoot)
    ),
  };
});

afterEach(() => {
  refusal.sessions.clear();
  cleanupTempDirs();
});

/** A waiting session that is always selectable but never leaves the waiting set: its selection shows up in the cycle's warnings. */
function refused(fixture: ReturnType<typeof makeFixture>, n: number, generations = 1): string {
  const id = sessionId(n);
  for (let g = 1; g <= generations; g += 1) wait(fixture, id, `g${String(g).padStart(2, '0')}`);
  writeTranscript(fixture, id, `turn:${n}`);
  refusal.sessions.add(id);
  return id;
}

/** The waiting sessions one cycle SELECTED, read from its own report. */
function selected(caught: ReturnType<typeof cycle>): string[] {
  return caught.warnings
    .filter((warning) => warning.startsWith(`${REFUSAL_REASON}:`))
    .map((warning) => warning.slice(REFUSAL_REASON.length + 1));
}

describe('P1 · the waiting scan moves past keys it cannot work', () => {
  it('32 trigger keys of ONE session sort in front of a workable session: the 33rd key is reached', () => {
    const fixture = makeFixture();
    // Generations of one session are contiguous in key order and the session
    // id sorts first: 32 of its keys fill the whole pre-fix window.
    for (let g = 1; g <= 32; g += 1) wait(fixture, sessionId(1), `g${String(g).padStart(2, '0')}`);
    workable(fixture, 2);

    const caught = cycle(fixture);
    // Pre-fix: the window held 32 keys of session 1, narrowed to one target
    // with no transcript — every cycle, until the wait of session 2 expired.
    expect(caught.status).toBe('ok');
    expect(observedTexts(fixture)).toContain('turn:2');
  });

  it('32 checkpointed sessions wait first: their keys do not hide the waiting session behind them', () => {
    const fixture = makeFixture();
    // Sessions the ordinary queue already walks also carry a wait each; their
    // 32 keys come first and none of them may be a wait target.
    for (let n = 1; n <= 32; n += 1) {
      checkpoint(fixture, sessionId(n), `cp:${n}`);
      wait(fixture, sessionId(n), 'g-wait');
    }
    workable(fixture, 40);

    const caught = cycle(fixture);
    // Pre-fix: all 32 keys were excluded after the read and nothing was left.
    expect(caught.status).toBe('ok');
    expect(observedTexts(fixture)).toContain('turn:40');
  });

  it('more than 128 waiting keys without transcripts: the workable one behind them is reached in bounded cycles', () => {
    const fixture = makeFixture();
    unworkable(fixture, 1, 150);
    workable(fixture, 151);

    // One cycle reads at most 128 keys; the second reaches the tail.
    cycle(fixture);
    const second = cycle(fixture);
    expect(second.status).toBe('ok');
    expect(observedTexts(fixture)).toContain('turn:151');
  });

  it('sessions whose transcript never arrives do not spend the cycle budget', () => {
    const fixture = makeFixture();
    unworkable(fixture, 1, 5);
    workable(fixture, 6);
    workable(fixture, 7);

    cycle(fixture, 1);
    expect(observedTexts(fixture)).toContain('turn:6');
    // Pre-fix: the first key of the frozen rotation was an unworkable
    // session on EVERY cycle — neither 6 nor 7 was ever read.
    cycle(fixture, 1);
    const texts = observedTexts(fixture);
    expect(texts).toContain('turn:6');
    expect(texts).toContain('turn:7');
  });

  it('several generations of one session count as ONE turn', () => {
    const fixture = makeFixture();
    const first = refused(fixture, 1, 3);
    const second = refused(fixture, 2);

    expect(selected(cycle(fixture, 1))).toEqual([first]);
    // Pre-fix: session 1 was offered again through g02, then g03 — session 2
    // waited behind three turns of the very same transcript.
    expect(selected(cycle(fixture, 1))).toEqual([second]);
  });

  it('a located transcript that the path check REFUSES is reported, not returned as a clean ok', () => {
    const fixture = makeFixture();
    refused(fixture, 5);

    const caught = cycle(fixture);
    expect(caught.ingested).toBe(0);
    expect(caught.status).toBe('degraded');
    expect(caught.warnings).toEqual([`${REFUSAL_REASON}:${sessionId(5)}`]);
    expect(observedTexts(fixture)).toEqual([]);
  });
});

describe('P1 · the scan position survives a worker restart', () => {
  it('resumes after the session the previous cycle served instead of starting over', async () => {
    const fixture = makeFixture();
    const first = refused(fixture, 1);
    const second = refused(fixture, 2);
    const third = refused(fixture, 3);

    expect(selected(cycle(fixture, 1))).toEqual([first]);
    // The position is a durable fact, not process state (the worker runs as a
    // bounded `--once` process): state.db carries the last served key.
    expect(scanCursorRow(fixture)?.last_task_id).toBe(buildWorkbuddyNativeTriggerKey(first, 'g01'));

    // A restart: a fresh module graph over the same on-disk workspace.
    vi.resetModules();
    const restarted = await import('../../src/ingestion/catch-up.js');
    expect(selected(cycle(fixture, 1, restarted.catchUpWorkbuddyIngestion))).toEqual([second]);
    expect(selected(cycle(fixture, 1, restarted.catchUpWorkbuddyIngestion))).toEqual([third]);
  });
});

describe('P2 · every waiting session is selected within a bounded number of cycles', () => {
  // (waiting sessions, ordinary queue present, per-cycle budget) — the matrix
  // the review required. A row's bound is the rounds its share needs; with one
  // slot for two queues the wait queue is served every other cycle.
  const rows: ReadonlyArray<readonly [number, boolean, number]> = [
    [2, true, 1], [3, true, 1], [4, true, 1], [6, true, 1],
    [8, true, 2],
    [32, true, 8], [32, false, 8],
  ];
  it.each(rows)('%i waiting sessions · ordinary queue %s · budget %i', (waiting, ordinary, budget) => {
    const fixture = makeFixture();
    const everyone: string[] = [];
    for (let n = 1; n <= waiting; n += 1) everyone.push(refused(fixture, n));
    if (ordinary) {
      checkpoint(fixture, sessionId(900), 'cp:first');
      appendTurn(fixture, sessionId(900), 'cp:lag');
    }
    // No ordinary queue: the waits take the whole budget. Shared: at most half.
    const share = !ordinary ? budget : budget === 1 ? 1 : Math.max(1, Math.floor(budget / 2));
    const rounds = Math.ceil(waiting / share);
    const cycles = ordinary && budget === 1 ? 2 * rounds : rounds;

    const served = new Set<string>();
    for (let n = 0; n < cycles; n += 1) {
      const caught = cycle(fixture, budget);
      const picked = selected(caught);
      if (picked.length > 0) expect(caught.status).toBe('degraded');
      expect(picked.length, `cycle ${n + 1} keeps the waiting share`).toBeLessThanOrEqual(share);
      for (const id of picked) served.add(id);
    }
    // Not a count: each continuously workable waiting session must have been
    // selected — and the ordinary queue was not starved behind it.
    expect([...served].sort()).toEqual(everyone.slice().sort());
    if (ordinary) expect(observedTexts(fixture)).toContain('cp:lag');
  });

  it('one slot, two queues: the slot alternates by a recorded turn, not by the clock', () => {
    const fixture = makeFixture();
    const first = refused(fixture, 1);
    const second = refused(fixture, 2);
    checkpoint(fixture, sessionId(900), 'cp:first');
    appendTurn(fixture, sessionId(900), 'cp:lag');

    // Frozen clock: the pre-fix even tick handed the slot to the wait queue on
    // every cycle — `cp:lag` never drained and session 1 was re-selected.
    expect(selected(cycle(fixture, 1))).toEqual([first]);
    expect(selected(cycle(fixture, 1))).toEqual([]);
    expect(observedTexts(fixture)).toContain('cp:lag');
    expect(selected(cycle(fixture, 1))).toEqual([second]);
    expect(selected(cycle(fixture, 1))).toEqual([]);
  });
});

describe('the scan touches the worker state only when something waits', () => {
  it('no waits: a workspace without state.db catches up cleanly and no state.db is created', () => {
    const fixture = makeFixture({ stateDb: false });
    checkpoint(fixture, sessionId(900), 'cp:first');
    appendTurn(fixture, sessionId(900), 'cp:lag');

    const caught = cycle(fixture);
    expect(caught.status).toBe('ok');
    expect(observedTexts(fixture)).toContain('cp:lag');
    expect(fs.existsSync(stateDbPath(fixture))).toBe(false);
  });
});
