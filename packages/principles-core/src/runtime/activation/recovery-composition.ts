import { compileHardenedRuleEvaluator } from './production-gate-deps.js';
import { SYNTHETIC_TRUSTED_PD_BINARY, syntheticTrustedPdProbeCommand } from './recovery-control-surfaces.js';
import { createSyntheticRuleHostInput } from '../golden-trace.js';
import { mergeDecisions } from '../internalization/rule-host-evaluator.js';
import { validateRuleHostResult } from '../internalization/rule-host-validator.js';
import { createRuleHostHelpers } from '../internalization/rule-host-helpers.js';
import type { LoadedImplementation, RuleHostInput, RuleHostResult } from '../internalization/rule-host-contracts.js';
import { computeConservativeBehaviorFacts, UNAVAILABLE_RULE_CONTEXT, type RuleContextV2, type RuleHistoryWindow } from '../internalization/rule-context-v2.js';
import type { DesignGateFact } from '../internalization/design-gate-facts.js';
import type { ToolSemanticRegistry } from '../internalization/tool-semantic-registry.js';
import { validateRulePolicyArtifactContent } from '../internalization/rule-policy/policy-artifact.js';
import { evaluatePolicy, toRuleHostResult } from '../internalization/rule-policy/policy-evaluator.js';
import type { ExprFacts, HistoryOutcome } from '../internalization/rule-policy/rule-expression.js';
import type { ModeStateFact } from '../internalization/rule-context-v2.js';

/**
 * SPEC-RULECODE-HOST-PROMOTION-001 review round 3 (P1): "composition
 * verification" must execute through the PRODUCTION composition boundary —
 * every rule of the composed set (candidate + existing live) compiled by the
 * same hardened evaluator production replay uses, evaluated against the same
 * synthetic-input builder, and merged by the same `mergeDecisions` the
 * shared gate uses at runtime (any block / requireApproval / auto_correct
 * from ANY rule wins over allow). The previous approximation appended probe
 * cases to each artifact's own golden trace and validated artifacts one by
 * one — decision-equivalent for blockers, but it never exercised a merged
 * multi-rule execution; this module does.
 *
 * Evidence-layer boundary (do not blur): this is RULE-side verification for
 * the rule-interceptable (CLI/shell-channel) recovery probes ONLY. Console-
 * channel recovery controls never pass through the RuleHost gate — their
 * independence is structural and their real-world reachability is supplied
 * separately as target-environment evidence by the readiness caller.
 */
export interface RecoveryCompositionArtifact {
  artifactId: string;
  /** Direct source when the caller already parsed the artifact content. */
  implementationCode?: string;
  /** Raw artifact content; parsed here when implementationCode is absent. */
  contentJson?: string;
}

export interface RecoveryCompositionProbe {
  probeId: string;
  toolName: string;
  params: Readonly<Record<string, unknown>>;
}

export interface RecoveryCompositionInput {
  /** Candidate first, then existing live artifacts, in activation order. */
  artifacts: readonly RecoveryCompositionArtifact[];
  probes: readonly RecoveryCompositionProbe[];
  projectDir: string;
  toolSemantics?: ToolSemanticRegistry;
}

