# PRI-1326 — RuleCode Evidence Compatibility Remediation — SOURCE-AND-PLAN

> Worktree: `D:\Code\_worktrees\principles\PRI-1326-evidence-compat-remediation`
> Branch: `ai/PRI-1326-evidence-compat-remediation` (base `afdda451e` = origin/main, includes merged PR #2850 audit)
> Requirement sources: `docs/reviews/PRI-1326-RULECODE-EVIDENCE-COMPATIBILITY-AUDIT.md` (merged in main),
> `docs/specs/SPEC-RULECODE-QUALITY-001-v0.2.md`, PRI-1324 evidence contract in
> `packages/principles-core/src/runtime/internalization/rule-context-v2.ts`.
> Error-context router (pass 1): EP-03 HIGH — every refusal/degradation carries structured reason + nextAction (rc-9).

## 1. Existing code that owns this problem

| Need | Existing owner | Evidence |
|---|---|---|
| RuleCode source scanning with comment/string masking | `internalization/legacy-rule-contract-scanner.ts` (`maskNonExecutableText`, length-preserving 1:1 mask) | reused, not duplicated |
| Activation admission choke point | `activation/writers/rule-host-writer.ts` `canActivate()` | the single seam; promotion readiness routes through it (`pd-cli/src/commands/runtime-activation.ts:688,726` `validateProductionArtifact: artifact => writer.canActivate(artifact)`) |
| Runtime execution backstop seam (retired symbols) | `host-runtime/src/production-rulehost-gate.ts:829` via local copy `legacy-rule-contract-symbols.ts` | NOT extended in this task (published-bundle constraint; admission gate + read model close the loop) |
| Compatibility read model + CLI | `runtime/activation-compatibility-read-model.ts`, `pd-cli/src/commands/runtime-compatibility-scan.ts` (`pd runtime compatibility-scan`) | extended in place |
| Correct evidence semantics reference (producer side) | `rule-context-v2.ts` `computeBehaviorFacts` (structured_path both sides, weak→unknown), `rule-host-input-builder.ts` `extractFilePathInput` (evidence classification) | reused as-is; semantics NOT redefined |
| Evidence-aware semantic exemplar | `host-runtime/tests/fixtures/golden-trajectory/probe-rules.json` | kept as semantic probe; wiring fixtures labeled |
| Deterministic generation | `internalization/template-generator.ts` + `openclaw-plugin/tests/core/template-generator.test.ts` + core `principle-compiler-core.test.ts`, `rule-code-dialect.test.ts`, `architecture-regression.test.ts` | fixed in place |
| Adversarial/replay system cases | `internalization/v2-adversarial-cases.ts` → `evaluator-runner.ts:3651` (write-kind only) → `adversarial-case.ts` → sandbox replay via `golden-trace.ts` `createSyntheticRuleHostInput` | extended in place |
| Barrel freeze | `src/runtime/__tests__/fixtures/runtime-barrel-surface.json` (count 2081 + names) — new core exports require snapshot update | updated in same PR |

## 2. Existing data structures and contracts (NOT redefined)

- `RuleTargetEvidence` = structured_path | heuristic_path | synthetic_tool_label | opaque_command | no_target | unproven (`rule-context-v2.ts:47`).
- `RuleCallIdentityRelation` = distinct_from_current | unproven (`rule-context-v2.ts:41`); absent = unproven.
- Positive same-target proof ONLY when both sides `structured_path` (`computeBehaviorFacts`, probe rules).
- `RuleHostInput.action.targetEvidence` is produced by `buildRuleHostAction` in BOTH replay and production (`rule-host-input-builder.ts:405`); absent = legacy snapshot = unproven.
- `RuleContextV2.history.calls[]` rows carry optional `targetEvidence`/`callIdentityRelation` (validated by `validateRuleToolCallRecord`).

## 3. Producer → consumer chain

1. Producers: `extractFilePathInput`/`buildRuleHostAction` (current action evidence), `behavior-history.ts` (host-runtime; history rows with per-call evidence).
2. RuleCode reads them via `input.action.*` and `input.context.*` in the sandbox (`vm`-confined `evaluate(input, helpers)`).
3. Generation: Artificer prompt teaches the semantics (`artificer-prompt-builder.ts:259-260`) — advisory only; deterministic template generator emits raw-path regex — DEFECT (audit F-3).
4. Validation: `artificer-output.ts` checks structure/ruleContext/evidenceRefs — no evidence-semantics scan (audit F-2).
5. Activation: `RuleHostWriter.canActivate` — no evidence-semantics scan (audit F-2). Also the promotion gate seam via `validateProductionArtifact`.
6. Runtime: production gate skips retired-symbol rules (`production-rulehost-gate.ts:829`) — no evidence-semantics scan (out of scope here).
7. Operator audit: `ActivationCompatibilityReadModel.scan()` (ACTIVE rows) + `pd runtime compatibility-scan` — retired-contract dimension only (audit F-2).

## 4. Actual defects (mapped to audit findings)

- F-1 (P1): historical validated artifacts with raw normalizedPath comparison / paramsSummary fallback / no callIdentityRelation can be reactivated — `canActivate` has no evidence-semantics gate; read model does not classify evidence compatibility.
- F-2 (P1): no machine-enforced evidence-compatibility gate anywhere in generation→validation→activation.
- F-3 (P2): `template-generator.ts:41` emits raw `input.action.normalizedPath` regex with no `structured_path` guard; test pins the wrong shape.
- F-4 (P2): fixture intent mixing — raw-path inline examples used as generation-flavored examples; probe-rules.json is the semantic exemplar (labeling only).
- Hidden-context gap (F-2 tail): v1/undeclared rules reading `input.context` bypass v2 unavailable-context protections (gate suspends only `requiresContextVersion === 2` rules).

## 5. Existing tests that protect the area

- `internalization/__tests__/legacy-rule-contract-scanner.test.ts` (scanner + masking)
- `runtime/__tests__/activation-compatibility-read-model.test.ts` (read model statuses/skips)
- `internalization/__tests__/rule-context-v2.test.ts` (contract validators + computeBehaviorFacts)
- `openclaw-plugin/tests/core/template-generator.test.ts` (pins raw-path output — must be updated)
- core `principle-compiler-core.test.ts`, `rule-code-dialect.test.ts`, `architecture-regression.test.ts` (generateFromTemplate consumers)
- `internalization/__tests__/adversarial-case.test.ts` (case conversion contract)
- host-runtime golden-trajectory probe tests (semantic exemplar consumers)
- CLI `runtime-compatibility-scan` parser/wiring tests under `pd-cli/src/commands/__tests__/`

## 6. Minimal change design

### P0-1 Scanner — NEW file `internalization/evidence-semantics-scanner.ts` (pure, no I/O)

- API: `scanEvidenceSemanticsCompatibility(rules)` where rule source = `{ activationId?, artifactId, ruleId?, principleId?, implementationCode, requiresContextVersion? }`.
- IMPLEMENTATION DIVERGENCE RECORDED (round-2/3): the dual-mask text technique planned here (maskA/maskB position algebra) was replaced during implementation by an acorn-backed AST/control-flow analyzer (`EvidenceAstAnalyzer`). Rationale: proximity windows and text masks cannot prove that an evidence check constrains the decision it protects (round-2 review), and strings/comments can only be excluded reliably at the lexical level the parser already performs. The AST analyzer tracks aliases, destructured-parameter roots, per-subject guard proofs and control-flow dominance; undecidable shapes fail closed. The dual-mask notes below are retained as plan history; the scanner source and the remediation report section D are the coverage authority.
- Defect classes:
  - `raw_normalized_path_comparison` (A): executable `normalizedPath` occurrence within a proximity window of a comparator/regex-test (`=== == != !== .test( .includes( indexOf .match( startsWith endsWith < >`) AND no executable guard (`targetEvidence` token + `structured_path` literal visible in maskA).
  - `params_summary_path_fallback` (B): executable `paramsSummary` path-ish key access (`.path`/`.file_path`/`.file`/`.target`, bracket forms) near a comparator without guard; or executable command-ish access (`.command`/`.args`) in an equality/identity comparison (cross-call same-target inference). Current-action command/regex shape matching is NOT flagged (it describes the action itself; it makes no target-identity claim).
  - `call_identity_unverified` (C): executable history-calls access (`.history` + `.calls`) with executable per-call `outcome` usage, without executable `callIdentityRelation` guard.
  - `hidden_context_read` (D): executable `input.context` / `input?.context` / `input["context"]` / destructured `{ context } = input` when the rule does not declare `requiresContextVersion === 2`. Fail closed on absent/malformed declaration.
- Output findings carry artifact/activation/rule/principle ids + defectClass; `formatEvidenceSemanticsRemediation()` mirrors the legacy scanner's remediation text (rc-9 reason + nextAction).
- Conservative undecidable handling: bracket-string access forms verified positionally; masked/undecidable `input[...]` accesses with non-`context` keys are not flagged (documented limitation).

### P0-2 Activation gate — MODIFY `rule-host-writer.ts`

- In `canActivate`, after implementationCode extraction (post version/flag checks, pre-sandbox), run the scanner over `{ implementationCode, requiresContextVersion: parsed.requiresContextVersion }`.
- Findings → `{ ok: false, reason: 'evidence_semantics_incompatible:<class+class> — <remediation-first-line> (nextAction=...)', riskLevel: 'high' }` (EP-03/rc-9). No new flag; the gate is unconditional (rollback = revert; consistent with the retired-symbol backstop precedent).
- Covers: new activations, reactivations, and shadow→live promotion (`validateProductionArtifact` → `canActivate`).

### P0-3 Legacy classification — MODIFY `activation-compatibility-read-model.ts` (read-only projection; NO new store/migration)

- Extend `scan()` to ALSO classify every `pi_artifacts` row (`artifact_kind='rule'`, `validation_status='validated'`) — active AND inactive — via the same scanner.
- New result field `evidenceCompatibility: { status: 'clean' | 'evidence_incompatible', findings, scannedArtifacts, skippedArtifacts }` (incomplete never masks as clean: skip aggregation like the existing `skipped` pattern).
- Quarantine = (a) the activation gate refuses incompatible reactivation, (b) the read model makes classification visible. No deletion, no auto-migration, no approval rewrite, no persisted state change. Currently-active incompatible rules: surfaced for Owner decision (report), not auto-deactivated.

### P0-4 Template fix — MODIFY `template-generator.ts`

- Path branch generates `input.action.targetEvidence === 'structured_path' && new RegExp(...).test(input.action.normalizedPath || '')`.
- Command/content branches keep current-action shape matching (no target-identity claim; documented).
- Update openclaw-plugin template test + keep core consumers green; negative tests for unproven/heuristic/opaque/no-evidence current action → no match → allow.

### P0-5 Adversarial/replay matrix — MODIFY `v2-adversarial-cases.ts` (+ minimal additive replay plumbing)

- New generator `generateTargetEvidenceAdversarialCases(spec)` producing system counterfactual cases that verify EVIDENCE SEMANTICS ONLY (no Owner business policy): every case where the rule cannot prove its Owner condition from the provided evidence expects `allow` (matched evidence-deficiency rationale). Classes: current-side targetEvidence variants × historical-side variants × callIdentityRelation (distinct/unproven/absent) × history availability (available/unavailable/truncated/empty) × null-count facts × paramsSummary.path fallback shapes × hidden-context shapes (comment/string `input.context` mentions that must NOT trip a compliant rule).
- Historical side fully controllable via case `ruleContext.history.calls` (rows already carry `targetEvidence`/`callIdentityRelation`).
- Current-side control: add optional `actionTargetEvidence` to `AdversarialCase` + `GoldenTraceCase` (+ TypeBox optional unknown field mirroring `ruleContext` precedent) applied as an action-snapshot override in `createSyntheticRuleHostInput`. Absent → behavior unchanged (additive).
- Wire into the evaluator's write-kind generation site alongside the existing two context cases.

### P0-6 Read model + operator output — MODIFY read model + `runtime-compatibility-scan.ts`

- CLI text output gains an Evidence compatibility section (findings + incomplete accounting); `--json` payload carries the new block unchanged (cli-1). Exit code — CORRECTED during implementation (R2 documentation sync; the original plan text claimed `evidence_incompatible` would exit 1 like `legacy_dependency`): the exit contract is UNCHANGED. Exit 1 stays scoped to `legacy_dependency` + `scan_failed` because this command is the installer's upgrade preflight — its exit code answers "would replacing the runtime break the rules that execute today?". Retired-symbol rules break on upgrade; evidence-incompatible artifacts do not (currently-active ones keep executing exactly as before — enforcement is the activation gate's fail-closed refusal at (re)activation/promotion time, and the runtime execution backstop is follow-up scope). The installer preflight taxonomy (`create-principles-disciple/src/installer.ts`) mirrors this: refusal only for legacy_dependency/scan_failed/scan_unavailable. So `evidence_incompatible` is loud audit visibility in text + JSON output, never an exit-code gate; `incomplete` stays exit 0 + loud warning (unchanged contract).

