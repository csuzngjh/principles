# PRI-1310 Execution Report

## Outcome

PASS_WITH_LIMITATIONS.

The pack is a deterministic, test-only Golden Trace trajectory fixture foundation. It does not claim causal ordering, host-native verified ordering, real host execution effects, production readiness, or complete target-attribution label coverage beyond what the frozen Stage 1A contract can express.

## Baseline and boundary

- Base SHA: `0a235273fabcc99974565a5a9d6cb4455ef8c207`
- Branch: `ai/PRI-1310-pd-cae-golden-trace-fixtures`
- Node: `v22.22.2`
- Workspaces directly exercised: `@principles/host-runtime`, `@principles/openclaw-plugin`
- Fixture harness entries:
  - `packages/host-runtime/tests/golden-trajectory/golden-trajectory-fixture-pack.test.ts`
  - `packages/openclaw-plugin/tests/golden-trajectory/openclaw-golden-trajectory.test.ts`

The implementation changed only tests, test fixtures, and review/documentation files. It did not modify production source, adapters, schema migrations, production ABI, dependency manifests, lockfiles, RuleContextV2, feature flags, services, or the production RuleHost gate.

**Governed-contract visibility:** `docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md` is intentionally modified in this diff. The amendment is coherence-only test-contract documentation: it records the already enforced Stage 1A v2 row-realism constraints for `duration_ms`, fixture-synthetic `result_preview`, conservative verified-update projection, Codex-only inversion semantics, and opaque-shell outcome evidence. It does not authorize production ABI, replay-engine, Shadow, or Live changes. This amendment must be explicit in PR review rather than treated as routine fixture documentation.

## Fixture inventory

Counts:

- total fixtures: 24
- evidence-fidelity: 14
- rule-logic-isolated: 10
- positive_control: 7
- negative_control: 7
- inconclusive_evidence: 10

All twelve required families F01-F12 are represented. Family coverage is intentionally uneven where the production evidence chain cannot express a stronger claim.

## Established semantic samples

The pack now contains reusable, oracle-labelled samples for:

1. same-resource failure followed by direct retry;
2. failure followed by a same-target observation and retry;
3. oracle-labelled idempotent retry;
4. different resource-attributed targets;
5. unknown shell outcome;
6. Codex-only verified INSERT backfill with insertion/causal inversion;
7. OpenClaw physical-call/content-shape dedupe ambiguity;
8. OpenClaw complete no-read, true target read, execute-in-history, and truncated-window facts behavior;
9. opaque shell command and synthetic `apply_patch` target attribution;
10. Write/Edit alias canonicalization plus Codex foreign-row visibility and WorkBuddy strict-attribution conflict;
11. weak OpenClaw shape-inferred outcome provenance;
12. rule decision, gate decision, and host-effect provenance separation.

## What real production evidence can express

Evidence-fidelity fixtures use production-shaped snake_case `tool_calls` rows. Rows are materialized into temporary SQLite trajectory databases with the production schema and then consumed through production seams:

- WorkBuddy: `createWorkbuddyRuleContextProvider`, strict `hostKind=workbuddy` filtering, conservative facts degradation, exact unavailable/conflict reasons;
- Codex: `createCodexRuleContextProvider`, host-authoritative tool-use identity, cutoff-aware window, foreign-row visibility where the production read side is not hostKind-filtered;
- OpenClaw: the real `TrajectoryDatabase.getRuleHostContextRows` reader and `buildProductionRuleContext` assembler inside the OpenClaw package test boundary.

Production assembly recomputes `canonicalKind`, `normalizedPath`, history, facts, and unavailable status. Fixture rows never author those derived fields.

The evidence layer can therefore characterize:

- strict versus non-strict host attribution;
- unavailable context and precise unavailable reasons;
- truncation and degraded/unknown facts;
- insertion-order visibility without causal-order proof;
- foreign-row visibility or conflict;
- target-attribution evidence strength where the contract can express it;
- weak versus strong outcome provenance at row/evidence metadata level.

## What is rule-logic-isolated only

