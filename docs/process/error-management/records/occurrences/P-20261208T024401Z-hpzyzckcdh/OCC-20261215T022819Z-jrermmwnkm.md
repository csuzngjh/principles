<!-- pd-error-record
{
  "schemaVersion": 1,
  "recordType": "occurrence",
  "occurrenceId": "OCC-20261215T022819Z-jrermmwnkm",
  "patternRecordId": "P-20261208T024401Z-hpzyzckcdh",
  "displayId": "ERR-221",
  "originPattern": "EP-07",
  "observedAt": "2026-12-15",
  "source": "PRI-1344 / PR #3065 review (fourth pass, correction)",
  "invariant": "recovered-evidence-is-handed-to-a-diagnosis",
  "severity": "P2",
  "escaped": "none",
  "caughtBy": "pr-review",
  "guard": "pain-evidence-recovery.test.ts: a pending reopen request is honored before a binding that has become unreadable (family re-opened, then refused), and is deferred — not refused — while its family is in flight (regression, red pre-fix)"
}
-->

The durable reopen request introduced for this very pattern was itself placed behind a step that can end it. The recovery authority resolved the session binding before it looked for the in-flight family and fulfilled a pending request, so on a later cycle a binding that could not be read refused the run first; the patrol booked that refusal against the cumulative attempt budget or — for a permanent one — as terminal, and the request ended unfulfilled. The evidence stayed behind a finished diagnosis, which is the outcome the request exists to prevent. My own note on the residual described it as "three consecutive refusals", which was also wrong: the budget counts every attempt, successful recoveries included, and a permanent refusal is terminal at once.

The re-open needs nothing but the pain id. The in-flight probe and the fulfillment now run before the binding is resolved: a pending request is honored whenever nothing is in flight (the refusal that follows concerns further recovery only), and a request whose family is in flight is deferred rather than refused, so no refusal can end it before the re-open it asks for. Found by CodeRabbit's fourth analysis of PR #3065 as a correction of the author's residual note; fixed in the fifth round.
