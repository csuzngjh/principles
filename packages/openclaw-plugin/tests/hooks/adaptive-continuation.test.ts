import {afterEach, expect, it, vi} from 'vitest';
import {beginAdaptiveTurn, clearAdaptiveTurn} from '../../src/hooks/adaptive-continuation.js';

const task = 'Please check the pull request and verify the result.';
const turn = (id: string, prompt: string) => beginAdaptiveTurn('session', id, 'service', prompt);

afterEach(() => {
  clearAdaptiveTurn('session');
  vi.useRealTimers();
});

it('expires five minutes after the original task without extending it on continuation', () => {
  vi.useFakeTimers();
  turn('1', task).validated();
  vi.advanceTimersByTime(299_999);
  const second = turn('2', '继续');
  expect(second.prior).toBe(task);
  second.validated();
  vi.advanceTimersByTime(1);
  expect(turn('3', '继续').prior).toBeUndefined();
});

it('never revives an older task after a failed newer turn, a replay, or a service change', () => {
  const first = turn('1', task);
  turn('2', 'Verify another task');
  first.validated();
  expect(turn('3', '继续').prior).toBeUndefined();
  turn('4', task).validated();
  expect(turn('4', 'continue').prior).toBeUndefined();
  turn('5', task).validated();
  expect(beginAdaptiveTurn('session', '6', 'other-service', 'continue').prior).toBeUndefined();
});

it('does not keep a partial instruction, a confirmation or a new task for reuse without validation', () => {
  turn('1', 'a'.repeat(1201)).validated();
  expect(turn('2', 'continue').prior).toBeUndefined();
  turn('3', task).validated();
  expect(turn('4', 'yes').prior).toBeUndefined();
  expect(turn('5', 'continue').prior).toBeUndefined();
});
