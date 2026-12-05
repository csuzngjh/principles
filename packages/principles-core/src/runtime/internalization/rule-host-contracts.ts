/**
 * Rule Host Contracts — Execution contracts for hosted code implementations
 *
 * PURPOSE: Define the constrained interface through which active code
 * implementations are executed. Implementations receive a frozen snapshot
 * of context and return one of four decisions.
 *
 * TRUST BOUNDARY:
 *   - RuleHostInput is a frozen snapshot — no live workspace handles
 *   - Implementations execute in a constrained vm context with minimal helpers
 *   - No filesystem, process, require, dynamic import, eval, or network access
 */

import type { CommandClass } from './command-class.js';
import type { CorrectionProposal } from './correction-proposal.js';
import type { RuleContextV2, CanonicalKind, RuleTargetEvidence } from './rule-context-v2.js';

// ---------------------------------------------------------------------------
// Input: Frozen snapshot provided to implementations
// ---------------------------------------------------------------------------

export interface RuleHostInput {
  action: {
    toolName: string;
    normalizedPath: string | null;
    paramsSummary: Record<string, unknown>;
    /**
     * PRI-634-F Phase 2 (Replay/Production Input Parity): canonical tool kind
     * resolved from the ToolSemanticRegistry (same registry instance for both
     * replay and production). Optional on purpose — v1 rules that never read
     * this field see `undefined` and behave exactly as before. Builders
     * receiving a registry/kind populate it; unknown tools resolve to 'other',
     * never throw.
     */
    canonicalKind?: CanonicalKind;
    /** Provenance of normalizedPath; absent means a legacy snapshot and is treated as unproven by evidence-aware rules. */
    targetEvidence?: RuleTargetEvidence;
    /** Host-verified official recovery operation; never supplied by tool params. */
    recoveryControl?: 'pd_status' | 'rulecode_deactivate' | 'mode_declare' | 'mode_waive';
    /**
     * Rule-policy Requirement 7.7: EVERY target of a write action as policy
     * keys (project-relative, '/' separated, lowercased on win32). Present only
     * when the complete set is proven; absent means "cannot prove all targets"
     * (parse failure, oversized patch, a target outside the project root) and
     * is never a partial list. Downstream reads absent as `target_unproven`.
     */
    targetPaths?: readonly string[];
    /**
     * Rule-policy Requirement 7.7: version-control effects of an execute
     * action. `[]` means "classified, no class"; absent means "could not be
     * classified" (unparsable structure). The two are not interchangeable.
     */
    commandClasses?: readonly CommandClass[];
  };
  workspace: {
    isRiskPath: boolean;
  };
  session: {
    sessionId?: string;
  };
  evolution: {
    epTier: number;
  };
  derived: {
    estimatedLineChanges: number;
    bashRisk: 'safe' | 'normal' | 'dangerous' | 'unknown';
  };
  /**
   * PRI-480 (RuleContext v2 — Phase 1): optional structured context describing
   * the recent tool-call history and derived behavior facts. Optional on purpose
   * — v1 rule implementations that never read this field see `undefined` and
   * behave exactly as before. Hosts opt in by populating the field; downstream
   * phases will gate new rule behavior on `context?.history.status === 'available'`.
   */
  context?: RuleContextV2;
}

// ---------------------------------------------------------------------------
// Decision: Four outcomes (PRI-114 adds auto_correct)
// ---------------------------------------------------------------------------

/** Longest `RuleHostResult.advisory`, in characters. */
export const RULE_HOST_ADVISORY_MAX = 3000;

export type RuleHostDecision = 'allow' | 'block' | 'requireApproval' | 'auto_correct';

// ---------------------------------------------------------------------------
// Meta: Exported by each implementation for identification
// ---------------------------------------------------------------------------

export interface RuleHostMeta {
  name: string;
  version: string;
  ruleId: string;
  coversCondition: string;
}

// ---------------------------------------------------------------------------
// Result: Structured output from a single implementation evaluation
// ---------------------------------------------------------------------------

export interface RuleHostResult {
  decision: RuleHostDecision;
  matched: boolean;
  reason: string;
  diagnostics?: Record<string, unknown>;
  ruleId?: string;
  principleId?: string;
  /**
   * Rule-policy reminder text (design §11): delivered to the model without
   * blocking the call. Only allowed with `decision: 'allow'`, at most
   * `RULE_HOST_ADVISORY_MAX` characters. `mergeDecisions` ignores it (a reminder
   * is `allow` + `matched:false`); the gate collects it after the merge.
   */
  advisory?: string;
  /** Present when decision is 'auto_correct'. Must pass validateCorrectionProposal(). */
  correctionProposal?: CorrectionProposal;
  /**
   * B1: present only when the producer's raw output was unusable and the
   * decision was synthesized fail-closed by normalizeRuleHostResult(). It marks
   * the result as a degradation, not the rule's own opinion, so consumers never
   * report it as an enforcement fact. `decision` stays the single verdict field.
   */
  degraded?: {
    reasonCode: 'invalid_result';
    notes?: string;
  };
}

// ---------------------------------------------------------------------------
// LoadedImplementation: A successfully loaded active implementation
// ---------------------------------------------------------------------------

export interface LoadedImplementation {
  implId: string;
  ruleId: string;
  meta: RuleHostMeta;
  evaluate: (_input: RuleHostInput) => RuleHostResult;
}
