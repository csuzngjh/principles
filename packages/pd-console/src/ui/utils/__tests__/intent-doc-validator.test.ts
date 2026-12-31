import { describe, expect, it } from 'vitest';
import {
  validateIntentDraft,
  validateIntentEscalateRulehost,
  validateIntentProposals,
  validateIntentSummary,
} from '../validators/intent-doc.js';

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

  it('validates Phase 2 draft, proposals, cooldown, and escalation payloads', () => {
    expect(validateIntentDraft({
      sections: { why: 'w', nonNegotiables: 'n' },
      source: 'template_fallback',
      usedActivePrincipleCount: 2,
      usedPainSummaryCount: 1,
      warnings: ['llm_needs_setup'],
    })?.source).toBe('template_fallback');

    expect(validateIntentProposals({
      proposals: [{
        proposalId: 'ip-1',
        layer: 'slow_charter',
        sectionKey: 'nonNegotiables',
        triggerKind: 'explicit_command',
        fingerprint: 'fp',
        proposedText: 'Never skip checks',
        distinctSessionCount: 1,
        conflictsWithExisting: true,
        existingExcerpt: 'Always verify',
        status: 'pending',
        createdAt: '2026-12-31T00:00:00.000Z',
        resolvedAt: null,
        appliedVersionId: null,
      }],
      slowLayerCooldown: {
        active: true,
        daysAgo: 2,
        changedSections: ['nonNegotiables'],
        externalDiskDrift: false,
      },
    })?.proposals).toHaveLength(1);

    expect(validateIntentEscalateRulehost({
      ok: true,
      enqueued: true,
      taskId: 'intent_rh_abc',
    })?.enqueued).toBe(true);

    // rc-3 / rc-4 negative checks: non-string warnings & wrong-typed optionals fail loud
    expect(validateIntentDraft({
      sections: { why: 'w' },
      source: 'llm',
      usedActivePrincipleCount: 0,
      usedPainSummaryCount: 0,
      warnings: [123],
    })).toBeNull();

    expect(validateIntentEscalateRulehost({
      ok: true,
      enqueued: true,
      taskId: 42,
    })).toBeNull();
  });
});
