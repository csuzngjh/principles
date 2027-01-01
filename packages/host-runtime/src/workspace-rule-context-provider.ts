/**
 * Shared Workspace RuleContext v2 provider — common validation, session write
 * target lower-bound resolution, bounded trajectory history reading, and
 * conservative behavior fact computation shared by Codex and WorkBuddy.
 *
 * Host-specific boundaries remain owned by each wrapper:
 *   - Codex: optional `resolveDesignGate` hook (evaluated before enabled /
 *     workspace checks so degraded paths still carry the attestation fact) and
 *     conservative unattributed call identity (`requireHostAttribution: false`).
 *   - WorkBuddy: strict per-host row attribution (`requireHostAttribution: true`),
 *     optional `projectDir` check (`workbuddy_project_scope_unavailable`), and
 *     no designGate fact.
 */
import path from 'node:path';
import {
  computeBehaviorFacts,
  type RuleContextV2,
  type RuleHistoryWindow,
  type ToolSemanticRegistry,
} from '@principles/core/runtime';
import type { SessionWriteTargets } from '@principles/core/runtime/internalization/rule-context-v2';
import type { ProductionRuleContextRequest, RuleContextProvider } from './production-rulehost-gate.js';
import { assembleBehaviorHistory, computeConservativeBehaviorFacts } from './behavior-history.js';
import { readWorkspaceRuleContextRowsBefore } from './workspace-behavior-evidence.js';
import { resolveWorkspaceSessionWriteTargets, unavailableSessionWriteTargets } from './session-write-targets.js';

const HISTORY_LIMIT = 100;
const MAX_REASON_LENGTH = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unavailable(
  reason: string,
  designGate?: RuleContextV2['facts']['designGate'],
  sessionWriteTargets?: SessionWriteTargets,
): RuleContextV2 {
  const normalizedReason = reason.replace(/\s+/g, ' ').slice(0, MAX_REASON_LENGTH);
  const history: RuleHistoryWindow = {
    status: 'unavailable',
    unavailableReason: normalizedReason,
    truncated: false,
    calls: [],
  };
  return {
    version: 2,
    history,
    facts: {
      ...computeBehaviorFacts(history, null, null),
      ...(designGate !== undefined ? { designGate } : {}),
      // Early exits could not locate session/project scope: unavailable for the
      // same structured reason. Only branches that DID locate scope pass a
      // computed value.
      sessionWriteTargets: sessionWriteTargets ?? unavailableSessionWriteTargets(normalizedReason),
    },
  };
}

export interface WorkspaceRuleContextProviderConfig {
  readonly hostKind: 'codex' | 'workbuddy';
  /** The resolved PD governance workspace whose trajectory database is authoritative. */
  readonly workspaceDir: string;
  /** Native host project cwd; history rows must match this stored scope. */
  readonly projectDir?: string;
  /**
   * When true (WorkBuddy), missing/non-absolute projectDir returns
   * `${hostKind}_project_scope_unavailable` right after workspace scope check.
   * When false (Codex), non-absolute projectDir is folded into
   * `${hostKind}_pre_tool_scope_mismatch`.
   */
  readonly requireProjectDirBeforePreToolCheck: boolean;
  readonly enabled: boolean;
  /** Timestamp captured immediately after decoding the PreToolUse hook event. */
  readonly cutoffAt: Date;
  /** Host-authoritative current call ID (`tool_use_id` / `call_id`), excluded even on timestamp ties. */
  readonly currentCallId: string;
  readonly toolSemantics: ToolSemanticRegistry;
  /**
   * When true (WorkBuddy), read ONLY rows stamped with `hostKind`, fail closed
   * on cross-host or unattributed rows, and pass `currentCallId` into
   * `assembleBehaviorHistory`. When false (Codex), keep call identity
   * conservatively `unproven`.
   */
  readonly requireHostAttribution: boolean;
  /**
   * Optional host-native design-gate resolver (Codex only). Evaluated right
   * after `session_id_invalid` and before `enabled` / `workspace_scope_mismatch`
   * so degraded paths still carry the attestation fact.
   */
  readonly resolveDesignGate?: (args: {
    readonly request: ProductionRuleContextRequest;
    readonly workspaceDir: string;
    readonly projectDir: string;
    readonly sessionId: string;
  }) => RuleContextV2['facts']['designGate'];
}

