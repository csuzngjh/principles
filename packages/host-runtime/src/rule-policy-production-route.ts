/**
 * Production-route reachability assessment for RulePolicy actions.
 *
 * The live gate and offline golden replay must answer the same question:
 * would this concrete host tool call reach RuleHost evaluation at all?
 * Keeping that decision here prevents expression-level replay from claiming
 * parity for calls that production filters out before policy evaluation.
 */
import {
  buildRuleHostAction,
  deriveToolHintsFromCanonicalKind,
  isRuleHostEvaluableKind,
} from '@principles/core/runtime/internalization/rule-host-input-builder';
import type { ToolSemanticRegistry } from '@principles/core/runtime';

export type RulePolicyProductionRouteReason =
  | 'admitted'
  | 'canonical_kind_not_evaluable'
  | 'action_target_missing';

type RoutedRuleHostAction = Omit<ReturnType<typeof buildRuleHostAction>, 'normalizedPath'> & { readonly normalizedPath: string };

export interface RulePolicyProductionRouteAssessment {
  readonly toolName: string;
  readonly canonicalKind: ReturnType<ToolSemanticRegistry['resolve']>;
  readonly ruleHostEvaluableKind: boolean;
  /** Null when routing rejected the canonical kind before action-target assessment. */
  readonly actionTargetPresent: boolean | null;
  readonly admitted: boolean;
  readonly reason: RulePolicyProductionRouteReason;
  /** Present only when the call is admitted to rule evaluation. */
  readonly action?: RoutedRuleHostAction;
}

/**
 * Assess the current production routing gate without performing any I/O.
 *
 * This intentionally mirrors the live gate order: canonical-kind routing is
 * checked before action construction, and the resulting action must carry a
 * non-empty target key. That target may be a real file/command target or the
 * existing write-specific synthetic `<tool:*>` label; the assessment preserves
 * that distinction instead of flattening it into a generic pathlessness claim.
 * A future family-aware admission rule must change this one implementation and
 * its tests together.
 */
export function assessRulePolicyProductionRoute(input: {
  readonly toolName: string;
  readonly params: Record<string, unknown>;
  readonly projectDir: string;
  readonly toolSemantics: ToolSemanticRegistry;
  readonly trustedPdBinaries?: readonly string[];
}): RulePolicyProductionRouteAssessment {
  const canonicalKind = input.toolSemantics.resolve(input.toolName);
  if (!isRuleHostEvaluableKind(canonicalKind)) {
    return {
      toolName: input.toolName,
      canonicalKind,
      ruleHostEvaluableKind: false,
      actionTargetPresent: null,
      admitted: false,
      reason: 'canonical_kind_not_evaluable',
    };
  }
  const { isBashTool, isWriteTool } = deriveToolHintsFromCanonicalKind(canonicalKind);
  const writePayloadFormat = input.toolSemantics.resolveWritePayloadFormat(input.toolName);
  const action = buildRuleHostAction(input.toolName, input.params, input.projectDir, {
    isBashTool,
    isWriteTool,
    canonicalKind,
    ...(writePayloadFormat !== undefined ? { writePayloadFormat } : {}),
    ...(input.trustedPdBinaries !== undefined && input.trustedPdBinaries.length > 0
      ? { trustedPdBinaries: input.trustedPdBinaries }
      : {}),
  });
  const actionTargetPresent = action.normalizedPath !== null && action.normalizedPath !== '';
  return {
    toolName: input.toolName,
    canonicalKind,
    ruleHostEvaluableKind: true,
    actionTargetPresent,
    admitted: actionTargetPresent,
    reason: actionTargetPresent ? 'admitted' : 'action_target_missing',
    ...(actionTargetPresent ? { action: action as RoutedRuleHostAction } : {}),
  };
}
