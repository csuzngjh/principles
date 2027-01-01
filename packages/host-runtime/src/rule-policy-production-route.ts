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
import type { GovernanceHostKind, ToolSemanticRegistry } from '@principles/core/runtime';
import { analyzeCodeModeSingleExec, analyzeCodeModeSingleWrite } from './code-mode-write.js';

export type RulePolicyProductionRouteReason =
  | 'admitted'
  | 'canonical_kind_not_evaluable'
  | 'action_target_missing';

type RoutedRuleHostAction = Omit<ReturnType<typeof buildRuleHostAction>, 'normalizedPath'> & { readonly normalizedPath: string };

interface RulePolicyProductionRouteAssessmentBase {
  readonly toolName: string;
  readonly canonicalKind: ReturnType<ToolSemanticRegistry['resolve']>;
}

/**
 * The route verdict is a discriminated union because the report fields are not
 * independent: a non-evaluable kind never reaches target assessment, and only
 * an admitted route carries the constructed action.
 */
export type RulePolicyProductionRouteAssessment = RulePolicyProductionRouteAssessmentBase & (
  | {
      readonly ruleHostEvaluableKind: false;
      readonly actionTargetPresent: null;
      readonly admitted: false;
      readonly reason: 'canonical_kind_not_evaluable';
      readonly action?: never;
    }
  | {
      readonly ruleHostEvaluableKind: true;
      readonly actionTargetPresent: false;
      readonly admitted: false;
      readonly reason: 'action_target_missing';
      readonly action?: never;
    }
  | {
      readonly ruleHostEvaluableKind: true;
      readonly actionTargetPresent: true;
      readonly admitted: true;
      readonly reason: 'admitted';
      readonly action: RoutedRuleHostAction;
    }
);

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
  /** Host identity evidence: Code Mode helper reclassification is owned by OpenClaw only. */
  readonly hostKind?: GovernanceHostKind;
  readonly trustedPdBinaries?: readonly string[];
  /** Platform used for policy path keys; defaults to the caller's process platform inside the action builder. */
  readonly platform?: string;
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
  const buildOriginalAction = () => {
    const { isBashTool, isWriteTool } = deriveToolHintsFromCanonicalKind(canonicalKind);
    const writePayloadFormat = input.toolSemantics.resolveWritePayloadFormat(input.toolName);
    return buildRuleHostAction(input.toolName, input.params, input.projectDir, {
      isBashTool,
      isWriteTool,
      canonicalKind,
      ...(writePayloadFormat !== undefined ? { writePayloadFormat } : {}),
      ...(input.trustedPdBinaries !== undefined && input.trustedPdBinaries.length > 0
        ? { trustedPdBinaries: input.trustedPdBinaries }
        : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  };

  let routedCanonicalKind = canonicalKind;
  let routedAction = buildOriginalAction();
  if (canonicalKind === 'execute' && input.hostKind === 'openclaw') {
    const codeModeWrite = analyzeCodeModeSingleWrite(input.params.code);
    if (codeModeWrite.ok) {
      const candidateAction = buildRuleHostAction(
        input.toolName,
        { ...input.params, path: codeModeWrite.value },
        input.projectDir,
        {
          isBashTool: false,
          isWriteTool: true,
          canonicalKind: 'write',
          ...(input.platform !== undefined ? { platform: input.platform } : {}),
        },
      );
      const { targetPaths } = candidateAction;
      if (targetPaths?.length === 1 && targetPaths[0]?.startsWith('.principles/modes/') === true) {
        routedCanonicalKind = 'write';
        routedAction = candidateAction;
      }
    } else {
      const codeModeExec = analyzeCodeModeSingleExec(input.params.code);
      if (codeModeExec.ok) {
        const candidateAction = buildRuleHostAction(
          input.toolName,
          { ...input.params, command: codeModeExec.value },
          input.projectDir,
          {
            isBashTool: true,
            isWriteTool: false,
            canonicalKind: 'execute',
            ...(input.trustedPdBinaries !== undefined && input.trustedPdBinaries.length > 0
              ? { trustedPdBinaries: input.trustedPdBinaries }
              : {}),
            ...(input.platform !== undefined ? { platform: input.platform } : {}),
          },
        );
        if (candidateAction.recoveryControl === 'mode_declare' || candidateAction.recoveryControl === 'mode_waive') {
          routedAction = candidateAction;
        } else if (routedAction.commandClasses === undefined && candidateAction.commandClasses !== undefined) {
          // SPEC-PD-EVIDENCE-RECOVERY-001 FR-05: propagate parsed command facts
          // for single literal Code Mode exec({ command }) without granting
          // recoveryControl outside trustedPdBinaries.
          routedAction = {
            ...routedAction,
            commandClasses: candidateAction.commandClasses,
            ...((routedAction.normalizedPath === null || routedAction.normalizedPath === '')
              && candidateAction.normalizedPath !== null
              && candidateAction.normalizedPath !== ''
              ? { normalizedPath: candidateAction.normalizedPath }
              : {}),
          };
        }
      }
    }
  }

  if (routedAction.normalizedPath === null || routedAction.normalizedPath === '') {
    return {
      toolName: input.toolName,
      canonicalKind: routedCanonicalKind,
      ruleHostEvaluableKind: true,
      actionTargetPresent: false,
      admitted: false,
      reason: 'action_target_missing',
    };
  }
  return {
    toolName: input.toolName,
    canonicalKind: routedCanonicalKind,
    ruleHostEvaluableKind: true,
    actionTargetPresent: true,
    admitted: true,
    reason: 'admitted',
    action: routedAction as RoutedRuleHostAction,
  };
}
