import { describe, expect, it } from 'vitest';
import { validateIntentSummary } from '../validators/intent-doc.js';

describe('validateIntentSummary (INTENT-ACTIVATION-V2 §4.6)', () => {
  const baseSummary = {
    ok: true,
    found: true,
    flagEnabled: true,
    contentReadiness: 'incomplete',
    usableSectionCount: 2,
    totalSectionCount: 5,
    warnings: [],
    sectionStates: {
      why: 'authored',
      desiredOutcome: 'placeholder',
      nonNegotiables: 'authored',
      stopEscalation: 'missing',
      currentStrategicFocus: 'missing',
    },
  };

  it('preserves valid workspaceName, telemetry, and injectionPreview fields', () => {
    const validated = validateIntentSummary({
      ...baseSummary,
      workspaceName: 'my-workspace',
      telemetry: {
        windowDays: 7,
        telemetryStatus: 'available',
        auditStatus: 'available',
        injectionsTotal: 12,
        injectionsByHost: { openclaw: 7, codex: 3, workbuddy: 2 },
        auditAligned: 4,
        auditDrifted: 1,
        auditNotApplicable: 0,
        auditUncertain: 2,
      },
      injectionPreview: {
        text: '<intent_anchor>\n...\n</intent_anchor>',
        estimatedTokens: 10,
        effectiveLang: 'zh-CN',
        effectiveFile: '.principles/INTENT.zh-CN.md',
        observedHosts: ['openclaw', 'codex', 'workbuddy'],
      },
    });
    expect(validated).not.toBeNull();
    expect(validated?.workspaceName).toBe('my-workspace');
    expect(validated?.telemetry?.injectionsTotal).toBe(12);
    expect(validated?.telemetry?.auditDrifted).toBe(1);
    expect(validated?.injectionPreview?.observedHosts).toEqual(['openclaw', 'codex', 'workbuddy']);
  });

  it('fails loud on malformed telemetry status or observedHosts', () => {
    expect(validateIntentSummary({
      ...baseSummary,
      telemetry: {
        windowDays: 7,
        telemetryStatus: 'bogus_status',
        auditStatus: 'available',
        injectionsTotal: 0,
        injectionsByHost: { openclaw: 0, codex: 0, workbuddy: 0 },
        auditAligned: 0,
        auditDrifted: 0,
        auditNotApplicable: 0,
        auditUncertain: 0,
      },
    })).toBeNull();

    expect(validateIntentSummary({
      ...baseSummary,
      injectionPreview: {
        text: '',
        estimatedTokens: 0,
        effectiveLang: 'zh-CN',
        effectiveFile: '.principles/INTENT.zh-CN.md',
        observedHosts: ['unknown_host'],
      },
    })).toBeNull();
  });
});
