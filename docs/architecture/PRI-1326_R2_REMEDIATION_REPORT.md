# PRI-1326-R2 Evidence Semantics Remediation Report

## A. Executive Summary

This remediation closes the reviewed evidence trust-boundary, scanner correctness, replay-matrix, business-regression, operator-visibility, TypeScript, and release-intent defects on PR #2852 without creating a second scanner, a second evidence system, or a RuleCode redesign.

The production evidence boundary remains host-owned: live `input.action.targetEvidence` is derived by `buildRuleHostAction` from real tool names/params. Model-authored Artificer/Evaluator cases can no longer inject evidence provenance into replay. Replay-only evidence simulation is reserved for internally generated system matrix cases through a separate trusted conversion channel.

The scanner is now an acorn-backed AST/control-flow analyzer. It no longer treats comments, strings, diagnostic field reads, or nearby unrelated comparisons as evidence guards. Evidence must constrain the actual target/history decision path.

Round 3 (this update) closes the second review wave: native-patch approval replay eligibility, guard-order/destructured-param scanner false rejections, controlled-pair matrix expectation semantics, blind-retry failure probes, parse-failure visibility, read-model scan hoisting, the ERR-001 gate violations, the packaged-payload acorn lock drift, and the wall-clock expiry fixture class. The router reconciliation that was missing from the review card is section J.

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
| Full-history scan installer budget | FIXED (round 3) | The per-artifact correlated activations rescan (no covering index) was hoisted into a single-pass join with first-seen-in-`activated_at ASC` parity proven by a dedicated regression test; the scan remains read-only and bounded by the existing installer contract. |
| **Round 3** — native `apply_patch` positive blocks approval-rule evaluation | FIXED | Shared production patch-header projection extracted (`extractFileHeaderPatchTargets`) and consumed by both the Codex design-gate provider and the evaluator's template derivation — only when the host semantic declaration for that exact tool is `canonicalKind: 'write'` + `writePayloadFormat: 'file-header-patch'` (never inferred from payload text). Matrix construction failure is now separated from declared-fact replay eligibility: executable approval counterfactuals still run, the matrix dimension is recorded `target_evidence_matrix_unverifiable:<reason>` with structured telemetry, and `passed` remains fail-closed false while coverage is unavailable. Runner integration tests added. |
| **Round 3** — sequential guard ordering falsely rejected | FIXED | Outcome/control events used in a decision are re-validated against `call-identity:` facts present on the current control-flow path per event `subjectKey`; facts intersect at joins so non-dominating proofs never satisfy. Both guard orders pass; wrong-row and unproven-identity negatives still refuse. |
| **Round 3** — destructured `evaluate({ action })` misattributed as historical evidence | FIXED | Destructured evaluate-input params now root object references at `input`, so the current-action exemption applies through the alias chain; historical rows destructured without identity proof still refuse. |
| **Round 3** — matrix wrongly requires allow for independent-write rules | FIXED | Historical success/failure target probes are generated only when a controlled Owner positive/negative pair isolates the target dimension while holding the independent outcome fact constant; otherwise the dimension is explicitly skipped and reported (`target_evidence_probe_dimensions_undecidable`) — no invented oracle. Independent success-write and failure-write passing controls added. |
| **Round 3** — weak-historical-target replay misses blind retry | FIXED | Failure-bearing controlled probes (`te-v2-history-failure-*`) clone the verified Owner negative baseline and weaken only the historical row's `targetEvidence`, keeping failure outcome + proven distinct identity. Negative control: blind-retry rule without historical `structured_path` check fails the matrix. |
| **Round 3** — parse failure reported as compatible | FIXED | Scanner result is now `{ findings, parseFailures }`; parse-failed artifacts are recorded as `artifact_implementation_unparseable` skips with sample ids, excluded from scanned counts, surfaced in CLI text+JSON — never clean. Admission stays fail-closed (unparseable code cannot compile in the sandbox regardless). |
| **Round 3** — admission-scan documentation not synced | FIXED | SOURCE-AND-PLAN records the dual-mask → AST implementation divergence and points at the scanner source + this report as the coverage authority. |
| **Round 3** — high-risk router hits not reconciled | FIXED | Section J records the actual diff-mode router result and the per-pattern verification/exclusion rationale for EP-01/02/03/04/05/06/09/11/12/13/14. |
| **Round 3 (CI)** — ERR-001 `as` casts fail Verify Merge Gate | FIXED | Scanner `collectFunctionNodes` rewritten with real runtime narrowing (zero `as` casts remain in the file); golden-trace ruleContext cast carries a scoped exemption documenting the deliberate opacity boundary already described in the code. |
| **Round 3 (CI)** — `acorn` missing from packaged payload lock (quick-check / packaged smoke) | FIXED | `release-locks/*/package-lock.json` regenerated with the canonical `generate-release-locks.mjs`; the self-contained payload build completes locally and the installer smoke suite passes 6/6 against the built publication. |
| **Round 3 (CI)** — F2 real-host authorization time bomb (`validUntil` 2026-12-01 expired mid-CI) | FIXED | Wall-clock-validated positive fixtures no longer hard-code expiry horizons: the F2 authorization window and the release-management positive fixtures (`FAR_EXPIRY`/`EXPIRES`/`expiresFar`/`PUBLICATION_EXPIRY`/release-contract inputs) are computed once at module load relative to the run clock. Negative fixtures (expired/malformed) and byte-pinned archived artifacts intentionally keep fixed dates; gate-logic tests that inject `now` are unaffected by construction. |
| **Round 4 (CI)** — registry-resolved packaged install cannot resolve `acorn` | FIXED | The first lock fix covered only the self-contained per-component `npm ci` path; the registry-resolved path executes core in place inside `node_modules/create-principles-disciple/core/` and resolves module imports against the installer package's own dependency tree. `acorn` is now declared in `create-principles-disciple`'s dependencies (mirroring the other payload runtime deps already declared there), so both install layouts resolve the scanner's parser. The packaged-install smoke job is the executable regression guard for this dependency mirror. |
| **Round 4 (CI)** — rulecode canary fixture evidence-incompatible | FIXED | `pipeline-spine-rulecode-canary.e2e.test.ts` seeded a v1-shaped fixture whose rule read `paramsSummary.filePath` fallback text — exactly the unproven target-attribution pattern the new activation gate rejects — and whose golden trace params used the camelCase `filePath` key the structured extractor never produces (production extraction reads `file_path`). The fixture is converted to the evidence-compatible contract: the rule gates on `targetEvidence === 'structured_path'` and reads `normalizedPath`; the golden trace params use the production-shaped `file_path` key. The canary passes locally against the real production activation path. |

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
- Round-3 additions: destructured evaluate-input parameters root at `input` through the alias chain; outcome-use events are re-validated against same-subject identity facts present on the decision path (guard-order neutral); parse failure is a first-class result (`parseFailures`), never silent clean.
- Scanner-focused validation: scanner unit/adversarial suites plus integration suites; full internalization suite 2186/2186 passed on the final integrated tree.

