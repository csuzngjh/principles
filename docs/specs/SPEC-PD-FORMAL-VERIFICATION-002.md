# SPEC-PD-FORMAL-VERIFICATION-002 — Task State Machine Invariant & Stateful Verification

- **Status**: DRAFT v0.2 (2026-12-15) — self-review corrected; Owner decisions are deferred until the M0 census provides evidence
- **Base**: `origin/main@444909639` (Reality Audit performed against this commit)
- **Depends on**: [SPEC-PD-FORMAL-VERIFICATION-001](SPEC-PD-FORMAL-VERIFICATION-001.md) (method, harness substrate, lease/sweep ownership)
- **Out of scope, separate candidate**: activation / approval governance (S5) → future SPEC-PD-FORMAL-VERIFICATION-003

### v0.1 → v0.2 corrections (self-review)

| # | v0.1 claim | Verified reality | Effect |
| :--- | :--- | :--- | :--- |
| C1 | `failed → pending` exists only in one aberrant path (pain bridge) | `failed → pending` is an **official recovery feature** with several entry points: `recoverFailedTask` (Console failed-tasks route, `pd runtime recovery failed-tasks`, `pd pain retry`), plus the pain-bridge re-trigger. The stale side is most likely the table's “failed is terminal” comment, not the code. | F2 rewritten; OD-1 reframed |
| C2 | A failed dependency leaves the dependent with no exit | The Owner/operator can recover the failed upstream through the same paths. The dependent then becomes ready. The exit exists, but it is indirect. | F3 downgraded; OD-2 removed; I8 liveness redefined |
| C3 | Evaluator repair rounds never exceed 2 | Owner `revise_once` legitimately opens an extra round with a resolution-scoped causeId. The cap applies to **system-initiated** rounds only. | I7 corrected |
| C4 | `deriveSuccessorTaskId` is injective over all (kind, root, channel) | It holds only when `channel` is present (required by `NextTaskProposal`): kinds and channels contain no `-`. Without a channel, collisions are possible. The correlationId-missing fallback accumulates **kind prefixes** hop by hop. | I5 scoped; reachability moved to M0 |
| C5 | A status-only table guard enforces legality | A status-only table cannot express *who* may take an exceptional edge (`failed → pending`, `succeeded → pending`). Adding those edges to the table would allow them for every generic writer. | §4.3 redesigned: edge classes |
| C6 | Guard reads current status “in the same transaction” | `runWriteUnit` is a process-local write queue, not a cross-process transaction (Companion and CLI are separate processes). | Guard must be an atomic SQL predicate |
| C7 | Scope is the internalization chain | The task store and transition table cover **all** task kinds, including the pain diagnostician family verified in SPEC-001. | Scope and regression gate widened |
| C8 | About 20 modules write status through generic patches | 11 modules write an inline status patch. Others write through patch builders (`recovery-sweep-service`, `owner-retry`, …). The exact set is an M0 output. | F1 corrected |
| C9 | Owner decides OD-1/2/3 before work starts | Asking for decisions before the census contradicts “evidence before assumption” (AGENTS P1). | Decisions move to the M0 exit |
| C10 | Census = observer wrapped around the test connection | That design misses writes from other connections and is polluted by fixture setup. | M0 method redesigned |
| C11 | The dependency gate guarantees no task runs before its dependencies | Runners (`base-peer-runner`, `rollout-reviewer-runner`, …) acquire leases directly (“acquireLease, then resolve dependency”). `wakeOnce` is not the only lease path. | I8 safety becomes an M0 question |
| C12 | I3 matrix covers ~7 kinds | `RunnerKind` = 6 peer + 3 `diag_*` + `policy_refiner`. Arbitration reads the **effective** decision (Owner override, `resolveEffectiveRunnerDecision`). | I3 corrected |
| C13 | All unused guards risk drift | Only `areDependenciesMet` duplicates live logic. `validateTaskTransition` wraps `canTransitionTo` and is unused, not a drifting copy. | F4 softened |

---

## 1. Problem & Motivation

Every PD pipeline hop is a row in `tasks` governed by
`PDTaskStatus = pending | leased | succeeded | retry_wait | failed | needs_human_review`.
This covers the diagnostician family (`diagnostician`, `diag_rootcause → diag_distiller → diag_router`) and the
internalization chain (`dreamer → philosopher → scribe → (artificer → evaluator →) rollout_reviewer`, `policy_refiner`).

