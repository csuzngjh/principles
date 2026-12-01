/**
 * 5B-F — read-only "rule compatibility scan" view shared by the console server
 * and the browser.
 *
 * This is a DELIBERATELY reduced projection of the core scan result:
 * reason-granular counts + bounded activation-id samples, never the per-row
 * findings array. The console needs to answer "did this upgrade verify my
 * rules?", not to re-render the CLI report.
 *
 * Type-only: the browser validates the wire payload in
 * `ui/utils/validators.ts`; the server maps it in `server/routes/compatibility-scan.ts`.
 */
export interface CompatibilityScanUnscannableView {
  reason: string;
  count: number;
  sampleActivationIds: string[];
}

/**
 * PRI-1326 — reduced evidence-semantics classification projection. Counts +
 * per-defect-class totals + bounded artifact-id samples, never raw findings.
 */
export interface CompatibilityScanEvidenceView {
  status: 'clean' | 'evidence_incompatible' | 'incomplete';
  scannedArtifacts: number;
  /** Total evidence-semantics findings across all classified artifacts. */
  findingsTotal: number;
  /** defectClass → finding count for incompatible artifacts. */
  byClass: Record<string, number>;
  /** Artifact ids currently ACTIVE among the incompatible findings. */
  activeArtifactIds: string[];
  /** Validated artifacts that could not be classified. */
  unverifiedCount: number;
  nextAction?: string;
}

export interface CompatibilityScanViewData {
  status: 'clean' | 'incomplete' | 'legacy_dependency' | 'no_state_db' | 'scan_failed';
  scannedActivations: number;
  /** Empty = every ACTIVE row was read. */
  unscannable: CompatibilityScanUnscannableView[];
  findingsTotal: number;
  /** PRI-1326 evidence-semantics classification over validated rule artifacts. */
  evidence?: CompatibilityScanEvidenceView;
  reason?: string;
  nextAction?: string;
}
