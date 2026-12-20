/**
 * PRI-482 Phase 3 — Production RuleContext v2 assembler
 *
 * Converts raw TrajectoryDatabase rows into a validated RuleHistoryWindow,
 * and provides buildProductionRuleContext for gate integration.
 *
 * ERR prevention:
 *   - ERR-001: every row field is validated as unknown. No `as` bypass on
 *     parsed params_json or outcome.
 *   - ERR-024: buildProductionRuleContext fail-soft — query failure returns
 *     unavailable, never throws.
 *   - ERR-025: callers use recordToolCall → getRuleHostContextRows → this
 *     assembler, covering the full production chain.
 *
 * Spec: docs/archive/superpowers/specs/2026-06-27-rulecode-context-vision-design.md §5.
 */

import {
  UNAVAILABLE_RULE_CONTEXT,
  type RuleTargetEvidence,
  type SessionWriteTargets,
} from '@principles/core/runtime/internalization/rule-context-v2';
import { assembleBehaviorHistory, computeConservativeBehaviorFacts } from '@principles/host-runtime/behavior-history';
import type { ReadSessionActivityRows, SessionActivityRows } from '@principles/host-runtime/fact-assembler';
import { defaultExemptPrefixes } from '@principles/host-runtime/rule-policy-host-defaults';
import { computeSessionWriteTargets, unavailableSessionWriteTargets } from '@principles/host-runtime/session-write-targets';
import { OPENCLAW_TOOL_SEMANTICS } from '../constants/tool-semantics.js';
import type {
  RuleContextV2,
  RuleHistoryWindow,
  RuleHostInput,
} from '@principles/core/runtime';
import type {
  RuleHostContextResult,
  RuleHostContextRow,
} from '@principles/core/trajectory-types';

// ── types ──────────────────────────────────────────────────────────────────

/**
 * Minimal interface for the data source that TrajectoryDatabase satisfies.
 * Allows testing buildProductionRuleContext without a real DB.
 */
export interface RuleContextDataSource {
  getRuleHostContextRows(sessionId: string, limit: number): RuleHostContextResult;
  /**
   * Read-only, whole-session write rows with id < beforeId (no window limit).
   * Optional so a source that cannot provide it degrades to an explicit
   * session_write_rows_unsupported instead of breaking; TrajectoryDatabase has it.
   */
  getSessionWriteRowsBefore?(
    sessionId: string,
    beforeId: number,
    isWriteTool: (toolName: string) => boolean,
  ): readonly RuleHostContextRow[];
  /**
   * Read-only session activity rows with id < beforeId, newest first, at most
   * `limit` (task 11.3). Optional for the same reason; TrajectoryDatabase has it.
   */
  getSessionActivityRowsBefore?(
    sessionId: string,
    beforeId: number,
    limit: number,
  ): SessionActivityRows;
}

/**
 * Fact_Assembler reader over an OpenClaw data source. The id bound is the
 * current call's upper bound (OpenClaw stores a call at after_tool_call, so
 * `beforeKey` may be `NO_CURRENT_CALL_ID_BOUND`). A source without the optional
 * method yields a reader that throws `session_activity_rows_unsupported`, which
 * the assembler reports as unknown activity facts with that reason.
 */
export function createOpenClawSessionActivityRowReader(source: RuleContextDataSource): ReadSessionActivityRows {
  const read = source.getSessionActivityRowsBefore?.bind(source);
  return (sessionId, beforeKey, limit) => {
    if (read === undefined) throw new Error('session_activity_rows_unsupported');
    if (typeof beforeKey !== 'number') throw new Error('history_cutoff_invalid');
    return read(sessionId, beforeKey, limit);
  };
}

// ── internal constants ─────────────────────────────────────────────────────

const DEFAULT_HISTORY_LIMIT = 20;

/**
 * Session ids the OpenClaw hook layer substitutes when the host gave none. They
 * name no real session, so no per-session fact may be derived from them.
 */
const PLACEHOLDER_SESSION_IDS: ReadonlySet<string> = new Set(['unknown', 'openclaw:session-unavailable']);

/** OpenClaw stores a call at after_tool_call: at PreToolUse the current call is not stored, so no id bound is needed. */
const NO_CURRENT_CALL_ID_BOUND = Number.MAX_SAFE_INTEGER;

/**
 * Reader of the session's earlier tool calls for the RulePolicyV2 gate, which hands every host an ISO
 * time as `beforeKey`. OpenClaw stores a call at after_tool_call, so at the gate the current call is
 * not stored yet and no bound is needed: the key is ignored and a placeholder session id (one that
 * names no real session) is refused rather than read.
 */