The repository already *declares* a model of this machine:

| Declared model | Location |
| :--- | :--- |
| Status transition table | `internalization-task-guards.ts` `canTransitionTo` |
| Readiness / dependency gate | `internalization-state-machine.ts` `validateInternalizationTaskReady` |
| Post-completion arbitration | `internalization-transition-decision.ts` `decideInternalizationTransition` |
| Channel-aware topology | `internalization-job-graph.ts` `CHANNEL_EDGES`, `resolveChannelEdges`, `DIAGNOSTICIAN_EDGES` |
| Successor identity | `internalization-state-machine.ts` `deriveSuccessorTaskId` |
| Orchestration (production) | `internalization-orchestrator.ts`, consumed by `pd-cli` `rulehost-pipeline-runner.ts` and `pd-companion` |

The Reality Audit shows that the declared model and the implementation are **disconnected**. This SPEC connects and verifies
the existing model. It does not introduce a new one (AGENTS P2.1 “Connection Before Creation”).

### 1.1 Reality Audit findings (main@444909639)

**F1 — The transition table is not enforced where status is written.**
`SqliteTaskStore.updateTask` and its CAS variants (`updateTaskIfDiagnosticJsonUnchanged`, `updateTaskWithArtifacts`) persist any
`patch.status` without consulting `canTransitionTo`. Eleven production modules write an inline status patch through them:
`split-diagnostician-runner`, `scribe-runner`, `pain-target-evidence-reconcile`, `pain-signal-bridge`, `rule-source-correction`,
`rule-binding-revision`, `rollout-reviewer-runner`, `revision-reopen`, `internalization-orchestrator`, `evaluator-runner`,
and host `pain-evidence-recovery-runner`. More modules write through patch builders, for example `recovery-sweep-service`
`buildFailedRecoveryPatch` and `owner-retry`. Only `split-diagnostician-runner` calls `canTransitionTo`.
Raw-SQL lifecycle writers (`lease-manager`, `recovery-sweep`, `fenced-task-writer`, `sqlite-family-reopen`) constrain
their source status with `WHERE status = …`. They are believed legal by construction, but nothing verifies that.

**F2 — The declared table is stale against sanctioned recovery behavior.**
`canTransitionTo` and the guard header declare `failed` terminal. Production has sanctioned `failed → pending` paths:
- `recoverFailedTask` (`recovery-sweep-service.ts`) resets attempts and can extend `maxAttempts`. It is reachable from the Console
  failed-tasks route, `pd runtime recovery failed-tasks`, and `pd pain retry`.
- `PainSignalBridge.onPainDetectedInner` re-triggers an existing `pending | retry_wait | failed` diagnostician task to
  `pending` with `attemptCount: 0`.

The table also lists `succeeded → pending` as “revision reopen ONLY”, while the SPEC-001 family reopen
(`sqlite-family-reopen.ts`) also performs it on new evidence. The table understates reality, so enforcing it as written would break
Owner-facing recovery features.

**F3 — A failed dependency recovers only indirectly.**
`validateInternalizationTaskReady` returns `dependency_failed`. `wakeOnce` counts it and skips the task, and the dependent stays
`pending`. The exit is recovering the failed upstream (F2 paths), after which the dependent becomes ready. Nobody has verified
that this exit works, or that the stalled dependent is attributable to its failed upstream for the Owner.
The code comment points to an unimplemented “escalation policy (PRI-62 follow-up)”.

**F4 — Unused declared guards.** `validateTaskTransition`, `decideArtifactRejectionFeedback`, `recordRejection`,
`isResultRefImmutable`, `canUpdateLastError`, and `areDependenciesMet` have no production caller; only tests call them.
`validateInternalizationTaskReady` re-implements `areDependenciesMet` inline. That is a genuine second copy of a live rule.

**F5 — Documentation drift.** The sources cite `docs/adr/0003-peer-agent-state-machine-orchestration.md`. That path does not exist on main.

**F6 — No generative or stateful verification.** Example tests only: state-machine 62, task-guards 52, job-graph 27,
transition-decision 23, orchestrator 37, preview/confirm parity 24, successor convergence 13.

---

## 2. Goals & Non-Goals

