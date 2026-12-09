/**
 * RuleHost gate x RulePolicyV2, property tests (SPEC-PD-RULE-POLICY-001 design.md §13).
 *
 * Property 15: shadow and challenger policies never change the live decision or advisory.
 * Property 16: a policy artifact is enforced if and only if neither the artifact nor the
 *              Owner's enforcement was altered; every rejection is a fault with reason + nextAction,
 *              and the RuleCode runtime is never started for a policy rule.
 *
 * Real state.db rows and the production gate run on every case; `fast-check` resolves from the
 * hoisted workspace root (see session-write-targets.property.test.ts).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HostEventResult } from '@principles/core/host';
import { FACT_CATALOG_VERSION } from '@principles/core/runtime/internalization/rule-policy-gate';
import { createProductionRuleHostGate } from '../src/production-rulehost-gate.js';
import type { RuleBatchEvaluation, RuleImplementationRuntime } from '../src/rule-implementation-runtime.js';
import {
  createWorkspace,
  declareVerify,
  removeWorkspace,
  seedPolicy,
  tamperArtifactByte,
  writeEvent,
  type EnforcementSeed,
  type PolicySeed,
  type SeedAction,
  type Workspace,
} from './helpers/rule-policy-gate-fixture.js';

const NUM_RUNS = 100;
const TIMEOUT_MS = 120_000;
const TRUSTED_PD = '/opt/pd-test/bin/pd';

interface Gated {
  gate: ReturnType<typeof createProductionRuleHostGate>;
  runtimeBatches: () => number;
}

function gateFor(workspace: Workspace): Gated {
  let batches = 0;
  const implementationRuntime: RuleImplementationRuntime = {
    evaluateBatch(rules): RuleBatchEvaluation {
      batches += 1;
      return { ok: true, results: rules.map(() => ({ ok: true, result: { decision: 'allow', matched: false, reason: 'ok' } })) };
    },
  };
  const gate = createProductionRuleHostGate({
    hostKind: 'codex',
    projectDir: workspace.project,
    implementationRuntime,
    rulePolicy: { pdBinary: { bin: 'pd', trusted: [TRUSTED_PD], source: 'path_lookup' } },
  });
  return { gate, runtimeBatches: () => batches };
}

function advisoryOf(result: HostEventResult): string | undefined {
  const advisory = result.metadata?.advisory;
  return typeof advisory === 'string' ? advisory : undefined;
}

function faultsOf(result: HostEventResult): { kind: unknown; reason: unknown; nextAction: unknown }[] {
  const faults: unknown = result.metadata?.evaluationFaults;
  if (!Array.isArray(faults)) return [];
  return faults.map((fault: unknown) => ({
    kind: typeof fault === 'object' && fault !== null ? Reflect.get(fault, 'kind') : undefined,
    reason: typeof fault === 'object' && fault !== null ? Reflect.get(fault, 'reason') : undefined,
    nextAction: typeof fault === 'object' && fault !== null ? Reflect.get(fault, 'nextAction') : undefined,
  }));
}

// ---------------------------------------------------------------------------------------------
// Property 15
// ---------------------------------------------------------------------------------------------

type Mode = 'live' | 'shadow' | 'challenger';
const ACTION_OF: Record<Mode, SeedAction> = {
  live: 'code_tool_hook_live_activate',
  shadow: 'code_tool_hook_shadow_activate',
  challenger: 'code_tool_hook_challenger_activate',
};

interface PolicySpec {
  mode: Mode;
  enforcement: EnforcementSeed;
}

/** Escalation only makes sense when the rule starts as a reminder. */
const enforcementArb: fc.Arbitrary<EnforcementSeed> = fc.oneof(
  fc.record({ start: fc.constantFrom('observe' as const, 'block' as const), escalateAfterReminders: fc.constant(null), waiverQuota: fc.integer({ min: 0, max: 2 }) }),
  fc.record({ start: fc.constant('remind' as const), escalateAfterReminders: fc.constantFrom(null, 1, 2), waiverQuota: fc.integer({ min: 0, max: 2 }) }),
);
const specArb: fc.Arbitrary<PolicySpec> = fc.record({
  mode: fc.constantFrom<Mode>('live', 'shadow', 'challenger'),
  enforcement: enforcementArb,
});

