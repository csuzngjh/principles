/**
 * Public E0 forward-evidence writer seam.
 *
 * The implementation module also exposes internal correlation primitives used
 * by core tests and retention. Only the operations consumed by production
 * cross-package writers are part of this compatibility surface.
 */
export {
  claimFirstWriterProvenance,
  closeObservationOpportunity,
  forwardDigest,
  invalidateSessionNoPainLabelsAfterPain,
  jsonEvidenceTextEquivalent,
  linkPainToOpportunity,
  linkToolCallToOpportunity,
  markTurnCloseObserved,
  recordCoverageDiagnostic,
  recordObservationOpportunity,
  recordOpportunityGateDecision,
} from './forward-evidence.js';
export type { PdGateAction } from './forward-evidence.js';