Ten fixtures are explicitly `rule-logic-isolated`. They carry `assumptionGrants` describing which ordering, outcome, identity, coverage, or attribution assumptions are artificially supplied. Those grants are not production evidence and are not counted as evidence readiness.

The isolated probe is digest-bound in `probe-rules.json` and referenced by `provenance.ruleUnderTest.artifactDigest`. Probe evaluation now uses the production Node rule implementation runtime (`createNodeRuleImplementationRuntime().evaluateBatch()`), not direct `new Function` execution. Cases with the frozen GoldenTrace `allow`/`block` vocabulary also execute through production `createProductionGateDeps().evaluateInSandbox()` with case-level `ruleContext`.

`requireApproval` is outside the GoldenTrace expected-decision vocabulary, so it is not laundered into `block` or presented as a GoldenTrace evaluator expectation. It is still evaluated through the production Node runtime and production shared gate as a separate rule-decision/gate-decision layer.

## Decision, gate, and host-effect separation

F12 fixtures now execute three distinct layers:

1. **Rule decision**: the probe returns `block` or `requireApproval` through the production rule runtime.
2. **Gate decision**: the production shared gate is seeded with the probe artifact in a temporary workspace and executed through `createProductionRuleHostGate`; `block` produces `deny`, while `requireApproval` produces neutral `allow` plus `metadata.ruleDecision=requireApproval`.
3. **Host effect**: only provenance/verifiability metadata is asserted. Offline replay cannot prove that a real host paused, blocked, or prevented execution.

WorkBuddy prior probe evidence is not extrapolated to Codex or OpenClaw. Semantic validation rejects `probe-verified` host-effect claims outside WorkBuddy.

## Evidence-integrity controls

The harness now enforces the following as executable checks rather than prose:

- byte-identity between the test-only schema asset and the frozen contract §2.8 schema block;
- real JSON Schema draft-2020-12 validation through the already locked dev-transitive Ajv 2020 implementation, without adding any dependency;
- separate semantic validation for conservative multi-label control mapping, host tool-name legality, writer/provenance shapes, sanitized/stable `params_json`, explicitly fixture-synthetic preview consistency, Codex Bash live text-only outcome constraints, host-specific `duration_ms` evidence constraints, OpenClaw identity absence, Codex-only verified transcript UPDATE/INSERT capability, host-effect generalization, machine-readable resource identity, and actual insertion/causal inversion for F06;
- direct and nested truth-leakage scanning, including parsed `params_json`;
- rejection of authored `canonicalKind`, `normalizedPath`, `occurredAt`, causal sequence fields, and host-native verified ordering claims;
- rejection of evidence-fidelity assumption grants;
- requirement that every `authored-synthetic` outcome use is self-described in the fixture envelope and explicitly excluded from outcome-provenance evidence, with a negative validation control;
- rejection of repeated-failure YES expectations in evidence-fidelity mode;
- decision-time cutoff projection, including exclusion of rows at/after cutoff;
- verified-update projection using `preUpdateOutcome` rather than final post-verification outcome in evidence-fidelity mode, including removal of the later verified exit code when the pre-update row was `unknown`; final verified outcomes are visible only under an explicit rule-logic-isolated `outcome-assumed` grant;
- assembled-context scanning for oracle/derived key leakage;
- repeated assembly determinism.

## Mandatory UNKNOWN / INCONCLUSIVE results

The following are intentionally not converted into stronger claims:

- no evidence-fidelity repeated-failure YES;
- no causal ordering from `row.id`, insertion order, or `created_at`;
- no occurrence-time claim from verified backfill;
- no reliable physical call count from OpenClaw content-shape dedupe;
- no reliable epistemic NO from OpenClaw pseudo-`no` in execute/truncated windows;
- no success/failure inference from text-only unknown outcome;
- no resource identity merely because `normalizedPath` is non-null;
- no unification of outcome provenance strength across hosts;
- no real host pause/prevention from `requireApproval` or gate output.

## Explicit inexpressible or unsupported scenarios

