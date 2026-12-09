/**
 * Rule Reliability Validation & Failure Attribution — PRI-634-F Phase 3
 *
 * PURPOSE: answer "哪里错 / 为什么 / 谁负责" for rule reliability failures
 * (SPEC §8) instead of free-text "replay failed". Two pure capabilities:
 *
 *   1. validateRuleReliability — deterministic pre-gate check (SPEC §7/§9 V1):
 *      every declared tool (affectedTools + goldenTraceCases toolName) must be
 *      known to the ToolSemanticRegistry, otherwise adapter/tool_alias_unknown.
 *
 *   2. classifyReplayFailure — map a RefinerRuleHostGate outcome to ONE
 *      FailureLayer with a stable reasonCode, bounded evidence and a next
 *      action. Routing only — no repair (SPEC §10).
 *
 * Layer semantics (SPEC §8):
 *   rule    — the generated RuleCode itself is defective
 *   test    — the golden trace material is deficient
 *   adapter — the tool mapping/host adapter surface is wrong
 *   runtime — the evaluation infrastructure/environment failed
 *   unknown — cannot be determined
 *
 * Pure logic — zero I/O. No new subsystem, no repair loop.
 */

import type { RefinerRuleHostGateDecision, } from './refiner-rulehost-gate.js';
import type { RefinerSandboxResult } from './refiner-sandbox-wrapper.js';
import type { ToolSemanticRegistry } from './tool-semantic-registry.js';

export type FailureLayer = 'rule' | 'test' | 'adapter' | 'runtime' | 'principle' | 'evaluation' | 'unknown';

export interface RuleReliabilityFailure {
  readonly layer: FailureLayer;
  readonly reasonCode: string;
  /** Bounded human-readable evidence (rc-8: never assume stringify of arbitrary values). */
  readonly evidence: string;
  readonly nextAction: string;
}

/**
 * PRI-705 / PRI-703 Phase 2 (Owner decision 2026-09-07): pipeline-stage
 * failure attribution — "哪里失败 / 为什么 / 下一步改哪里" at the level an
 * operator or repair loop routes on. This EXTENDS FailureLayer (same
 * vocabulary, one enum — no parallel taxonomy): each stage-failure answer
 * maps onto a layer so the existing propagation paths
 * (evaluator artifact failure.{layer,reasonCode}, CLI rulecode output)
 * keep working.
 *
 * Stage answers:
 *   FAILED_PRINCIPLE → layer 'principle' — the principle (or its intent
 *     contract) is incomplete/wrong; repairing the rule cannot fix it.
 *   FAILED_RULE      → layer 'rule' — the rule implementation is defective.
 *   FAILED_EVALUATION→ layer 'evaluation' — the evaluation/judging itself was
 *     wrong (gate correct rejections are NOT this — a correct rejection is
 *     the system working; this value is for evaluation-side defects).
 *   FAILED_TEST      → layer 'test' — the adversarial/golden material is
 *     deficient or OUT OF SCOPE for this principle's intent contract
 *     (deterministic v2-context cases judging a v1 action-only rule are the
 *     canonical instance — Episode 001 / PRI-700 factor A).
 *   INFRA_BLOCKED    → layer 'runtime' — infrastructure blocked the attempt.
 *   OWNER_BLOCKED    → not a failure layer: represented by task status
 *     needs_human_review + HUMAN_REVIEW_REASON (owner-review.ts). Listed
 *     here for the operator-facing taxonomy completeness; classify never
 *     returns it (task state owns it).
 *   UNKNOWN          → layer 'unknown'.
 */
export type FailureAttribution =
  | 'FAILED_PRINCIPLE'
  | 'FAILED_RULE'
  | 'FAILED_EVALUATION'
  | 'FAILED_TEST'
  | 'INFRA_BLOCKED'
  | 'OWNER_BLOCKED'
  | 'UNKNOWN';

/** Map a FailureLayer to the operator-facing attribution stage answer. */
export function attributionFromLayer(layer: FailureLayer): FailureAttribution {
  switch (layer) {
    case 'principle': return 'FAILED_PRINCIPLE';
    case 'rule': return 'FAILED_RULE';
    case 'evaluation': return 'FAILED_EVALUATION';
    case 'test': return 'FAILED_TEST';
    case 'runtime': return 'INFRA_BLOCKED';
    default: return 'UNKNOWN';
  }
}

