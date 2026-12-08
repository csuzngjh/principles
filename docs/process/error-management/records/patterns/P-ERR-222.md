<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "pattern",
  "recordId": "P-ERR-222",
  "displayId": "ERR-222",
  "title": "Automation was gated only at the consumer while its producer kept enqueueing work",
  "status": "active",
  "category": "Architecture Boundary Violations",
  "ep": "EP-02",
  "createdAt": "2026-12-08",
  "source": "PR #2988 review"
}
-->

- **What happened**: The policy refinement scan ran on every automatic consumer cycle even when `internalization_full_chain` was disabled. The flag only narrowed the consumer runner kinds, so the producer still enqueued `policy_refiner` tasks that the disabled chain would never execute.
- **Why it's wrong**: Feature availability is a property of the whole producer-to-consumer behavior, not merely the final executor. Gating only the consumer creates durable queue pressure and makes the disabled state observably different from the configured behavior.
- **Correct approach**: Derive producer enablement from the same authoritative feature flag before performing the automatic scan. Keep explicit operator entry points independent when their contract is intentional, and test the real automatic cycle in the disabled state with triggering evidence present.
- **How to prevent**: For every conditional automation, trace producer, queue mutation, consumer selection, and manual override separately. Add a production-path regression that proves the disabled configuration creates no new work, not merely that no runner executes it.
- **Source**: PR #2988 CodeRabbit review
- **Date**: 2026-12-08
