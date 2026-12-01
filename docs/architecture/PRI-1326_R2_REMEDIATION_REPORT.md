# PRI-1326-R2 Evidence Semantics Remediation Report

## A. Executive Summary

This remediation closes the reviewed evidence trust-boundary, scanner correctness, replay-matrix, business-regression, operator-visibility, TypeScript, and release-intent defects on PR #2852 without creating a second scanner, a second evidence system, or a RuleCode redesign.

The production evidence boundary remains host-owned: live `input.action.targetEvidence` is derived by `buildRuleHostAction` from real tool names/params. Model-authored Artificer/Evaluator cases can no longer inject evidence provenance into replay. Replay-only evidence simulation is reserved for internally generated system matrix cases through a separate trusted conversion channel.

The scanner is now an acorn-backed AST/control-flow analyzer. It no longer treats comments, strings, diagnostic field reads, or nearby unrelated comparisons as evidence guards. Evidence must constrain the actual target/history decision path.

Final recommendation: **PASS_WITH_LIMITATIONS** because the P1 code fixes and focused regressions are closed, but the full browser/packaged/end-to-end gates are still pending on the final integrated tree.

## B. Findings Closure

| Finding | Status | Closure |
|---|---|---|
| Story A demo cannot activate RuleCode | FIXED | Demo rule now requires `targetEvidence === 'structured_path'` and uses normalized path only; pd-cli Story A tests pass. |
| Diagnostic evidence fields treated as guards | FIXED | AST scanner correlates guards to operands/control flow; diagnostic-only reads do not prove compatibility. |
| Path in reason near tool comparison rejected | FIXED | AST comparator analysis inspects actual operands; reason-only path use is not a target comparison. |
| Replay current/history path normalization mismatch | FIXED | Synthetic history rows with path evidence are normalized through the shared production normalizer; `./` parity and negative controls are covered. |
| Required-facts rules skip target-evidence matrix | FIXED | Matrix generation is integrated with required-fact counterfactuals rather than skipped wholesale. |
| Model can supply `actionTargetEvidence` | FIXED | Removed/rejected at model-facing schemas/validators; strict conversion rejects it; only internal system matrix conversion accepts it. |
| Unknown model-output fields survive validation | FIXED | Model-facing root/case objects are closed; validated golden traces are materialized into fresh allowlisted objects. |
| `host-liveness:` namespace model-controllable | FIXED | Model-authored cases using the reserved prefix are rejected. |
| Scanner comment masking string-unaware | FIXED | Scanner uses AST parsing; strings/comments/template text cannot masquerade as executable code. |
| Global targetEvidence/structured_path exemption | FIXED | Guard proof is subject- and control-flow-correlated. |
| Unrelated callIdentityRelation read exemption | FIXED | Historical outcome/write evidence requires a same-subject `distinct_from_current` proof. |
| Command comparison only first analyzed | FIXED | AST analysis evaluates each comparison; literal behavior-shape matching remains legal while cross-row/non-literal identity inference fails closed. |
| Weak-target matrix cases fixed to allow | FIXED | Weak-target matrix rows no longer independently carry proven distinct failure evidence; matrix tests target provenance without encoding unrelated Owner policy. |
| Cross-package fixtures use legacy fallback | FIXED | Positive fixtures converted; deliberate negative fixtures retained. Removed stale v1 `implementationPlan` extra field rejected by strict closure. |
| Console seed safe rule incompatible | FIXED | Seed and healthy console fixtures use structured-path evidence semantics. |
| TypeScript TestWorkspace mismatch | FIXED | PRI-1326 E2E reuses shared `createTestWorkspace`; core typecheck passes. |
| Whitespace implementation counted clean | FIXED | Read model treats whitespace-only code as missing/unclassifiable, with regression coverage. |
| CLI hides skipped artifacts when findings exist | FIXED | Skipped/unverified evidence is rendered independently in mixed scans. |
| Console hides unverified count when findings exist | FIXED | Activation page displays unverified count independently, bilingual copy included. |
| Defect remediation always raw-path advice | FIXED | Remediation uses deduplicated defect-class-specific next actions; writer surfaces all bounded actions. |
| Private pd-console package in changeset | FIXED | Private package declaration removed; publishable installer intent retained. |
| Exit-code documentation contradiction | FIXED | SOURCE-AND-PLAN now documents the implemented exit contract. |
| Full-history scan installer budget | NOT_REPRODUCED | No new failure evidence was found in this remediation; the scan remains read-only and bounded by the existing installer contract. |