### Goals
- Produce an **evidence-based transition census** (static + dynamic) before changing any rule.
- Verify the pure decision kernel against **independent reference oracles** and **exhaustive finite matrices**.
- Make the census-confirmed transition model **enforced** at the task store, with exceptional edges confined to their
  sanctioned entry points.
- Verify orchestration invariants with a **`fc.commands` stateful harness** over real file-backed SQLite
  (SPEC-001 substrate). Runner work is simulated without LLM calls.
- Ship every invariant with a **mutation negative control** that turns red when the defect is reintroduced.

### Non-Goals
- No new state machine, workflow engine, registry, feature flag, schema migration, or public export.
- No Lean / TLA+ / Quint CI gate (SPEC-001 §2 rationale).
- No changes to LLM prompts, output repair, artifact quality, host adapters, CLI parsing, or Console UI.
- No activation / approval governance (SPEC-003 candidate).
- No re-specification of SPEC-001 S1–S4. Those suites are a regression gate for this work.

---

## 3. Invariants

| ID | Invariant | Formal condition | Method |
| :--- | :--- | :--- | :--- |
| **I1** | Transition legality | Every persisted status change `s → s'` (`s ≠ s'`) is a **normal edge**, or an **exceptional edge** performed by its sanctioned entry point (§4.3). This holds across all task kinds and all writers, including raw SQL. | Store guard + harness trigger log |
| **I2** | Readiness gate correctness | `validateInternalizationTaskReady` equals an independent reference over status × backoff-elapsed × each dependency ∈ {missing, each status}. `proceed` ⇒ all dependencies `succeeded` ∧ (task `pending` ∨ backoff-elapsed `retry_wait`). A missing dependency never yields `proceed`. | Reference oracle + exhaustive matrix |
| **I3** | Transition arbitration safety | `decideInternalizationTransition` is total and equals a reference over all 10 `RunnerKind`s × status × effective verdict (incl. absent/invalid, Owner override) × isRepair × replayFailed × provenanceRecovery. Non-`succeeded` never `ADVANCE`. Evaluator `ADVANCE` ⇔ effective `approved` ∧ ¬replayFailed ∧ ¬provenanceRecovery. Rollout `ADVANCE` ⇔ `approve_rollout`. A decision runner without a valid verdict ⇒ `BLOCKED_MISSING_VERDICT`. | Reference oracle + exhaustive matrix |
| **I4** | Topology well-formedness | For each channel × pipelineMode: acyclic, single entry `dreamer`, single terminal `rollout_reviewer`, all nodes reachable. In standard mode, `prompt`/`defer_archive` exclude `artificer`/`evaluator`. Diagnostician edges are exactly the 3-stage chain. | Exhaustive enumeration |
| **I5** | Successor identity | With `channel` present: `deriveSuccessorTaskId` is deterministic and injective over (kind, root, channel), and the channel suffix appears exactly once. The correlationId-missing fallback (kind-prefix accumulation) is pinned as current behavior or fixed, per the M0 reachability result. | Property test |
| **I6** | Successor idempotency & preview parity | Under any interleaving of commit, reconcile, crash-and-replay, and two orchestrators, at most one successor exists per (source task, successor kind, channel, revision epoch). `previewNextTaskTransitionGate` performs zero writes and returns the same decision class as commit on the same state. | `fc.commands` harness |
| **I7** | Bounded system revision loops | System-initiated evaluator repair rounds ≤ 2, then `needs_human_review`. Applied rollout revisions ≤ `ROLLOUT_REVISION_HARD_CAP` (2). Each Owner `revise_once` opens exactly one extra round under a distinct resolution-scoped causeId. Replaying a consumed causeId never reopens and never discards a completed round's verdict. | `fc.commands` harness |
| **I8** | Dependency safety + recoverability | Safety: no runner executes against a dependency that is not `succeeded`, on **every** lease path (`wakeOnce` and direct runner leases). The exact condition is set by the M0 lease-path audit. Recoverability: once a failed upstream is recovered and succeeds, the dependent becomes `proceed` within one orchestrator cycle. While stalled, the queue read model attributes the dependent to its failed upstream. | Harness + regression test |
| **I9** | Recovery boundaries | Owner retry: only `needs_human_review → pending`, refused while a pending Owner resolution exists for the current epoch, and revision-budget evidence is unchanged. Failed recovery: only `failed → pending`, through `recoverFailedTask`, with attempt/budget accounting as documented. | Harness + existing contracts |

