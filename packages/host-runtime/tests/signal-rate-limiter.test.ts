import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  SIGNAL_RATE_LIMIT_WINDOW_MS,
  SignalRateLimiter,
  type DiscoveryBudgetExhaustedEvent,
} from '../src/signal-rate-limiter.js';

function controllableNow(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function digest(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

describe('SignalRateLimiter strong-signal budget', () => {
  it('blocks at the per-session limit and resets after the fixed window', () => {
    const clock = controllableNow();
    const limiter = new SignalRateLimiter({
      strongRateLimitPerHour: 2,
      discoveryRateLimitPerHour: 0,
      discoveryRateLimitPerSessionPerHour: 0,
      now: clock.now,
    });

    expect(limiter.tryConsumeStrongSignal('session-a')).toBe(true);
    expect(limiter.tryConsumeStrongSignal('session-a')).toBe(true);
    expect(limiter.tryConsumeStrongSignal('session-a')).toBe(false);
    expect(limiter.tryConsumeStrongSignal('session-b')).toBe(true);

    clock.advance(SIGNAL_RATE_LIMIT_WINDOW_MS);
    expect(limiter.tryConsumeStrongSignal('session-a')).toBe(true);
  });

  it('a zero strong-signal limit suppresses every consumption', () => {
    const limiter = new SignalRateLimiter({
      strongRateLimitPerHour: 0,
      discoveryRateLimitPerHour: 0,
      discoveryRateLimitPerSessionPerHour: 0,
    });

    expect(limiter.tryConsumeStrongSignal('session-a')).toBe(false);
  });
});

describe('SignalRateLimiter discovery budget', () => {
  it('checks the session quota before the global quota so one chatty session does not starve another', () => {
    const events: DiscoveryBudgetExhaustedEvent[] = [];
    const limiter = new SignalRateLimiter({
      strongRateLimitPerHour: 0,
      discoveryRateLimitPerHour: 10,
      discoveryRateLimitPerSessionPerHour: 1,
      onDiscoveryExhausted: (event) => events.push(event),
    });

    expect(limiter.tryConsumeDiscoveryBudget('chatty')).toBe(true);
    expect(limiter.tryConsumeDiscoveryBudget('chatty')).toBe(false);
    expect(limiter.tryConsumeDiscoveryBudget('other-session')).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.scope).toBe('session');
  });

  it('fully allows discovery when the global discovery limit is zero even if a session limit is configured', () => {
    const limiter = new SignalRateLimiter({
      strongRateLimitPerHour: 0,
      discoveryRateLimitPerHour: 0,
      discoveryRateLimitPerSessionPerHour: 1,
    });

    for (let i = 0; i < 20; i += 1) {
      expect(limiter.tryConsumeDiscoveryBudget('same-session')).toBe(true);
    }
  });

  it('emits session exhaustion once per window with a 12-character lowercase hex digest, then re-emits in the next window', () => {
    const clock = controllableNow();
    const events: DiscoveryBudgetExhaustedEvent[] = [];
    const limiter = new SignalRateLimiter({
      strongRateLimitPerHour: 0,
      discoveryRateLimitPerHour: 10,
      discoveryRateLimitPerSessionPerHour: 1,
      now: clock.now,
      onDiscoveryExhausted: (event) => events.push(event),
    });

    expect(limiter.tryConsumeDiscoveryBudget('session-a')).toBe(true);
    expect(limiter.tryConsumeDiscoveryBudget('session-a')).toBe(false);
    expect(limiter.tryConsumeDiscoveryBudget('session-a')).toBe(false);

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      scope: 'session',
      sessionId: 'session-a',
      sessionDigest: digest('session-a'),
      limit: 1,
      windowMs: SIGNAL_RATE_LIMIT_WINDOW_MS,
    });
    expect(events[0]?.sessionDigest).toMatch(/^[0-9a-f]{12}$/);

    clock.advance(SIGNAL_RATE_LIMIT_WINDOW_MS);
    expect(limiter.tryConsumeDiscoveryBudget('session-a')).toBe(true);
    expect(limiter.tryConsumeDiscoveryBudget('session-a')).toBe(false);
    expect(events).toHaveLength(2);
  });

  it('emits global exhaustion once per window after the shared budget is exhausted', () => {
    const clock = controllableNow();
    const events: DiscoveryBudgetExhaustedEvent[] = [];
    const limiter = new SignalRateLimiter({
      strongRateLimitPerHour: 0,
      discoveryRateLimitPerHour: 1,
      discoveryRateLimitPerSessionPerHour: 0,
      now: clock.now,
      onDiscoveryExhausted: (event) => events.push(event),
    });

    expect(limiter.tryConsumeDiscoveryBudget('session-a')).toBe(true);
    expect(limiter.tryConsumeDiscoveryBudget('session-b')).toBe(false);
    expect(limiter.tryConsumeDiscoveryBudget('session-c')).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      scope: 'global',
      sessionId: 'session-b',
      sessionDigest: digest('session-b'),
      limit: 1,
      windowMs: SIGNAL_RATE_LIMIT_WINDOW_MS,
    });

    clock.advance(SIGNAL_RATE_LIMIT_WINDOW_MS);
    expect(limiter.tryConsumeDiscoveryBudget('session-d')).toBe(true);
    expect(limiter.tryConsumeDiscoveryBudget('session-e')).toBe(false);
    expect(events).toHaveLength(2);
  });

  it('keeps active buckets beyond the default bucket count, then prunes expired buckets when cleanup runs', () => {
    const clock = controllableNow();
    const limiter = new SignalRateLimiter({
      strongRateLimitPerHour: 0,
      discoveryRateLimitPerHour: 1_000,
      discoveryRateLimitPerSessionPerHour: 1,
      now: clock.now,
    });
    const internals = limiter as unknown as { discoverySessionBuckets: Map<string, unknown> };

    for (let i = 0; i < 65; i += 1) {
      expect(limiter.tryConsumeDiscoveryBudget(`session-${i}`)).toBe(true);
    }
    expect(internals.discoverySessionBuckets.size).toBe(65);

    clock.advance(SIGNAL_RATE_LIMIT_WINDOW_MS + 1);
    expect(limiter.tryConsumeDiscoveryBudget('fresh-session')).toBe(true);
    expect([...internals.discoverySessionBuckets.keys()]).toEqual(['fresh-session']);
  });
});
