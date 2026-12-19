<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "occurrence",
  "occurrenceId": "OCC-20261219T115500Z-selfreview",
  "patternRecordId": "P-ERR-024",
  "displayId": "ERR-024",
  "originPattern": "EP-02",
  "observedAt": "2026-12-19",
  "source": "CORE-10 round-2 remediation self-review (PR #3129 follow-up)",
  "invariant": "time-point-filter-must-cover-rewrite-in-place",
  "severity": "P1",
  "escaped": "self-review",
  "caughtBy": "self-review",
  "guard": "scripts/dev/pd-lab/time-point-workspace.mjs modificationColumns refusal + ROW_MODIFIED_AFTER_CUTOFF"
}
-->

- **What happened**: Round-2 remediation rebuilt each snapshot database as a per-event, per-time-point view filtered by each table's BIRTH column (`created_at` etc.). During adversarial self-review of that fix I found the rule was still one-path: a row born before the cutoff but rewritten after it in place (`created_at <= cutoff`, `updated_at > cutoff` — `tasks`, `pi_artifacts`, `fact_requests`, `sessions` all carry `updated_at`) passed the birth filter and carried its post-cutoff content into the workspace, while the read-boundary verifier checked the same birth column only.
- **Why it's wrong**: A time-point claim enforced through one time column per table is not enforcement where the runtime reads: SQLite UPDATE overwrites in place and keeps no history, so the row's current content is NOT its cutoff content whenever any rewrite-tracking column parses past the cutoff. Birth-only filtering proves the row EXISTED at the cutoff, not that its content is the cutoff's.
- **How to prevent**: Treat every time-like, non-birth, non-expiry column as a rewrite marker: a kept row carrying one parsed past the cutoff cannot be projected back, so the sample is refused (TIME_POINT_ISOLATION_IMPOSSIBLE — retrospective only), and the materialized-phase read-boundary verification mirrors the same rule (ROW_MODIFIED_AFTER_CUTOFF). Expiry-style columns are exempt (a row may point at a later expiry from birth). Corrected in PR #3129 follow-up: `scripts/dev/pd-lab/time-point-workspace.mjs` (`modificationColumns`, builder refusal, `ROW_MODIFIED_AFTER_CUTOFF`), negatives at module level and through both real entries.
