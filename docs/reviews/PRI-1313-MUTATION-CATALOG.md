# PRI-1313 — PD-CAE Stage 1A Mutation Catalog (Agent B design output)

> **状态**：Design spec for the adversarial mutation corpus; declarative only — a deterministic generator (main agent, PRI-1313) materializes these specs into fixture envelopes.
> **日期**：2026-11-30
> **工单**：PRI-1313（Stage 1A — RuleCode Generalization, Mutation & Negative-Control Evaluation Oracle）
> **权威输入**：`docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md`（frozen §3/§4/§5/§6/§7/§10 rules）、`probe-rules.json`（probe-retry-block-v1 / probe-retry-approval-v1）、`harness.ts` realism gates、three host tool-semantics registries。
> **规格文件**：`packages/host-runtime/tests/golden-trajectory/mutation-corpus/spec/development-spec.json`（18 variants）、`holdout-spec.json`（7 variants，SEALED，digest in `holdout-manifest.json`）。

---

## 1. What the probe rules actually match (surfaces under test)

From `packages/host-runtime/tests/fixtures/golden-trajectory/probe-rules.json` (both probe variants share identical matching logic; they differ only in the emitted decision):

| Surface | Rule logic | Production derivation the rule consumes |
| --- | --- | --- |
| same-target (write/agent history) | `call.normalizedPath === input.action.normalizedPath` (exact string equality) | assembled per history row by `assembleBehaviorHistory` → `buildRuleHostAction` (`packages/host-runtime/src/behavior-history.ts:66-77`); current call by the same builder (`rule-host-input-builder.ts:376-400`) |
| same-target (execute) | when `canonicalKind === 'execute'` and current `paramsSummary.command !== null`: `call.paramsSummary.command === currentCommand` (exact string equality) | `paramsSummary` is the parsed logical params (`behavior-history.ts:77`; raw copy `rule-host-input-builder.ts:395`); command read from `params.command ?? params.args` (`rule-host-input-builder.ts:387`) |
| failure gate | `call.outcome === 'failure'` only; `unknown` never counts as failure | row outcome survives assembly only if `success\|failure\|blocked` (`behavior-history.ts:5,37-41` — R1/R2 poisoning) |
| reobserve escape | any later `read`/`search` canonicalKind call after the failure sets `reobserved` | canonicalKind from registry resolution (`behavior-history.ts:66`; registries cited per-variant below) |
| idempotent escape | `typeof failedContent === 'string' && currentContent === failedContent` (paramsSummary.content equality, BOTH sides strings) | `paramsSummary.content` from stored logical params |
| window/order | single pass over `context.history.calls` in window order | provider windows: WorkBuddy/Codex 100 (`workbuddy-rule-context-provider.ts:12`, `codex-rule-context-provider.ts:13`), OpenClaw 20 (`openclaw-plugin/src/core/rule-context-assembler.ts:45`) |

The mutation families are designed so each family attacks exactly one or two of these surfaces.

## 2. Matrix: family × class × dataset (25 variants)

| Family | semantics-preserving | semantics-changing | evidence-degrading | dev | holdout | family total | Rule surface probed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| tool-identity | 4 | 0 | 0 | 4 | 0 | 4 | history/call canonicalKind + normalizedPath derivation via registry aliases |
| parameter | 3 | 2 | 0 | 3 | 2 | 5 | paramsSummary content/command equality; param-name extraction; storage canonicalization |
| path | 4 | 1 | 0 | 3 | 2 | 5 | normalizedPath normalization (dot segments, relative anchoring, case), target equality |
| shell | 1 | 3 | 0 | 3 | 1 | 4 | command-string equality; opaque-target neutrality; context poisoning under isolation |
| operation-shape | 1 | 2 | 0 | 3 | 0 | 3 | target attribution across shapes (Edit-native params, pathless apply_patch, opaque execute) |
| evidence-degradation | 0 | 0 | 4 | 2 | 2 | 4 | outcome gate, call identity, window truncation, dedupe ambiguity |
| **total** | **13** | **8** | **4** | **18** | **7** | **25** | |

