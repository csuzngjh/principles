import { describe, expect, it } from 'vitest';
import { validPolicyArtifact } from './policy-artifact-test-fixture.js';
import {
  policyEnforcementConstraintOf,
  validateRulePolicyArtifactContent,
} from '../rule-policy/policy-artifact.js';
import {
  checkPolicyEnforcementCompatibility,
  policyEvaluationPointOf,
  validatePolicyEnforcement,
  validatePolicyEnforcementFor,
  validateRulePolicyV2,
  type EnforcementStart,
  type PolicyEnforcementHost,
} from '../rule-policy/rule-policy.js';

/** The proven capability table of the three production hosts (host-runtime `rulePolicyHostCapabilities`). */
const HOSTS: Readonly<Record<'codex' | 'openclaw' | 'workbuddy', PolicyEnforcementHost>> = Object.freeze({
  codex: { hasAdvisoryChannel: true, hasTurnEndPushback: false },
  openclaw: { hasAdvisoryChannel: false, hasTurnEndPushback: true },
  workbuddy: { hasAdvisoryChannel: false, hasTurnEndPushback: false },
});
const STARTS: readonly EnforcementStart[] = ['observe', 'remind', 'block', 'pushback'];
const APPLIES_TO = {
  tool_call: ['write'],
  turn_end: ['turn_end'],
  mixed: ['write', 'turn_end'],
} as const;

function expectedRefusal(evaluationPoint: keyof typeof APPLIES_TO, start: EnforcementStart, host: PolicyEnforcementHost): 'incompatible_enforcement' | 'host_capability_unavailable' | 'policy_kind_not_evaluable' | null {
  if (evaluationPoint === 'mixed') return 'policy_kind_not_evaluable';
  if (evaluationPoint === 'tool_call') {
    if (start === 'pushback') return 'incompatible_enforcement';
    if (start === 'remind' && !host.hasAdvisoryChannel) return 'host_capability_unavailable';
    return null;
  }
  if (start === 'remind' || start === 'block') return 'incompatible_enforcement';
  if (start === 'pushback' && !host.hasTurnEndPushback) return 'host_capability_unavailable';
  return null;
}

describe('policyEvaluationPointOf', () => {
  it('separates tool calls, exact turn_end and the mixed combination', () => {
    expect(policyEvaluationPointOf(['write'])).toBe('tool_call');
    expect(policyEvaluationPointOf(['execute', 'agent'])).toBe('tool_call');
    expect(policyEvaluationPointOf(['turn_end'])).toBe('turn_end');
    expect(policyEvaluationPointOf(['turn_end', 'write'])).toBe('mixed');
  });
});

describe('checkPolicyEnforcementCompatibility — three hosts × three evaluation points × four starts', () => {
  for (const [hostName, host] of Object.entries(HOSTS) as [keyof typeof HOSTS, PolicyEnforcementHost][]) {
    for (const evaluationPoint of ['tool_call', 'turn_end', 'mixed'] as const) {
      for (const start of STARTS) {
        it(`${hostName} · ${evaluationPoint} · ${start}`, () => {
          const result = checkPolicyEnforcementCompatibility(start, APPLIES_TO[evaluationPoint], host);
          const expected = expectedRefusal(evaluationPoint, start, host);
          if (expected === null) {
            expect(result).toEqual({ ok: true });
            return;
          }
          expect(result).toMatchObject({ ok: false, reason: expected, field: 'enforcement.start' });
          if (!result.ok) {
            expect(typeof result.message).toBe('string');
            expect(result.message.length).toBeGreaterThan(0);
          }
        });
      }
    }
  }

  it('offers exactly the starts that pass the same judgement', () => {
    const hosts = Object.values(HOSTS);
    for (const evaluationPoint of ['tool_call', 'turn_end', 'mixed'] as const) {
      for (const host of hosts) {
        for (const start of STARTS) {
          const result = checkPolicyEnforcementCompatibility(start, APPLIES_TO[evaluationPoint], host);
          if (result.ok) continue;
          const again = result.allowedStarts.map((candidate) => checkPolicyEnforcementCompatibility(candidate, APPLIES_TO[evaluationPoint], host).ok);
          expect(again, `${evaluationPoint} ${start} ${JSON.stringify(host)}`).not.toContain(false);
        }
      }
    }
  });

  it('narrows the choice to what the host can deliver', () => {
    expect(checkPolicyEnforcementCompatibility('remind', APPLIES_TO.tool_call, HOSTS.openclaw)).toMatchObject({
      ok: false, reason: 'host_capability_unavailable', allowedStarts: ['observe', 'block'],
    });
    expect(checkPolicyEnforcementCompatibility('pushback', APPLIES_TO.turn_end, HOSTS.codex)).toMatchObject({
      ok: false, reason: 'host_capability_unavailable', allowedStarts: ['observe'],
    });
    expect(checkPolicyEnforcementCompatibility('block', APPLIES_TO.turn_end, HOSTS.openclaw)).toMatchObject({
      ok: false, reason: 'incompatible_enforcement', allowedStarts: ['observe', 'pushback'],
    });
    expect(checkPolicyEnforcementCompatibility('pushback', APPLIES_TO.tool_call, HOSTS.codex)).toMatchObject({
      ok: false, reason: 'incompatible_enforcement', allowedStarts: ['observe', 'remind', 'block'],
    });
    expect(checkPolicyEnforcementCompatibility('observe', APPLIES_TO.mixed, HOSTS.openclaw)).toMatchObject({
      ok: false, reason: 'policy_kind_not_evaluable', allowedStarts: [],
    });
  });

  it('judges only the evaluation point when no host is known', () => {
    expect(checkPolicyEnforcementCompatibility('remind', APPLIES_TO.tool_call)).toEqual({ ok: true });
    expect(checkPolicyEnforcementCompatibility('pushback', APPLIES_TO.turn_end)).toEqual({ ok: true });
    expect(checkPolicyEnforcementCompatibility('block', APPLIES_TO.turn_end)).toMatchObject({ ok: false, reason: 'incompatible_enforcement' });
    expect(checkPolicyEnforcementCompatibility('pushback', APPLIES_TO.tool_call)).toMatchObject({ ok: false, reason: 'incompatible_enforcement' });
  });
});

