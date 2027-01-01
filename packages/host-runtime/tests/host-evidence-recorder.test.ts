import { describe, expect, it } from 'vitest';
import {
  resolveHostEvidenceOccurredAt,
  recordHostEnforcementEvidence,
  type HostEvidenceAdapterProfile,
} from '../src/host-evidence-recorder.js';

const TEST_PROFILE: HostEvidenceAdapterProfile = {
  hostKind: 'codex',
  sourceKind: 'codex_pd_hook_event_log',
  sourceLocatorPrefix: 'codex-pd-hook-event-log',
  adapterVersion: 'test-adapter@1',
  capabilityDeclarations: () => [],
  appendDegradedLabel: 'codex',
  promptSkippedLabel: 'codex prompt delivery',
  enforcementSkippedLabel: 'codex deny chain',
};

describe('host-evidence-recorder', () => {
  describe('resolveHostEvidenceOccurredAt', () => {
    it('returns undefined when raw timestamp is absent or invalid', () => {
      expect(resolveHostEvidenceOccurredAt(undefined, '2027-01-01T00:05:00.000Z')).toBeUndefined();
      expect(resolveHostEvidenceOccurredAt('not-a-date', '2027-01-01T00:05:00.000Z')).toBeUndefined();
    });

    it('normalizes valid timestamps that precede or equal recordedAt', () => {
      expect(resolveHostEvidenceOccurredAt('2027-01-01T00:01:00Z', '2027-01-01T00:05:00.000Z'))
        .toBe('2027-01-01T00:01:00.000Z');
    });

    it('clamps future timestamps to recordedAt so occurredAt never exceeds recordedAt', () => {
      expect(resolveHostEvidenceOccurredAt('2027-01-01T00:10:00.000Z', '2027-01-01T00:05:00.000Z'))
        .toBe('2027-01-01T00:05:00.000Z');
    });
  });

  describe('recordHostEnforcementEvidence guards', () => {
    it('skips cleanly and emits missingAttributionInfo when attribution is absent', () => {
      const infos: string[] = [];
      const warns: string[] = [];
      recordHostEnforcementEvidence({
        profile: TEST_PROFILE,
        workspaceDir: '/nonexistent',
        toolCallId: 'call-1',
        toolName: 'exec',
        action: 'tool_blocked',
        enforcementBoundary: 'test_boundary',
        actionSummary: 'exec denied',
        resultSummary: 'denied',
        observationSummary: 'denied exec',
        info: (m) => infos.push(m),
        warn: (m) => warns.push(m),
        missingAttributionInfo: '[PD:Evidence] skipped: missing attribution',
        missingToolCallIdWarn: '[PD:Evidence] skipped: missing toolCallId',
      });
      expect(infos).toEqual(['[PD:Evidence] skipped: missing attribution']);
      expect(warns).toEqual([]);
    });

    it('skips cleanly and emits missingToolCallIdWarn when toolCallId is blank', () => {
      const warns: string[] = [];
      recordHostEnforcementEvidence({
        profile: TEST_PROFILE,
        workspaceDir: '/nonexistent',
        toolCallId: '   ',
        toolName: 'exec',
        activationId: 'act-1',
        principleId: 'p-1',
        action: 'tool_blocked',
        enforcementBoundary: 'test_boundary',
        actionSummary: 'exec denied',
        resultSummary: 'denied',
        observationSummary: 'denied exec',
        warn: (m) => warns.push(m),
        missingToolCallIdWarn: '[PD:Evidence] skipped: missing toolCallId',
      });
      expect(warns).toEqual(['[PD:Evidence] skipped: missing toolCallId']);
    });
  });
});
