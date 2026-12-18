/** Owner-facing projection DTOs for the rule-candidate binding queue (PRI-1048).
 * Derived read-only views over existing authorities (state.db tasks/candidates,
 * trajectory.db pain_events, the principle ledger, the internalization chain).
 * No new persisted state; the Ledger remains the only binding authority. */

/** Which owner feedback produced the candidate. Text is null when the pain
 * record is gone — the UI must show 未记录, never fabricate a quote.
 * `source: 'unreadable'` means the trajectory store could not be read at all
 * (missing or corrupt), so the UI must show 记录暂不可读 instead of claiming
 * the pain was never recorded. */
export interface RuleBindingPainSourceView {
  painId: string;
  text: string | null;
  source: string;
  createdAt: string | null;
}

/** The formal principle a candidate is currently bound to (ledger authority). */
export interface RuleBindingBoundPrincipleView {
  principleId: string;
  text: string;
  status: string;
  version: number;
  revision: number;
  decidedAt: string;
}

/** Where the bound candidate's regeneration chain stands. `stageKind` names the
 * deepest internalization task reached ('scribe', 'artificer', …). Blocked
 * carries the server's reasonCode (e.g. textual_basis_unanchored) verbatim. */
export interface RuleBindingGenerationView {
  stage: 'not_built' | 'in_progress' | 'blocked' | 'advanced' | 'ambiguous';
  stageKind: string | null;
  reasonCode: string | null;
  detail: string | null;
}

/** Real backend revision eligibility, resolved by the production resolver
 * (resolveRuleBindingRevisionTarget + the same budget rule reviseRuleBindingOnce
 * enforces). The UI may only offer 修订并继续 when status === 'ready'. */
export interface RuleBindingResumeView {
  status: 'ready' | 'refused';
  reason: string | null;
  scribeTaskId: string | null;
  /** CAS input for the revise-once request (ready only). */
  taskRevisionEpoch: number | null;
}

/** PRI-1048 (Owner review R6 #4): read-only eligibility preview for the
 * source-correct-once capability (PRI-1047) — the bounded one-shot source
 * revision that applies when the Artificer stopped for a SOURCE-material
 * defect and the binding revision budget is spent. Click-time authority
 * stays with reviseRuleSourceOnce on the server. */
export interface RuleBindingSourceCorrectionView {
  status: 'ready' | 'unavailable';
  reason: string | null;
  /** CAS inputs for the source-correct-once request (ready only). */
  scribeTaskId: string | null;
  artificerTaskId: string | null;
  scribeArtifactDigest: string | null;
  expectedBindingRevision: number | null;
}

export type RuleBindingQueueBindingView =
  | { status: 'unlinked' }
  | { status: 'system_waiting' }
  | { status: 'bound'; principle: RuleBindingBoundPrincipleView }
  | { status: 'binding_revoked' }
  | { status: 'attention'; reason: string };

export interface RuleBindingQueueItem {
  candidateId: string;
  text: string;
  pain: RuleBindingPainSourceView;
  diagnosisStatus: string;
  binding: RuleBindingQueueBindingView;
  generation: RuleBindingGenerationView | null;
  resume: RuleBindingResumeView | null;
  /** PRI-1048 R6 #4: non-null only when bound (null = the capability does not apply). */
  sourceCorrection: RuleBindingSourceCorrectionView | null;
}

export interface RuleBindingQueueSummary {
  painGroups: number;
  candidates: number;
  bound: number;
  unlinked: number;
  blocked: number;
}

export interface RuleBindingQueueView {
  items: RuleBindingQueueItem[];
  summary: RuleBindingQueueSummary;
  truncated: boolean;
}

export interface RuleBindingTargetView {
  principleId: string;
  text: string;
  status: string;
  version: number;
  digest: string;
}

/**
 * SPEC-PD-PIPELINE-CONVERGENCE-3STAGE-001 Step 2 (PRI-1146 continuation):
 * Read-only shadow association suggestion from `diagnostician-association-shadow.ts`.
 *
 * Hard governance invariant (PD-Console-SPEC v0.6 §6.2):
 *   - `authorizesGeneration` is ALWAYS `false`;
 *   - never writes `ruleCandidateBindings` or starts Scribe;
 *   - `principleId` is non-null ONLY on a unique, eligible `proposed` hit;
 *   - ambiguous / dangling / unresolved results carry `status: 'unresolved'`,
 *     `principleId: null`, and an explicit warning for the Owner.
 */
export interface RuleBindingSuggestedTargetView {
  mode: 'shadow';
  source: 'source_declared_relation';
  authorizesGeneration: false;
  status: 'proposed' | 'unresolved';
  reason: string;
  nextAction: string | null;
  principleId: string | null;
  principleText: string | null;
  recommendationRef: string | null;
  targetCandidateId: string | null;
  ambiguityWarning: boolean;
}

export interface RuleBindingReviewView {
  candidateId: string;
  candidateText: string;
  sourcePain: RuleBindingPainSourceView;
  evidence: string;
  candidateDigest: string;
  currentRevision: number;
  currentBinding: { action: 'bind' | 'revoke'; principleId: string; reason: string; revision: number } | null;
  boundPrinciple: RuleBindingBoundPrincipleView | null;
  eligibleTargets: RuleBindingTargetView[];
  suggestedTarget: RuleBindingSuggestedTargetView | null;
  generation: RuleBindingGenerationView | null;
  resume: RuleBindingResumeView | null;
  sourceCorrection: RuleBindingSourceCorrectionView | null;
  resumeNotice: string;
}