interface Scenario {
  specs: PolicySpec[];
  declared: boolean;
  calls: number;
}

interface Outcome {
  decision: string;
  reason: string | undefined;
  advisory: string | undefined;
  ruleId: unknown;
  evaluatedLiveRules: unknown;
}

/** Arms `specs` (original index = rule id, so a subset keeps its ids) and drives the real gate. */
async function judge(input: { specs: readonly { index: number; spec: PolicySpec }[]; declared: boolean; calls: number }): Promise<Outcome[]> {
  const scrub = (text: string | undefined, gov: string): string | undefined => text?.split(gov).join('<workspace>');
  const workspace = createWorkspace();
  try {
    for (const { index, spec } of input.specs) {
      await seedPolicy(workspace.connection, {
        ruleId: `rule-${index}`,
        action: ACTION_OF[spec.mode],
        enforcement: spec.enforcement,
        label: `Label number ${index} text`,
      });
    }
    if (input.declared) declareVerify(workspace);
    const { gate } = gateFor(workspace);
    const outcomes: Outcome[] = [];
    for (let call = 0; call < input.calls; call += 1) {
      const result = await gate(writeEvent(workspace));
      outcomes.push({
        decision: result.decision,
        reason: scrub(result.reason, workspace.gov),
        advisory: scrub(advisoryOf(result), workspace.gov),
        ruleId: result.metadata?.ruleId,
        evaluatedLiveRules: result.metadata?.evaluatedLiveRules,
      });
    }
    return outcomes;
  } finally {
    removeWorkspace(workspace);
  }
}

describe('Property 15: shadow and challenger policies never affect live', () => {
  // Feature: rule-policy-precondition-evidence, Property 15: shadow 与挑战者不影响 live
  // **Validates: Requirements 10.13, 17.5**
  it('the gate result equals the one computed from the live subset alone', async () => {
    const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
      specs: fc.array(specArb, { minLength: 1, maxLength: 5 }),
      declared: fc.boolean(),
      calls: fc.integer({ min: 1, max: 3 }),
    });
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ specs, declared, calls }) => {
        const indexed = specs.map((spec, index) => ({ index, spec }));
        const everything = await judge({ specs: indexed, declared, calls });
        const liveOnly = await judge({ specs: indexed.filter(({ spec }) => spec.mode === 'live'), declared, calls });
        expect(everything.map(({ decision, reason, advisory, ruleId }) => ({ decision, reason, advisory, ruleId })))
          .toEqual(liveOnly.map(({ decision, reason, advisory, ruleId }) => ({ decision, reason, advisory, ruleId })));
        expect(everything.map(({ evaluatedLiveRules }) => evaluatedLiveRules)).toEqual(liveOnly.map(({ evaluatedLiveRules }) => evaluatedLiveRules));
        // The advisory never names a shadow or challenger policy.
        const nonLive = indexed.filter(({ spec }) => spec.mode !== 'live').map(({ index }) => `Label number ${index} text`);
        for (const { advisory } of everything) {
          for (const label of nonLive) expect(advisory ?? '').not.toContain(label);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  }, TIMEOUT_MS);
});

// ---------------------------------------------------------------------------------------------
// Property 16
// ---------------------------------------------------------------------------------------------

type Mutation =
  | { kind: 'none' }
  | { kind: 'byte'; position: number; replacement: string }
  | { kind: 'drop_rule_policy' }
  | { kind: 'invalid_policy' }
  | { kind: 'catalog_newer'; version: number }
  | { kind: 'drop_enforcement' }
  | { kind: 'drop_approval' };