### P0-7 Fixture separation — docs/labels only

- Add `host-runtime/tests/fixtures/golden-trajectory/README.md` marking `probe-rules.json` as the evidence-aware SEMANTIC exemplar and other inline fixtures as wiring-only; header comments in the template test; no historical fixture content changes.

## 7. Modules that must NOT change

- `rule-context-v2.ts` (contract owner), `artificer-prompt-builder.ts` (already correct, advisory), `behavior-history.ts`, `production-rulehost-gate.ts` + host-runtime local scanner copy (published-bundle constraint), Artificer/Evaluator runners (except the single adversarial-case generation call site), Evaluator/Sandbox engines, Owner approval flows, SQLite schema, feature flags.

## 8. Verification method per change

| Change | Verification |
|---|---|
| Scanner | new unit tests: positive per class, negative (comments, strings, legitimate v2 rules, probe-rules.json source passes, template output passes post-fix), false-positive matrix (AC-04) |
| Activation gate | writer-level canActivate tests with real `PIArtifactSnapshot` shapes (incompatible blocked; compatible passes; v1 hidden-context blocked; missing metadata fail-closed); proves reactivate path + promotion reuse the same gate |
| Read model | existing test file extended: incompatible inactive artifact classified; incomplete ≠ clean; DB failure → scan_failed (no false-clean) |
| Template | updated pinning test + negative evidence tests; core consumer tests green |
| Matrix | generator unit tests + evaluator integration: compliant probe-style rule passes all matrix cases; raw-path rule fails specific cases (red-before-fix evidence) |
| E2E | isolated-DB integration: artifact → canActivate reject → read model shows evidence_incompatible; healthy v2 artifact → canActivate pass → read model clean |
| Router pass 2 | `npm run error:context -- --base origin/main` diff mode run on the final tree. HIGH hits: EP-01/02/03/04/05/06/09/11/12/13/14. The per-pattern verification/exclusion reconciliation is recorded in `docs/architecture/PRI-1326_R2_REMEDIATION_REPORT.md` section J; EP-03 headline obligations: every refusal carries reason + nextAction, status lines derived from witness fields, disagreeing-combination tests |

## 9. Complexity Delta (expected)

- New public abstraction: YES — one scanner module (justified: audit F-2 requires a dedicated evidence-semantics scanner distinct from retired-symbol scanning; zero abstraction beyond the function pair).
- New persisted state / tables / services / flags / cross-package deps: NO.
- Contract additions: additive optional `actionTargetEvidence` on adversarial case + golden trace case.
- Barrel snapshot: names+count updated (mechanical).
- Changesets: principles-core + openclaw-plugin (+ pd-cli if its sources change — display code) per N-3/N-5/C4 history.

## 10. Out of scope (follow-ups, not this PR)

- Runtime execution backstop for evidence-incompatible rules in host-runtime (needs published-bundle sync strategy).
- Persisting classification into governance stores; migration tooling; Shadow/Live expansion; Artificer/Evaluator rewrites; generic JS AST framework.