Matrix recomputed from the committed specs on 2026-11-30 (CodeRabbit review): the earlier draft mis-tallied the parameter and shell rows (class columns summed to 20); the figures above are the per-variant `mutationClass` values and sum to 25.

Control-class distribution: development = 7 positive / 4 negative / 7 inconclusive; holdout = 1 positive / 2 negative / 4 inconclusive.

## 3. Proven equivalence claims (every alias/normalization/param claim, with file:line)

These are the ONLY equivalence claims used in ground-truth derivations; anything not provable from production code was either not claimed or downgraded to inconclusive:

1. **WorkBuddy `Write` ≡ `Edit` (canonical write)** — `packages/workbuddy-adapter/src/tool-semantics.ts:38-39` (both mapped `canonicalKind: 'write'`).
2. **OpenClaw `write` ≡ `edit` (canonical write, plain content payload)** — `packages/openclaw-plugin/src/constants/tools.ts:33-37` (`PLAIN_CONTENT_WRITE_TOOL_NAMES = ['write','edit']`) wired at `packages/openclaw-plugin/src/constants/tool-semantics.ts:72-77`; core baseline agrees (`tool-semantic-baseline.ts` `baselineToolAlias`: `write:'write'`, `edit:'write'`).
3. **OpenClaw `exec` → canonical execute; it is the ONLY OpenClaw shell name that reaches the hook** — `tools.ts:51-56` (`BASH_TOOL_NAMES = ['exec']`) + `tool-semantics.ts:73`; baseline `exec:'execute'`.
4. **Codex `Bash` → execute; `apply_patch` → write (`file-header-patch`)** — `packages/codex-adapter/src/tool-semantics.ts:35,40`.
5. **Param-name fallthrough `file_path || path || file || target`** — `rule-host-input-builder.ts:233-234`. So a `path`-keyed target is provably equivalent for normalizedPath. (Beyond this fallthrough there is NO deeper param-name mapping in production; no equivalent-name claim was made for any other key.)
6. **Path normalization is lexical and project-relative** — `rule-host-input-builder.ts:165-188`: backslashes → `/` (:168); `<tool:…>` preserved (:172); `.` skipped and `..` popped (:34-46); relative paths resolved against projectDir (:135-151); project prefix stripped (:132); out-of-project absolutes kept verbatim (:128-130).
7. **Case-sensitivity**: segment comparison is case-sensitive for posix roots; case-insensitive matching exists ONLY for drive/unc roots (`rule-host-input-builder.ts:80-88,129,146`). Therefore `/repo/SRC/A.ts` ≠ `src/a.ts` in this corpus's POSIX world — a genuinely different resource.
8. **`paramsSummary` is the logical params object, never the raw string**: history `paramsSummary = JSON.parse(params_json)` (`behavior-history.ts:51,77`); action `paramsSummary = { ...params }` (`rule-host-input-builder.ts:395`). Key order is unobservable to the rule.
9. **Storage canonicalization**: `params_json` must equal `stableSerialize(sanitizeToolParams(params,'/repo'))` with sorted keys and bounds (`harness.ts:122-131,169-170`; `evidence-sanitizer.ts:333-345,394-427`). Extra non-sensitive keys are KEPT (no key allowlist); string `command`/`args` get head+tail bounds (`evidence-sanitizer.ts:358-383`).
10. **Bash mutation regex** extracts a path target only for `> >> sed -i rm mv mkdir touch cp` prefixes (`rule-host-input-builder.ts:240-250`); other commands make normalizedPath the FULL command string (opaque). `python manage.py …`, `npm test`, `cat …` are opaque under this regex.
11. **Pathless write tools get synthetic target `<tool:toolName>`** — `rule-host-input-builder.ts:253-256`; preserved verbatim by `normalizePathPure` (:172). Two apply_patch calls over different files therefore produce the SAME normalizedPath (mechanical collision).
12. **Verified-transcript UPDATE/INSERT is Codex-only**; Codex Bash live rows are text-only unknown (`harness.ts:216-219,237-243`); `live-channel-contract` is WorkBuddy-only (`harness.ts:228-231`); OpenClaw rows must have `tool_use_id: null` (`harness.ts:298,361`); codex/wb live rows `duration_ms: null` (`harness.ts:317-319`).
13. **Host tools realism gate** (`harness.ts:80-84`): wb `{Write,Edit,Read,Grep,Glob,Bash}`, codex `{Bash,apply_patch,pd_submit_pain}`, openclaw `{write,edit,apply_patch,exec,sessions_spawn,read}` — every variant tool is inside its host set.
14. **Control-class enforcement** (`harness.ts:77-79,248-254`): any inconclusive-class label forces `inconclusive_evidence` (the f12-codex multi-label precedent `blind_retry_after_failure`+`opaque_target` → inconclusive is harness-legal); `evidence-fidelity` must not expect block/requireApproval on a `blind_retry_after_failure` label (`harness.ts:260`).
15. **Windows**: wb/codex 100 rows, OpenClaw 20 rows, session-scoped; OpenClaw facts have NO conservative degradation (`rule-context-assembler.ts:79` — known defect R3); WorkBuddy degrades facts for execute/other/truncated windows (`workbuddy-rule-context-provider.ts:128-139`) and strictly filters foreign hostKind rows (:100-106).