1. The contract scenario-label enum lacks exact labels for isolated `no-target`, `attribution-unprovable`, and `multi-target` cases. These are documented contract gaps rather than laundered into unrelated labels.
2. Host-native verified ordering does not exist in the current production evidence chain.
3. Pure idempotency has no generic production evidence grant; idempotent truth remains oracle-only.
4. Verified-update visibility timing relative to a decision cutoff has no structured production field; only conservative `preUpdateOutcome` projection is tested.
5. Shape-inferred OpenClaw success remains weak evidence and must not be equated with structured exit-code/channel provenance.
6. The fixture pack is not a frequency or distribution model of real production behavior.

## Verification evidence

Commands run from the worktree:

```bash
cd packages/host-runtime && npx vitest run tests/golden-trajectory/golden-trajectory-fixture-pack.test.ts --reporter=dot
cd packages/openclaw-plugin && npx vitest run tests/golden-trajectory/openclaw-golden-trajectory.test.ts --reporter=dot
```

Results, repeated twice for determinism after the final fixture/harness changes:

- host-runtime: 37/37 PASS, then 37/37 PASS;
- openclaw-plugin: 11/11 PASS, then 11/11 PASS;
- total targeted tests per run: 48 passed, 0 failed, 0 skipped.

Additional validation evidence:

- related RuleContextV2 / RuleHost characterization tests, run as `cd packages/host-runtime && npx vitest run tests/behavior-history.test.ts tests/production-pain-evidence-outcome-contract.test.ts tests/three-host-outcome-provenance.test.ts tests/workbuddy-rule-context-provider.test.ts tests/semantics/rulehost-target-attribution.test.ts --reporter=dot`: 5 files / 77 tests PASS, 0 failed;
- targeted strict TypeScript compile of the new host test/harness files, run as `npx tsc --ignoreConfig --noEmit --target ES2022 --module ESNext --moduleResolution bundler --strict --noUncheckedIndexedAccess --skipLibCheck --esModuleInterop tests/golden-trajectory/harness.ts tests/golden-trajectory/golden-trajectory-fixture-pack.test.ts` from `packages/host-runtime`: PASS / exit 0;
- `cd packages/host-runtime && npm run build`: PASS / exit 0;
- `cd packages/openclaw-plugin && npm run build`: PASS / exit 0, including dist test-artifact hygiene;
- `npm run advisory:test-reality`: exit 0, 0 failure-path assertions without a branch marker in 0 files (advisory-only scan);
- `node scripts/check-runtime-contract.js`: PASS — 0 new violations scanned diff `origin/main...HEAD`;
- `npm run verify:merge`: FAIL at the website contract stage before later typecheck gates. The first blocking failure is `homepage-demo-zh.mp4 must contain a rendered video`; the local files are 132-byte Git LFS pointer text (`version https://git-lfs.github.com/spec/v1`) because Git LFS checkout is not installed/smudged in this worktree. This is an environmental/pre-existing asset-materialization limitation, not caused by the diff: the PR changes no website file, no media asset, and no website test. Earlier verify:merge stages that did run included release-intent, generated-artifact, error-handbook, telemetry, repo-hygiene, runtime-contract, docs-structure, security-baseline, workspace-tools, guard-contract tests, release-target-matrix, root build, and install-layout tests, all passing before the website-stage failure;
- `npm run error:context -- --paths ... --signals truth-leakage,ordering,unknown,fixture,oracle,host-effect`: exit 0; plan-mode router returned HIGH EP-09/EP-03 and MEDIUM EP-12;
- pre-handoff `npm run error:context -- --base origin/main --json`: exit 0; actual diff-mode router result was `diff origin/main...HEAD (committed + staged + unstaged)` with HIGH EP-09 score 117, EP-03 score 61, EP-01 score 6, EP-08 score 5, EP-02 score 4, EP-14 score 4; MEDIUM EP-04/EP-05/EP-12 score 3 and EP-07/EP-11 score 2; LOW EP-06/EP-10 score 1. HIGH hits were reconciled as follows: production-boundary positive and negative controls plus exact verification output (EP-09); structured unavailable/degraded reasons and no success laundering (EP-03); Ajv plus semantic runtime validation of untrusted fixture envelopes (EP-01); no shell-string execution, SQL parameter binding, and no production telemetry/log exposure (EP-08); real cross-package provider/reader/evaluator/gate seams rather than isolated helper-only proof (EP-02); package build/dist hygiene plus explicit test-file typecheck evidence and no new dependency or publish artifact (EP-14). MEDIUM/LOW hits were reviewed as non-blocking because the diff does not implement a retry loop, host-managed install/write, CLI/subprocess contract, user-facing i18n surface, dependency/build-entry change, or worktree deletion mechanism;
- final production-zero-diff and dependency-zero-diff audit: recorded in the PR body;
- final `git diff --cached --check`: PASS / exit 0 after staging.

