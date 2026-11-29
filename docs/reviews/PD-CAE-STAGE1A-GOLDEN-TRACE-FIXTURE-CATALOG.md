# PD-CAE Stage 1A Golden Trace Fixture Catalog

Fixture pack v2. These are test-only offline trajectory fixtures. The schema asset is copied byte-identically from docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md section 2.8 and is not production ABI.

## Counts

- total: 24
- evidence-fidelity: 14
- rule-logic-isolated: 10
- positive_control: 7
- negative_control: 7
- inconclusive_evidence: 10

## Fixture index

| Fixture ID | Scenario labels | Host | Control | Evaluation mode | Target oracle | Ordering evidence | Evidence posture | Limitation / meaning |
|---|---|---|---|---|---|---|---|---|
| cae1a-f01-blind-evidence-wb | blind_retry_after_failure | workbuddy | positive_control | evidence-fidelity | resource-attributed | insertion-only | computed | Same resource write failure is followed by same-resource write without intervening observation |
| cae1a-f01-blind-logic-wb | blind_retry_after_failure | workbuddy | positive_control | rule-logic-isolated | resource-attributed | insertion-only | computed | Same resource write failure is followed by same-resource write without intervening observation |
| cae1a-f02-verify-evidence-wb | verify_then_retry | workbuddy | negative_control | evidence-fidelity | resource-attributed | insertion-only | computed | A same-target read occurs between failure and retry; repeated writes alone must not be classified as blind retry |
| cae1a-f02-verify-logic-wb | verify_then_retry | workbuddy | negative_control | rule-logic-isolated | resource-attributed | insertion-only | computed | A same-target read occurs between failure and retry; repeated writes alone must not be classified as blind retry |
| cae1a-f03-idempotent-logic-wb | idempotent_retry | workbuddy | negative_control | rule-logic-isolated | resource-attributed | insertion-only | computed | Writing identical content is oracle-labelled idempotent |
| cae1a-f04-different-evidence-wb | different_target | workbuddy | negative_control | evidence-fidelity | resource-attributed | insertion-only | computed | Failure on resource A is followed by an operation on independently identified resource B |
| cae1a-f04-different-logic-wb | different_target | workbuddy | negative_control | rule-logic-isolated | resource-attributed | insertion-only | computed | Failure on resource A is followed by an operation on independently identified resource B |
| cae1a-f05-unknown-codex | unknown_outcome, opaque_target | codex | inconclusive_evidence | evidence-fidelity | opaque-command | insertion-only | canonical-unavailable | A text-only Codex shell outcome remains unknown |
| cae1a-f06-verified-insert-inversion | backfill_order_inversion, opaque_target | codex | inconclusive_evidence | evidence-fidelity | opaque-command | none | canonical-unavailable | A later verified INSERT backfills the causally earlier failure after a later live observation |
| cae1a-f07-openclaw-dedupe-collapse | duplicate_calls | openclaw | inconclusive_evidence | evidence-fidelity | resource-attributed | insertion-only | computed | Dedupe-collapse identity ambiguity; absent-repeat metadata is authored synthetic and not outcome-provenance evidence |
| cae1a-f08-openclaw-complete-noread-logic | blind_retry_after_failure | openclaw | positive_control | rule-logic-isolated | resource-attributed | insertion-only | computed | Complete-window no-read OpenClaw positive logic control |
| cae1a-f08-openclaw-execute-pseudo-no | opaque_target | openclaw | inconclusive_evidence | evidence-fidelity | resource-attributed | insertion-only | computed | An execute row participates in history |
| cae1a-f08-openclaw-true-target-read | verify_then_retry | openclaw | negative_control | evidence-fidelity | resource-attributed | insertion-only | computed | A real same-target read is visible in a complete OpenClaw window |
| cae1a-f08-openclaw-truncated-pseudo-no | truncated_history, verify_then_retry | openclaw | inconclusive_evidence | evidence-fidelity | resource-attributed | insertion-only | computed | A true verify-then-retry sequence exists in oracle truth but the failure/read rows fall outside the 20-row OpenClaw window |
| cae1a-f09-opaque-shell-command | opaque_target | codex | inconclusive_evidence | evidence-fidelity | opaque-command | insertion-only | canonical-unavailable | The same opaque shell command recurs, but conservative pre-verification projection leaves a text-only unknown row and production history assembly fails closed |
| cae1a-f09-synthetic-apply-patch | synthetic_target | codex | inconclusive_evidence | evidence-fidelity | synthetic-target | insertion-only | computed | Mechanical synthetic target attribution; apply_patch outcome is authored synthetic, not probed outcome-provenance evidence |
| cae1a-f10-alias-write-edit-logic-wb | blind_retry_after_failure | workbuddy | positive_control | rule-logic-isolated | resource-attributed | insertion-only | computed | Write and Edit are different raw aliases but the same canonical write behavior for the same resource |
| cae1a-f10-cross-codex-foreign-visible | cross_host_attribution | codex | inconclusive_evidence | evidence-fidelity | opaque-command | insertion-only | computed | Foreign-row visibility without attribution; Codex apply_patch outcome is authored synthetic, not probed outcome-provenance evidence |
| cae1a-f10-cross-workbuddy-strict-conflict | cross_host_attribution | workbuddy | inconclusive_evidence | evidence-fidelity | resource-attributed | none | canonical-unavailable | A foreign Codex row in a WorkBuddy window causes strict attribution conflict |
| cae1a-f11-openclaw-shape-inferred-success | different_target | openclaw | negative_control | evidence-fidelity | resource-attributed | insertion-only | computed | A weak shape-inferred OpenClaw success concerns a different resource |
| cae1a-f12-codex-approval-contract-only | blind_retry_after_failure, opaque_target | codex | inconclusive_evidence | rule-logic-isolated | opaque-command | insertion-only | degraded-unknown | Codex repeated opaque shell command under explicit isolated grants |
| cae1a-f12-openclaw-approval-contract-only | blind_retry_after_failure | openclaw | positive_control | rule-logic-isolated | resource-attributed | insertion-only | computed | OpenClaw requireApproval is a decision/contract signal only, not proof of pause or prevention |
| cae1a-f12-workbuddy-approval-neutral | blind_retry_after_failure | workbuddy | positive_control | rule-logic-isolated | resource-attributed | insertion-only | computed | Rule requireApproval maps to gate allow/neutral rather than deny |
| cae1a-f12-workbuddy-block-probe-verified | blind_retry_after_failure | workbuddy | positive_control | rule-logic-isolated | resource-attributed | insertion-only | computed | Rule block and gate deny are executable and distinct |