SPEC-001 lease/sweep invariants are inherited and re-asserted by shared harness commands: expired leases are owned by
`DefaultRecoverySweep`, and attempt accounting is not reset without new evidence.

---

## 4. Verification Design

### 4.1 M0 transition census (evidence first)
- **Static inventory.** Enumerate every status write site in `packages/*/src`: generic patches, patch builders, and raw SQL. Record each site's
  (source status condition, target status, task kinds, entry point). Store the inventory as a table in the PR, not as a repo document (AGENTS §2A).
- **Dynamic census.** In disposable test workspaces only, install a SQLite `AFTER UPDATE OF status ON tasks` trigger that logs
  `(task_id, old.status, new.status)` to a side table. A trigger captures writes from **every connection and every writer**, including raw SQL.
  Attribute each logged write to its production call site, and exclude fixture-setup writes from test code.
- **Lease-path audit (I8).** List every `acquireLease*` caller and whether it gates on dependency state before execution.
- **Reachability checks.** Determine whether the correlationId-missing fallback in `deriveSuccessorTaskId` is reachable (I5),
  and locate ADR-0003 (F5).
- **Router.** Run `npm run error:context` for the expected paths and turn HIGH hits into verification steps.

### 4.2 Pure kernel (I2–I5): reference oracles
- Write a hand-written reference (`__tests__/helpers/internalization-reference.ts`) with **zero imports** from the modules under
  test. Derive it from the §3 rules, not from the code.
- Use exhaustive matrices for finite domains and fast-check properties for unbounded inputs.
- Every disagreement is a **finding**. Record the intent decision, then fix the code or the reference. Never edit the reference to make a
  red test green without a recorded decision.

### 4.3 Enforcement design (I1): normal vs exceptional edges
- **Normal edges** are allowed through generic task-store patches: the census-confirmed forward flow (`pending → leased`,
  `leased → succeeded | retry_wait | failed | pending | needs_human_review`, `retry_wait → pending`).
- **Exceptional edges** are allowed only through their sanctioned entry points:
  `failed → pending` (`recoverFailedTask`; pain-bridge re-trigger if OD-1 keeps it),
  `succeeded → pending` (`reopenTaskForRevision`, `reopenDiagnosticianFamilyAtomic`),
  `needs_human_review → pending` (Owner retry / Owner resolution).
- **Mechanism.** The guard is an atomic SQL predicate: `UPDATE … WHERE task_id = ? AND status IN (<allowed sources for s'>)`.
  `changes === 0` with a differing current status yields a structured refusal (existing `PDRuntimeError` category, `input_invalid` unless M0 shows a
  better existing fit). Do not use read-then-write; `runWriteUnit` is process-local, and Companion and CLI are separate processes.
- **Routing exceptional edges.** Reuse existing sanctioned methods where they already own the write. Add at most one
  store-internal (non-exported) way for remaining sanctioned callers to declare the exceptional edge they own. It is justified only if the
  census shows ≥ 2 such callers. Otherwise keep a per-caller explicit path. No new public export.
- Raw-SQL lifecycle writers keep their `WHERE status = …` constraints. The census trigger proves them legal.

### 4.4 Stateful harness (I1, I6–I9)
- `fc.commands` / `fc.modelRun` runs over a disposable workspace: real file-backed SQLite, two `RuntimeStateManager`s, one
  `InternalizationOrchestrator` each, and the M0 trigger log kept on for I1.
- Commands: `WakeOnce`, `DirectRunnerLease` (per I8 audit), `CompleteTask(verdict)` (through the production runner-completion
  write path identified in M0), `FailTask` / `ExhaustAttempts`, `ExpireLease`, `RunRecoverySweep`, `CommitNextTaskProposal`,
  `PreviewNextTaskTransitionGate`, `ReconcileSucceededTransitions`, `SeedRepair` / `CompleteRepair`, `OwnerReviseOnce`,
  `OwnerRetry`, `RecoverFailedTask`, `CrashBetween(step)`.
- State is bounded to one lineage of ≤ 8 tasks, with pinned CI seeds and local replay by seed.