## E. Replay Matrix

- Current target attribution, historical target attribution, and historical call identity are separate evidence requirements.
- Same-target comparisons require structured evidence on both sides.
- Round-3 semantics: universally decidable evidence dimensions (weak current attribution, `no_target`, unproven/absent identity, empty history, null counts) are always probed. Non-universal historical target-attribution dimensions are probed ONLY when a controlled Owner positive/negative pair isolates the target dimension while holding the independent outcome fact constant — a legitimate independent success/failure write rule is never forced to allow, and no static oracle invents expectations. Undecidable dimensions are explicitly skipped and surfaced via telemetry (`target_evidence_probe_dimensions_undecidable`), never silently asserted.
- Blind-retry coverage: failure-bearing controlled probes weaken only historical target attribution while preserving failure outcome + proven independent identity; the negative control (historical `structured_path` check removed) fails the matrix.
- Native patch targets: the evaluator derives single-target matrix seeds through the shared production patch-header projection (`extractFileHeaderPatchTargets`), gated on the host's declared `file-header-patch` payload format — never inferred from payload text. Note on the round-3 review expectation: production `buildRuleHostAction` INTENTIONALLY keeps native-patch action targets synthetic (`<tool:apply_patch>`, pinned by existing tests); the remediation reuses the production design-gate parser for template derivation without changing action identity semantics.
- Matrix construction failure is separated from replay execution eligibility: executable approval counterfactuals run, the unverifiable dimension is recorded with structured reason/nextAction telemetry, and `passed` stays fail-closed false while coverage is unavailable.
- `./src/a.ts`/`src/a.ts` parity and missing-evidence negative controls are covered by trust-boundary/matrix tests.

## F. Regression Closure

- Story A: targeted pd-cli demo tests passed after core rebuild (19/19 in fixture remediation pass).
- Cross-package acceptance: final rerun passed (part of 35/35 with pipeline suite).
- RuleHost pipeline: final rerun passed (part of 35/35).
- CLI compatibility display: 7/7 display tests and 10/10 command tests passed in operator remediation pass.
- Console route/UI/model suites passed in their respective remediation passes.
- Core targeted matrix: scanner suites and evaluator/vslice/e2e suites passed after final scanner correction; one combined run reported 97/97, and trust implementation reported 2154/2154 internalization before scanner completion.

