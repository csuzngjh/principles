/**
 * The wait bridge of the WorkBuddy catch-up (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §5.1.1) shares ONE bounded cycle with the ordinary checkpointed
 * rollouts. PR #3350 review convergence — the budget contract:
 *
 * - unready waits must not starve the ordinary queue (they used to fill the
 *   whole budget every cycle until their 24h deadline);
 * - the budget must be spent on waits that can actually be worked: a session
 *   the checkpoint queue already covers, or whose transcript is not there,
 *   never consumes it;
 * - when nothing waiting can be worked, the WHOLE cycle goes to the ordinary
 *   queue.
 *
 * Real workspace of the shared fixture: the waits are real rows left by the
 * production admission path, the plan is the production plan. Nothing is
 * substituted. (Cross-cycle fairness — which waiting sessions are chosen —
 * is `catch-up-wait-fairness.test.ts`.)
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempDirs } from '../helpers/workbench.js';
import { appendTurn, checkpoint, cycle, makeFixture, observedTexts, sessionId, unworkable, wait, workable } from './catch-up-wait-fixture.js';

afterEach(cleanupTempDirs);

describe('catch-up · the wait bridge shares the cycle with the ordinary queue', () => {
  it('eight unready waits leave room for the checkpointed rollout that HAS work', () => {
    const fixture = makeFixture();
    checkpoint(fixture, sessionId(100), '第一轮对话');
    appendTurn(fixture, sessionId(100), '检查点会话的迟到一轮');
    // Eight waits whose transcripts the host has not flushed yet.
    unworkable(fixture, 1, 8);

    const caught = cycle(fixture);
    // Before the first fix the eight waits took the whole budget: nothing was
    // ingested and the cycle still reported a clean `ok`, every cycle, for up
    // to 24 hours.
    expect(caught.status).toBe('ok');
    expect(caught.ingested).toBeGreaterThanOrEqual(1);
    expect(observedTexts(fixture)).toContain('检查点会话的迟到一轮');
  });

  it('the budget is spent on waits that can be worked, not on sessions the queue already covers', () => {
    const fixture = makeFixture();
    // Eight waiting sessions that already have a checkpoint (the queue below
    // walks them), listed FIRST by key order, then one wait with no checkpoint
    // whose transcript is on disk and readable.
    for (let n = 1; n <= 8; n += 1) {
      checkpoint(fixture, sessionId(n), `已建检查点的会话 ${n}`);
      wait(fixture, sessionId(n), 'gen-waiting');
    }
    workable(fixture, 20);

    const caught = cycle(fixture);
    expect(caught.status).toBe('ok');
    // Before the fix the first eight keys (all checkpointed) consumed the
    // budget before the filter ran: this session was never a target, and
    // without a Stop wake-up its wait would simply run out of time.
    expect(observedTexts(fixture)).toContain('turn:20');
    expect(caught.ingested).toBeGreaterThanOrEqual(1);
  });

  it('when nothing waiting can be worked, the whole cycle serves the ordinary queue', () => {
    const fixture = makeFixture();
    // More unworkable waits than the default budget holds, and three
    // checkpointed rollouts with lag behind them.
    unworkable(fixture, 1, 12);
    for (const n of [101, 102, 103]) {
      checkpoint(fixture, sessionId(n), `第一轮 ${n}`);
      appendTurn(fixture, sessionId(n), `迟到一轮 ${n}`);
    }

    const caught = cycle(fixture);
    expect(caught.status).toBe('ok');
    const texts = observedTexts(fixture);
    for (const n of [101, 102, 103]) expect(texts).toContain(`迟到一轮 ${n}`);
  });
});
