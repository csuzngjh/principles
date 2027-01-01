/**
 * Evidence-reference binding for Stage A (PRI-1059).
 *
 * Stage A output is untrusted. Structural validation proves the JSON shape is
 * correct; it does not prove the cited evidence exists in the context the model
 * was given. This module closes that gap deterministically:
 *
 *   trusted refs = refs actually present in the assembled diagnosis context
 *   output refs  = evidence[].sourceRef + causalChain[].evidenceRefs
 *
 * A model may still infer the wrong root cause from real evidence; that is an
 * Owner-governance problem. It may not invent evidence provenance.
 */

import type { DiagnosticianContextPayload, HistoryQueryEntry } from '../context-payload.js';

const OWNER_CORRECTION_REF = 'owner_correction';

function addTrustedRef(target: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const ref = value.trim();
  // Reserved sentinel: added explicitly below, and only when the Owner's
  // correction is actually present. Generic provenance sources must not be
  // able to smuggle it in through an evidence entry named "owner_correction".
  if (ref.length === 0 || ref === OWNER_CORRECTION_REF) return;
  target.add(ref);
}

/** Canonical citation identifiers for the exact rendered rows. Ambiguous
 * role/timestamp pairs receive no implicit citation (explicit evidence
 * elsewhere in the input is still independently admissible).
 */
export function conversationEvidenceRefs(
  entries: readonly HistoryQueryEntry[],
): (string | undefined)[] {
  const refs = entries.map((entry) => {
    const ts = typeof entry.ts === 'string' ? entry.ts.trim() : '';
    if (ts.length === 0) return undefined;
    switch (entry.role) {
      case 'user': return `owner_message:${ts}`;
      case 'assistant': return `agent_turn:${ts}`;
      // Failure provenance requires a separate witness; never infer it here.
      // A unique native row id is the citation the source-rule path can bind.
      // An unmatched row keeps the observation-time citation and the rule waits.
      case 'tool': {
        const rowId = entry.toolCallRowId;
        return typeof rowId === 'number' && Number.isSafeInteger(rowId) && rowId > 0
          ? `tool_call:${rowId}`
          : `tool_call:${ts}`;
      }
      case 'system': return `system_event:${ts}`;
      default: return undefined;
    }
  });
  const counts = new Map<string, number>();
  for (const ref of refs) if (ref !== undefined) counts.set(ref, (counts.get(ref) ?? 0) + 1);
  return refs.map((ref) => ref !== undefined && counts.get(ref) === 1 ? ref : undefined);
}

/**
 * Collect every source reference the current Stage A prompt legitimately
 * exposes to the model.
 *
 * Only `payload` participates: `sourceRefs` is what the prompt renders, and
 * `diagnosisTarget` carries the evidence and optional correction. Runner-only
 * predecessor refs are deliberately excluded because the model never sees them.
 */
export function collectTrustedEvidenceRefs(
  payload: DiagnosticianContextPayload,
): ReadonlySet<string> {
  const trusted = new Set<string>();

  for (const ref of payload.sourceRefs ?? []) addTrustedRef(trusted, ref);

  const target = payload.diagnosisTarget;
  for (const evidence of target?.evidence ?? []) addTrustedRef(trusted, evidence.sourceRef);

  // `owner_correction` is a prompt-defined synthetic ref, valid only when the
  // Owner's correction was actually supplied. It must never be a wildcard.
  if (target?.correctionEvidence) trusted.add(OWNER_CORRECTION_REF);

  // Bind `mode_declaration:<declarationTargetId>` only when decision-chain
  // evidence actually contains a declared record with a non-empty target id.
  const decisionChain = payload.decisionChainEvidence;
  if (decisionChain?.decisionEvidenceStatus === 'declared') {
    const targetId = typeof decisionChain.declarationTargetId === 'string'
      ? decisionChain.declarationTargetId.trim()
      : '';
    if (targetId.length > 0) {
      trusted.add(`mode_declaration:${targetId}`);
    }
  }

  for (const ref of conversationEvidenceRefs(payload.conversationWindow ?? [])) {
    addTrustedRef(trusted, ref);
  }

  return trusted;
}

interface UnboundEvidenceRef {
  /** JSON-ish path of the offending field, e.g. `evidence[0].sourceRef`. */
  readonly path: string;
  /** The untrusted reference exactly as the model emitted it. */
  readonly ref: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unboundRef(value: unknown, trusted: ReadonlySet<string>): string | null {
  if (typeof value !== 'string') return null;
  const ref = value.trim();
  return ref.length > 0 && !trusted.has(ref) ? ref : null;
}

/**
 * Return every evidence reference that is absent from the trusted set.
 * Returns `[]` for malformed output; the structural validator owns those errors.
 */
export function findUnboundEvidenceRefs(
  output: unknown,
  trusted: ReadonlySet<string>,
): readonly UnboundEvidenceRef[] {
  if (!isRecord(output)) return [];
  const unbound: UnboundEvidenceRef[] = [];

  if (Array.isArray(output.evidence)) {
    for (let i = 0; i < output.evidence.length; i++) {
      const entry = output.evidence[i];
      if (!isRecord(entry)) continue;
      const ref = unboundRef(entry.sourceRef, trusted);
      if (ref) unbound.push({ path: `evidence[${i}].sourceRef`, ref });
    }
  }

  if (Array.isArray(output.causalChain)) {
    for (let i = 0; i < output.causalChain.length; i++) {
      const entry = output.causalChain[i];
      if (!isRecord(entry) || !Array.isArray(entry.evidenceRefs)) continue;
      for (let j = 0; j < entry.evidenceRefs.length; j++) {
        const ref = unboundRef(entry.evidenceRefs[j], trusted);
        if (ref) unbound.push({ path: `causalChain[${i}].evidenceRefs[${j}]`, ref });
      }
    }
  }

  return unbound;
}

/** Stable, machine-greppable error lines for validator results and diagnostics. */
export function formatUnboundEvidenceRefErrors(
  unbound: readonly UnboundEvidenceRef[],
): string[] {
  return unbound.map(
    ({ path, ref }) =>
      `evidence_ref_unbound: ${path} cites "${ref}" which is not present in the trusted diagnosis context`,
  );
}