export function createOpenClawPolicyActivityReader(source: RuleContextDataSource): ReadSessionActivityRows {
  const read = createOpenClawSessionActivityRowReader(source);
  return (sessionId, _beforeKey, limit) => {
    if (PLACEHOLDER_SESSION_IDS.has(sessionId)) throw new Error('session_id_unavailable');
    return read(sessionId, NO_CURRENT_CALL_ID_BOUND, limit);
  };
}

export function assembleHistoryFromRows(rows: readonly RuleHostContextRow[], truncated: boolean, projectDir: string): RuleHistoryWindow {
  return assembleBehaviorHistory(rows, truncated, { projectDir, toolSemantics: OPENCLAW_TOOL_SEMANTICS });
}

function computeOpenClawSessionWriteTargets(
  sessionId: string,
  source: RuleContextDataSource,
  projectDir: string,
  currentWriteTargets: readonly string[],
): SessionWriteTargets {
  if (PLACEHOLDER_SESSION_IDS.has(sessionId)) return unavailableSessionWriteTargets('session_id_unavailable');
  const readRows = source.getSessionWriteRowsBefore?.bind(source);
  if (readRows === undefined) return unavailableSessionWriteTargets('session_write_rows_unsupported');
  return computeSessionWriteTargets({
    readSessionWriteRows: (sid, beforeKey, isWriteTool) => {
      if (typeof beforeKey !== 'number') throw new Error('history_cutoff_invalid');
      return readRows(sid, beforeKey, isWriteTool);
    },
    sessionId,
    beforeKey: NO_CURRENT_CALL_ID_BOUND,
    currentTargets: currentWriteTargets,
    exemptPrefixes: defaultExemptPrefixes('openclaw'),
    toolSemantics: OPENCLAW_TOOL_SEMANTICS,
    projectRoot: projectDir,
  });
}

// ── buildProductionRuleContext ─────────────────────────────────────────────

/**
 * Build a RuleContextV2 from the production data source (TrajectoryDatabase).
 *
 * ERR-024: if the query or assembly fails, returns an unavailable context
 * (fail-soft). Never throws.
 *
 * sameActionBlockCount is always null in this version (spec §5.4:
 * session-tracker.blockedAttempts is a session total, not per-action).
 */
export function buildProductionRuleContext(
  sessionId: string | null | undefined,
  targetPath: string | null,
  source: RuleContextDataSource,
  projectDir: string,
  limit: number = DEFAULT_HISTORY_LIMIT,
  targetEvidence?: RuleTargetEvidence,
  currentWriteTargets: readonly string[] = [],
): RuleContextV2 {
  // Guard: no session → no context
  if (!sessionId || typeof sessionId !== 'string' || sessionId.length === 0) {
    return UNAVAILABLE_RULE_CONTEXT;
  }

  // Computed independently of the history window and BEFORE it, so the fail-soft
  // unavailable context below carries it too (it never throws).
  const sessionWriteTargets = computeOpenClawSessionWriteTargets(sessionId, source, projectDir, currentWriteTargets);

  try {
    const result = source.getRuleHostContextRows(sessionId, limit);
    const history = assembleHistoryFromRows(result.rows, result.truncated, projectDir);

    // OpenClaw shell/unknown-host tools can read or mutate files outside the
    // structured read/write vocabulary, and a truncated window cannot prove
    // absence. Match the Codex/WorkBuddy conservative degradation instead of
    // turning partial visibility into negative or exact-count facts.
    // sameActionBlockCount = null (spec §5.4 — no reliable per-action source)
    const facts = computeConservativeBehaviorFacts(history, { path: targetPath, evidence: targetEvidence }, null);

    return {
      version: 2,
      history,
      facts: { ...facts, sessionWriteTargets },
    };
  } catch {
    // ERR-024: fail-soft — never let a DB error propagate to the rule host
    return unavailableContext('query or assembly failed', sessionWriteTargets);
  }
}

// ── internal helpers ───────────────────────────────────────────────────────

function unavailable(reason: string): RuleHistoryWindow {
  return {
    status: 'unavailable',
    unavailableReason: reason,
    truncated: false,
    calls: [],
  };
}

function unavailableContext(reason: string, sessionWriteTargets: SessionWriteTargets): RuleContextV2 {
  return {
    version: 2,
    history: unavailable(reason),
    facts: {
      priorReadOfTarget: 'unknown',
      readCount: null,
      writeCount: null,
      uniqueWritePathCount: null,
      sameActionBlockCount: null,
      sessionWriteTargets,
    },
  };
}
