/** Internal synthetic RuleHostInput construction for declarative policy proof probes. */
import { classifyBashRisk } from './bash-risk.js';
import { estimateLineChanges } from '../risk/risk-calculator-policy.js';
import { buildRuleHostAction, buildRuleHostInput, normalizePathPure } from './rule-host-input-builder.js';
import type { RuleHostInput } from './rule-host-contracts.js';
import type { RuleContextV2, RuleTargetEvidence } from './rule-context-v2.js';
import type { ToolSemanticRegistry } from './tool-semantic-registry.js';

// ── Synthetic RuleHostInput construction ───────────────────────────────────

export interface ToolCallSnapshot {
  toolName: string;
  params: Record<string, unknown>;
}

export interface SyntheticRuleHostInputOverrides {
  workspace?: Partial<RuleHostInput['workspace']>;
  session?: Partial<RuleHostInput['session']>;
  evolution?: Partial<RuleHostInput['evolution']>;
  derived?: Partial<RuleHostInput['derived']>;
  normalizedPath?: string | null;
  /** PRI-1326: provenance override for the current action's target evidence. */
  actionTargetEvidence?: RuleTargetEvidence;
  context?: RuleContextV2;
}

/**
 * Options for createSyntheticRuleHostInput (PRI-439 Phase 3).
 *
 * When `projectDir` is provided and `overrides.normalizedPath` is NOT set,
 * the action snapshot is built via `buildRuleHostAction` — extracting the
 * file path from `snapshot.params` and normalizing it against `projectDir`.
 * This produces a non-null `normalizedPath` that matches the production
 * OpenClaw Gate, so path-based rules can be validated in Golden Trace replay.
 *
 * When `projectDir` is NOT provided, `normalizedPath` falls back to `null`
 * (backwards compat with existing callers that don't have a project dir).
 *
 * PRI-634-F Phase 2: when `toolSemantics` is provided, the canonical kind is
 * resolved from the SAME registry the production gate uses, echoed onto
 * `action.canonicalKind`, and used to derive the bash/write extraction hints
 * inside buildRuleHostAction — closing the replay/production divergence where
 * bash command extraction and write-tool synthetic paths never fired in
 * replay. Absent → legacy behavior (no canonicalKind, no derived hints).
 */
interface CreateSyntheticRuleHostInputOptions {
  projectDir?: string;
  toolSemantics?: ToolSemanticRegistry;
  trustedPdBinaries?: readonly string[];
}


function normalizeReplayHistoryRows(context: RuleContextV2, projectDir: string): RuleContextV2 {
  const { calls } = context.history;
  if (!Array.isArray(calls) || calls.length === 0) return context;
  let changed = false;
  const normalizedCalls = calls.map((call) => {
    if (call.targetEvidence === 'opaque_command') return call;
    if (typeof call.normalizedPath !== 'string' || call.normalizedPath.length === 0) return call;
    const normalized = normalizePathPure(call.normalizedPath, projectDir);
    if (normalized === '' || normalized === call.normalizedPath) return call;
    changed = true;
    return { ...call, normalizedPath: normalized };
  });
  if (!changed) return context;
  return { ...context, history: { ...context.history, calls: normalizedCalls } };
}

export function createSyntheticRuleHostInput(
  snapshot: ToolCallSnapshot,
  overrides: SyntheticRuleHostInputOverrides = {},
  options: CreateSyntheticRuleHostInputOptions = {},
): RuleHostInput {
  // PRI-439 Phase 3: when projectDir is provided and normalizedPath is not
  // explicitly overridden, build the action snapshot via the pure
  // buildRuleHostAction function — extracting the file path from params and
  // normalizing it. This produces the same normalizedPath as the production
  // OpenClaw Gate, so path-based rules can be validated in Golden Trace replay.
  //
  // PRI-634-F Phase 2: with toolSemantics, the canonical kind flows into the
  // same builder call production makes, so hint derivation + canonicalKind
  // echo are identical on both paths.
  const canonicalKind = options.toolSemantics?.resolve(snapshot.toolName);
  const writePayloadFormat = options.toolSemantics?.resolveWritePayloadFormat(snapshot.toolName);
  const builtAction =
    options.projectDir && overrides.normalizedPath === undefined
      ? buildRuleHostAction(snapshot.toolName, snapshot.params, options.projectDir,
        {
          ...(canonicalKind !== undefined ? { canonicalKind } : {}),
          ...(writePayloadFormat !== undefined ? { writePayloadFormat } : {}),
          ...(options.trustedPdBinaries !== undefined ? { trustedPdBinaries: options.trustedPdBinaries } : {}),
        })
      : {
          toolName: snapshot.toolName,
          normalizedPath: overrides.normalizedPath ?? null,
          paramsSummary: { ...snapshot.params },
          ...(canonicalKind !== undefined ? { canonicalKind } : {}),
        };
  // PRI-1326: an explicit provenance override (adversarial evidence matrix)
  // wins over the params-derived classification, mirroring how production
  // treats its own extraction as the only other source of this field.
  const action = overrides.actionTargetEvidence !== undefined
    ? { ...builtAction, targetEvidence: overrides.actionTargetEvidence }
    : builtAction;

  // PRI-1208 Stage 2: replay and the production gate share ONE non-action
  // assembly. `isRiskPath` is derived from the same normalized action path in
  // both places (previously replay hard-coded false and the refiner wrapper
  // patched it afterwards). `estimatedLineChanges` uses the production policy
  // when the shared registry is available.
  const estimatedLineChanges = overrides.derived?.estimatedLineChanges
    ?? (canonicalKind !== undefined && options.toolSemantics !== undefined
      ? estimateLineChanges({ toolName: snapshot.toolName, params: snapshot.params }, options.toolSemantics)
      : 0);
  // PRI-1326: history rows in fabricated contexts are normalized with the
  // production normalizer before the rule ever sees them (parity with
  // behavior-history ingestion). Without a projectDir there is no reference
  // frame, so the context passes through untouched (legacy behavior).
  const effectiveContext = overrides.context !== undefined && options.projectDir !== undefined
    ? normalizeReplayHistoryRows(overrides.context, options.projectDir)
    : overrides.context;
  const base = buildRuleHostInput({
    action,
    sessionId: overrides.session?.sessionId,
    epTier: overrides.evolution?.epTier ?? 0,
    // PRI-1047 Owner review R6 #1: replay must classify bash risk with the
    // SAME production classifier (not hard-coded 'unknown'), or a
    // not_approved × read-only-command golden case can never be verified.
    // Legacy parity: without a registry (no canonicalKind) the kind is
    // unknown and bashRisk stays 'unknown'; an explicit override always wins.
    bashRisk: overrides.derived?.bashRisk
      ?? (canonicalKind === 'execute' ? classifyBashRisk(true, snapshot.params) : 'unknown'),
    estimatedLineChanges,
    ...(effectiveContext !== undefined ? { context: effectiveContext } : {}),
  });
  return {
    ...base,
    session: { ...overrides.session },
    workspace: { ...base.workspace, ...overrides.workspace },
    evolution: { epTier: overrides.evolution?.epTier ?? 0 },
    derived: { ...base.derived, ...overrides.derived },
    ...(effectiveContext !== undefined ? { context: effectiveContext } : {}),
  };
}

