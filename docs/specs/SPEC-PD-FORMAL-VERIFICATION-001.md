# SPEC-PD-FORMAL-VERIFICATION-001 — PD Verified Core Formal Verification

Status: DRAFT v0.1 (2026-12-07)
Depends on: SPEC-PD-RULE-POLICY-001-v0.4, SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001

## 1. Problem & Motivation

After Clean-Slate Wave 2 and the policy-only convergence (PR #2965 removing the free-code generation path), Principles Disciple's real-time enforcement gate has converged into a compact, pure, side-effect-free evaluation kernel (`rule-policy-paths.ts`, `rule-expression.ts`, `policy-evaluator.ts`), which has remained stable across 50+ PRs since PR #2940.

At the same time:
1. **Random property testing only samples finite points.** `policy-evaluator.property.test.ts` samples 600 generated inputs per run (and previously flaked on `Property 12` when the generator failed to hit `remind`), which cannot prove universal safety properties across all inputs.
2. **State-machine blind spots escape unit tests.** Production incidents such as 2026-12-07 (PR #2980: contradictory `painIngress` + `sessionIdHint` spinning silently for 50+ worker cycles, and `needs_human_review` / reopen edge cases) stem from multi-step state interleavings rather than single-function logic errors.
3. **High-velocity AI-assisted iteration needs an unbypassable guardrail.** As PD continues rapid iteration (including the upcoming `pd-console` UI overhaul), a machine-checked mathematical core ensures refactors can never silently weaken safety invariants.

## 2. Architectural Principle — Verified Core + Untrusted Shell

PD does **not** attempt full-repository formal verification. Following the Verified Core + Untrusted Shell pattern (comparable to AWS Cedar), verification is scoped strictly to the minimal safety-critical core and state-machine invariants:

| Layer | Target Modules | Verification Method | Rationale |
| :--- | :--- | :--- | :--- |
| **Phase 1: Policy Evaluation Kernel** | `packages/principles-core/src/runtime/internalization/rule-policy/` (`rule-policy-paths.ts`, `rule-expression.ts`, `policy-evaluator.ts`) | **Lean 4 theorem proving + TS differential testing** | Pure functions, zero I/O, zero LLM nondeterminism, directly on the real-time interception hot path, and already stabilized since PR #2940. |
| **Phase 2: Pipeline State Machine** | `runtime-state-manager.ts`, `pain-signal-bridge.ts`, `pain-evidence-recovery-runner.ts`, `recovery-sweep.ts`, `activation-types.ts` | **Quint / TLA+ model checking** | Multi-stage async lifecycle with CAS leases, recovery reopen, and `needs_human_review`; prone to livelock/deadlock blind spots. |
| **Explicitly Out of Scope** | Host adapters (OpenClaw / Codex / WorkBuddy), SQLite I/O glue, CLI argument parsing, `pd-console` Web UI, LLM prompts | Existing unit, contract, and integration tests | External host protocols and UI evolve rapidly; formalizing them yields negative ROI. |

## 3. Phase 1 — Lean 4 Formalization of the Policy Evaluation Kernel

### 3.1 Modeled Surface (3 Pure Modules)
1. **Path normalization & prefix matching** (`rule-policy-paths.ts`): `toPolicyPathKey`, `isWithinPrefix`, `matchesAnyPrefix`.
2. **3-valued Kleene expression evaluator** (`rule-expression.ts`): all 12 `Expr` AST constructors, `ExprResult = 'true' | 'false' | 'unknown'`, and `EXPRESSION_LIMITS` (`maxDepth = 12`, `maxNodes = 200`).
3. **8-step policy decision procedure** (`policy-evaluator.ts`): `evaluatePolicy` producing the 7 `PolicyConclusion` values (`not_triggered | unknown | satisfied | waived | observe | remind | block`) and `toRuleHostResult` mapping.

### 3.2 Mandatory Theorems (`sorry`-Free)

| ID | Theorem | Formal Invariant | Product / Safety Guarantee |
| :--- | :--- | :--- | :--- |
| **T1** | Path Containment & No Root Wildcard | `toPolicyPathKey` never returns a key escaping `projectRoot` (`..` cannot escape anchor); for every key `k`, `isWithinPrefix(k, "") = false`. | Scopes and exemptions can never silently match the entire workspace root or escape project boundaries. |
| **T2** | Expression Termination & Kleene Laws | Every `Expr` accepted by `checkExpression` terminates deterministically; `and`, `or`, `not` satisfy Kleene 3-valued absorption and De Morgan laws. | Complex policy expressions cannot hang the hot path or evaluate ambiguously. |
| **T3** | Recovery & Exemption Non-Interference | Whenever `input.action.recoveryControl` is set, action kind is outside `appliesTo`, or all write targets are exempt, `evaluatePolicy` returns `not_triggered` and `toRuleHostResult.decision = 'allow'`. | Emergency recovery actions and exempt paths can never be blocked by any rule. |
| **T4** | Fail-Safe Unknown (Requirement 10.4) | Whenever write targets are unproven (`target_unproven`), trigger evaluates to `unknown`, freshness base `t0` is unparseable, or obligation check is `unknown`, `conclusion = 'unknown'` and `toRuleHostResult` never emits `block` or `advisory`. | Missing or ambiguous observations never cause false-positive blocks. |
| **T5** | Conclusion–Decision Bijection | `toRuleHostResult.decision = 'block'` iff `conclusion = 'block'`; non-empty `advisory` iff `conclusion = 'remind'`. | Evaluator judgements and host enforcement commands stay strictly isomorphic. |
| **T6** | Escalation Monotonicity (Property 24) | For an unmet, unwaived obligation, as live reminders strictly after `t0` increase monotonically, conclusion escalates monotonically (`observe → remind → block`) and reaches `block` once `live >= escalateAfterReminders`. | Escalation cannot skip, regress, or stall in `remind`. |
| **T7** | Waiver Freshness & Precedence | A waiver strictly newer than freshness base `t0` converts an unmet obligation to `waived`; a waiver at or before `t0` never suppresses enforcement. | Old waivers cannot leak across fresh workspace changes. |
| **T8** | Purity & Determinism | Identical `PolicyEvaluationRequest` inputs always produce identical `PolicyEvaluation` outputs without external state or clock reads. | Audit replay and live enforcement are 100% reproducible. |

### 3.3 Anti-Drift Contract (Differential Testing Oracle)
To prevent Spec–Code Drift between the Lean 4 model and the TypeScript runtime:
1. Compile the Lean 4 specification under `formal/lean/` into an executable reference oracle (`pd-policy-oracle`) reading JSON requests from stdin and writing `PolicyEvaluation` JSON to stdout.
2. Add a differential test suite (`packages/principles-core/src/runtime/internalization/__tests__/policy-evaluator.oracle.test.ts`) feeding curated boundary cases and deterministic seeded `fast-check` inputs to both TS `evaluatePolicy` and `pd-policy-oracle`, asserting exact equality on `conclusion`, `reason`, `missing`, and `outOfScope`.
3. Any TS behavior change that diverges from the proven model fails CI until the Lean model and proofs are updated in lockstep.

## 4. Phase 2 — Quint / TLA+ Model Checking of the Pipeline State Machine

Model the abstract task lifecycle (`pending | leased | retry_wait | succeeded | failed | needs_human_review`), lease fencing (`leaseOwner`, `leaseGeneration`, `leaseExpiresAt`), CAS writes (`updateTaskIfDiagnosticJsonUnchanged`, `reopenDiagnosticianFamilyAtomic`), and approval statuses (`pending | approved | rejected | cancelled`) in `formal/quint/pd_pipeline.qnt`, verifying 5 core invariants:

1. **S1 (No Silent Infinite Spin — 2026-12-07 Incident Guard)**: A task with deterministic-invalid persisted facts transitions to `needs_human_review` within 1 worker cycle and is never re-picked until explicitly repaired.
2. **S2 (Recoverable `needs_human_review`)**: Any `needs_human_review` task with authorized host evidence can be reopened to `pending` by `runPainEvidenceRecovery`, clearing stale `validationFailure` (never prematurely blocked by `nothingChanged`).
3. **S3 (Atomic Family Reopen)**: `reopenDiagnosticianFamilyAtomic` rejects the reopen if any member of the family (parent or `rootcause / distiller / router` stage tasks) holds an active lease.
4. **S4 (Idempotent Zero-Change Recovery)**: Re-running recovery on an already-recovered `succeeded` family (with or without `painIngress`) never regresses its status.
5. **S5 (No Unapproved Rule Activation)**: No rule artifact enters active enforcement without an `approved` Owner decision (or explicit policy-admitted authority).

## 5. Repository Layout & CI Latency Budget

- **Directories**:
  - `formal/lean/`: Lean 4 Lake project (`lakefile.lean`, `PdPolicy/Paths.lean`, `PdPolicy/Expr.lean`, `PdPolicy/Evaluator.lean`, `PdPolicy/Theorems.lean`, `PdPolicy/OracleMain.lean`).
  - `formal/quint/`: Quint state-machine specification (`pd_pipeline.qnt`).
- **CI Latency Budget (Zero Overhead on Unrelated PRs)**:
  - Dedicated workflow (`formal-verify.yml`) path-filtered strictly to `formal/**` and `packages/principles-core/src/runtime/internalization/rule-policy/**`. Unrelated PRs (95%+ of daily changes) incur **0 seconds**.
  - Cache Lean 4 toolchain + `.lake` build artifacts so triggered runs complete within **2–3 minutes**; Quint model checking completes within **30 seconds**.

## 6. Phased Delivery & Timing Strategy

Based on repository activity as of `v7.1.0` (2026-12-07):
- **Phase 1 starts now (M0 pilot first)**: the 3 policy evaluation kernel files have been stable for 50+ PRs and can be verified on an independent track without interfering with the `pd-console` UI overhaul.
- **Phase 2 defers 2–3 weeks**: the pain evidence auto-recovery pipeline (`#2968`, `#2980`, `#2989`) is still actively evolving in production; lock its state machine in Quint once field patches stabilize.

| Milestone | Deliverable | Acceptance Criteria | Target Effort |
| :--- | :--- | :--- | :--- |
| **M0: Bootstrap & Path Proof** | Initialize `formal/lean/`, model `rule-policy-paths.ts`, prove **T1** | `lake build` passes with 0 warnings, 0 `sorry` | 2–3 days |
| **M1: Kernel Full Proofs** | Model `Expr` and `evaluatePolicy`, prove **T2–T8** | `lake build` passes with 0 `sorry` | 1 week |
| **M2: Differential Oracle & CI** | Build `pd-policy-oracle`, wire TS differential test + path-filtered CI | 0 mismatches across ≥ 2,000 boundary + seeded random inputs | 2–3 days |
| **M3: Pipeline State Machine** | Author `formal/quint/pd_pipeline.qnt`, verify **S1–S5** | Quint passes with 0 counterexamples and reproduces pre-PR-#2980 defect when invariant is relaxed | 1 week (after recovery stabilizes) |