### 4.5 Negative controls (mandatory)
Each invariant records at least one mutation that turns its test red, then green on revert. Examples: drop the failed-dependency branch;
let evaluator `ADVANCE` on `needs_revision`; drop the channel-suffix strip; let a generic patch perform `failed → pending`;
remove the consumed-causeId check; raise a cap by one.

---

## 5. Owner Decisions (asked at the M0 exit, with census evidence)

**OD-1 — The exceptional-edge model.** Confirm the sanctioned set in §4.3, and decide the pain-bridge re-trigger:
- **A.** Keep it as a sanctioned `failed | retry_wait → pending` re-trigger (new pain evidence = new attempt epoch, consistent with SPEC-001).
- **B.** Route re-detected pain on a `failed` task through `recoverFailedTask` semantics, so there is one failed-recovery authority with one accounting rule.
- *Provisional lean:* **B** (P4, one authority per fact). Confirm only after the census shows how the two accounting rules differ.

**OD-2 — Unused declared guards (F4).**
- **A.** Delete them, and make `validateInternalizationTaskReady` call `areDependenciesMet` or delete it (AGENTS §2A), in a separate small PR.
- **B.** Keep them, pinned by equivalence tests.
- *Lean:* **A**, after the export-surface gate confirms no cross-package consumer.

Any I8 safety gap found by the lease-path audit is reported as a finding with its own decision. It is not pre-decided here.

---

## 6. Milestones & PR Split

| PR | Milestones | Production change | Exit gate |
| :--- | :--- | :--- | :--- |
| **A** | M0 census + M1 kernel (I2–I5) | None, unless a kernel finding is confirmed and decided | Census table + lease-path audit in PR. OD-1/OD-2 answered. Kernel suites green with negative controls. |
| **B** | M2 enforcement (I1) | Guard + routing of exceptional edges per OD-1 | Full core / host / pd-cli suites green. SPEC-001 suites green. Generic-patch exceptional-edge mutation turns red. |
| **C** | M3 stateful harness (I1, I6–I9) | Only decided findings | Multi-seed green in CI. Every invariant has a negative control. |
| **D** | M4 cleanup (OD-2) | Deletions only | Export-surface diff equals the decision. |

PR B must not start before PR A's census is reviewed. Enforcing an unverified table is the same failure class as SPEC-001's
first draft, where tests encoded an assumed rule instead of verified ownership.

---

## 7. Risks & Mitigations

| Risk | Mitigation |
| :--- | :--- |
| The guard breaks a sanctioned writer the census missed | Static + dynamic census. The guard refusal names the edge and call site. The guard is one revertible commit. |
| Census misses untested production paths | The static inventory is authoritative for coverage; the dynamic census only confirms runtime behavior. |
| The reference oracle copies production bugs | Zero-import reference built from §3. Disagreements need a recorded decision. |
| Green tests encode wrong expectations (SPEC-001 lesson; v0.1 C1–C3 here) | Identify the owning component and the Owner-level contract before writing each invariant. Negative controls are mandatory. |
| Guard impacts the pain family (SPEC-001 territory) | SPEC-001 stateful and regression suites are a required gate for PR B. |
| Harness flakiness / state explosion | Bounded lineage, pinned seeds, replay, and the proven SPEC-001 substrate. |

---

## 8. Contracts & Acceptance

- **Complexity delta:** no public export added, no schema migration, no feature flag. At most one store-internal routing
  parameter (§4.3) if the census justifies it.
- **`mvp-q-1-what-if-skip`:** the transition rules stay advisory. Any of the generic writers can perform an exceptional edge without its
  sanctioned accounting, and declared guards keep drifting from behavior. These failures surface only as hard-to-diagnose
  pipeline stalls or reset retry budgets.
- **`mvp-q-2-how-observed`:** census table, lease-path audit, and red/green negative controls in each PR. Guard refusals carry a structured
  reason naming the edge.
- **`mvp-q-3-how-disabled`:** revert the guard commit (PR B). No persisted data changes.
- **`mvp-q-4-emotional-value`:** N/A — no direct Owner-facing behavior.
- **Done when:** PR A–C exit gates pass (D per OD-2). Core, host-runtime, and pd-cli suites, typecheck, root lint, and
  `npm run verify:merge` are green. The diff-mode `error:context` result is recorded. The Owner Review Card is delivered, and AI does not merge.