const EVIDENCE_MAX_CHARS = 300;

function boundEvidence(text: string): string {
  return text.length > EVIDENCE_MAX_CHARS ? `${text.slice(0, EVIDENCE_MAX_CHARS)}…` : text;
}

// ---------------------------------------------------------------------------
// 1. Rule Reliability Validation (SPEC §7 / §9 — Tool存在性)
// ---------------------------------------------------------------------------

export interface RuleReliabilityValidationInput {
  /** ArtificerRuleOutput.affectedTools (declared scope of the rule). */
  readonly affectedTools: readonly string[];
  /** Tool names used by the rule's goldenTraceCases. */
  readonly goldenTraceCaseToolNames: readonly string[];
  /**
   * PRI-1187 (Owner review): tool names of `host-liveness:*` cases. These are
   * host control-plane SYNTHETIC probes, so they are exempt from the
   * host-dispatchability check (their tools are control surfaces such as
   * `owner_review_access`, deliberately absent from the host declaration).
   * The exemption is DISPATCHABILITY-ONLY: every liveness tool the registry
   * CAN classify still counts toward the `affectedTools` scope upper bound,
   * so a liveness probe can never be used to hide a scope mismatch.
   */
  readonly livenessCaseToolNames?: readonly string[];
  /** The registry the production gate resolves tool semantics with. */
  readonly toolSemantics: ToolSemanticRegistry;
}

export interface RuleReliabilityValidationResult {
  readonly valid: boolean;
  readonly failure?: RuleReliabilityFailure;
}

/**
 * V1 validation (SPEC §9, revised in R2 per review): every tool name the rule
 * declares or tests against must be HOST-DISPATCHABLE — resolvable is not
 * enough. Three verdicts:
 *
 *   tool_alias_unknown          — resolves nowhere (not even baseline);
 *   tool_not_host_dispatchable  — semantically classifiable but unable to
 *                                 trigger production RuleHost evaluation:
 *                                 either the name is not host-declared (for
 *                                 example baseline generic vocabulary like
 *                                 `execute_command`) or its canonical kind is
 *                                 declared for replay/oracle construction but
 *                                 not yet admitted by the production route.
 *                                 A rule matching this name can pass replay
 *                                 while never firing in production — reject
 *                                 (SC1).
 *   tool_registry_host_layer_missing — the registry carries no host
 *                                 declaration at all; existence cannot be
 *                                 verified. Configuration defect, fail loud
 *                                 rather than silently skipping the check.
 */
