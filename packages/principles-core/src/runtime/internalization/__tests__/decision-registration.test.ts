import { describe, expect, it } from 'vitest';
import { decisionRegistrationSchema, normalizeDecisionRegistration } from '../rule-policy/decision-registration.js';
import cases from './decision-registration.cases.json';

describe('decision registration at the untrusted wire boundary', () => {
  for (const example of cases.examples) {
    it(example.id, () => {
      const outcome = normalizeDecisionRegistration(example.input, {
        projectRoot: process.cwd(), platform: process.platform, requiredCustomCheckIds: example.requiredCustomCheckIds,
      });
      expect(outcome.ok).toBe(example.expectV2 ?? false);
      if (outcome.ok) expect(outcome.declaration).toEqual(example.expectedV2);
    });
  }

  it('projects canonical fields and never requests host identity', () => {
    expect(decisionRegistrationSchema.properties).not.toHaveProperty('sessionId');
    expect(decisionRegistrationSchema.properties.compare.required).toEqual(['options', 'choice', 'givenUp']);
    expect(decisionRegistrationSchema.properties).toHaveProperty('verify.properties.checks.items.properties.result.enum',
      ['pass', 'fail', 'not_run']);
  });

  it('rejects duplicate principleId values (including trimmed duplicates)', () => {
    const outcome = normalizeDecisionRegistration({
      situation: 'substantial',
      decision: 'Proceed with scoped change after reviewing callers.',
      scope: { inScope: ['src/a.ts'], outOfScope: ['src/b.ts'] },
      principles: [{ principleId: 'P-1' }, { principleId: ' P-1 ' }],
    }, { projectRoot: process.cwd(), platform: process.platform, requiredCustomCheckIds: undefined });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]?.path).toBe('principles');
  });

  it('rejects whitespace-only decision', () => {
    const outcome = normalizeDecisionRegistration({
      situation: 'substantial',
      decision: '            ',
      scope: { inScope: ['src/a.ts'], outOfScope: ['src/b.ts'] },
    }, { projectRoot: process.cwd(), platform: process.platform, requiredCustomCheckIds: undefined });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.errors[0]?.path).toBe('decision');
  });

  it('rejects nested dangerous keys anywhere in input', () => {
    const ctx = { projectRoot: process.cwd(), platform: process.platform, requiredCustomCheckIds: undefined };
    const withProto = JSON.parse(
      '{"situation":"substantial","decision":"Valid decision text.","scope":{"inScope":["src/a.ts"],"outOfScope":["x"],"__proto__":{"polluted":true}}}',
    ) as unknown;
    const withConstructor = {
      situation: 'substantial',
      decision: 'Valid decision text.',
      compare: { options: ['a', 'b'], choice: 'a', givenUp: 'b', constructor: { bad: true } },
    };
    const withPrototype = {
      situation: 'substantial',
      decision: 'Valid decision text.',
      scope: { inScope: ['src/a.ts'], outOfScope: ['x'] },
      answers: [{ act: 'scope', id: 'c1', answer: 'ok', prototype: {} }],
    };
    const withPrincipleProto = JSON.parse(
      '{"situation":"substantial","decision":"Valid decision text.","scope":{"inScope":["src/a.ts"],"outOfScope":["x"]},"principles":[{"principleId":"P-1","__proto__":{"x":1}}]}',
    ) as unknown;
    for (const payload of [withProto, withConstructor, withPrototype, withPrincipleProto]) {
      expect(normalizeDecisionRegistration(payload, ctx).ok).toBe(false);
    }
  });
});
