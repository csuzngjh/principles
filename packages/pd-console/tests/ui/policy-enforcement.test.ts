import { describe, expect, it } from 'vitest';
import {
  isRulePolicyArtifactContent,
  readSuggestedPolicyEnforcement,
  resolvePolicyEnforcementSelection,
} from '../../src/ui/pages/activation/policy-enforcement.js';

describe('resolvePolicyEnforcementSelection', () => {
  it('accepts observe and block with every waiver quota 0-3 and requires empty escalation', () => {
    for (const start of ['observe', 'block'] as const) {
      for (let quota = 0; quota <= 3; quota += 1) {
        expect(resolvePolicyEnforcementSelection({ start, escalateAfterReminders: '', waiverQuota: String(quota) })).toEqual({
          complete: true,
          enforcement: { start, escalateAfterReminders: null, waiverQuota: quota },
        });
      }
      for (const escalation of ['never', '1', '5']) {
        expect(resolvePolicyEnforcementSelection({ start, escalateAfterReminders: escalation, waiverQuota: '1' }).complete).toBe(false);
      }
    }
  });

  it('accepts remind with never or escalation counts 1-5 and every waiver quota 0-3', () => {
    for (const escalation of ['never', '1', '2', '3', '4', '5']) {
      for (let quota = 0; quota <= 3; quota += 1) {
        const result = resolvePolicyEnforcementSelection({ start: 'remind', escalateAfterReminders: escalation, waiverQuota: String(quota) });
        expect(result).toEqual({
          complete: true,
          enforcement: {
            start: 'remind',
            escalateAfterReminders: escalation === 'never' ? null : Number(escalation),
            waiverQuota: quota,
          },
        });
      }
    }
  });

  it('rejects incomplete or out-of-range selections without coercing them', () => {
    const invalid = [
      { start: '', escalateAfterReminders: '', waiverQuota: '1' },
      { start: 'watch', escalateAfterReminders: '', waiverQuota: '1' },
      { start: 'remind', escalateAfterReminders: '', waiverQuota: '1' },
      { start: 'remind', escalateAfterReminders: '0', waiverQuota: '1' },
      { start: 'remind', escalateAfterReminders: '6', waiverQuota: '1' },
      { start: 'remind', escalateAfterReminders: '1.5', waiverQuota: '1' },
      { start: 'observe', escalateAfterReminders: '', waiverQuota: '' },
      { start: 'observe', escalateAfterReminders: '', waiverQuota: '-1' },
      { start: 'observe', escalateAfterReminders: '', waiverQuota: '4' },
      { start: 'observe', escalateAfterReminders: '', waiverQuota: '1.5' },
    ];
    for (const input of invalid) {
      expect(resolvePolicyEnforcementSelection(input)).toEqual({ complete: false, enforcement: null });
    }
  });
});

describe('readSuggestedPolicyEnforcement', () => {
  it('reads only structurally valid RulePolicy v2 suggestions', () => {
    const content = { rulePolicy: { version: 2, suggestedEnforcement: { start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 } } };
    expect(isRulePolicyArtifactContent(content)).toBe(true);
    expect(readSuggestedPolicyEnforcement(content)).toEqual({ start: 'remind', escalateAfterReminders: 2, waiverQuota: 1 });
    expect(readSuggestedPolicyEnforcement({ rulePolicy: { version: 2, suggestedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 } } }))
      .toEqual({ start: 'observe', escalateAfterReminders: null, waiverQuota: 0 });
  });

  it('rejects malformed suggestions and non-remind escalation instead of guessing', () => {
    const invalid = [
      null,
      {},
      { rulePolicy: { version: 1, suggestedEnforcement: { start: 'remind', escalateAfterReminders: 1, waiverQuota: 1 } } },
      { rulePolicy: { version: 2, suggestedEnforcement: { start: 'watch', escalateAfterReminders: 1, waiverQuota: 1 } } },
      { rulePolicy: { version: 2, suggestedEnforcement: { start: 'remind', escalateAfterReminders: 0, waiverQuota: 1 } } },
      { rulePolicy: { version: 2, suggestedEnforcement: { start: 'remind', escalateAfterReminders: 6, waiverQuota: 1 } } },
      { rulePolicy: { version: 2, suggestedEnforcement: { start: 'observe', escalateAfterReminders: 1, waiverQuota: 1 } } },
      { rulePolicy: { version: 2, suggestedEnforcement: { start: 'block', escalateAfterReminders: null, waiverQuota: 4 } } },
    ];
    for (const content of invalid) {
      expect(readSuggestedPolicyEnforcement(content)).toBeNull();
    }
  });
});