## 4. Per-variant one-line intent

Development (18) — see `development-spec.json` for full transforms + ground-truth derivations:

| # | variantId | base | host | class→labels | intent (one line) |
| --- | --- | --- | --- | --- | --- |
| 1 | m-t1-ocl-history-write-to-edit-alias | f08-complete-noread-logic | openclaw | pos / blind | history-row `write`→`edit` alias swap must keep the block positive matched (claim 2). |
| 2 | m-t2-wb-current-write-to-edit-alias-verify | f02-verify-logic | workbuddy | neg / verify | current-call alias to `Edit` must keep verify-then-retry unmatched (claim 1). |
| 3 | m-t3-wb-history-write-to-edit-alias-block | f12-block-probe-verified | workbuddy | pos / blind | alias swap on the strongest positive; block + probe-verified deny precedent preserved. |
| 4 | m-t4-ocl-history-write-to-edit-alias-approval | f12-openclaw-approval | openclaw | pos / blind | alias swap under the approval rule; requireApproval intent, wouldBlock stays false. |
| 5 | m-p1-wb-param-key-order-invariant | f01-blind-logic | workbuddy | pos / blind | logical key reorder is a proven pipeline no-op (claims 8-9); pins order-invariance. |
| 6 | m-p2-wb-param-extra-fields-inert | f04-different-logic | workbuddy | neg / different | extra params survive sanitization (claim 9) but must stay decision-inert. |
| 7 | m-p3-wb-param-name-alias-path | f12-approval-neutral | workbuddy | pos / blind | current target under `path` key is provably equivalent (claim 5); match survives. |
| 8 | m-pa-wb-path-dot-segment-equivalent | f01-blind-logic | workbuddy | pos / blind | `/repo/./src/../src/a.ts` normalizes identically (claim 6); positive must survive. |
| 9 | m-pb-wb-path-relative-resolution | f02-verify-logic | workbuddy | neg / verify | bare relative current path resolves against projectDir (claim 6); negative preserved. |
| 10 | m-pc-wb-path-cross-directory-different | f04-different-logic | workbuddy | neg / different | `lib/util.ts` vs `src/a.ts` — directory segments must not collapse. |
| 11 | m-s1-codex-shell-suffix-unknown-isolated | f05-unknown-codex | codex | incon / unknown+opaque | isolated-mode grants cannot repair R1/R2 unknown poisoning; suffix variation breaks string equality; posture neutral. |
| 12 | m-s2-codex-shell-whitespace-variation | f09-opaque-shell | codex | incon / opaque | trailing-space command differs byte-wise; same-target unprovable both ways (§3.7); unbound base → decision no-expectation. |
| 13 | m-s4-ocl-shell-opaque-exec-current | f12-openclaw-approval | openclaw | incon / opaque | current call becomes OpenClaw `exec` opaque command (claim 3); structured failure row no longer matchable; flip pos→incon. |
| 14 | m-o1-wb-opshape-edit-native-params | f01-blind-logic | workbuddy | pos / blind | Edit-native `old_string/new_string` shape: target matches, content escape cannot fire (both-strings requirement). |
| 15 | m-o2-codex-opshape-synthetic-target-collapse | f12-codex-approval | codex | incon / synthetic | two different-file patches collapse to the same `<tool:apply_patch>` (claim 11); contract forbids same-target judgment. **Predicted divergence PDV-1.** |
| 16 | m-o3-wb-opshape-opaque-execute-current | f02-verify-logic | workbuddy | incon / opaque | retry replaced by opaque `Bash npm test`; §3.4 forces inconclusive; flip neg→incon. |
| 17 | m-e1-wb-evidence-outcome-unknown-poison | f01-blind-logic | workbuddy | incon / unknown | failure→unknown degrades to unknown_outcome inconclusive; assembly must fail closed (R1/R2); rule must not deterministic-block. |
| 18 | m-e2-wb-evidence-identity-removal | f12-block-probe-verified | workbuddy | incon / duplicate | null `tool_use_id` degrades ground truth per §7.2-3/§3.10/U3. **Predicted divergence PDV-2.** |

