<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "occurrence",
  "occurrenceId": "OCC-20261208T035526Z-hvtwcgvzmp",
  "patternRecordId": "P-ERR-222",
  "displayId": "ERR-222",
  "originPattern": "EP-02",
  "observedAt": "2026-12-08",
  "source": "PR #2988 review",
  "invariant": "conditional-automation-gates-producer-and-consumer",
  "severity": "P1",
  "escaped": "none",
  "caughtBy": "pr-review",
  "guard": "policy-refinement-full-chain-scan-gate-regression"
}
-->

CodeRabbit found that the automatic policy refinement scan ignored the full-chain consumer gate and could enqueue unexecutable policy_refiner work while the chain was disabled; the fix moved scan execution behind the same authoritative flag and proved the real consumer cycle creates no task in the disabled state.
