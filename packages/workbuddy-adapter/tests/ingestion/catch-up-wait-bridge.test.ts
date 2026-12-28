/**
 * The wait bridge of the WorkBuddy catch-up (SPEC-PD-MULTI-HOST-GOVERNANCE-
 * CONSOLE-001 §5.1.1) is one more SOURCE of targets — sessions whose live
 * correction is still waiting for its evidence. It must not be a precondition:
 * when the waiting scan cannot be planned, the ordinary checkpointed catch-up
 * still walks its rollouts in that cycle, and the failure is reported (rc-9).
 *
 * The real condition: corrections ARE waiting, but the worker state that holds
 * the scan's position (state.db) is not there. Reported as a failure — an
 * empty plan would silently restart the scan from the same first keys on
 * every cycle.
 *
 * Real workspace, real transcript, real checkpoint, real waits. Nothing is
 * substituted.
 */
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTempDirs } from '../helpers/workbench.js';
import { appendTurn, checkpoint, cycle, makeFixture, observedTexts, sessionId, stateDbPath, workable } from './catch-up-wait-fixture.js';

afterEach(cleanupTempDirs);

const SESSION_ID = 'b1b2c3d4-1111-4222-8333-444455557777';
const LATE_TEXT = '追补的一轮对话（等待扫描不可用时仍要补上）';

describe('catch-up when the waiting scan cannot be planned', () => {
  it('still drains the checkpointed rollout and reports the scan failure', () => {
    const fixture = makeFixture({ stateDb: false });
    // A correction waiting for its evidence, with its transcript on disk…
    workable(fixture, 7);
    // …and a checkpointed rollout with lag behind it.
    checkpoint(fixture, SESSION_ID, '第一轮对话');
    appendTurn(fixture, SESSION_ID, LATE_TEXT);

    const caught = cycle(fixture);
    // the failure is reported, not swallowed …
    expect(caught.status).toBe('degraded');
    const report = caught.warnings.find((warning) => warning.startsWith('awaiting_evidence_targets_unavailable:'));
    expect(report).toBeDefined();
    expect(report).toContain('state.db does not exist');
    // … the waiting transcript was not read behind a plan that failed …
    expect(observedTexts(fixture)).not.toContain('turn:7');
    // … and it did not stop the ordinary catch-up
    expect(caught.ingested).toBeGreaterThanOrEqual(1);
    expect(observedTexts(fixture)).toContain(LATE_TEXT);
    // The scan never creates the worker state it cannot read.
    expect(fs.existsSync(stateDbPath(fixture))).toBe(false);
  });
});