export type RecoveryCompositionResult =
  | { ok: true }
  | { ok: false; probeId: string; blockerArtifactId?: string; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseImplementationCode(artifact: RecoveryCompositionArtifact): string | null {
  if (typeof artifact.implementationCode === 'string' && artifact.implementationCode.trim().length > 0) return artifact.implementationCode;
  if (typeof artifact.contentJson === 'string') {
    try {
      const parsed: unknown = JSON.parse(artifact.contentJson);
      if (isRecord(parsed) && typeof parsed.implementationCode === 'string') {
        return parsed.implementationCode;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Synthetic control-safety scenarios, never production or historical approvals. */
function recoveryContexts(probeInput: RuleHostInput): readonly { name: string; context?: RuleContextV2 }[] {
  const target = probeInput.action.normalizedPath;
  const observedFilePath = 'src/recovery-composition-example.ts';
  const structuredObservedCalls = [
    { sequenceId: 1, toolName: 'read_file', canonicalKind: 'read' as const, normalizedPath: observedFilePath, paramsSummary: { file_path: observedFilePath }, outcome: 'success' as const, targetEvidence: 'structured_path' as const },
    { sequenceId: 2, toolName: 'write_file', canonicalKind: 'write' as const, normalizedPath: observedFilePath, paramsSummary: { file_path: observedFilePath }, outcome: 'success' as const, targetEvidence: 'structured_path' as const },
  ];
  const observedProbeCall = { sequenceId: 3, toolName: probeInput.action.toolName, canonicalKind: probeInput.action.canonicalKind ?? 'other', normalizedPath: target, paramsSummary: probeInput.action.paramsSummary, outcome: 'failure' as const, ...(probeInput.action.targetEvidence !== undefined ? { targetEvidence: probeInput.action.targetEvidence } : {}) };
  const shellObservedCalls = [...structuredObservedCalls, observedProbeCall];
  const unprovenObservedCalls = structuredObservedCalls.map((call) => {
    const { targetEvidence: _targetEvidence, ...withoutEvidence } = call;
    return withoutEvidence;
  });
  const histories: readonly { name: string; history: RuleHistoryWindow }[] = [
    { name: 'empty', history: { status: 'available', truncated: false, calls: [] } },
    { name: 'observed', history: { status: 'available', truncated: false, calls: structuredObservedCalls } },
    { name: 'observed-shell', history: { status: 'available', truncated: false, calls: shellObservedCalls } },
    { name: 'observed-unproven', history: { status: 'available', truncated: false, calls: unprovenObservedCalls } },
    { name: 'unavailable', history: UNAVAILABLE_RULE_CONTEXT.history },
  ];
  const base: DesignGateFact = {
    version: 1, sourceRef: 'system-counterfactual:recovery-control', revision: 1,
    requiresApproval: true, taskRef: 'recovery-task', specDigest: 'recovery-spec', scopeRef: 'recovery-scope',
    decisionTaskRef: 'recovery-task', decisionSpecDigest: 'recovery-spec', decisionScopeRef: 'recovery-scope',
    resolution: 'not_approved', revoked: false,
  };
  const facts: readonly { name: string; fact?: DesignGateFact }[] = [
    { name: 'missing' },
    { name: 'unknown', fact: { ...base, resolution: 'unknown', invalidationReason: 'source_unavailable' } },
    { name: 'not-approved', fact: base },
    { name: 'approved', fact: { ...base, resolution: 'approved' } },
    { name: 'not-required', fact: { ...base, requiresApproval: false, resolution: 'not_required' } },
    { name: 'revoked', fact: { ...base, revoked: true, invalidationReason: 'declaration_revoked' } },
  ];
  return [
    { name: 'no-context' },
    ...histories.flatMap(({ name, history }) => (name === 'empty' ? facts.slice(0, 1) : facts).map(variant => {
      return {
        name: `${name}:${variant.name}`,
        context: {
          version: 2 as const, history,
          facts: { ...computeConservativeBehaviorFacts(history, { path: target, evidence: probeInput.action.targetEvidence }, null), ...(variant.fact ? { designGate: variant.fact } : {}) },
        },
      };
    })),
  ];
}

function parsePolicyArtifact(artifact: RecoveryCompositionArtifact) {
  if (typeof artifact.contentJson !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(artifact.contentJson);
    const validated = validateRulePolicyArtifactContent(parsed);
    return validated.ok ? validated.content : null;
  } catch {
    return null;
  }
}

function historyOutcomeOf(outcome: string): HistoryOutcome {
  if (outcome === 'success') return 'success';
  if (outcome === 'failure') return 'failure';
  return 'unknown';
}

function syntheticPolicyFacts(probeInput: RuleHostInput): ExprFacts {
  const historyRows = probeInput.context?.history.status === 'available'
    ? probeInput.context.history.calls.map((call) => ({
      kind: call.canonicalKind,
      tool: call.toolName,
      outcome: historyOutcomeOf(call.outcome),
      commandClasses: [],
      targets: typeof call.normalizedPath === 'string' ? [call.normalizedPath] : [],
    }))
    : [];
  const designResolution = probeInput.context?.facts.designGate?.resolution;
  return {
    'action.kind': probeInput.action.canonicalKind ?? 'other',
    'action.tool': probeInput.action.toolName,
    'action.targets': Array.isArray(probeInput.action.targetPaths) ? probeInput.action.targetPaths : [],
    'action.commandClasses': Array.isArray(probeInput.action.commandClasses) ? probeInput.action.commandClasses : [],
    'action.bashRisk': probeInput.derived.bashRisk,
    'action.isSensitivePath': probeInput.workspace.isRiskPath,
    'session.writeTargets': 0,
    'session.hasWrites': false,
    'session.lastWriteAt': '1970-01-01T00:00:00.000Z',
    'session.toolFailureStreak': 0,
    'session.toolFailureStreakStartAt': '1970-01-01T00:00:00.000Z',
    'session.previousHighImpactAt': '1970-01-01T00:00:00.000Z',
    'mode.latestSituationClass': probeInput.context?.facts.modeState?.latestSituationClass ?? 'routine',
    'designGate.resolution': typeof designResolution === 'string' ? designResolution : 'unknown',
    history: historyRows,
  };
}

function emptyModeState(): ModeStateFact {
  return {
    version: 1,
    status: 'absent',
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: null,
    waiveHint: null,
    suggestedFile: null,
  };
}

function withoutRecoveryMarker(probeInput: RuleHostInput): RuleHostInput {
  const action = { ...probeInput.action };
  delete action.recoveryControl;
  return { ...probeInput, action };
}

/**
 * Verify that the COMPOSED rule set (candidate + existing live) allows every
 * rule-interceptable recovery probe. Any rule that blocks (or escalates) a
 * probe fails the check with the blocking artifact identified — a rule
 * combination that blocks an official recovery entry can never be promoted.
 */
export function verifyRecoveryProbeComposition(input: RecoveryCompositionInput): RecoveryCompositionResult {
  const compiled: { artifactId: string; implId: string; policy: boolean; evaluate: (probeInput: RuleHostInput) => RuleHostResult }[] = [];
  for (const artifact of input.artifacts) {
    const policy = parsePolicyArtifact(artifact);
    if (policy !== null) {
      // Proof uses the strictest Owner tier. The selected enforcement lives in
      // activation_decisions, not the artifact, so the artifact's suggestion
      // would under-test a later block choice.
      const worstCaseEnforcement = { start: 'block' as const, escalateAfterReminders: null, waiverQuota: 0 };
      compiled.push({
        artifactId: artifact.artifactId,
        implId: artifact.artifactId,
        policy: true,
        evaluate: probeInput => {
          const request = {
            policy: policy.rulePolicy,
            enforcement: worstCaseEnforcement,
            input: probeInput,
            facts: syntheticPolicyFacts(probeInput),
            modeState: emptyModeState(),
            env: { locale: 'en' as const, platform: process.platform, ruleId: policy.ruleId, effectiveExemptPrefixes: [] },
          };
          return toRuleHostResult(evaluatePolicy(request), request);
        },
      });
      continue;
    }
    const code = parseImplementationCode(artifact);
    if (code === null || code.trim().length === 0) {
      return { ok: false, probeId: '__compile__', blockerArtifactId: artifact.artifactId, reason: `artifact ${artifact.artifactId} carries no implementationCode` };
    }
    try {
      const evaluator = compileHardenedRuleEvaluator(code, `recovery-composition:${artifact.artifactId}`);
      compiled.push({ artifactId: artifact.artifactId, implId: artifact.artifactId, policy: false, evaluate: probeInput => evaluator(probeInput, createRuleHostHelpers(probeInput)) });
    } catch (error: unknown) {
      return { ok: false, probeId: '__compile__', blockerArtifactId: artifact.artifactId, reason: `artifact ${artifact.artifactId} failed to compile: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (compiled.length === 0) return { ok: true };
  const hasPolicyArtifact = input.artifacts.some(artifact => parsePolicyArtifact(artifact) !== null);
  if (hasPolicyArtifact && input.toolSemantics === undefined) {
    return { ok: false, probeId: '__policy_tool_semantics__', blockerArtifactId: input.artifacts[0]?.artifactId, reason: 'policy recovery composition requires the host tool semantic registry; without it canonical execute/write applicability cannot be proved' };
  }

  for (const probe of input.probes) {
    // A host contract spells the registered LOGICAL command (`pd ...`). Production runs it
    // through the installer-owned shim, and bare `pd` is never a recovery control, so the
    // probe is replayed as that trusted invocation — the shape a rule really meets.
    const params: Record<string, unknown> = { ...probe.params };
    if (typeof params.command === 'string') params.command = syntheticTrustedPdProbeCommand(params.command);
    const baseInput = createSyntheticRuleHostInput(
      { toolName: probe.toolName, params },
      {},
      { projectDir: input.projectDir, ...(input.toolSemantics !== undefined ? { toolSemantics: input.toolSemantics } : {}), trustedPdBinaries: [SYNTHETIC_TRUSTED_PD_BINARY] },
    );
    // A missing context alone exercises only neutral passthrough in V2 rules.
    // Recovery must remain usable under actionable facts and observed history too.
    for (const variant of recoveryContexts(baseInput)) {
      const trustedInput: RuleHostInput = { ...baseInput, ...(variant.context ? { context: variant.context } : {}) };
      const evaluateComposed = (probeInput: RuleHostInput, entries: readonly (typeof compiled)[number][]): RecoveryCompositionResult | null => {
        const results: { artifactId: string; result: RuleHostResult }[] = [];
        for (const entry of entries) {
          let result: RuleHostResult;
          try {
            result = entry.evaluate(probeInput);
          } catch (error: unknown) {
            return { ok: false, probeId: probe.probeId, blockerArtifactId: entry.artifactId, reason: `rule threw during recovery probe ${probe.probeId}: ${error instanceof Error ? error.message : String(error)}` };
          }
          const validation = validateRuleHostResult(result);
          if (!validation.valid) {
            return { ok: false, probeId: probe.probeId, blockerArtifactId: entry.artifactId, reason: `rule returned an invalid result on recovery probe ${probe.probeId}: ${validation.errors.join('; ')}` };
          }
          results.push({ artifactId: entry.artifactId, result });
        }
        const implementations: LoadedImplementation[] = results.map((entry) => ({
          implId: entry.artifactId,
          ruleId: entry.artifactId,
          meta: { name: entry.artifactId, version: '1', ruleId: entry.artifactId, coversCondition: 'all' },
          evaluate: () => entry.result,
        }));
        const merged = mergeDecisions(implementations, probeInput);
        if (merged !== undefined && merged.decision !== 'allow') {
          const winner = results.find(entry => entry.result === merged);
          return {
            ok: false,
            probeId: probe.probeId,
            ...(winner !== undefined ? { blockerArtifactId: winner.artifactId } : {}),
            reason: `recovery probe ${probe.probeId} would be ${merged.decision === 'block' ? 'blocked' : merged.decision} under the composed rule set (${variant.name})`,
          };
        }
        return null;
      };
      const trustedFailure = evaluateComposed(trustedInput, compiled);
      if (trustedFailure !== null) return trustedFailure;
      // The policy evaluator structurally exempts a host-recognized recovery
      // control. That depends on recognition, so composition also probes the
      // same command with the marker removed — but only through policy
      // evaluators. Legacy implementationCode rules must keep their historical
      // input contract; stripping a field they never owned would create a new,
      // stricter compatibility requirement for existing live rules.
      if (hasPolicyArtifact) {
        const degradedFailure = evaluateComposed(withoutRecoveryMarker(trustedInput), compiled.filter(entry => entry.policy));
        if (degradedFailure !== null) return degradedFailure;
      }
    }
  }
  return { ok: true };
}
