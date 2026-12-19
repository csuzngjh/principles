<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "pattern",
  "recordId": "P-ERR-235",
  "displayId": "ERR-235",
  "title": "Bounded multi-step cycle reports success when a later failed zero-count step breaks the loop",
  "status": "active",
  "category": "Process & Workflow",
  "ep": "EP-03",
  "createdAt": "2026-12-19",
  "source": "PR #3142 self-review"
}
-->

**What happened**: In PR #3142 the multi-session R5 idle audit loop stopped when the next iteration returned `auditedSessions: 0`, but the `break` ran before that step's `ok`/`skippedReason` were merged into the aggregate report. A later failed read (`trajectory_read_error`, `ok: false`, `auditedSessions: 0`) was therefore returned as `ok: true` with the first session's counts — a partial failure reported as success.

**Correct approach / Must check**: every step in a bounded aggregate loop must contribute its `ok` and failure reason before the loop terminates on a zero-count step; when a step reports `ok: false`, surface its `skippedReason` even if earlier steps succeeded, and add a regression test that injects a fault into a later iteration (verified red before the fix).