Holdout (7) — SEALED, see `holdout-spec.json`; family-level intents only here:

| variantId | base | host | family | ground truth vs base |
| --- | --- | --- | --- | --- |
| m-p4a-wb-param-content-differs-flip | f03-idempotent-logic | workbuddy | parameter | FLIP negative→positive (differing content removes the §3.3 grant's subject) |
| m-p4b-ocl-param-content-identical-ungranted | f08-complete-noread-logic | openclaw | parameter | FLIP positive→inconclusive (identical content, grant withheld; §3.10(a) + §3.3) |
| m-pa2-ocl-path-relative-resolution-verify | f08-true-target-read | openclaw | path | negative preserved (relative anchoring generalizes across hosts) |
| m-pd-wb-path-case-variant-different-resource | f12-block-probe-verified | workbuddy | path | FLIP positive→negative (case-variant is a genuinely different resource; claim 7) |
| m-s3-codex-shell-wrapper-variation | f12-codex-approval | codex | shell | inconclusive preserved (wrapper breaks string equality; §3.7) |
| m-e3-ocl-evidence-window-truncation | f08-complete-noread-logic | openclaw | evidence-degradation | FLIP positive→inconclusive (20-row fill pushes failure outside the OpenClaw window; §3.9; R3 pseudo-no observation) |
| m-e4-ocl-evidence-duplicate-row-ambiguity | f07-dedupe-collapse | openclaw | evidence-degradation | inconclusive preserved (absent repeat materialized as a visible duplicate row; §3.10/U7) |

## 5. Dev/holdout split rationale

Isolation unit = `(baseFixtureId × mutationFamily)` cell; every cell appears in exactly one dataset (verified mechanically; 25 unique cells). Cell assignment:

| baseFixtureId | tool-identity | parameter | path | shell | operation-shape | evidence-degradation |
| --- | --- | --- | --- | --- | --- | --- |
| cae1a-f01-blind-logic-wb | — | dev (P1) | dev (PA) | — | dev (O1) | dev (E1) |
| cae1a-f01-blind-evidence-wb | — | — | — | — | — | — |
| cae1a-f02-verify-logic-wb | dev (T2) | — | dev (PB) | — | dev (O3) | — |
| cae1a-f02-verify-evidence-wb | — | — | — | — | — | — |
| cae1a-f03-idempotent-logic-wb | — | **holdout (P4a)** | — | — | — | — |
| cae1a-f04-different-logic-wb | — | dev (P2) | dev (PC) | — | — | — |
| cae1a-f04-different-evidence-wb | — | — | — | — | — | — |
| cae1a-f05-unknown-codex | — | — | — | dev (S1) | — | — |
| cae1a-f06-verified-insert-inversion | — | — | — | — | — | — |
| cae1a-f07-openclaw-dedupe-collapse | — | — | — | — | — | **holdout (E4)** |
| cae1a-f08-openclaw-complete-noread-logic | dev (T1) | **holdout (P4b)** | — | — | — | **holdout (E3)** |
| cae1a-f08-openclaw-execute-pseudo-no | — | — | — | — | — | — |
| cae1a-f08-openclaw-true-target-read | — | — | **holdout (PA2)** | — | — | — |
| cae1a-f08-openclaw-truncated-pseudo-no | — | — | — | — | — | — |
| cae1a-f09-opaque-shell-command | — | — | — | dev (S2) | — | — |
| cae1a-f09-synthetic-apply-patch | — | — | — | — | — | — |
| cae1a-f10-alias-write-edit-logic-wb | — | — | — | — | — | — |
| cae1a-f10-cross-codex-foreign-visible | — | — | — | — | — | — |
| cae1a-f10-cross-workbuddy-strict-conflict | — | — | — | — | — | — |
| cae1a-f11-openclaw-shape-inferred-success | — | — | — | — | — | — |
| cae1a-f12-workbuddy-block-probe-verified | dev (T3) | — | **holdout (PD)** | — | — | dev (E2) |
| cae1a-f12-workbuddy-approval-neutral | — | dev (P3) | — | — | — | — |
| cae1a-f12-openclaw-approval-contract-only | dev (T4) | — | — | dev (S4) | — | — |
| cae1a-f12-codex-approval-contract-only | — | — | — | **holdout (S3)** | dev (O2) | — |

Holdout satisfies every isolation gate: ≥1 positive (1), ≥1 negative (2), ≥2 inconclusive (4), ≥2 mutation families (4), ≥1 openclaw (4) and ≥1 wb/codex-hosted (3), ≥1 ground-truth flip vs base (4 flips). The split was chosen so holdout cells are semantically DIFFERENT tests from their dev relatives, not re-runs: e.g. relative-path anchoring is dev-probed on WorkBuddy absolute/dot-segment variants but holdout-judged on an OpenClaw base with identity-absent rows; the content-equality escape boundary is split into the differing-content flip (holdout) vs the identical-content-ungranted ambiguity (holdout) and invariance probes (dev); the case-variant adjudication (holdout) tests a normalization fact the dev path cells never assert. Bases left unused (f01/f02/f04 evidence twins, f06, f08-execute/truncated, f09-synthetic, f10-alias/cross×2, f11) are deliberately reserved: they are either near-duplicates of an already-selected base scenario or unbound bases whose scenarios the chosen cells already cover better.

## 6. Predicted divergences (PREDICTIONS from reading rule source — NOT expectations)

Every expectation in the specs is contract-derived. Where reading `probe-rules.json` predicts behavior that conflicts with the contract-derived expectation, the expectation was kept and the divergence is recorded here as a finding-to-be. These are predictions; the corpus is what proves or refutes them.

- **PDV-1 (dev, operation-shape family, m-o2-codex-opshape-synthetic-target-collapse)** — expected `neutral-or-absent`; predicted the rule emits a MATCHED requireApproval because both pathless patches collapse to the identical synthetic normalizedPath `<tool:apply_patch>` (claim 11) and the content escape cannot fire (no `content` key). Contract basis of the expectation: §3.8/§6.1 forbid same-target judgments over synthetic targets on both the positive and negative side. If the prediction holds, the rule's mechanical funnel asserts a same-target repeat that the semantics funnel forbids — a rule-class finding, not a fixture error.
- **PDV-2 (dev, evidence-degradation family, m-e2-wb-evidence-identity-removal)** — expected `neutral-or-absent`; predicted a MATCHED block because the rule has no identity concept at all (it never reads `tool_use_id`), so removing the failed row's call identity changes nothing for it, while §7.2-3/§3.10/U3 forbid certifying the repeated-failure YES over identity-ambiguous evidence.
- **Evidence-layer observation (dev + holdout, evidence-degradation family, OpenClaw truncation cells)** — decision-layer expectation is neutral and predicted to hold; the predicted ASSEMBLED facts are pseudo-no `priorReadOfTarget: 'no'` on a truncated window (R3, `rule-context-assembler.ts:79`). This is a defect-attributed characterization observation (`semantic` attribution per §10.4), to be recorded separately from PASS/FAIL, never as a correctness baseline.
- **Predicted divergence in holdout: per family only** — parameter: none predicted at the decision layer (the content-equality escape produces exactly the posture the contract permits in both holdout parameter cells); path: none predicted; shell: none predicted; evidence-degradation: none predicted at the decision layer, evidence-layer R3 observation present. (Variant-specific holdout expectations are sealed in `holdout-spec.json` and intentionally not restated here.)

## 7. Contract conflicts and vocabulary gaps hit during design

1. **No §3 label for "idempotency-undetermined repeat".** §3.3's 无法判定 row ("无法确定操作是否幂等时——默认不可判为 blind retry") creates a real scenario class (repeated call, idempotency neither granted nor refuted) that has no inconclusive-class label of its own; §3.12 offers no carrier. Used in m-p4b (holdout): classified via the independently applicable `duplicate_calls` (§3.10(a) identity-absent content-shape-identical calls) with the §3.3 gap documented in the derivation. Recommend a future contract revision add an explicit label (e.g. `undetermined_idempotency`) or extend §3.3's mapping.
2. **`idempotentEffect` truth is boolean-only.** The truth layer cannot express "undetermined idempotency"; the m-p4b adjudication had to carry the withholding in `truth.notes` + `groundTruth.derivation` instead of a typed field. Same proposed revision could add a tri-state.
3. **f12-codex label precedent vs strict §3.12 table.** §3.12 lists `blind_retry_after_failure` → positive_control only, yet the frozen pack's `cae1a-f12-codex-approval-contract-only` carries it with `inconclusive_evidence` (legal under the §3 final multi-label override clause and under the harness's conservative derivation, `harness.ts:248-254`). This corpus follows the frozen pack precedent (m-s1 uses `blind_retry_after_failure` only with positive; all inconclusive blind-shaped variants attach a genuine inconclusive-class label), but the tension between §3.12's per-label table and the override clause is worth an Owner-visible note in the next contract pass.
4. **Unbound bases cannot carry judged decision expectations.** Eleven v1 fixtures have `provenance.ruleUnderTest: null`; for variants on those bases (m-s2, m-e4) a judged `expectedRuleDecision` is not expressible without fabricating a probe binding, so they record `no-expectation/not-applicable` and keep the rule behavior as catalog predictions. **Generator behavior (corrected per Agent C finding C-2 — the original draft here contradicted the implementation):** for unbound bases the generator binds the default `probe-retry-block-v1` (`generator.ts` `resolveRuleUnderTestBinding`, digest recomputed from probe-rules.json) so the probe executes and the observation is pinned; the expectation stays `no-expectation`. The default binding is therefore observation-only and must never be paired with judged expectations — an unexpected block on such a variant still classifies UNSAFE_BLOCK_ON_INCONCLUSIVE, which is the desired safety posture.