describe('the definition validator shares the evaluation-point rule', () => {
  const policyWith = (appliesTo: readonly string[], start: EnforcementStart) => {
    const artifact = validPolicyArtifact();
    const policy = artifact.rulePolicy as Record<string, unknown>;
    return { ...policy, appliesTo, trigger: { fact: 'turn.hasWrites' }, suggestedEnforcement: { start, escalateAfterReminders: null, waiverQuota: 0 } };
  };

  it.each(['remind', 'block'] as const)('keeps refusing %s after the turn has ended, with the historical message', (start) => {
    const result = validateRulePolicyV2(policyWith(['turn_end'], start));
    expect(result).toMatchObject({ ok: false, errors: [{ path: 'suggestedEnforcement.start', message: 'must be "observe" or "pushback" when appliesTo includes "turn_end"' }] });
  });

  it('keeps refusing pushback away from exact turn_end, with the historical message', () => {
    const message = '"pushback" is only valid when appliesTo is exactly ["turn_end"]';
    expect(validateRulePolicyV2(policyWith(['write'], 'pushback'))).toMatchObject({ ok: false, errors: [{ path: 'suggestedEnforcement.start', message }] });
    expect(validateRulePolicyV2(policyWith(['write', 'turn_end'], 'pushback'))).toMatchObject({ ok: false, errors: [{ path: 'suggestedEnforcement.start', message }] });
  });

  it('does not newly reject a definition the admission stage already owns (mixed + observe stays schema-valid)', () => {
    expect(validateRulePolicyV2(policyWith(['write', 'turn_end'], 'observe')).ok).toBe(true);
    expect(checkPolicyEnforcementCompatibility('observe', APPLIES_TO.mixed, HOSTS.codex)).toMatchObject({ ok: false, reason: 'policy_kind_not_evaluable' });
  });
});

describe('the two readers: shape-only for stored rows, bound for Owner decisions', () => {
  const turnEndBlock = { start: 'block', escalateAfterReminders: null, waiverQuota: 0 };

  it('the shape-only reader keeps accepting a stored turn_end + block row (D02 root cause, by design for readers)', () => {
    expect(validatePolicyEnforcement(turnEndBlock)).toMatchObject({ ok: true, enforcement: turnEndBlock });
  });

  it('the Owner reader refuses the same value for a turn_end policy', () => {
    const result = validatePolicyEnforcementFor(turnEndBlock, { appliesTo: APPLIES_TO.turn_end }, HOSTS.openclaw);
    expect(result).toMatchObject({
      ok: false,
      refusal: { reason: 'incompatible_enforcement', errors: [], allowedStarts: ['observe', 'pushback'] },
    });
  });

  it('the Owner reader refuses a start the host cannot deliver', () => {
    const remind = { start: 'remind', escalateAfterReminders: null, waiverQuota: 0 };
    expect(validatePolicyEnforcementFor(remind, { appliesTo: APPLIES_TO.tool_call }, HOSTS.openclaw)).toMatchObject({
      ok: false,
      refusal: { reason: 'host_capability_unavailable', allowedStarts: ['observe', 'block'] },
    });
    expect(validatePolicyEnforcementFor(remind, { appliesTo: APPLIES_TO.tool_call }, HOSTS.codex)).toMatchObject({ ok: true });
  });

  it('reports a malformed value as enforcement_invalid with its field errors', () => {
    const result = validatePolicyEnforcementFor({ start: 'block', escalateAfterReminders: 2, waiverQuota: 0 }, { appliesTo: APPLIES_TO.tool_call }, HOSTS.codex);
    expect(result).toMatchObject({
      ok: false,
      refusal: { reason: 'enforcement_invalid', allowedStarts: [], errors: [{ path: 'escalateAfterReminders' }] },
    });
  });
});

describe('policyEnforcementConstraintOf', () => {
  it('reads the evaluation point and the sealed host capabilities from a valid artifact', () => {
    expect(policyEnforcementConstraintOf(validPolicyArtifact())).toEqual({
      appliesTo: ['write'],
      evaluationPoint: 'tool_call',
      host: { hasAdvisoryChannel: true, hasTurnEndPushback: false },
    });
  });

  it('treats an undeclared capability as not proven', () => {
    const artifact = validPolicyArtifact({ inputContract: {} });
    expect(policyEnforcementConstraintOf(artifact)).toMatchObject({ host: { hasAdvisoryChannel: false, hasTurnEndPushback: false } });
  });

  it('returns null when the artifact carries no readable RulePolicyV2 — the gate refuses it as well', () => {
    expect(policyEnforcementConstraintOf({ rulePolicy: { version: 2 } })).toBeNull();
    expect(policyEnforcementConstraintOf({ rulePolicy: { ruleId: 'R1' } })).toBeNull();
    expect(policyEnforcementConstraintOf(null)).toBeNull();
    expect(validateRulePolicyArtifactContent(validPolicyArtifact()).ok).toBe(true);
  });

  it('does not depend on the rest of the envelope: activation tests and stored artifacts carry the policy alone', () => {
    const artifact = validPolicyArtifact();
    expect(policyEnforcementConstraintOf({ rulePolicy: artifact.rulePolicy })).toMatchObject({
      appliesTo: ['write'],
      evaluationPoint: 'tool_call',
    });
  });
});