export function validateRuleReliability(
  input: RuleReliabilityValidationInput,
): RuleReliabilityValidationResult {
  if (!input.toolSemantics.hasHostLayer) {
    return {
      valid: false,
      failure: {
        layer: 'adapter',
        reasonCode: 'tool_registry_host_layer_missing',
        evidence: 'ToolSemanticRegistry has no host-declared layer — tool existence cannot be verified against the production host',
        nextAction: 'supply a host-declared registry (host mappings), or run the host once so its declaration is persisted for the workspace',
      },
    };
  }

  const classify = (tool: string): 'ok' | 'unknown' | 'not_host_declared' | 'kind_not_evaluable' => {
    const canonicalKind = input.toolSemantics.lookup(tool);
    if (canonicalKind === null) return 'unknown';
    if (!input.toolSemantics.hasHostTool(tool)) return 'not_host_declared';
    // `communicate` is deliberately in the schema/replay vocabulary before
    // production admission. Keep this legacy executable-RuleCode reliability
    // gate closed for that one new family without changing the pre-existing
    // read/search host-declaration semantics, whose routing cleanup is a
    // separate cross-host migration.
    return canonicalKind === 'communicate' ? 'kind_not_evaluable' : 'ok';
  };
  const notDispatchable = (tool: string): boolean => {
    const state = classify(tool);
    return state === 'not_host_declared' || state === 'kind_not_evaluable';
  };

  const unknownAffected = input.affectedTools.filter((tool) => classify(tool) === 'unknown');
  const notHostDeclaredAffected = input.affectedTools.filter((tool) => classify(tool) === 'not_host_declared');
  const notEvaluableAffected = input.affectedTools.filter((tool) => classify(tool) === 'kind_not_evaluable');
  const notDispatchableAffected = input.affectedTools.filter(notDispatchable);
  if (unknownAffected.length > 0) {
    return {
      valid: false,
      failure: {
        layer: 'adapter',
        reasonCode: 'tool_alias_unknown',
        evidence: boundEvidence(`affectedTools unknown to any tool vocabulary: ${unknownAffected.join(', ')}`),
        nextAction: 'regenerate the rule using real host tool names (see the host tool semantic declaration)',
      },
    };
  }
  if (notDispatchableAffected.length > 0) {
    return {
      valid: false,
      failure: {
        layer: 'adapter',
        reasonCode: 'tool_not_host_dispatchable',
        evidence: boundEvidence(
          `affectedTools cannot currently trigger rules in production: ${notDispatchableAffected.join(', ')}` +
          `${notHostDeclaredAffected.length > 0 ? `; not host-declared: ${notHostDeclaredAffected.join(', ')}` : ''}` +
          `${notEvaluableAffected.length > 0 ? `; canonical kind not yet RuleHost-evaluable: ${notEvaluableAffected.join(', ')}` : ''}`,
        ),
        nextAction: 'regenerate the rule against host-declared tool names whose canonical kind is admitted to production RuleHost evaluation',
      },
    };
  }

  const unknownCaseTools = input.goldenTraceCaseToolNames.filter((tool) => classify(tool) === 'unknown');
  const notHostDeclaredCaseTools = input.goldenTraceCaseToolNames.filter((tool) => classify(tool) === 'not_host_declared');
  const notEvaluableCaseTools = input.goldenTraceCaseToolNames.filter((tool) => classify(tool) === 'kind_not_evaluable');
  const notDispatchableCaseTools = input.goldenTraceCaseToolNames.filter(notDispatchable);
  if (unknownCaseTools.length > 0 || notDispatchableCaseTools.length > 0) {
    const parts: string[] = [];
    if (unknownCaseTools.length > 0) parts.push(`unknown: ${unknownCaseTools.join(', ')}`);
    if (notHostDeclaredCaseTools.length > 0) parts.push(`not host-declared: ${notHostDeclaredCaseTools.join(', ')}`);
    if (notEvaluableCaseTools.length > 0) parts.push(`canonical kind not yet RuleHost-evaluable: ${notEvaluableCaseTools.join(', ')}`);
    return {
      valid: false,
      failure: {
        layer: 'adapter',
        reasonCode: unknownCaseTools.length > 0 ? 'tool_alias_unknown' : 'tool_not_host_dispatchable',
        evidence: boundEvidence(`goldenTraceCases toolName ${parts.join('; ')}`),
        nextAction: 'regenerate golden trace cases against host-declared tool names whose canonical kind is admitted to production RuleHost evaluation',
      },
    };
  }

  // PRI-1187 (Owner review): the declared scope and the golden trace must
  // agree. `affectedTools` is the declaration the approval surface and audit
  // read, so a trace that exercises an undeclared tool family means the
  // declaration understates what the rule was validated to enforce (e.g. a
  // "do not modify tests" policy declaring ['edit'] while its trace blocks an
  // exec deletion — exactly the gap surfaced in review). Reject at activation
  // with an actionable reason. Undeclared/empty scopes keep the legacy path.
  //
  // Liveness probes are exempt from DISPATCHABILITY only: their resolvable
  // tool families are still held to the same upper bound (an unresolvable
  // control-surface name such as `owner_review_access` cannot be a business
  // tool family and is skipped).
  if (input.affectedTools.length > 0) {
    const declaredKinds = new Set<string>();
    for (const tool of input.affectedTools) {
      const kind = input.toolSemantics.lookup(tool);
      if (kind !== null) declaredKinds.add(kind);
    }
    const scopedCaseTools = [...new Set([
      ...input.goldenTraceCaseToolNames,
      ...(input.livenessCaseToolNames ?? []),
    ])];
    const outsideScope = scopedCaseTools.filter((tool) => {
      const kind = input.toolSemantics.lookup(tool);
      return kind !== null && !declaredKinds.has(kind);
    });
    if (outsideScope.length > 0) {
      const detail = outsideScope
        .map((tool) => `${tool} [${String(input.toolSemantics.lookup(tool))}]`)
        .join(', ');
      return {
        valid: false,
        failure: {
          layer: 'adapter',
          reasonCode: 'golden_trace_tool_outside_affected_scope',
          evidence: boundEvidence(
            `goldenTraceCases exercise tool families outside affectedTools (${[...declaredKinds].join(', ') || 'none resolvable'}): ${detail}`,
          ),
          nextAction: 'declare every golden-trace tool family in affectedTools — a file-mutation policy must also declare the exec family (host shells delete/rewrite files through exec); or remove those golden-trace cases',
        },
      };
    }
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// 2. Replay Failure Classification (SPEC §8 / §10 — routing only)
// ---------------------------------------------------------------------------

/** Sentinel caseIds produced by infrastructure, never by a trace case. */
const INFRA_CASE_IDS: ReadonlySet<string> = new Set(['__sandbox__', '__no_evaluator__', '__compile__', '__return_shape__', '__matched_false_decision__']);

export function classifyReplayFailure(
  decision: Exclude<RefinerRuleHostGateDecision, 'accepted_shadow'>,
  sandboxResult: RefinerSandboxResult,
): RuleReliabilityFailure {
  switch (decision) {
    case 'rejected_no_cases':
      return {
        layer: 'test',
        reasonCode: 'golden_trace_empty',
        evidence: 'goldenTrace.cases is empty — no test material to validate against',
        nextAction: 'regenerate the artifact with at least one positive and one negative golden trace case',
      };
    case 'rejected_forbidden_pattern':
      return {
        layer: 'rule',
        reasonCode: 'forbidden_pattern',
        evidence: boundEvidence(`forbidden patterns: ${sandboxResult.forbiddenPatternViolations.join(', ')}`),
        nextAction: 'regenerate RuleCode without forbidden APIs (no fs/process/require/eval/network)',
      };
    case 'rejected_timeout':
      return {
        layer: 'rule',
        reasonCode: 'evaluation_timeout',
        evidence: boundEvidence(
          sandboxResult.failedCases.map((c) => `${c.caseId}: ${c.message}`).join('; '),
        ),
        nextAction: 'regenerate RuleCode with bounded logic (no unbounded loops)',
      };
    case 'rejected_validation_failed': {
      // Sentinels here are static-shape defects of the RULE CODE itself
      // (return shape, matched=false pairing) — still rule-layer.
      const detail = sandboxResult.failedCases
        .filter((c) => c.errorType === 'validation_failed')
        .map((c) => `${c.caseId}: ${c.message}`)
        .join('; ');
      return {
        layer: 'rule',
        reasonCode: 'replay_decision_mismatch',
        evidence: boundEvidence(detail || 'validation failed with no case detail'),
        nextAction: 'fix the RuleCode decision logic to satisfy the golden trace expectations',
      };
    }
    case 'rejected_runtime_error': {
      // Distinguish rule-code defects (case-level syntax/runtime errors) from
      // infrastructure failures (sandbox adapter throw, opaque sandbox state).
      const infraCases = sandboxResult.failedCases.filter((c) => INFRA_CASE_IDS.has(c.caseId));
      if (infraCases.length > 0) {
        return {
          layer: 'runtime',
          reasonCode: 'sandbox_infrastructure_failure',
          evidence: boundEvidence(infraCases.map((c) => `${c.caseId}: ${c.message}`).join('; ')),
          nextAction: 'inspect the sandbox/gate adapter wiring, then re-run the gate',
        };
      }
      const ruleCases = sandboxResult.failedCases.map((c) => `${c.caseId}: ${c.errorType} — ${c.message}`);
      return {
        layer: 'rule',
        reasonCode: 'rule_code_execution_error',
        evidence: boundEvidence(ruleCases.join('; ')),
        nextAction: 'fix the RuleCode so evaluate() handles every input shape without throwing',
      };
    }
    default:
      return {
        layer: 'unknown',
        reasonCode: 'unclassified',
        evidence: boundEvidence(`gate decision ${String(decision)}`),
        nextAction: 'inspect the full gate result manually',
      };
  }
}