## C. Evidence Trust Boundary

- Production evidence source: host-side `buildRuleHostAction` extraction from real tool name/params/project context.
- Model output boundary: ordinary Artificer/Evaluator cases cannot declare `actionTargetEvidence`, unknown keys, or reserved `host-liveness:` IDs.
- Replay internal trusted boundary: only system-generated matrix cases may use evidence overrides through `systemAdversarialCasesToGoldenTrace`.
- GoldenTrace integrity: validated cases are materialized as fresh objects rather than trusted by object-identity casts.

## D. Scanner Correctness

- `structured_path` proof must be a positive exact evidence proof for the same current/historical subject and must dominate or be conjoined with the target-dependent comparison.
- `callIdentityRelation` proof must establish `distinct_from_current` for the same historical row before outcome/write evidence can affect enforcement.
- Missing/unproven identity is never independent-call proof.
- Comments, string contents, template text, and escaped quote text are not executable evidence.
- Unsupported complex data flow is conservative; the scanner does not claim whole-JavaScript points-to analysis.
- Scanner-focused validation: 59 scanner tests plus integration suites; full internalization suite 2158/2158 passed in the implementation pass.

## E. Replay Matrix

- Current target attribution, historical target attribution, and historical call identity are separate evidence requirements.
- Same-target comparisons require structured evidence on both sides.
- Independent historical failure rules are not forced to prove irrelevant path equality, while weak-target matrix rows no longer confound target evidence with proven failure facts.
- `./src/a.ts`/`src/a.ts` parity and missing-evidence negative controls are covered by trust-boundary/matrix tests.

## F. Regression Closure

- Story A: targeted pd-cli demo tests passed after core rebuild (19/19 in fixture remediation pass).
- Cross-package acceptance: final rerun passed (part of 35/35 with pipeline suite).
- RuleHost pipeline: final rerun passed (part of 35/35).
- CLI compatibility display: 7/7 display tests and 10/10 command tests passed in operator remediation pass.
- Console route/UI/model suites passed in their respective remediation passes.
- Core targeted matrix: scanner suites and evaluator/vslice/e2e suites passed after final scanner correction; one combined run reported 97/97, and trust implementation reported 2154/2154 internalization before scanner completion.

## G. CI & Build

Completed locally in this worktree:

- Core typecheck: PASS.
- Core build + dist hygiene: PASS.
- Scanner suites: PASS.
- Internalization suite: PASS (2158/2158 reported by scanner implementation pass).
- Activation suite: PASS (715/715 reported by trust-boundary implementation pass).
- Focused evaluator/golden/replay integration: PASS.
- pd-cli targeted Story A/cross-package/pipeline/display suites: PASS after final fixture correction.
- Console focused route/UI/model suites: PASS in implementation passes.
- Release intent guard: the fixed working-tree changeset was validated in an isolated committed overlay as PASS; the guard against the uncommitted worktree still correctly reported the pre-fix committed N-2 state.

Not yet rerun after the final integrated tree: full root build, full Console Playwright suites, packaged install smoke, release reproducibility, and full `verify:merge`. These are infrastructure/time-intensive end-to-end gates and remain required before merge.

## H. Remaining Risks

- The scanner intentionally remains conservative for complex interprocedural data flow, dynamic computed access, unusual boolean inversion idioms, and do/while fixed-point patterns.
- Full packaged-install and browser E2E gates have not yet been rerun on the final integrated tree.
- The PR branch still must be refreshed onto current `origin/main` and pushed; CI must confirm the final merged state.
- Installer full-history scan performance on very large long-lived workspaces was not newly benchmarked.

## I. Final Recommendation

**PASS_WITH_LIMITATIONS**. The P1 remediation is implemented and focused regression evidence is green, but final merge readiness depends on the remaining full CI/end-to-end gates listed above. No unchecked item in this report is represented as PASS.

