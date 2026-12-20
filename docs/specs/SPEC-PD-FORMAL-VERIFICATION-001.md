# SPEC-PD-FORMAL-VERIFICATION-001 — PD Core Invariant & Stateful Verification Hardening

- **Status**: DRAFT v0.3 (2026-12-15, implementation-reconciled)
- **Depends on**: [SPEC-PD-RULE-POLICY-001-v0.4](SPEC-PD-RULE-POLICY-001-v0.4.md), [SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001](SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001.md)

---

## 1. Problem & Motivation

After Clean-Slate Wave 2 and PR #2965 (removing the free-code generation path), Principles Disciple's synchronous enforcement gate uses a pure TypeScript evaluation kernel (`rule-policy-paths.ts`, `rule-expression.ts`, `policy-evaluator.ts`) that has remained unchanged since PR #2940. Meanwhile, the asynchronous pain-evidence recovery pipeline (`#2968`, `#2980`, `#2989`) has experienced production state-interleaving defects.

Three concrete gaps remain in current verification:

1. **Multi-step state-machine interleavings escape unit tests.** The 2026-12-07 production incident (PR #2980: contradictory `painIngress` + `sessionIdHint` spinning across worker cycles, plus `needs_human_review` / reopen edge cases) stemmed from multi-step async transitions across SQLite CAS operations and filesystem state rather than single-function logic errors. Code inspection also surfaced live concurrency/atomicity defects in `pain-signal-bridge.ts`, `pain-evidence-recovery-runner.ts`, `recovery-sweep.ts`, and `sqlite-family-reopen.ts`.
2. **Existing property generators under-sample key policy branches.** In `packages/principles-core/src/runtime/internalization/__tests__/policy-evaluator.property.test.ts`, 8 `fc.assert` properties run `NUM_RUNS = 400` and `Property 12` runs `numRuns: 600` (pinned with `seed: 20261207` after generator bias under-sampled `remind`). Meanwhile, `policy-evaluator-generators.ts` hardcodes `platform: 'linux'`, omits `history` rows, and exercises only 5 of 12 `Expr` shapes.
3. **Runtime-only boundary invariants lack mechanized checks.** Purity (no `Date.now()`, no input mutation), timezone-independent timestamp handling, `win32` path case folding, `PolicyMessageRenderer` failure degradation, and post-`realpath` host filesystem boundaries are enforced by convention rather than dedicated boundary tests and lint rules.

---

## 2. Goals & Non-Goals

### Goals
- **Fix live recovery atomicity bugs first** and verify invariants **S1–S4** directly against production TypeScript and ephemeral file-backed SQLite workspaces using `fast-check` stateful model-based testing (`fc.commands` / `fc.modelRun`).
- **Harden the policy evaluation kernel** by extending existing in-repo TypeScript reference oracles (`referenceJudge`, `referenceEvaluate`), adding exhaustive decision-matrix tests for the 8-step evaluator and `toRuleHostResult` degradation paths, and enforcing runtime purity/boundary checks (**T1–T8**).
- **Zero new foreign toolchains or CI overhead**: run all verification inside the existing Node.js / Vitest / ESLint CI pipeline without Lean 4, Lake, binary JSON IPC, or JVM/Apalache gates.

### Non-Goals
- **No parallel Lean 4 re-implementation or external binary oracle (`pd-policy-oracle`)**: maintaining a hand-written Lean mirror bridged by finite differential sampling re-introduces the exact finite-sampling ceiling it claims to solve while imposing dual-truth maintenance on an evolving `FACT_CATALOG` (`SPEC-PD-RULE-POLICY-001-v0.4` §3.2, §6.4).
- **No CI-gated Quint / Apalache workflow**: an abstract `.qnt` model without code-level execution drifts from SQLite CAS queries and misses concrete file/DB atomicity bugs. (An optional, non-gating local Quint scratchpad may be used informally for protocol design, but is not a deliverable or CI gate.)
- **Explicitly Out of Scope**: host adapters (OpenClaw / Codex / WorkBuddy), CLI argument parsing, `pd-console` Web UI, LLM prompts, and bundling owner-admission governance (**S5**, governed separately in `activation-dispatcher.ts`) into the pain-recovery state machine.

---

## 3. Architectural Principle — Native Verified Core + Boundary Hardening

Rather than duplicating logic in an external theorem prover, PD verifies **production TypeScript and SQLite directly** using existing in-repo reference oracles, exhaustive finite-matrix tests, stateful interleaving tests, and static purity guards:

| Layer | Target Modules (Repo-Relative) | Verification Method | Rationale |
| :--- | :--- | :--- | :--- |
| **Phase 1 (Immediate): Recovery Pipeline & Atomicity** | `packages/principles-core/src/runtime/pain-signal-bridge.ts`<br>`packages/host-runtime/src/conversation-ingestion/pain-evidence-recovery-runner.ts`<br>`packages/principles-core/src/runtime/store/runtime-state-manager.ts`<br>`packages/principles-core/src/runtime/store/lifecycle/recovery-sweep.ts`<br>`packages/principles-core/src/runtime/store/task-status.ts` | **Bug fixes + `fast-check` stateful testing (`fc.commands` / `fc.modelRun`) over real TS + ephemeral file-backed SQLite workspaces** | Directly targets the active production incident surface and catches real SQLite CAS, lease, and file-atomicity races with zero spec–code drift. |
| **Phase 2: Policy Evaluation Kernel & Contracts** | `packages/principles-core/src/runtime/internalization/rule-policy/` (`rule-policy-paths.ts`, `rule-expression.ts`, `policy-evaluator.ts`, `rule-policy.ts`, `fact-catalog.ts`) + direct contract imports (`../rule-host-contracts.ts`, `../rule-context-v2.ts`, `../command-class.ts`) | **Extended TS reference oracles (`referenceJudge`, `referenceEvaluate`) + exhaustive decision-matrix tests + AST purity lint + multi-`TZ` / `realpath` boundary tests** | Reuses existing zero-internal-import TS oracles, covers all 12 `Expr` shapes / `win32` / `history`, and checks actual V8/Node runtime semantics. |
| **Activation Governance (Separate Scope)** | `packages/principles-core/src/runtime/activation/activation-dispatcher.ts`<br>`packages/principles-core/src/runtime/activation/activation-types.ts` | **Dedicated unit & contract tests (S5)** | Kept separate from recovery state-machine testing to avoid state-space coupling; PRI-811 Phase B already removed auto-activation. |

---

## 4. Phase 1 — Recovery Pipeline Stateful Verification & Live Bug Fixes (Immediate)

### 4.1 Pre-Work: Concrete Codebase Defects to Fix Immediately

Code audit against `main@72fd45afb` identified concrete defects that violate recovery invariants and must be fixed before/alongside stateful testing:

1. **Invalid `diagnosticJson` infinite spin (`pain-signal-bridge.ts:1629–1669`)**: When `validatePersistedIngressFacts` returns `diagnostic_payload_invalid:unparseable`, `executePendingDiagnosisInner` runs `JSON.parse(task.diagnosticJson)` inside the same `try` block *before* `updateTaskIfDiagnosticJsonUnchanged`, and `catch {}` swallows the `SyntaxError`—skipping the `needs_human_review` transition so the task remains `pending`. Also gate `onPainDetectedInner` (`pain-signal-bridge.ts:1498–1503`) so un-repaired `needs_human_review` tasks are not blindly reset to `pending`.
2. **Unfenced non-CAS overwrite (`pain-evidence-recovery-runner.ts:413`)**: Non-terminal tasks (`pending | retry_wait | leased`) call `stateManager.updateTaskDiagnosticJson(taskId, patchedJson)` without lease/CAS fencing, creating a lost-update race against leased workers.
3. **Non-atomic retry tracking (`pain-evidence-recovery-runner.ts:168–174`)**: `.state/pain-evidence-recovery-attempts.json` uses a non-atomic read-modify-write; replace with atomic temp-file+rename or persist retry counters inside the SQLite transaction.
4. **Premature `trajectory.db` mutation (`pain-evidence-recovery-runner.ts:240–265`)**: `applyPainSessionReanchor` mutates `trajectory.db` before verifying transcript availability, leaving partial writes on `refused` outcomes.
5. **Unrecovered `succeeded` family regression (`pain-evidence-recovery-runner.ts:351–368`)**: A `succeeded` family carrying `painIngress` that was never previously recovered (`verifiedHostSession` absent) evaluates `nothingChanged === false` and regresses `succeeded → pending`.
6. **Lease generation & expired-lease reopen (`recovery-sweep.ts:78–144`, `sqlite-family-reopen.ts:29`)**: `DefaultRecoverySweep.atomicRecover` does not check or increment `lease_generation`; `sqlite-family-reopen.ts` rejects expired `leased` rows if sweep has not run first.

### 4.1.1 Implementation reconciliation (2026-12-15)

Two v0.2 assumptions are calibrated against the later authoritative implementation evidence instead of being silently re-implemented:

- **Item 4 is superseded as stated.** PR #2989 records Owner decision 2026-12-08 (option A): sentinel capture-row re-anchoring deliberately runs immediately after first-party correlation and before transcript-dependent steps. The mutation is a single provenance-guarded `UPDATE`, idempotent, and witnessed in `recovery_actions.jsonl`; a later transcript refusal therefore does not leave a partial or unwitnessed write. The regression oracle is the existing production-path test “re-anchors even when the host transcript is unavailable,” not a no-mutation-on-refusal assertion.
- **The M1 store substrate is production-shaped.** The stateful suite uses real file-backed SQLite inside disposable workspaces rather than adding a public in-memory state-database seam. This preserves §7's “no new public interface” complexity cap and matches production WAL/file locking more closely; v0.2's “in-memory SQLite” wording is therefore interpreted as ephemeral real SQLite for verification, not as a production runtime option.
- **`sqlite-family-reopen.ts` is a historical path, not current implementation truth.** In this checkout the atomic family-reopen owner is `RuntimeStateManager.reopenDiagnosticianFamilyAtomic`; verification targets that production method and the runner path that consumes it.

### 4.2 Mandatory Pipeline Invariants (S1–S4)

Modeled over `PD_TASK_STATUSES` (`pending | leased | succeeded | retry_wait | failed | needs_human_review`), lease fencing (`leaseOwner`, `leaseExpiresAt`, `leaseGeneration`), CAS writes (`updateTaskIfDiagnosticJsonUnchanged`, `reopenDiagnosticianFamilyAtomic`), and `diag_rootcause / diag_distiller / diag_router` family stages:

| ID | Invariant | Formal Condition | Verification Method |
| :--- | :--- | :--- | :--- |
| **S1** | Bounded Invalid-Fact Transition (PR #2980 Guard) | When a leased task carries persisted facts failing `validatePersistedIngressFacts` (including unparseable JSON), the worker transitions it to `needs_human_review` within 1 cycle; the scheduler never re-leases `needs_human_review` until an authorized reopen transitions it to `pending`. | `fc.commands` interleaving + regression test on `pain-signal-bridge.ts` |
| **S2** | Recoverable `needs_human_review` | For any `needs_human_review` task with authorized OpenClaw host evidence, first-party `submit_pain` correlation in `trajectory.db`, and no active lease in its family (per S3), `runPainEvidenceRecovery` transitions the task to `pending` and clears `validationFailure` without returning `nothingChanged`. | `fc.commands` + ephemeral file-backed SQLite workspaces & mock `trajectory.db` |
| **S3** | Atomic Family Reopen | `reopenDiagnosticianFamilyAtomic` rejects the reopen if any member of the family (parent or `diag_rootcause / diag_distiller / diag_router` stage tasks) holds an unexpired `leased` status. | Concurrent lease + reopen command sequences |
| **S4** | Idempotent Zero-Change Recovery | Re-running `runPainEvidenceRecovery` on a `succeeded` family (with or without `painIngress`) never regresses its status from `succeeded` to `pending`. | `fc.commands` repeated-recovery sequences |

*(Note: **S5 — No Unapproved Rule Activation** is verified separately against `activation-dispatcher.ts` `dispatch` / `verifyApprovedDispatch`: only records with `ApprovalStatus === 'approved'` enter active enforcement, with no auto-activation bypass per PRI-811 Phase B.)*

---

## 5. Phase 2 — Policy Evaluation Kernel Exhaustive & Boundary Hardening

### 5.1 Modeled Surface & Pre-Work Asymmetries

The verification surface covers `rule-policy-paths.ts`, `rule-expression.ts` (all 12 `Expr` constructors, `EXPRESSION_LIMITS`, `MAX_NODE_KEYS = 12`, `STEPS_PER_NODE = 100`), `policy-evaluator.ts` (8-step `evaluatePolicy`, 7 `PolicyConclusion` values, `toRuleHostResult`), `rule-policy.ts` (`foldPolicyPrefixes`), and `fact-catalog.ts` (15-fact `FACT_CATALOG`).

Pre-work TS asymmetries to reconcile before locking boundary tests:
- Align `MAX_TIME_MS` (`8.64e15`) enforcement between `policy-evaluator.ts:131` and `rule-expression.ts:808–809`.
- Fix `win32` case folding on `modeState.scopePaths` in `policy-evaluator.ts:353–359` (matching `foldExemptPrefixes` at `L200`) and confirm `darwin` path case-sensitivity semantics (`rule-policy-paths.ts:20`).
- Fix `countHistory` step accounting (`rule-expression.ts:1016` consumes up to 101 steps vs `STEPS_PER_NODE = 100`) and cap/audit `anyUnder` target × prefix scans (`rule-expression.property.test.ts:406–427`).
- Explicitly decide whether `trigger === 'false'` + unparseable `t0` + `scope_drift` (`policy-evaluator.ts:424–428`) should fail-safe to `unknown` or remain `scope_drift`, and whether one corrupt sibling entry in `waiversByRule[ruleId]` should poison valid newer waivers (`timesFor`, `L317–329`).
- Fix `Property 12` generator weights in `policy-evaluator-generators.ts` so `remind` is sampled organically without relying solely on a pinned seed.

Implementation decisions locked by the v0.3 tests:

- Strict time facts are host-timezone-independent: strings must be full ISO datetimes with an explicit `Z` or `±HH:MM` offset, impossible calendar dates are rejected, and epoch milliseconds are bounded by `8.64e15`. The same rule governs policy validation and evaluation.
- `trigger === 'false'` plus unparseable `t0` plus proven scope drift remains enforcement with reason `scope_drift`: containment evidence is independent of the missing freshness base. Without scope drift, the false trigger still short-circuits to `not_triggered` before later corrupt facts are consulted.
- One corrupt sibling entry in a waiver or reminder list poisons that list (`unknown`) instead of letting the evaluator silently select a valid neighboring entry.
- Registered scope keys fold case on `win32`; `linux` and `darwin` remain case-sensitive because the kernel consumes already-normalized post-realpath policy keys and must not add filesystem probing I/O. *(Production note: the host's `toScopeKeys` already canonicalizes scope entries — separators, `.` segments, realpath and win32 case — before they reach the evaluator, so the kernel fold is defense-in-depth for direct kernel callers, not a production-path fix.)*
- Expired leases are owned by the recovery sweep alone. `runPainEvidenceRecovery` reopens a `leased` family only when new evidence (or an unhealed payload) justifies reopening; a zero-change recovery on an expired lease must NOT reopen, because the reopen resets the epoch-local `attempt_count` (silently unbounding total retries across repeated crash/reset cycles) and discards completed stage progress. The stateful suite therefore includes a sweep command asserting retry/fail transitions preserve attempt accounting.
- `countHistory` charges the rows it scans without the former extra initial step. `anyUnder` / `allUnder` scans need no step-budget charge: the cost is bounded by construction because pathlist facts are capped at fact coercion (`EXPRESSION_LIMITS.maxPathList = 500`, degrading to `unknown` with reason `targets_limit_exceeded` — the same reason the host assembler uses — never truncating) and prefix lists are AST-bounded (`maxList`). An earlier revision of this hardening charged `targets × prefixes` against the AST step budget instead; review showed that exact mechanism degraded legitimate in-cap large writes (41 targets × 5 prefixes) to `unknown`, silently un-enforcing every rule for the largest actions — the opposite of the intended hardening.

### 5.2 Mandatory Kernel Invariants (T1–T8, Calibrated to Code)

| ID | Invariant | Calibrated Condition & Guarantee | Verification Method |
| :--- | :--- | :--- | :--- |
| **T1** | Post-Realpath Path Containment & No Root Wildcard | For already-resolved paths, `toPolicyPathKey` returns either `null` or a normalized relative key with no `.`/`..`/empty segments, rejecting `\0` and `\\?\UNC\` on `win32`; for every string `k`, `isWithinPrefix(k, "") = false` and `isWithinPrefix(k, "///") = false`. *(Symlink/junction `realpathSync` remains tested in `host-runtime`.)* | `fast-check` property suite in `rule-policy-paths.test.ts` (Linux + `win32`) |
| **T2** | Bounded Expression Evaluation & Kleene K3 Laws | Every `Expr` accepted by `checkExpression` terminates within default `maxSteps = countNodes(expr) * 100`; every pathlist fact within the input cap evaluates decisively (never `step_budget_exceeded` for an in-cap scan), while an over-cap pathlist degrades fail-safe to `unknown` at fact coercion instead of truncating evidence. Under non-exhausted budgets, `.result` satisfies Kleene K3 absorption and De Morgan laws for `and`, `or`, `not`. | Extended `rule-expression.property.test.ts` + `referenceEvaluate` |
| **T3** | Recovery & Exemption Non-Interference | Whenever `input.action.recoveryControl` is set, action kind is outside `appliesTo`, `targetPaths = []` (`no_targets`), or `targetPaths` is proven non-empty and all write targets are exempt (`exempt`), `evaluatePolicy` returns `not_triggered` and `toRuleHostResult` returns `{ decision: 'allow', matched: false, advisory: undefined }`. | Exhaustive decision-matrix + `referenceJudge` |
| **T4** | Fail-Safe Unknown | When T3 short-circuits and `trigger === 'false'` do not apply, `target_unproven`, `trigger === 'unknown'`, unparseable `t0`, `mode_state_unavailable`, `obligation.unknownReason`, `waiver_time_unparseable`, `reminder_time_unparseable`, or `evaluator_internal_error` yields `conclusion = 'unknown'`; unconditionally, `conclusion = 'unknown'` maps to `decision = 'allow'` and `advisory = undefined`. | Exhaustive decision-matrix + `referenceJudge` |
| **T5** | Conclusion–Host-Action Equivalence | `toRuleHostResult.decision = 'block'` iff `conclusion = 'block'`; `toRuleHostResult.advisory` is non-empty iff `conclusion = 'remind'`, `PolicyMessageRenderer` succeeds with non-empty text, and `RULE_HOST_ADVISORY_MAX > 0` (otherwise `remindResult` degrades to `decision: 'allow'`, `policy_remind_render_failed`). | `toRuleHostResult` unit + renderer fault-injection tests |
| **T6** | Escalation Monotonicity (`Property 24`) | Under `observe < remind < block`, for an unmet, unwaived obligation with `start === 'remind'`, `escalateAfterReminders = some k`, and parseable `remindersByRule` timestamps, conclusion is monotonic in live reminders strictly after `t0` and reaches `block` once `live >= k`. (`start === 'observe'` never escalates; `escalateAfterReminders === null` stays `remind`.) | `policy-evaluator.property.test.ts` + exhaustive matrix |
| **T7** | Waiver Freshness & Precedence | Keyed by `env.ruleId`, when T3/T4 and `obligation.unknownReason` do not apply and an obligation is unmet, a waiver strictly newer than `t0` (or any parseable waiver when `t0 === null`) yields `waived` and suppresses `scope_drift`; waivers `<= t0` match the no-waiver outcome. | `policy-evaluator.property.test.ts` + boundary cases |
| **T8** | Runtime Purity & Non-Interference | `evaluatePolicy` is independent of `waiverQuota` (`Property 25`), `env.locale`, `declareHint`/`waiveHint`/`suggestedFile`, and `input.context.history`; TS runtime never mutates inputs or reads ambient clock/timezone state. | `Object.freeze` deep-input tests, multi-`TZ` test runs (`UTC` vs `UTC+8`), ESLint/AST purity rules |

### 5.3 Generator & Coverage Extensions
Extend `policy-evaluator-generators.ts` to cover:
- Both `'linux'` and `'win32'` platforms;
- All 12 `Expr` AST constructors (`const`, `known`, `and`, `or`, `not`, `in`, `anyUnder`, `allUnder`, `countHistory`, numeric/time `cmp`, etc.);
- `history` rows, numeric/ISO/timezone-less/unparseable timestamps, and `PolicyMessageRenderer` failure injection.

---

## 6. Alternatives Considered

| Option | Summary | Verdict & Concrete Trade-Offs |
| :--- | :--- | :--- |
| **Dual-Implementation Lean 4 + JSON IPC Oracle + CI-Gated Quint** *(Original v0.1)* | Re-implement kernel in Lean 4, prove T1–T8, diff against TS via `pd-policy-oracle` (`≥ 2,000` inputs); model pipeline in Quint. | **Rejected.** Creates two sources of truth while leaving production TS still bounded by finite differential sampling; introduces Lean/Lake + Quint/Apalache/JVM toolchains, NDJSON IPC, `Date.parse`/float/Unicode translation layers, `scripts/ci/impact.mjs` `'broad'` fan-out, and proof maintenance friction on every `FACT_CATALOG` PR. |
| **Single-Source Verified Core (WASM/JS Extraction or Mechanical TS→SMT-LIB)** | Compile verified core directly to WASM/JS (eliminating TS mirror) or translate restricted TS AST to Z3/SMT-LIB. | **Deferred (Future Trigger Only).** Eliminates dual-implementation drift, but adds cross-compilation/WASM marshaling overhead or SMT solver CI complexity that is premature for a local single-owner tool during Clean-Slate iteration. |
| **Native TS Verification Hardening** *(Selected)* | Fix live recovery bugs + `fc.commands` stateful tests over real TS/SQLite; extend existing TS reference oracles + exhaustive matrix + purity/TZ boundary tests. | **Accepted.** Zero new toolchains, zero spec–code drift, directly catches real SQLite/file atomicity bugs and V8 runtime semantics within existing Vitest CI. |

---

## 7. Risks, Limits & Mitigations

| Risk / Limit | Impact | Mitigation |
| :--- | :--- | :--- |
| **TCB Boundary (Host FS & JSON)** | `rule-policy-paths.ts` assumes pre-resolved paths; `realpathSync`, NTFS junctions, and TOCTOU races live in `host-runtime`. | Keep `host-runtime/src/rule-policy-paths-fs.ts` covered by dedicated integration tests; document T1 strictly as post-`realpath` lexical containment. |
| **Stateful Test Runtime & Flakiness** | In-memory SQLite `fc.commands` suites can become slow or non-deterministic under unbounded random seeds. | Cap command sequence length and `numRuns`, log failing seeds for deterministic replay, and run inside existing `test-principles-core` Vitest job. |
| **Future Multi-Tenant / Untrusted Policy Trigger** | If PD evolves into a multi-tenant engine executing untrusted external policies where finite + exhaustive TS testing is insufficient. | Revisit Single-Source Verified Core (WASM/JS extraction or mechanical AST→SMT-LIB) via a dedicated ADR/SPEC. |
| **Complexity Delta** | New source of truth: **NO**; New persisted state: **NO**; New subsystem: **NO**; New public interface: **NO**; New dependency: **NO**. | Zero toolchain or deployment footprint added. |

---

## 8. Target Scope, Rollout & Acceptance Criteria

### Target File Boundary
- **Modify (Phase 1 Bug Fixes & Stateful Tests)**:
  - `packages/principles-core/src/runtime/pain-signal-bridge.ts`
  - `packages/host-runtime/src/conversation-ingestion/pain-evidence-recovery-runner.ts`
  - `packages/principles-core/src/runtime/store/lifecycle/recovery-sweep.ts`
  - `packages/principles-core/src/runtime/store/runtime-state-manager.ts` (current atomic family-reopen owner)
  - New/updated Vitest stateful and regression tests under `packages/principles-core/src/runtime/**/__tests__/` and `packages/host-runtime/tests/`
- **Modify (Phase 2 Kernel Hardening & Tests)**:
  - `packages/principles-core/src/runtime/internalization/rule-policy/policy-evaluator.ts` (reconcile `MAX_TIME_MS` / `win32` `scopePaths` / `t0` fail-safe decision)
  - `packages/principles-core/src/runtime/internalization/rule-policy/rule-expression.ts` (fix `countHistory` step budget accounting)
  - `packages/principles-core/src/runtime/internalization/__tests__/helpers/policy-evaluator-generators.ts`
  - `packages/principles-core/src/runtime/internalization/__tests__/policy-evaluator.property.test.ts`
  - `packages/principles-core/src/runtime/internalization/__tests__/rule-expression.property.test.ts`
  - `packages/principles-core/src/runtime/internalization/__tests__/rule-policy-paths.test.ts`

### Milestones & Exit Gates

| Milestone | Deliverable | Acceptance Criteria |
| :--- | :--- | :--- |
| **M0: Recovery Atomicity Fixes** | Fix §4.1 defects (1–6) with targeted Vitest regression tests | All 6 regression tests pass; `npm run lint` and `test-principles-core` / `test-host-runtime` green. |
| **M1: Stateful Recovery Suite** | `fc.commands` / `fc.modelRun` suite over real TS + ephemeral file-backed SQLite workspaces verifying **S1–S4** | 0 invariant violations across seeded command sequences (including simulated crashes, lease expiry, concurrent reopen); reproduces pre-fix `pain-signal-bridge.ts` spin bug when fix is reverted. |
| **M2: Policy Kernel Hardening** | Reconcile §5.1 asymmetries, extend generators (12 `Expr`s, `win32`, `history`), add exhaustive matrix + **T1–T8** purity/multi-`TZ` tests | 0 discrepancies against `referenceJudge` / `referenceEvaluate`; `Property 12` hits `remind` without seed pinning; multi-`TZ` (`UTC` vs `UTC+8`) and `Object.freeze` checks pass in CI. |
