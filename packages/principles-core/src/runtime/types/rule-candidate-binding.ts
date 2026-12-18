import type { LedgerPrinciple } from './ledger-store.js';

export interface RuleCandidateBindingRevision {
  revision: number;
  decisionId: string;
  requestId: string;
  action: 'bind' | 'revoke';
  principleId: string;
  reason: string;
  decidedAt: string;
  owner: { actorId: string; source: 'authenticated_console' };
  reviewedCandidateDigest: string;
  reviewedPrincipleDigest: string;
}
export interface RuleCandidateBinding { candidateId: string; revisions: RuleCandidateBindingRevision[] }
/**
 * PRI-1146 / SPEC v0.6 §6: `source_declared_relation` is a SYSTEM source
 * declaration reconstructed from the V2 diagnostician artifact — it is NOT an
 * Owner binding. A source-declared identity is never an Owner receipt.
 * A verified consumer must reestablish its version- and artifact-bound
 * proof independently; a diagnostic declaration alone cannot authorize it.
 */
export type CandidateIdentityBasis = 'derived_candidate' | 'principle_reuse' | 'owner_rule_binding' | 'source_declared_relation';
export interface CandidateIdentityReceipt {
  candidateId: string;
  basis: CandidateIdentityBasis;
  principleId: string;
  bindingRevision?: number;
  decisionId?: string;
  /** Set only for separately verified machine associations. Never an approval. */
  sourceAssociationDigest?: string;
}
type CandidateIdentityUnresolvedReason = 'ledger_unavailable' | 'ledger_corrupt' | 'candidate_missing' | 'candidate_kind_invalid' | 'candidate_kind_not_ledger_eligible' | 'missing' | 'ambiguous' | 'conflicting_authorities' | 'target_missing' | 'target_ineligible' | 'binding_revoked' | 'source_relation_invalid' | 'source_relation_stale' | 'related_candidate_unresolved';
export type CandidatePrincipleIdentityResolution =
  | ({ status: 'resolved'; checkedAt: string } & CandidateIdentityReceipt)
  | { status: 'unresolved'; reason: CandidateIdentityUnresolvedReason; nextAction: string };
/** The caller loads existing persistence. Core validates the linked records, never model text. */
export interface RuleCandidateMaterial {
  candidate: unknown;
  task: unknown;
  run: unknown;
  artifact: unknown;
  /** For a committed diag_router candidate, loaded from task.inputRef. */
  parentTask?: unknown;
}
export interface RuleCandidateBindingSources {
  /** Current production callers retain historical replays/revocations, not new manual links. */
  writeMode?: 'history_only';
  loadCandidateMaterial(candidateId: string): Promise<RuleCandidateMaterial | null>;
}
export type RuleCandidateBindingRequest =
  | { action: 'bind'; principleId: string; expectedRevision: number; expectedCandidateDigest: string; expectedPrincipleDigest: string; reason: string; requestId: string; resumeOnce: true }
  | { action: 'revoke'; expectedRevision: number; reason: string; requestId: string; resumeOnce: false };
export interface RuleCandidateBindingMutation {
  candidateId: string;
  request: RuleCandidateBindingRequest;
  owner: { actorId: string; source: 'authenticated_console' };
}
export type RuleCandidateBindingFailure = { ok: false; reason: string; nextAction: string };
export type RuleCandidateBindingMutationResult = RuleCandidateBindingFailure | {
  ok: true;
  status: 'bound' | 'already_bound' | 'revoked' | 'already_revoked';
  binding: RuleCandidateBindingRevision;
  runtimeDeactivated: false;
  inFlightOperationsMayComplete: true;
};
export type RuleCandidateBindingReview = RuleCandidateBindingFailure | {
  ok: true;
  candidateId: string;
  candidateMaterial: RuleCandidateMaterial;
  reviewedCandidateDigest: string;
  currentRevision: number;
  currentBinding: RuleCandidateBindingRevision | null;
  eligibleTargets: { principle: LedgerPrinciple; reviewedPrincipleDigest: string }[];
};
