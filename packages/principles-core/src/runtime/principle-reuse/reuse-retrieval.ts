/**
 * PRI-917 Slice 1 — read-only reuse retrieval over the existing Principle
 * Ledger.
 *
 * Reuses `loadLedger` (the single ledger authority) and the existing
 * principle-kind guard. Creates no repository, no database, no index, no
 * vector store, and no embedding service. It never writes: `derivedFromPainIds`,
 * the ledger schema, and `activation_decisions` are all untouched.
 *
 * @see docs/archive/specs/PRI-917-reuse-before-create-v0.1.md (SPEC v0.2)
 */

import { normalizePrincipleText } from '../../principle-text-normalization.js';
import { findExactDuplicatePrinciple } from '../store/sqlite-principle-ledger-store.js';
import { loadLedger } from '../../principle-tree-ledger.js';
import { isPrincipleLedgerEligibleKind } from '../store/candidate/recommendation-kind-resolver.js';
import { PRINCIPLE_STATUSES } from '../types/principle-enums.js';
import { isRecord } from '../candidate-intake.js';
import { selectReuseShortlist } from './reuse-shortlist.js';
import { isCanonicalBindingPrincipleId } from '../principle-tree/rule-candidate-binding.js';
import type {
  ReuseCandidateInput,
  ReusablePrinciple,
  ReuseShortlist,
  ReuseShortlistOptions,
} from './reuse-domain.js';

/**
 * Statuses a Principle may be reused into (SPEC §15).
 *
 * `active` and `candidate`/`probation` are included because that is where real
 * reusable knowledge lives — excluding `candidate` would leave almost nothing,
 * as the live ledger is overwhelmingly `candidate`. `archived` and `deprecated`
 * are excluded: reusing into a retired Principle would revive withdrawn
 * knowledge. Any unrecognised status is excluded fail-closed.
 */
const REUSABLE_PRINCIPLE_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'candidate',
  'probation',
]);

export function isReusablePrincipleStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  // Fail closed on a status outside the known enum: an unrecognised value is
  // treated as not reusable rather than optimistically reusable.
  if (!(PRINCIPLE_STATUSES as readonly string[]).includes(status)) return false;
  return REUSABLE_PRINCIPLE_STATUSES.has(status);
}

function normalizeLedgerEntry(entry: unknown): ReusablePrinciple | null {
  if (!isRecord(entry)) return null;
  const { id, text, triggerPattern, action, status } = entry;
  if (typeof id !== 'string' || id.length === 0) return null;
  return {
    id,
    text: typeof text === 'string' ? text : '',
    triggerPattern: typeof triggerPattern === 'string' ? triggerPattern : '',
    action: typeof action === 'string' ? action : '',
    status: typeof status === 'string' ? status : '',
  };
}

export function readReusablePrinciples(stateDir: string): ReusablePrinciple[] {
  const store = loadLedger(stateDir);
  // The ledger is an untrusted document (rc-1/rc-2): validate each entry's
  // fields instead of asserting the shape, so a malformed entry is skipped
  // rather than flowing a non-string into the tokenizer as if it were text.
  const entries = Object.values(store.tree.principles) as unknown[];
  const reusable: ReusablePrinciple[] = [];
  for (const entry of entries) {
    const normalized = normalizeLedgerEntry(entry);
    // Reuse targets must satisfy the same canonical UUID gate as identity
    // resolution; legacy T-NN / non-UUID rows would fail with target_ineligible.
    if (normalized && isCanonicalBindingPrincipleId(normalized.id) && isReusablePrincipleStatus(normalized.status)) reusable.push(normalized);
  }
  return reusable;
}

/**
 * Build the reuse shortlist for a candidate, from the canonical ledger.
 *
 * `recommendationKind` is checked with the SAME guard the intake write boundary
 * uses, so a non-principle candidate can never reach the reuse path (SPEC T6 —
 * the #1851 refusal semantics stay exactly as they are; this only makes the
 * reuse path refuse them too).
 */
export function buildReuseShortlist(
  input: ReuseCandidateInput,
  stateDir: string,
  options: ReuseShortlistOptions & { recommendationKind?: unknown } = {},
): ReuseShortlist {
  const { recommendationKind, ...shortlistOptions } = options;
  if (recommendationKind !== undefined && !isPrincipleLedgerEligibleKind(recommendationKind)) {
    return {
      candidates: [],
      eligibleCount: 0,
      consideredCount: 0,
      candidateKindEligible: false,
    };
  }
  return selectReuseShortlist(input, readReusablePrinciples(stateDir), shortlistOptions);
}

/** One canonical snapshot for the exact-match hint and existing semantic shortlist. */
export function buildIntakeReuseShortlist(input: ReuseCandidateInput, stateDir: string): { exactMatch: boolean; shortlist: ReuseShortlist } {
  const principles = readReusablePrinciples(stateDir);
  const exactMatch = findExactDuplicatePrinciple(principles, normalizePrincipleText(input.text)) !== null;
  return { exactMatch, shortlist: selectReuseShortlist(input, principles) };
}
