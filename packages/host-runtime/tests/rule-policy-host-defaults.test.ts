import { describe, expect, it } from 'vitest';
import { BUILTIN_EXEMPT_PREFIXES, defaultExemptPrefixes, rulePolicyHostCapabilities } from '../src/rule-policy-host-defaults.js';

describe('rule-policy host default exempt prefixes (single declaration point)', () => {
  it('every host carries the built-in plan directory exemption', () => {
    for (const host of ['openclaw', 'codex', 'workbuddy'] as const) {
      expect(defaultExemptPrefixes(host)).toEqual(expect.arrayContaining([...BUILTIN_EXEMPT_PREFIXES]));
    }
    expect(BUILTIN_EXEMPT_PREFIXES).toContain('.principles/modes/');
    expect(BUILTIN_EXEMPT_PREFIXES).not.toContain('.principles/plans/');
  });

  it('OpenClaw additionally exempts its own memory/state surfaces; Codex and WorkBuddy add nothing', () => {
    expect(defaultExemptPrefixes('openclaw')).toEqual(
      expect.arrayContaining(['memory/', 'MEMORY.md', '.state/', '.principles/']),
    );
    expect(defaultExemptPrefixes('codex')).toEqual([...BUILTIN_EXEMPT_PREFIXES]);
    expect(defaultExemptPrefixes('workbuddy')).toEqual([...BUILTIN_EXEMPT_PREFIXES]);
  });

  it('returns a fresh copy so a caller cannot mutate the declaration', () => {
    const first = [...defaultExemptPrefixes('openclaw')];
    (defaultExemptPrefixes('openclaw') as string[]).push('mutated/');
    expect(defaultExemptPrefixes('openclaw')).toEqual(first);
  });
});

describe('rulePolicyHostCapabilities turn-end pushback bit', () => {
  it('is true only for OpenClaw', () => {
    expect(rulePolicyHostCapabilities('openclaw').hasTurnEndPushback).toBe(true);
    expect(rulePolicyHostCapabilities('codex').hasTurnEndPushback).toBe(false);
    expect(rulePolicyHostCapabilities('workbuddy').hasTurnEndPushback).toBe(false);
  });
});
