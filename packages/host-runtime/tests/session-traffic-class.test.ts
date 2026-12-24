import { describe, expect, it } from 'vitest';
import { classifySessionTraffic } from '../src/session-traffic-class.js';

describe('classifySessionTraffic (PRI-1371)', () => {
  it('buckets openclaw internal-session-effects keys as internal', () => {
    expect(classifySessionTraffic('openclaw', 'internal-session-effects-agent_context-abc')).toBe('internal');
  });

  it('does not fuzzy-match internal prefixes', () => {
    expect(classifySessionTraffic('openclaw', 'internal-session-other-1')).toBe('non_internal');
    expect(classifySessionTraffic('openclaw', 'internal-session-effects')).toBe('non_internal');
  });

  it('only classifies internal for openclaw', () => {
    expect(classifySessionTraffic('codex', 'internal-session-effects-x')).toBe('non_internal');
    expect(classifySessionTraffic('workbuddy', 'internal-session-effects-x')).toBe('non_internal');
  });

  it('buckets probe prefixes as probe', () => {
    for (const id of ['pd-smoke-1', 'pd-e2e-run', 'pd-post', 'pd-post-2026', 'session-e2e-42']) {
      expect(classifySessionTraffic('openclaw', id)).toBe('probe');
      expect(classifySessionTraffic('codex', id)).toBe('probe');
    }
  });

  it('buckets ordinary ids as non_internal', () => {
    expect(classifySessionTraffic('openclaw', 'agent:main:dashboard:8a90909f')).toBe('non_internal');
    expect(classifySessionTraffic('codex', 'rollout-123')).toBe('non_internal');
  });

  it('fails closed on missing or non-string ids', () => {
    expect(classifySessionTraffic('openclaw', '')).toBe('unknown');
    expect(classifySessionTraffic('openclaw', null)).toBe('unknown');
    expect(classifySessionTraffic('openclaw', undefined)).toBe('unknown');
    expect(classifySessionTraffic('openclaw', 42)).toBe('unknown');
  });
});