const mutationArb: fc.Arbitrary<Mutation> = fc.oneof(
  fc.constant<Mutation>({ kind: 'none' }),
  fc.record({ kind: fc.constant('byte' as const), position: fc.nat(), replacement: fc.integer({ min: 0x20, max: 0x7e }).map((code) => String.fromCharCode(code)) }),
  fc.constant<Mutation>({ kind: 'drop_rule_policy' }),
  fc.constant<Mutation>({ kind: 'invalid_policy' }),
  fc.record({ kind: fc.constant('catalog_newer' as const), version: fc.integer({ min: FACT_CATALOG_VERSION + 1, max: FACT_CATALOG_VERSION + 49 }) }),
  fc.constant<Mutation>({ kind: 'drop_enforcement' }),
  fc.constant<Mutation>({ kind: 'drop_approval' }),
);

function without(content: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(content).filter(([name]) => name !== key));
}

/** Mutations that happen BEFORE the Owner approves (so the digest still verifies) are seed options. */
function seedOverrides(mutation: Mutation): Pick<PolicySeed, 'rewriteContent' | 'factCatalogVersion' | 'omitApproval'> & { dropEnforcement: boolean } {
  const none = { dropEnforcement: false };
  switch (mutation.kind) {
    case 'drop_rule_policy': return { ...none, rewriteContent: (content) => without(content, 'rulePolicy') };
    case 'invalid_policy': return { ...none, rewriteContent: (content) => ({ ...content, rulePolicy: { ...Object(content.rulePolicy), version: 99 } }) };
    case 'catalog_newer': return { ...none, factCatalogVersion: mutation.version };
    case 'drop_enforcement': return { dropEnforcement: true };
    case 'drop_approval': return { ...none, omitApproval: true };
    case 'none':
    case 'byte': return none;
  }
}
describe('Property 16: policy artifact integrity', () => {
  // Feature: rule-policy-precondition-evidence, Property 16: policy 产物完整性
  // **Validates: Requirements 10.14**
  it('enforces a policy iff neither artifact nor enforcement was mutated; every rejection is a fault with reason + nextAction', async () => {
    const seedArb = fc.record({
      label: fc.constantFrom('Verify before editing', 'Check the tests first', 'Read the file before writing'),
      enforcement: enforcementArb,
      mutation: mutationArb,
    });
    await fc.assert(
      fc.asyncProperty(seedArb, async ({ label, enforcement, mutation }) => {
        const workspace = createWorkspace();
        try {
          const ruleId = 'rule-integrity';
          const { dropEnforcement, ...overrides } = seedOverrides(mutation);
          await seedPolicy(workspace.connection, { ruleId, action: ACTION_OF.live, enforcement: dropEnforcement ? null : enforcement, label, ...overrides });
          if (mutation.kind === 'byte') tamperArtifactByte(workspace.connection, ruleId, mutation);
          const { gate, runtimeBatches } = gateFor(workspace);
          const result = await gate(writeEvent(workspace));
          const enforced = result.metadata?.policyEvaluated === true;
          const faults = faultsOf(result);

          expect(runtimeBatches(), 'a policy rule never starts the RuleCode runtime').toBe(0);
          expect(enforced).toBe(mutation.kind === 'none');
          if (mutation.kind === 'none') {
            expect(faults).toEqual([]);
            expect(workspace.ledger.listDecisionsForSession(workspace.project, 'policy-session-1', 10)).toHaveLength(1);
          } else {
            expect(result.decision).toBe('allow');
            expect(faults.length).toBeGreaterThan(0);
            for (const fault of faults) {
              expect(fault.kind).toBe('skipped');
              expect(typeof fault.reason === 'string' && fault.reason.length > 0).toBe(true);
              expect(typeof fault.nextAction === 'string' && fault.nextAction.length > 0).toBe(true);
            }
            expect(workspace.ledger.listDecisionsForSession(workspace.project, 'policy-session-1', 10)).toHaveLength(0);
            expect(result.warnings?.join('\n') ?? '').toContain('nextAction=');
          }
        } finally {
          removeWorkspace(workspace);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  }, TIMEOUT_MS);
});