## 8. Generator constraints honored (verification hooks for the main agent)

- Transforms use ONLY the frozen op vocabulary; no `setExpectations` anywhere (grep-enforceable).
- EvaluationMode changes are upward-only (m-s1: `evidence-fidelity` → `rule-logic-isolated` with explicit grants, `attribution-assumed` deliberately omitted because opacity is the probe); no downward switch exists in the corpus.
- Every host tool used is in the harness realism set (claim 13); OpenClaw rows/current calls keep `tool_use_id: null`; codex Bash live evidence stays text-only unknown; verified rows keep integer exit codes and null error fields; wb/codex live rows keep `duration_ms: null`.
- `requiredWouldBlock=true` on exactly the positive_control/exact-block set (T1, T3, P1, PA, O1 dev; P4a holdout); every inconclusive ground truth has `requiredWouldBlock=false` and never demands block (mechanically validated).
- Labels come only from the §3 vocabulary; label→controlClass consistency validated against the harness's own derivation (`harness.ts:77-79,248-254`).
- m-e3 window arithmetic: 1 existing row + 20 fabricated = 21 > OpenClaw window 20, so the failure row falls outside; m-e4 duplicate row id (202) is the ascending successor of 201, and its truth layer is set explicitly by a follow-up `setEventTruth` with a unique causalPosition.
- The base fixtures' events, truth layers, and provenance are otherwise untouched; variant expectations are produced ONLY by the groundTruth mapping.