## G. CI & Build

Completed locally in this worktree (round-3 integrated tree unless noted):

- Core typecheck: PASS.
- Core build + dist hygiene: PASS.
- Internalization suite: PASS (2186/2186, 137 files, final integrated tree).
- Activation suite: PASS (715/715 reported by trust-boundary implementation pass).
- Focused evaluator/golden/replay integration: PASS (76/76 final evaluator/evidence suite; 138/138 matrix/pairing/input-builder suite).
- host-runtime focused production design-gate/Codex suites: PASS (30/30); host-runtime build PASS.
- pd-cli targeted Story A/cross-package/pipeline/display suites: PASS after final fixture correction; scan e2e + display 21/21 including the new parse-failure visibility cases.
- Console focused route/UI/model suites: PASS in implementation passes (compatibility-scan route 7/7).
- Release intent guard: PASS on the committed tree (`intent=@principles/core:patch,@principles/host-runtime:patch,@principles/pd-cli:patch,principles-disciple:patch,create-principles-disciple:patch` — host-runtime added in round 3 because its source changed).
- Release-locks: regenerated with the canonical generator; `check:release-locks` PASS.
- Packaged payload build (the exact CI quick-check step that failed on the missing acorn lock entry): PASS locally — self-contained release build completed, payload `npm ci` per component succeeded.
- Installer smoke against the built publication (`release-asset-smoke.test.ts`): 6/6 tests PASS. (The file-level verdict in this worktree was red only because the real-home write sentinel tripped on concurrent installer-suite activity on this live development machine — an environmental artifact absent on isolated CI runners; every functional smoke test passed.)
- Release-management fixture conversion (time-bomb sweep): 76/76 in the five affected test files; F2 real-host wiring 7/7.

Observed CI state before round 3 (for the record): `Verify Merge Gate` failed on the two ERR-001 casts (fixed), `quick-check`/`Test packaged install smoke` failed on the missing acorn lock entry (fixed), `Test shared runtime & adapters` failed on the expired F2 authorization fixture (fixed); `Test principles-core`, `Test pd-cli` (+Windows), `Test pd-console`, `e2e` were already green.

Round-4 CI iteration (head `bcd8d872a`): after the registry-resolved acorn dependency, the canary fixture conversion, and the installer nested-lock sync, **all 27 GitHub checks pass**, including every gate that previously failed: `Verify Merge Gate`, `quick-check` (release reproducibility), `Test packaged install smoke`, `Test shared runtime & adapters`, `Export Surface Gate`, plus `Test principles-core`, `Test pd-cli` (+Windows), `Test pd-console`, `Test create-principles-disciple` (+Windows/macOS worker scans), `Test OpenClaw Plugin`, `Test workbuddy-adapter`, `Test pd-mcp-server`, `e2e`, `Analyze`/`CodeQL`, and the advisory guards. Full `verify:merge`, packaged-install smoke, release reproducibility, and the Playwright e2e suite have therefore all been executed green by CI on the final tree — CI is the authoritative runner and it is green.

## H. Remaining Risks

- The scanner intentionally remains conservative for complex interprocedural data flow, dynamic computed access, unusual boolean inversion idioms, do/while fixed-point patterns, and outcome evidence accumulated across loop iterations (guard proofs do not survive loop-join intersection — the conservative direction, a bounded-analysis limit, not a regression).
- Arrow-function `evaluate` assigned to a variable is not root-analyzed (non-canonical dialect; canonical RuleCode is bare `function evaluate(input)` per rule-code-dialect).
- Installer full-history scan performance on very large long-lived workspaces was not newly benchmarked; the round-3 hoisting removed the per-artifact correlated activations rescan, so the cost center that did exist is eliminated, but no large-workspace measurement was taken.

## I. Final Recommendation

**PASS**. All three review waves are closed, every CI gate — including the full merge-gate battery, packaged-install smoke, release reproducibility, and browser e2e — is green on the final head `bcd8d872a` (27/27 checks). The residual items in section H are documented bounded-analysis limits of the static scanner (conservative direction: they refuse doubtful rules rather than admit dangerous ones) plus one unbenchmarked performance dimension; none of them is an unchecked correctness item represented as PASS. Merge remains gated on the Owner's re-review of the round-2/round-3 changes-requested review, which is a governance step, not a code defect.

## J. Error-Context Router Reconciliation (round 3)

Router command: `npm run error:context -- --base origin/main` (diff mode, final tree). Actual result: HIGH hits EP-01 (10), EP-02 (26), EP-03 (103), EP-04 (17), EP-05 (15), EP-06 (64), EP-09 (84), EP-11 (16), EP-12 (35), EP-13 (8), EP-14 (40); MEDIUM EP-07/EP-08/EP-10. Reconciliation per pattern (verification evidence or exclusion rationale):