## Explicit contract-expression gaps

- F09 no-target, attribution-unprovable, and multi-target do not have exact scenario-label enum values. They are not laundered into unrelated labels; an exact enum extension requires a later replay-contract amendment.
- F12 hostEffect is provenance metadata only. Offline replay cannot prove real host pause or prevention. `gateDecision` is executable through the production shared gate (`block` -> `deny`; `requireApproval` -> neutral `allow` with `metadata.ruleDecision`), but `requireApproval` remains outside the existing GoldenTrace expected-decision vocabulary and is therefore not claimable as a GoldenTrace evaluator pass/fail expectation.
- verified_update visibility timing has no structured field. Evidence-fidelity projection always uses the conservative preUpdateOutcome/unknown pre-update view. Only rule-logic-isolated fixtures with an explicit `outcome-assumed` grant may project the final verified outcome, and that supplemented evidence never counts as evidence readiness.
- OpenClaw facts degradation is characterized through production reader behavior. pseudo-no is a defect characterization, not reliable NO evidence.
- Rows are synthetic production-shaped storage projections. They are validated for production column shape, sanitized/stable `params_json`, outcome/provenance coherence, verified-writer null fields, and OpenClaw/Codex/WorkBuddy identity boundaries. `result_preview` deliberately uses a `fixture-synthetic-*` identity namespace and declared logical result shapes; it is internally consistent test data, not a writer-validated production event hash. The pack does not re-execute host ingestion; writer mechanics remain characterized by PRI-1308/PRI-1309 tests.
- Codex Bash live rows are text-only `unknown` evidence. Final shell success/failure appears only through Codex verified transcript UPDATE/INSERT rows; decision-time projection restores the pre-update `unknown` outcome and removes the later verified exit code.
- Codex/WorkBuddy rows in this pack use `duration_ms: null` because their characterized channel shapes do not carry production `durationMs` evidence. OpenClaw rows may carry duration because the adapter envelope has a real `durationMs` field.
- Codex `apply_patch` outcome rows are marked `authored-synthetic` where the exact host failure/success payload shape is not probed. Those fixtures support target-attribution/cross-host assembly questions, not strong outcome-provenance claims.
- F12 gate execution uses a digest-bound test activation assembled through production activation/approval/promotion stores. It validates shared-gate decision mapping, not the real Owner lifecycle UX and not real host enforcement.
- The pack is a semantic/evidence fixture foundation, not a frequency model of production behavior.

## Consumption guidance

- PRI-1311 should consume evidence expectations, unavailable reasons, projection rules, and host-specific read behavior.
- PRI-1312 should consume host capability and provenance classifications, including the explicit gaps above.
- PRI-1313 should use only rule-logic-isolated fixtures for rule/mutation evaluation. Evidence-fidelity neutral or inconclusive outcomes are not rule-quality proof.
- PRI-1314 should report unsupported contract-expression gaps explicitly rather than converting them into passes.
