/** Shared validated history assembly; host vocabulary is supplied by its owner. */
import { buildRuleHostAction } from '@principles/core/runtime/internalization/rule-host-input-builder';
import { computeBehaviorFacts } from '@principles/core/runtime/internalization/rule-context-v2';
import type { CanonicalKind, RuleBehaviorFacts, RuleHistoryWindow, RuleToolCallRecord, RuleToolOutcome, ToolSemanticRegistry } from '@principles/core/runtime';
import type { RuleBehaviorFactsTarget, RuleCallIdentityRelation } from '@principles/core/runtime/internalization/rule-context-v2';
import type { RuleHostContextRow } from '@principles/core/trajectory-types';
const VALID_OUTCOMES: ReadonlySet<string> = new Set<RuleToolOutcome>(['success', 'failure', 'blocked']);
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isRuleToolOutcome(value: unknown): value is RuleToolOutcome {
  return typeof value === 'string' && VALID_OUTCOMES.has(value);
}
function unavailable(reason: string): RuleHistoryWindow {
  return {
    status: 'unavailable',
    unavailableReason: reason,
    truncated: false,
    calls: [],
  };
}

export function computeConservativeBehaviorFacts(
  history: RuleHistoryWindow,
  target: string | null | RuleBehaviorFactsTarget,
  sameActionBlockCount: number | null,
): RuleBehaviorFacts {
  const incomplete = history.truncated || history.calls.some((call) => call.canonicalKind === 'execute' || call.canonicalKind === 'other');
  if (incomplete) {
    return {
      priorReadOfTarget: 'unknown',
      readCount: null,
      writeCount: null,
      uniqueWritePathCount: null,
      sameActionBlockCount: null,
    };
  }
  return target !== null && typeof target === 'object'
    ? computeBehaviorFacts(history, target, sameActionBlockCount)
    : computeBehaviorFacts(history, target, sameActionBlockCount);
}


export function assembleBehaviorHistory(
  rows: readonly RuleHostContextRow[],
  truncated: boolean,
  options: { projectDir: string; toolSemantics: ToolSemanticRegistry; currentToolUseId?: string },
): RuleHistoryWindow {
  const { projectDir, toolSemantics, currentToolUseId } = options;
  const records: RuleToolCallRecord[] = [];

  for (const row of rows) {
    if (typeof currentToolUseId === 'string' && currentToolUseId.length > 0 && row.toolUseId === currentToolUseId) continue;
    // ── validate tool_name (ERR-001: unknown) ──
    const { toolName } = row;
    if (typeof toolName !== 'string' || toolName.length === 0) {
      return unavailable(`row id=${row.id}: tool_name must be a non-empty string`);
    }

    // ── validate outcome (ERR-001: unknown, enum check) ──
    const { outcome } = row;
    if (!isRuleToolOutcome(outcome)) {
      return unavailable(`row id=${row.id}: outcome "${row.outcome}" is not a valid RuleToolOutcome`);
    }

    // ── validate & parse params_json (ERR-001: unknown) ──
    const paramsJsonStr = row.paramsJson;
    if (typeof paramsJsonStr !== 'string') {
      return unavailable(`row id=${row.id}: params_json must be a string`);
    }

    let parsedParams: unknown;
    try {
      parsedParams = JSON.parse(paramsJsonStr);
    } catch {
      return unavailable(`row id=${row.id}: params_json is not valid JSON`);
    }

    // Must be a non-array object (spec §5.2)
    if (!isPlainObject(parsedParams)) {
      return unavailable(`row id=${row.id}: params_json must parse to a non-array object`);
    }

    // ── build RuleToolCallRecord ──
    // PRI-634-F: resolve through the supplied registry (baseline + host
    // layer) instead of baseline-only canonicalizeToolKind — production tools
    // like 'shell'/'cmd'/'delete_file' previously degraded to 'other' here
    // while the gate classified them as bash/write (vocabulary drift).
    const canonicalKind: CanonicalKind = toolSemantics.resolve(toolName);

    // Use the shared action builder so history and live/replay preserve the
    // same distinction between extracted paths and opaque shell commands.
    const action = buildRuleHostAction(toolName, parsedParams, projectDir, { canonicalKind });
    const callIdentityRelation: RuleCallIdentityRelation = typeof currentToolUseId === 'string' && currentToolUseId.length > 0
      && typeof row.toolUseId === 'string' && row.toolUseId.length > 0
      && row.toolUseId !== currentToolUseId
      ? 'distinct_from_current' as const
      : 'unproven' as const;

    records.push({
      sequenceId: row.id,
      toolName,
      canonicalKind,
      normalizedPath: action.normalizedPath === '' ? null : action.normalizedPath,
      paramsSummary: parsedParams,
      outcome,
      callIdentityRelation,
      targetEvidence: action.targetEvidence,
    });
  }

  return {
    status: 'available',
    truncated,
    calls: records,
  };
}