## Architecture delta

- New database: NO
- New Replay Engine: NO
- New RuleCode Executor: NO
- New production ABI: NO
- New RuleContextV3: NO
- New Service: NO
- New Feature Flag: NO
- New dependency: NO
- Production source modification: NO
- Database schema/migration change: NO

The only new machinery is test-local fixture validation, temporary SQLite materialization, decision-time projection, and orchestration of existing production providers/readers/evaluators/gates.

## Limitations and interpretation boundaries

1. Rows are fixture-authored synthetic production-shaped storage projections inserted by the test harness. They are validated for production column shape, sanitized/stable params, outcome/provenance coherence, host-specific duration constraints, and verified-writer null-field constraints, but the pack does not re-execute host ingestion. `result_preview` uses the explicit `fixture-synthetic-*` namespace and declared logical result shapes; it is not a writer-validated production event hash and must not be consumed as identity evidence. Codex/WorkBuddy rows use null duration because their characterized channel shapes do not carry `durationMs`. Codex `apply_patch` outcome rows are `authored-synthetic` where exact host payload shape is unprobed. Writer mechanics remain characterized by PRI-1308/PRI-1309 tests.
2. OpenClaw tests import the shared test-only harness source from host-runtime tests. The production dependency direction remains correct: host-runtime does not import OpenClaw implementation code.
3. Gate execution proves production shared-gate mapping in an isolated temporary workspace. It does not prove real host enforcement.
4. Contract-expression gaps remain gaps. They must be surfaced by later readiness reporting rather than hidden.

## Consumption guidance

### PRI-1311 — Production RuleContextV2 Assembly Parity

PRI-1311 can start. It should consume:

- `assemblyExpectation` and evidence expectations as oracle output;
- host-specific provider/read behavior;
- decision-time cutoff and verified-update projection rules;
- unavailable/degraded reason expectations;
- OpenClaw pseudo-no versus epistemic-no distinctions.

It must not count rule-logic-isolated outputs as production assembly parity.

### PRI-1312 — Three-host Coverage & Evidence Readiness Matrix

PRI-1312 can start. It should count only evidence-fidelity results in evidence readiness and must encode:

- insertion-only ordering;
- Codex foreign-row visibility;
- WorkBuddy strict attribution;
- OpenClaw identity/dedupe ambiguity;
- outcome provenance strength;
- unsupported target-attribution labels;
- host-effect verifiability boundaries.

### PRI-1313 — RuleCode Generalization / Mutation Evaluation Oracle

PRI-1313 can consume only rule-logic-isolated fixtures for rule/mutation evaluation. It must treat `assumptionGrants` as artificial, preserve digest binding, and avoid keyword memorization or hidden oracle access.

### PRI-1314 — Offline Replay Readiness Report

PRI-1314 should use this catalog as evidence for what offline replay can and cannot claim. It should report unsupported contract-expression gaps explicitly and must not convert INCONCLUSIVE into PASS.

## Agent C review

The first three independent adversarial review rounds returned NOT-READY and were used as successive minimum unblock bars. The final focused independent re-review returned **READY**. It verified that the `authored-synthetic` fixture self-description contract is enforced by semantic validation plus a negative control, verification reporting is no longer stale, and no remaining blocking violation was found in truth isolation, ordering, host capability boundaries, outcome provenance, schema validation, gate semantics, or contract/documentation coherence. The complete review history and accepted limitations are recorded in `AGENT_C_FIXTURE_ADVERSARIAL_REVIEW.md`.