export function createWorkspaceRuleContextProvider(config: WorkspaceRuleContextProviderConfig): RuleContextProvider {
  const workspaceDir = path.resolve(config.workspaceDir);
  const projectDir = config.projectDir !== undefined ? path.resolve(config.projectDir) : undefined;

  return (request: ProductionRuleContextRequest): unknown => {
    if (typeof request.sessionId !== 'string' || request.sessionId.trim().length === 0) {
      return unavailable('session_id_invalid');
    }

    const designGate = config.resolveDesignGate !== undefined && projectDir !== undefined
      ? config.resolveDesignGate({ request, workspaceDir, projectDir, sessionId: request.sessionId })
      : undefined;

    if (!config.enabled) return unavailable(`${config.hostKind}_rule_context_disabled`, designGate);
    if (path.resolve(request.workspaceDir) !== workspaceDir) return unavailable('workspace_scope_mismatch', designGate);

    if (config.requireProjectDirBeforePreToolCheck && (projectDir === undefined || !path.isAbsolute(projectDir))) {
      return unavailable(`${config.hostKind}_project_scope_unavailable`, designGate);
    }

    const raw = request.rawPayload;
    const toolInput = isRecord(raw) && isRecord(raw.toolInput) ? raw.toolInput : null;
    if (toolInput === null
      || toolInput.toolName !== request.toolName
      || !isRecord(toolInput.params)
      || projectDir === undefined
      || !path.isAbsolute(projectDir)
      || config.currentCallId.trim().length === 0) {
      return unavailable(`${config.hostKind}_pre_tool_scope_mismatch`, designGate);
    }

    const cutoff = config.cutoffAt;
    if (!(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) {
      return unavailable('history_cutoff_invalid', designGate);
    }

    // Session/project scope is proven here, so the session-wide lower bound is
    // computed independently of the 100-row window and rides on every later
    // history verdict (scope incomplete, no prior history, failure).
    const sessionWriteTargets = resolveWorkspaceSessionWriteTargets({
      workspaceDir,
      projectDir,
      hostKind: config.hostKind,
      sessionId: request.sessionId,
      cutoffAt: cutoff,
      currentToolUseId: config.currentCallId,
      request,
      toolSemantics: config.toolSemantics,
    });

    try {
      const historyRows = readWorkspaceRuleContextRowsBefore(
        workspaceDir,
        {
          sessionId: request.sessionId,
          projectDir,
          beforeCreatedAt: cutoff.toISOString(),
          excludeToolUseId: config.currentCallId,
          limit: HISTORY_LIMIT,
          ...(config.requireHostAttribution ? { hostKind: config.hostKind } : {}),
        },
      );
      if (historyRows.unscopedPriorRows) {
        return unavailable('trajectory_project_scope_incomplete', designGate, sessionWriteTargets);
      }
      if (config.requireHostAttribution && (historyRows.otherHostRows ?? 0) > 0) {
        return unavailable(`${config.hostKind}_history_attribution_conflict`, designGate, sessionWriteTargets);
      }
      if (historyRows.rows.length === 0) {
        if (config.requireHostAttribution && (historyRows.unattributedRows ?? 0) > 0) {
          return unavailable(`${config.hostKind}_history_attribution_unprovable`, designGate, sessionWriteTargets);
        }
        return unavailable('no_prior_session_history', designGate, sessionWriteTargets);
      }
      if (config.requireHostAttribution && (historyRows.unattributedRows ?? 0) > 0) {
        return unavailable(`${config.hostKind}_history_attribution_unprovable`, designGate, sessionWriteTargets);
      }

      const history = assembleBehaviorHistory(historyRows.rows, historyRows.truncated, {
        projectDir,
        toolSemantics: config.toolSemantics,
        ...(config.requireHostAttribution ? { currentToolUseId: config.currentCallId } : {}),
      });
      const facts = computeConservativeBehaviorFacts(
        history,
        { path: request.targetPath, evidence: request.targetEvidence },
        null,
      );
      return {
        version: 2,
        history,
        facts: {
          ...facts,
          ...(designGate !== undefined ? { designGate } : {}),
          sessionWriteTargets,
        },
      } satisfies RuleContextV2;
    } catch (error: unknown) {
      return unavailable(
        `trajectory_history_unavailable:${error instanceof Error ? error.message : String(error)}`,
        designGate,
        sessionWriteTargets,
      );
    }
  };
}