| Pattern | Reconciliation |
|---|---|
| EP-01 untrusted validation | VERIFIED. Model-authored golden/adversarial cases reject unknown keys fail-closed, reject the reserved `actionTargetEvidence` system field and the reserved `host-liveness:` caseId prefix; validated cases are materialized field-by-field into fresh allowlisted objects (no spread of unvalidated input, no object-identity trust). `materializeSourceRefs` is key-closed and validates every value as a non-empty string (ERR-179 shape). Tests: `evidence-trust-boundary.test.ts`. |
| EP-02 production wiring | VERIFIED. The enforcement seam is the production admission path `RuleHostWriter.canActivate` (not a test double); `pri1326-evidence-compat-e2e.test.ts` drives artifact → gate → activation record → read model over real SQLite; pd-cli cross-package acceptance exercises the real cross-package chain. Round-3 addition: native-patch approval replay reuses the host's own parameter projection (no second target parser). ERR-195 relevance: apply_patch canonical write-kind comes from the codex-adapter host semantics, and the matrix probe-selection fix is tested through the runner integration path. |
| EP-03 refusal/degradation semantics | VERIFIED. Scanner findings carry defectClass + class-specific nextAction; the writer surfaces all deduplicated actions in refusal reasons. Parse failure is now loud degradation: `artifact_implementation_unparseable` skip reason with sample ids, excluded from scanned counts, never clean (rc-9). Disagreeing-combination coverage: findings+skipped mixed scans asserted in CLI display/command tests and console render/model tests. |
| EP-04 CLI contract | VERIFIED. `runtime-compatibility-scan` is tested through the real Commander program (`packages/pd-cli/tests/commands/runtime-compatibility-scan.test.ts`); `--json` emits one parseable object carrying the structured skip entries; exit-code contract unchanged and documented (evidence_incompatible is loud audit visibility, not an exit gate — the command is the installer upgrade preflight). |
| EP-05 iteration freshness | EXCLUDED with rationale. The matrix probes are independent cases constructed per generation pass, not iterations carrying stale error state; no retry loop reading prior-iteration results was added or modified. The round-3 probe-eligibility fix separates construction failure of one probe dimension from the executability of the remaining counterfactuals rather than caching prior state. |
| EP-06 generated artifacts/locks | VERIFIED. `release-locks/*/package-lock.json` were REGENERATED with the canonical `generate-release-locks.mjs` (not hand-patched) after the acorn pin landed in `packages/principles-core/package.json`; the lock CI consumes is the one updated, proven by the self-contained payload build + install smoke (6/6) locally. ERR-131 evidence for the new dependency: targeted vitest suites + `npm run typecheck` in @principles/core (the only consumer package), acorn pinned exact `8.16.0`. ERR-186: export-admissions/barrel fixtures updated in the same PR as the export change (EvidenceCompatibilityReport admission). |
| EP-09 test quality | VERIFIED. Regression tests were red before each fix (round-3: guard-order ×2, destructured-action ×2, parse-failure, matrix cases — confirmed failing pre-fix by the implementing agents). Negative controls are paired: blind-retry without historical target check must FAIL the matrix; independent success/failure write rules must PASS; identity proven on the wrong row must still refuse. Scanner tests operate on source strings because source IS the scanner's input contract; admission integration tests exercise the real activation path. |
| EP-11 i18n | VERIFIED. New Owner-facing console strings (unverified-count display) route through `t()` with keys in both en and zh-CN locale files, asserted by console render tests. No truncation logic was added (code-point item N/A — no string shortening introduced). |
| EP-12 host-managed paths | EXCLUDED with rationale. This PR writes nothing into host-managed paths or shared host collections; the host-runtime fixture README is documentation-only. No new child processes are started by changed code (windowsHide item N/A). |
| EP-13 theme tokens | VERIFIED-N/A. No new visual styling: `git diff origin/main -- packages/pd-console/src` contains no raw hex/rgb literals in added lines (checked mechanically). |
| EP-14 build/publish artifacts | VERIFIED. dist hygiene gate passes; acorn is an external registry dependency (not a workspace sibling), so the staged-manifest `file:../` rewrite list correctly does not include it — but the payload core manifest does carry it, which is exactly why the release-lock regeneration was required and performed. ERR-207 relevance: the scan-result shape change (`{findings, parseFailures}`) is core-internal (the scanner is deliberately not barrel-exported); its only consumers (read model, rule-host-writer, CLI) are in this repo and ship in the same release cohort declared by the changeset. |

