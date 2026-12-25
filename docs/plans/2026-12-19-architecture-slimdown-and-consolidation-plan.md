# PD Architecture Slimdown & Consolidation Execution Plan

- **Document ID**: `PLAN-PD-ARCH-SLIMDOWN-001`
- **Linear Epic**: [PRI-1357](https://linear.app/principlesdisciple/issue/PRI-1357) (Sub-issues: PRI-1358 / PRI-1359 / PRI-1360 / PRI-1361)
- **Created**: 2026-12-19
- **Status**: Active (Approved by Owner for staged execution)
- **Owner**: Product Owner (`csuzngjh`)
- **Governance Rule**: Pure incremental PRs; never mix behavior changes with structural refactors; every PR requires manual Owner merge.

## 1. Baseline Snapshot (2026-12-19, `main`)

Measured directly from the repository before starting Phase 1:

| Metric | Baseline (2026-12-19) | Target After Phase 1–3 |
| --- | --- | --- |
| Production code (`packages/*/src`) | 1,312 files / 407,760 lines | Reduced god-file max from 3,300L to ≤ 600L |
| Test code (`packages/*/tests` & `__tests__`) | 1,803 files / 553,627 lines | Behavior-preserving; dead dual-track tests pruned in Phase 4 |
| Production files > 1,500 lines | 15+ files (max 3,300L) | Top 5 god files decomposed behind stable re-export facades |
| `new Database(` call sites in `src` | 95 (`host-runtime` 53, `pd-cli` 17, `principles-core` 17, others 8) | Consolidated into shared workspace DB factory + lint guard |
| Unique SQLite `CREATE TABLE` definitions | 68 | Consolidated into declarative schema registry |
| `scripts/dev/` files | 1,051 (`principle-learning-lab` 820, `pipeline-closure-lab` 80) | ≤ 150 active dev scripts (retired labs tagged & archived) |
| `docs/process/error-management/` files | 723 Markdown files | Active pattern index kept; closed incidents archived |

## 2. Hard Safety & Quality Rules

1. **One PR type per PR**: Never combine dead-file cleanup, structural file splits, DB-factory migration, and runtime behavior switches in the same PR. A latent defect uncovered while moving code may be fixed only as a small, separately described, regression-tested commit (never silently inside the move commit).
2. **Zero external breakage during Phase 2**: When splitting any god file, keep the original file as a thin re-export facade so downstream packages and existing tests remain untouched.
3. **Zero behavior drift**: Every Phase 1–3 PR must pass full CI (`Verify Merge Gate` + package test suites) with zero weakened assertions.
4. **Clean-Slate discipline**: In Phase 4, once a switch is approved by the Owner, remove the retired path and its legacy tests in the same week instead of maintaining permanent dual tracks.

## 3. Phased Execution Checklist

### Phase 1 (`PRI-1358`) · External Noise & Dead-Asset Slimdown (Risk: Minimal · Est: 2–3 days)

- [ ] **P1-1 · Audit & prune `scripts/dev/`**
  - Verify exact `scripts/dev/` entries referenced by root `package.json` and `.github/workflows/`.
  - Tag current `main` (e.g., `archive/dev-labs-2026-12-19`) for full git history preservation.
  - **Audit finding (2026-12-19)**: `scripts/dev/principle-learning-lab/lib/` (57 files) is actively referenced by `packages/pd-console/src/server/routes/examiner.ts` and `bundle-plugin.mjs` — keep `lib/` untouched (and track decoupling it out of `scripts/dev/`). Target only unreferenced historical study outputs (`challenge-studies/` 540 files, `examiner-studies/` 95 files, `runs/` 52 files) after verifying zero test/script references.
  - **Acceptance**: Full CI green; `npm run verify:merge` green; `scripts/dev/` reduced by ≥ 70%.
- [ ] **P1-2 · Archive closed `docs/process/error-management/` & classify `docs/specs/`**
  - Retain active Error Pattern index and active process rules.
  - Consolidate/archive closed historical incident logs (`docs/process/error-management/`, 723 files) so repo search and AI context retrieval stay high-signal.
  - Separate `docs/specs/` (113 files) into clearly labeled active vs. archived specs (without breaking active cross-links in `AGENTS.md`).
  - **Acceptance**: Docs link check & CI green; active spec count clearly bounded.

### Phase 2 (`PRI-1359`) · God-File Decomposition Behind Re-Export Facades (Risk: Very Low · Est: 1–2 weeks)

- [ ] **P2-1 · Split `packages/host-runtime/src/governance-signal-admission.ts` (3,300L → facade + cohesive internal modules; PR #3164, PRI-1359)**
  - `shared-correction-keyword-store.ts` (~366L): shared seed/live keyword store, mtime cache, sync detection.
  - `governance-admission-storage.ts` (~198L): admission DDL, store open/close, shared guards, read-only health counts.
  - `governance-ingress-facts.ts` (~243L): PainIngress report builders and persisted behavior-trace evidence lookup.
  - `governance-continuation.ts` (~786L): Diagnostician task continuation, evidence promotion, crash-gap reconciliation.
  - `governance-signal-admission.ts` (~1,877L): core admission entrypoint, pending Stage-2 review, WorkBuddy gateway + verbatim re-exports of all existing public symbols.
  - **Remaining**: split the pending Stage-2 review and WorkBuddy gateway out of the facade in a follow-up PR.
  - **Acceptance**: Zero signature/export changes; `Export Surface Gate` & all `host-runtime`/`openclaw-plugin`/`workbuddy-adapter` tests green.
- [ ] **P2-2 · Split `packages/principles-core/src/runtime/index.ts` (2,407L)**
  - Group runtime exports into clean domain sub-barrels without breaking existing public package export paths.
  - **Acceptance**: `Export Surface Gate` & `principles-core` build/tests green.
- [ ] **P2-3 · Split `evaluator-runner.ts` (2,991L) & `pain-signal-bridge.ts` (2,922L)**
  - Separate runner orchestration, prompt/payload assembly, and verdict/result parsing into dedicated modules (≤ 600L each).
  - **Acceptance**: Full `principles-core` unit + property tests green.
- [ ] **P2-4 · Split `pd-cli/src/commands/candidate.ts` (2,927L) & `pd-console/src/ui/api.ts` (2,791L)**
  - Split CLI subcommands into per-subcommand handlers and Console API client into domain API slices.
  - **Acceptance**: `pd-cli` & `pd-console` typecheck, lint, and test suites green.

### Phase 3 (`PRI-1360`) · Unified SQLite Connection & Schema Layer (Risk: Low · Est: 1–2 weeks)

- [ ] **P3-1 · Introduce unified workspace DB factory in `host-runtime`**
  - Single `openWorkspaceDatabase(workspaceDir, options)` utility enforcing path boundary guard, `WAL`, `busy_timeout = 5000`, `convergeTrajectorySchemaVersion`, and safe close/dispose.
  - **Acceptance**: Unit tests for path escape, busy timeout, WAL, and failure degradation.
- [ ] **P3-2 · Migrate `host-runtime` (53 `new Database(` call sites) in small batches**
  - Batch A: `cue-state.ts`, `cue-feedback.ts` (backed by property tests).
  - Batch B: `governance-signal-admission` split modules.
  - Batch C: remaining `host-runtime` readers/writers.
  - **Acceptance**: Full `host-runtime` + parity suites green after each batch.
- [ ] **P3-3 · Migrate `pd-cli` (17 sites), `principles-core` (17 sites), and remaining packages (8 sites)**
  - Replace direct `new Database(` calls with shared factory / injected connection boundary.
  - Add an automated lint / contract check blocking new raw `new Database(` calls outside the approved storage layer.
  - **Acceptance**: Full CI green; raw `new Database(` count outside storage layer = 0.

### Phase 4 (`PRI-1361`) · True Clean-Slate Retirement & Dual-DB Consolidation (Risk: Medium · Est: 2–3 weeks)

- [ ] **P4-1 · Retire legacy `correction_keywords.json` dual track (gated on Owner approval of AdaptiveCueEngine 2C switch)**
  - Follow the verified §5.1 inventory from PR #3158: remove legacy `correction_keywords.json` readers/writers, legacy per-term `cueFeedbackRecorder`, `HIGH_PRECISION_CORRECTION_OVERLAY`, `ALWAYS_AMBIGUOUS_TERMS`, P-1 grammar pass-through guards, and obsolete legacy-only tests.
  - **Acceptance**: Owner written approval for 2C switch + §9.1 real-model evidence; all post-switch tests green.
- [ ] **P4-2 · Evaluate & eliminate cross-DB crash reconciliation (`trajectory.db` vs `.pd/state.db`)**
  - Audit every table and cross-store write requiring `reconcileGovernanceContinuation`.
  - Decide whether to consolidate runtime governance tables into one SQLite file so admission + Diagnostician task creation commit atomically in a single transaction.
  - **Acceptance**: Written ADR + rollback plan before any schema consolidation.
- [ ] **P4-3 · Retire legacy `.state/principle_training_state.json` ledger & migrate formal principles + bindings into `.pd/state.db`**
  - **Audit finding (2026-12-24, `main`)**: Out of 26 exported functions in `packages/principles-core/src/principle-tree-ledger.ts`, 14 have zero production callers (`createRule`, `createImplementation`, `updateRule`, `deleteRule`, `updateImplementation`, `deleteImplementation`, `listImplementationsForRule`, `isValidLifecycleTransition`, `getAllowedTransitions`, `transitionImplementationState`, `listRuleImplementationsByState`, `findActiveImplementation`, `saveLedgerAsync`, `updateTrainingStore`). Only 2 live data entities remain in the JSON ledger (`principles` with `reuseEvidence`/`metrics`, and `ruleCandidateBindings`), and only 5 production files bypass `principles-core` to open `principle_training_state.json` directly (`host-runtime/src/product-telemetry/milestone-readers.ts`, plus `pd-console` models `PrinciplesConsoleModel`, `EvidenceChainConsoleModel`, `GovernanceProjectionCollector`, `PrincipleTrajectoryModel`), alongside 3 `pd-pain-signal` skill docs instructing agents to read the JSON file.
  - **P4-3a (Zero-risk prep; can land independently ahead of Phase 3)**: Prune the 14 zero-caller dead exports from `principle-tree-ledger.ts` and route the 5 direct JSON bypass readers through the unified `principles-core` ledger read API so only `principles-core` touches the storage backend. Preserve each `pd-console` model's graceful error-degradation contract and `nextAction` diagnostics (verifying whether any UI view still reads `rules`/`implementations`/`metrics` before dropping unused fields).
  - **P4-3b (Post-Phase 3)**: Add `principles` and `rule_candidate_bindings` tables to `.pd/state.db` on the unified DB factory, with a multi-process-safe one-time import: check a migration marker inside a SQLite `BEGIN IMMEDIATE` transaction before importing from `principle_training_state.json` atomically, then rename the imported JSON to `principle_training_state.json.migrated.bak` (zero duplicate imports under concurrent plugin + console startup, and zero deletion of user data).
  - **P4-3c**: Switch the 12 active `principle-tree-ledger.ts` read/write implementations to SQLite transactions using **explicit `workspaceDir` or injected DB connection** (never infer `../.pd/state.db` from legacy `stateDir` paths, and reuse connections via the Phase 3 factory / `RuntimeStateManager` rather than opening raw connections per read). **Prerequisite before retiring JSON**: verify and wire a read-only CLI/tool command for agents to query `<principleId>@<version>`, then update the 3 `pd-pain-signal` skill docs and `pain-submit-capability.ts` hints to use it instead of reading raw JSON.
  - **P4-3d**: Remove `ledger-codec.ts`, JSON-ledger lock call sites, `PRINCIPLE_TRAINING_STATE` path constant, and obsolete JSON-only ledger tests so all principles and governance state live in a single SQLite store (`.pd/state.db`). **Retain or rename the generic cross-process file-lock primitive (`ledger-file-lock.ts`)** as long as `principle-tree-ledger-adapter.ts` (`candidate-coordination/` locks) or `rule-binding-revision.ts` still depend on `withLockAsync`.
  - **Acceptance**: Each sub-step lands as a separate PR per §2 rule 1; full CI (`Verify Merge Gate`, `Export Surface Gate`, ADR-0017 / storage contract tests, concurrent dual-process migration tests, and cross-package `pd-cli`/`pd-console`/`host-runtime` suites) green; zero production readers/writers of `principle_training_state.json` remain after P4-3d.

## 4. Progress Log

| Date | Milestone / PR | Summary |
| --- | --- | --- |
| 2026-12-19 | Baseline & Plan Created | Completed full-repo architecture X-ray (961k LOC, 95 raw DB sites, 15+ god files, 1,051 dev scripts) and established this 4-phase plan. |
| 2026-12-20 | P2-1 in review (PR #3164) | Split `governance-signal-admission.ts` (3,300L → 1,877L facade + 4 internal modules) with 59/59 public exports preserved; includes one regression-tested fix (no dangling `diagnostician_task_id` when `recordPain` returns `skipped`). Remaining pending Stage-2 review / WorkBuddy gateway split deferred to a follow-up PR; plan module names reconciled with the landed layout. |
| 2026-12-24 | P4-3 Added & Hardened (PR #3285) | Audited `principle-tree-ledger.ts` on `main` (post-PR #3278): confirmed 14/26 exports are dead in production, only `principles` + `ruleCandidateBindings` are live, and 5 production files read `principle_training_state.json` directly. Added 4-step `P4-3` (P4-3a..P4-3d) with 4 self-audit guardrails (explicit `workspaceDir`/DB injection, `BEGIN IMMEDIATE` multi-process migration guard, agent `<principleId>@<version>` read-tool prerequisite, and retaining shared `withLockAsync` primitive for remaining coordination-lock consumers). |
