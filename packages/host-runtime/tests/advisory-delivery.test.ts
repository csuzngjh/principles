import { describe, expect, it } from 'vitest';
import type { HostEventResult } from '@principles/core/host';
import { liveAdvisoryOf } from '../src/advisory-delivery.js';

function result(partial: Partial<HostEventResult>): HostEventResult {
  return { decision: 'allow', source: 'test', ...partial };
}

describe('liveAdvisoryOf', () => {
  it('returns the reminder of an allowing result', () => {
    expect(liveAdvisoryOf(result({ metadata: { advisory: 'Verify first.' } }))).toBe('Verify first.');
  });

  it('bounds the text to the contract length', () => {
    expect(liveAdvisoryOf(result({ metadata: { advisory: 'x'.repeat(5000) } }))).toHaveLength(3000);
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['not a string', 42],
    ['an object', { text: 'Verify first.' }],
  ])('treats a %s advisory as no reminder', (_label, advisory) => {
    expect(liveAdvisoryOf(result({ metadata: { advisory } }))).toBeUndefined();
  });

  it('never reads a reminder from a deny', () => {
    expect(liveAdvisoryOf(result({ decision: 'deny', reason: 'blocked', metadata: { advisory: 'Verify first.' } }))).toBeUndefined();
  });

  it('ignores an inherited advisory property', () => {
    const inherited = Object.create({ advisory: 'Verify first.' });
    expect(liveAdvisoryOf(result({ metadata: inherited }))).toBeUndefined();
  });
});
