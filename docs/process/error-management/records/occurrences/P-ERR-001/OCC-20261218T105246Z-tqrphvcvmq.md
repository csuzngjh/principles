<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "occurrence",
  "occurrenceId": "OCC-20261218T105246Z-tqrphvcvmq",
  "patternRecordId": "P-ERR-001",
  "displayId": "ERR-001",
  "originPattern": "EP-01",
  "observedAt": "2026-12-18",
  "source": "PR #3127 review",
  "invariant": "no-as-cast-on-untrusted-json",
  "severity": "P2",
  "escaped": "pr-review",
  "caughtBy": "ci",
  "guard": "runtime-contract-loopback-helper"
}
-->

The extracted loopback OpenAI test helper parsed request bodies with JSON.parse(raw) as Record<string, unknown>, which the runtime contract gate rejected as ERR-001. Replaced with an unknown binding narrowed by an isRecord type guard.
