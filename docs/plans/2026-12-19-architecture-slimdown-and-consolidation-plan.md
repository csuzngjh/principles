# Principles Disciple (PD) Architecture Slimdown & Consolidation Execution Plan

- **Document ID**: `PLAN-PD-ARCH-SLIMDOWN-001`
- **Linear Epic**: [PRI-1357](https://linear.app/principlesdisciple/issue/PRI-1357) (Sub-issues: [PRI-1358](https://linear.app/principlesdisciple/issue/PRI-1358) / [PRI-1359](https://linear.app/principlesdisciple/issue/PRI-1359) / [PRI-1360](https://linear.app/principlesdisciple/issue/PRI-1360) / [PRI-1361](https://linear.app/principlesdisciple/issue/PRI-1361))
- **Created**: 2026-12-19
- **Last Updated**: 2026-12-25 (Reconciled against `main` @ `832bc8ec1` after 5-stage EGM architecture & codebase review)
- **Status**: Active (Approved by Owner for staged execution)
- **Owner**: Product Owner (`csuzngjh`)
- **Governance Rule**: Single-purpose incremental PRs; never mix behavior changes with structural refactors; every PR requires manual Owner merge.

## 1. Goals & Non-Goals

- **Goals**:
  1. Remove unreferenced dev-lab artifacts and cut the reverse dependency of production packages on `scripts/dev/`.
  2. Decompose the 6 largest multi-domain god files along clear responsibility boundaries without accumulating permanent transition facades.
  3. Converge all SQLite connection handling onto a single `@principles/core` open primitive (`sqlite-open.ts`), eliminate inline `CREATE TABLE` duplication across business modules, and enforce a CI guard on raw `new Database(`.
  4. Retire legacy JSON dual tracks (`correction_keywords.json` and `.state/principle_training_state.json`) and decide single-DB vs dual-DB topology (`trajectory.db` vs `.pd/state.db`) before final schema consolidation.
- **Non-Goals**:
  1. Do not introduce a new `@principles/storage` workspace package or a generic `declarative schema registry` framework (PD has 1–2 SQLite databases; per-DB baseline DDL files plus additive `ensure*Schema` extensions are sufficient).
  2. Do not add runtime hot-path auto-migration state machines for legacy JSON files during the Clean-Slate period (`AGENTS.md` §2A).
  3. Do not refactor unrelated production files > 1,500 lines outside the 6 target files in Phase 2.

## 2. Baseline Snapshot & Progress (2026-12-19 → 2026-12-25)

Measured directly from the repository at plan creation (`2026-12-19`) and re-verified on `main` (`832bc8ec1`, `2026-12-25`):

| Metric | Baseline (2026-12-19) | Measured (2026-12-25, `832bc8ec1`) | Target After Phase 1–4 |
| --- | --- | --- | --- |
| Production code (`packages/*/src`) | 1,312 files / 407,760 lines | 20 files > 1,500L (max 2,412L) | 6 target god files decomposed by responsibility boundary (no multi-domain mixing) |
| Test code (`packages/*/tests` & `__tests__`) | 1,803 files / 553,627 lines | Behavior-preserving | Dead dual-track & JSON-only ledger tests pruned in Phase 4 |
| Production `new Database(` call sites (excl. tests) | 95 (`host-runtime` 53, `pd-cli` 17, `principles-core` 17, others 8) | **9 actual call sites** (`principles-core` 6, `host-runtime` 2, `install-layout` 1; `pd-cli` 0) | 0 outside allowlisted `@principles/core` storage boundary (`sqlite-open.ts`, `sqlite-connection.ts`) + CI guard |
| Unique SQLite `CREATE TABLE` definitions | 68 | Distributed across baseline DDL + inline module DDLs | Single baseline DDL file per DB (+ documented `004` `ensure*Schema` extensions); 0 inline `CREATE TABLE` in business modules |
| `scripts/dev/` file count | 1,051 (`principle-learning-lab` 820, `pipeline-closure-lab` 80) | 974 | `≤ 150` files (`≥ 85%` file-count reduction); 0 imports from `packages/*` into `scripts/dev/*` |
| `docs/process/error-management/` file count | 723 Markdown files | 726 | Active pattern index kept; closed incidents archived with `error:context` & `error:hotspots` verified green |
| Legacy JSON dual tracks (`correction_keywords.json`, `.state/principle_training_state.json`) | Both active (14 dead exports in `principle-tree-ledger.ts`) | 17 production files reference `principle_training_state.json` | 0 production readers/writers of either legacy JSON file |

## 3. Hard Safety & Quality Rules

1. **One PR type per PR**: Never combine dead-file cleanup, structural file splits, DB-factory migration, and runtime behavior switches in the same PR. A latent defect uncovered while moving code must land as a separate preceding/follow-up PR (or, if kept as a separate commit in the same PR, that PR must not be Squash-Merged so commit boundaries stay intact).
2. **Scoped facade preservation during Phase 2**: Keep thin re-export facades **only** for cross-package public exports protected by `Export Surface Gate`. For package-internal private symbols, rewrite same-package imports directly in the split PR rather than leaving permanent transition facades.
3. **Zero behavior drift in Phase 1–3**: Every Phase 1–3 PR must pass `npm run verify:merge` and affected package test suites with zero weakened assertions.
4. **Clean-Slate discipline (`AGENTS.md` §2A)**: In Phase 4, once an Owner-approved cutover PR merges, remove the retired path and its legacy-only tests in the same PR or the immediately following cleanup PR before closing the tracking sub-issue. Do not add historical migration code to production startup hot paths without explicit written Owner approval stating the variation axis, consumer, and retirement condition.

## 4. Key Architectural Decisions & Alternatives Considered

| Decision Area | Chosen Approach | Rejected Alternatives & Rationale |
| --- | --- | --- |
| **Canonical SQLite open primitive (Phase 3)** | Keep `packages/principles-core/src/runtime/store/sqlite-open.ts` as the single open primitive; `packages/host-runtime/src/workspace-database.ts` becomes a thin wrapper adding only `convergeTrajectorySchemaVersion`. | (a) Putting the canonical factory in `host-runtime` caused a reverse-dependency block for `principles-core` and already produced duplicated open logic across both packages. (b) Creating a new `@principles/storage` package adds workspace/publish overhead with no architectural gain because `@principles/core` is already at the bottom of the dependency DAG. |
| **Single-DB vs dual-DB decision timing (Phase 3 vs P4-2)** | Run `P4-2a` (read-only table audit + Owner ADR) **before** remaining Phase 3 schema consolidation and `P4-3b`. | Deferring the ADR until after Phase 3 risks migrating schema/call sites twice if the Owner approves merging `trajectory.db` into `.pd/state.db`. Pre-deciding also eliminates any need for a `dbRole` indirection layer. |
| **JSON-to-SQLite ledger migration (`P4-3`)** | Prepare the standalone offline importer and read-only dry-run in `P4-3b`; enable confirmed, verified source retirement (without a JSON backup) only alongside the single-path SQLite cutover in `P4-3c`. | Runtime hot-path multi-process auto-migration (`BEGIN IMMEDIATE` marker + `fs.rename` on startup) splits `P4-3b`/`P4-3c` into a data-split window, introduces cross-lock deadlocks and Windows `EBUSY` failures, violates `AGENTS.md` §2A, and would be deleted in `P4-3d`. |

## 5. Risks, Failure Modes & Rollback

| Scope | Failure Mode / Risk | Mitigation & Rollback |
| --- | --- | --- |
| **P1-1 / P1-2** | Deleting active scripts breaks `pd-console` examiner or plugin bundling; archiving error records breaks `npm run error:context` / `error:hotspots`. | Push `archive/dev-labs-2026-12-19` tag to `origin` before deletion; decouple `scripts/dev/principle-learning-lab/lib/` before pruning; run `npm run error:context` & `npm run error:hotspots` in `P1-2` acceptance. Rollback: `git revert` or restore from remote tag. |
| **Phase 2** | Module splits introduce ESM circular imports, TDZ errors, or duplicate singleton state (e.g., `mtime` cache) in `bundle-plugin.mjs`. | Run circular-dependency check and `npm run check-satellite-bundle-deps` on every Phase 2 PR. Rollback: `git revert` of the single-purpose split PR. |
| **Phase 3** | Executing `PRAGMA journal_mode = WAL` or schema migration before `busy_timeout`, or on `readonly` connections, triggers `SQLITE_BUSY` or creates unexpected DB files. | Enforce `busy_timeout = 5000` before `WAL` and skip `WAL`/DDL in `readonly` mode inside `sqlite-open.ts`; fix `workspace-database.ts` so `convergeTrajectorySchemaVersion` runs only in `readwrite` mode after `busy_timeout`. |
| **P4-3** | (a) Removing 14 exports breaks `openclaw-plugin` re-exports; (b) altering `004` baseline DDL triggers `state_schema_baseline_incompatible`; (c) cutting over to SQLite without an agent query tool breaks `pd-pain-signal`; (d) rollback after cutover leaves old binaries reading stale JSON. | (a) Update `packages/openclaw-plugin/src/core/principle-tree-ledger.ts` in `P4-3a`; (b) use `004` additive `ensurePrincipleLedgerSchema(this)` extension in `sqlite-connection.ts`; (c) ship read-only CLI query tool & re-render `pd-skills` before retiring JSON; (d) stop old binaries before migration; verify migrated SQLite rows and references before deleting only the source file; no rollback by reading JSON from old binaries. |

## 6. Phased Execution Checklist

### Dependency & Execution Order

| Task | Hard Prerequisites | Can Run In Parallel With | External / Owner Gate |
| --- | --- | --- | --- |
| `P1-1`, `P1-2`, `P1-3` | None | `P2-*`, `P4-2a`, `P4-3a` | None |
| `P4-2a` (Single vs Dual DB ADR) | None | `P1-*`, `P2-*`, `P4-3a` | Owner ADR approval |
| `P4-3a` (Prune 14 dead exports) | None | `P1-*`, `P2-*`, `P3-1`, `P4-2a` | `Export Surface Gate` baseline update |
| `P3-1`, `P3-2` (Merge SQLite open primitive + guard) | None | `P1-*`, `P4-2a`, `P4-3a` | None |
| `P3-3` (Baseline DDL consolidation) | `P3-1`, `P4-2a` | `P2-*` | None |
| `P2-1b` (Remaining `governance-signal-admission.ts` split) | `P4-1` or `P4-2a` (avoid splitting soon-to-be-deleted code) | `P2-2`, `P3-*` | None |
| `P4-1` (Retire `correction_keywords.json`) | None | `P4-3*` | Owner written approval for 2C switch + `§9.1` evidence |
| `P4-2b` (Conditional DB consolidation) | `P4-2a` approved ADR | — | Owner ADR approval |
| `P4-3b` (`.pd/state.db` tables + offline importer) | `P3-1`, `P4-2a` | `P4-1` | None |
| `P4-3c` (Agent query tool + SQLite ledger cutover) | `P4-3a`, `P4-3b` | `P4-1` | `Export Surface Gate` baseline update |
| `P4-3d` (Delete legacy JSON ledger code & artifacts) | `P4-3c` | — | Owner confirmation active local workspaces migrated |

---

### Phase 1 (`PRI-1358`) · External Noise, Dead Assets & Dev-Boundary Cleanup (Risk: Low · Est: 2–3 calendar days)

- [ ] **P1-1 · Audit & prune `scripts/dev/`**
  - **Prerequisites**: None.
  - Run reference scan across `package.json`, `.github/workflows/`, and `packages/*/src` before deleting unreferenced historical study outputs (`challenge-studies/`, `examiner-studies/`, `runs/`).
  - Tag current `main` as `archive/dev-labs-2026-12-19` and push the tag (`git push origin archive/dev-labs-2026-12-19`) for remote history preservation.
  - **Audit finding (2026-12-19)**: `scripts/dev/principle-learning-lab/lib/` (57 files) is imported by `packages/pd-console/src/server/routes/examiner.ts` and `bundle-plugin.mjs` — keep `lib/` untouched in `P1-1` and decouple it in `P1-3`.
  - **Acceptance**: `npm run verify:merge` green; `scripts/dev/` file count `≤ 150` (`≥ 85%` file-count reduction from 1,051); remote archive tag verified.
- [ ] **P1-2 · Archive closed `docs/process/error-management/` & classify `docs/specs/`**
  - **Prerequisites**: None.
  - Retain active Error Pattern index (`docs/process/error-management/ERROR_PATTERN_INDEX.md`) and active process rules; move closed historical incident logs to a clearly scoped archive directory excluded from default active search.
  - Move inactive specs in `docs/specs/` to `docs/specs/archive/` and maintain an explicit active spec index listing remaining active spec paths and count.
  - **Acceptance**: `npm run check:docs-structure`, `npm run check:error-handbook`, `npm run error:context`, `npm run error:hotspots`, and `npm run verify:merge` all green; every file in `docs/specs/` is either in `docs/specs/archive/` or listed as Active in the index.
- [ ] **P1-3 · Decouple production packages from `scripts/dev/principle-learning-lab/lib/`**
  - **Prerequisites**: None (blocks pruning `scripts/dev/principle-learning-lab/lib/`).
  - Move the minimal modules required by `packages/pd-console/src/server/routes/examiner.ts` and `bundle-plugin.mjs` into an owning package under `packages/`, and add a CI/lint dependency-direction check forbidding `packages/*` from importing `scripts/dev/*`.
  - **Acceptance**: `npm run verify:merge`, `npm run check-satellite-bundle-deps`, and `pd-console` tests green; 0 imports from `packages/*` into `scripts/dev/*`.

### Phase 2 (`PRI-1359`) · God-File Decomposition (Risk: Low · Est: 1–2 calendar weeks)

- [x] **P2-1a · Initial split of `packages/host-runtime/src/governance-signal-admission.ts` (3,300L → 2,165L + 4 modules, PR #3164)**
  - Extracted `packages/host-runtime/src/shared-correction-keyword-store.ts`, `packages/host-runtime/src/governance-admission-storage.ts`, `packages/host-runtime/src/governance-ingress-facts.ts`, and `packages/host-runtime/src/governance-continuation.ts` with 59/59 public exports preserved.
- [ ] **P2-1b · Finish splitting `packages/host-runtime/src/governance-signal-admission.ts` (2,165L)**
  - **Prerequisites**: Wait for `P4-1` (retiring `shared-correction-keyword-store.ts` legacy paths) or `P4-2a` ADR so soon-to-be-deleted code is not refactored first.
  - Extract pending Stage-2 review and WorkBuddy gateway into dedicated internal modules; migrate same-package private imports directly instead of expanding the facade.
  - **Acceptance**: `npm run verify:merge`, `Export Surface Gate`, circular-dependency check, and `host-runtime` / `openclaw-plugin` / `workbuddy-adapter` suites green.
- [ ] **P2-2 · Split `packages/principles-core/src/runtime/index.ts` (2,412L)**
  - **Prerequisites**: None.
  - Group runtime exports into domain sub-barrels while preserving public `@principles/core` package export paths.
  - **Acceptance**: `npm run verify:merge`, `Export Surface Gate`, and `principles-core` build/tests green.
- [ ] **P2-3 · Complete split of `packages/principles-core/src/runtime/internalization/evaluator-runner.ts` (2,991L → 1,709L) & `packages/principles-core/src/runtime/pain-signal-bridge.ts` (2,922L → 1,928L)**
  - **Prerequisites**: None (initial split landed; complete remaining domain separation).
  - `evaluator-runner.ts`: separate runner orchestration, prompt/payload assembly, and verdict/result parsing.
  - `pain-signal-bridge.ts`: separate pain ingress normalization, deduplication/routing guards, and downstream emission/persistence helpers.
  - **Acceptance**: `npm run verify:merge`, circular-dependency check, and `principles-core` unit + property tests green.
- [ ] **P2-4 · Complete split of `packages/pd-cli/src/commands/candidate.ts` (2,927L → 1,395L) & `packages/pd-console/src/ui/api.ts` (2,791L → 1,255L)**
  - **Prerequisites**: None (initial split landed; complete remaining subcommand/domain slices).
  - Split remaining CLI subcommands into per-subcommand handlers and Console API client into domain API slices.
  - **Acceptance**: `npm run verify:merge`, `npm run typecheck:pd-console`, and `pd-cli` / `pd-console` lint & test suites green.

### Phase 3 (`PRI-1360`) · Unified SQLite Connection & Baseline DDL Consolidation (Risk: Low · Est: 3–5 calendar days remaining)

> **2026-12-25 Codebase Audit**: 86 of 95 original `new Database(` sites are already migrated (`pd-cli` has 0 remaining). However, placing `workspace-database.ts` in `host-runtime` caused `principles-core` to duplicate the open logic in `sqlite-open.ts`. Remaining Phase 3 work focuses on eliminating that duplication, closing the last external call site, consolidating inline DDLs, and adding the CI guard.

- [ ] **P3-1 · Consolidate duplicated SQLite open primitive onto `@principles/core`**
  - **Prerequisites**: None.
  - Make `packages/principles-core/src/runtime/store/sqlite-open.ts` (`openCoreSqliteDatabase`, 137L) the single canonical `new Database(` open primitive across the monorepo, enforcing: (1) workspace path boundary guard (`guardWorkspaceLeak`), (2) `PRAGMA busy_timeout = 5000` strictly **before** `PRAGMA journal_mode = WAL`, (3) `readonly` mode skips `WAL` and DDL (never creates missing DB files), and (4) close partial handle on init failure without leaking descriptors.
  - Delete the duplicated `openSqliteDatabase` implementation from `packages/host-runtime/src/workspace-database.ts` (138L) and re-express `openWorkspaceTrajectoryDatabase` as a thin wrapper calling `openCoreSqliteDatabase` first, then running `convergeTrajectorySchemaVersion` strictly in `readwrite` mode after `busy_timeout` is active.
  - **Acceptance**: Unit tests for path-escape rejection, `busy_timeout`-before-`WAL` ordering, `readonly` non-creation/no-WAL behavior, and partial-handle cleanup on error; `npm run verify:merge` green.
- [ ] **P3-2 · Migrate final outside `new Database(` call site & enforce CI allowlist guard**
  - **Prerequisites**: `P3-1`.
  - Migrate `packages/install-layout/src/background-execution-transition.ts:234` (the sole remaining production `new Database(` outside `@principles/core` and `host-runtime`), or explicitly document & allowlist it if `install-layout` must remain below `@principles/core` in the package DAG.
  - Add an automated lint/contract check in `scripts/verify-merge-parallel.mjs` blocking raw `new Database(` calls in `packages/*/src` (excluding tests) outside the explicit allowlist (`packages/principles-core/src/runtime/store/sqlite-open.ts`, `packages/principles-core/src/runtime/store/sqlite-connection.ts`, and any documented DAG exception).
  - **Acceptance**: `npm run verify:merge` green; raw `new Database(` count in `packages/*/src` outside allowlist = 0.
- [ ] **P3-3 · Consolidate scattered inline SQLite `CREATE TABLE` definitions into per-DB baseline DDL files**
  - **Prerequisites**: `P3-1`, `P4-2a` ADR.
  - Move business-module inline `CREATE TABLE` statements into their owning DB's single baseline DDL module (or documented `004` `ensure*Schema` extension in `sqlite-connection.ts`) and add a contract test verifying zero duplicate table definitions.
  - **Acceptance**: `npm run verify:merge` and storage contract tests green; 0 inline `CREATE TABLE` statements in non-store business modules.

### Phase 4 (`PRI-1361`) · True Clean-Slate Retirement & Dual-DB Consolidation (Risk: Medium · Est: 2–3 calendar weeks)

- [ ] **P4-1 · Retire legacy `correction_keywords.json` dual track**
  - **Prerequisites**: Owner written approval for `AdaptiveCueEngine` 2C switch + `§9.1` real-model evidence per [SPEC-PD-ADAPTIVE-CUE-ENGINE-001.md](../specs/SPEC-PD-ADAPTIVE-CUE-ENGINE-001.md).
  - Follow the verified `§5.1` removal inventory in [SPEC-PD-ADAPTIVE-CUE-ENGINE-001.md](../specs/SPEC-PD-ADAPTIVE-CUE-ENGINE-001.md) (from PR #3158): remove legacy `correction_keywords.json` readers/writers, legacy per-term `cueFeedbackRecorder`, `HIGH_PRECISION_CORRECTION_OVERLAY`, `ALWAYS_AMBIGUOUS_TERMS`, P-1 grammar pass-through guards, and legacy-only tests.
  - **Acceptance**: Owner written approval recorded; `npm run verify:merge` and all post-switch `host-runtime` / `principles-core` tests green; 0 production references to `correction_keywords.json`.
- [ ] **P4-2a · Audit cross-DB crash reconciliation (`trajectory.db` vs `.pd/state.db`) & author consolidation ADR**
  - **Prerequisites**: None (runs **before** `P3-3` and `P4-3b`).
  - Audit every table and cross-store write requiring `reconcileGovernanceContinuation` and deliver an Owner-reviewed ADR deciding whether to consolidate runtime governance tables into one SQLite file or keep a strictly bounded dual-DB split.
  - **Acceptance**: Owner-approved ADR merged under `docs/adr/` with explicit rollback plan.
- [ ] **P4-2b · Execute DB consolidation (conditional on `P4-2a` ADR approval)**
  - **Prerequisites**: `P4-2a` ADR approves consolidation.
  - Consolidate runtime governance tables into the chosen single SQLite file so admission + Diagnostician task creation commit atomically in one transaction, and remove `reconcileGovernanceContinuation`.
  - **Acceptance**: `npm run verify:merge` and single-transaction crash-recovery tests green; 0 cross-DB reconciliation code remains.
- [ ] **P4-3 · Retire legacy `.state/principle_training_state.json` ledger & migrate formal principles + bindings into `.pd/state.db`**
  - **Audit finding (2026-12-25, `main` @ `832bc8ec1`, post-PR #3278)**:
    - Out of 26 exported functions in `packages/principles-core/src/principle-tree-ledger.ts`, 14 have zero business callers (`createRule`, `createImplementation`, `updateRule`, `deleteRule`, `updateImplementation`, `deleteImplementation`, `listImplementationsForRule`, `isValidLifecycleTransition`, `getAllowedTransitions`, `transitionImplementationState`, `listRuleImplementationsByState`, `findActiveImplementation`, `saveLedgerAsync`, `updateTrainingStore`), **but all 14 are re-exported by `packages/openclaw-plugin/src/core/principle-tree-ledger.ts` (L34–L68)**.
    - Only 2 live data entities remain in the JSON ledger (`principles` with `reuseEvidence`/`metrics`, and `ruleCandidateBindings`).
    - **17 production files** reference `principle_training_state.json` (plus `packages/principles-core/src/runtime/principle-reuse/reuse-retrieval.ts` L49–L57 reading via `getLedgerFilePathPublic`), including 5 external direct readers (`packages/host-runtime/src/product-telemetry/milestone-readers.ts`, `PrinciplesConsoleModel.ts`, `EvidenceChainConsoleModel.ts`, `GovernanceProjectionCollector.ts`, `PrincipleTrajectoryModel.ts`), internal lock/codec consumers (`packages/principles-core/src/runtime/adapter/principle-tree-ledger-adapter.ts` importing `isRecord` from `ledger-codec.js` and locking JSON paths; `packages/principles-core/src/runtime/internalization/rule-binding-revision.ts` locking JSON paths), `packages/principles-core/io-seam-registry.json` (`ledger-tree` seam), and hint/diagnostic references (`pain-submit-capability.ts`, `pd-cli/src/commands/health.ts`, `pd-cli/src/commands/runtime-activation.ts`, `pd-console/src/server/routes/governance.ts`, `ExaminerEvidenceModel.ts`, `OwnerDecisionViewModel.ts`, `candidate-audit.ts`, `pruning-read-model.ts`, `storage-paths.ts`).
    - `pd-pain-signal` uses single-source rendering: **2** source templates (`packages/pd-skills/skills/pd-pain-signal/{en,zh}.md` L42) rendered via `npm run render --workspace=@principles/pd-skills` into **4** host `SKILL.md` outputs.
    - No read-only CLI/MCP command currently exists for agents to query `<principleId>@<version>` (`pd principles` only has `stats` and `effectiveness`; `pd-mcp-server` has no version-aware lookup).
    - `packages/principles-core/src/runtime/store/sqlite-connection.ts` enforces strict fail-closed `STATE_DB_SCHEMA_VERSION = '004'` baseline validation (`state_schema_baseline_incompatible`); post-004 tables use additive `ensure*Schema(this)` extensions (e.g., `ensureLatePainReceiptSchema`).
  - [ ] **P4-3a (Low-risk prep; independent PR ahead of Phase 3)**:
    - **Prerequisites**: None.
    - Remove the 14 zero-caller dead exports from `packages/principles-core/src/principle-tree-ledger.ts` **and** remove their 14 re-exports from `packages/openclaw-plugin/src/core/principle-tree-ledger.ts` (L34–L68). Do not migrate the 5 external readers yet (defer to `P4-3c` so callers change signatures only once with no throwaway adapter).
    - **Acceptance**: `npm run verify:merge`, `Export Surface Gate` (with approved baseline update for the 14 removed exports), `npm run typecheck:openclaw-plugin`, and `principles-core` tests green.
  - [ ] **P4-3b (`.pd/state.db` schema + standalone offline importer)**:
    - **Prerequisites**: `P3-1`, `P4-2a` ADR.
    - Add `principles` and `rule_candidate_bindings` tables via an additive `004` extension (`ensurePrincipleLedgerSchema(this)` in `packages/principles-core/src/runtime/store/sqlite-connection.ts`, matching `ensureLatePainReceiptSchema`, with exact DDL and `<principleId>@<version>` index specified in the `P4-3b` PR design).
    - Prepare the **standalone one-time offline importer** and expose only the read-only `--dry-run`. Refuse `--confirm` while JSON is authoritative; enable confirmed import and verified source removal only alongside the P4-3c reader/writer cutover. **No** runtime hot-path auto-migration in plugin/console startup.
    - **Acceptance**: `npm run verify:merge`, [ADR-0017](../adr/0017-principle-ledger-single-implementation.md) / storage contract tests, and offline importer unit/idempotency tests green.
  - [ ] **P4-3c (Agent query command + atomic SQLite ledger cutover)**:
    - **Prerequisites**: `P4-3a`, `P4-3b`.
    - Add read-only `<principleId>@<version>` CLI query command in `packages/pd-cli` (e.g., `pd principles show <principleId>@<version> --json` / `pd principles list --json`), update the **2** `pd-skills` source templates (`packages/pd-skills/skills/pd-pain-signal/{en,zh}.md`), run `npm run render --workspace=@principles/pd-skills` to regenerate all **4** host outputs (including bumping `.codex-plugin/plugin.json` version per ERR-202 when `plugins/principles-disciple/` changes), and update `nextAction` hints in `pain-submit-capability.ts`, `packages/pd-console/src/server/routes/governance.ts`, and `EvidenceChainConsoleModel.ts`.
    - Enable the offline confirmed migration only as part of the atomic reader/writer cutover; until then preserve the authoritative JSON file and do not write a permanent migration marker.
    - **Installed-user delivery gate (Owner clarification 2026-12-26)**: the bundled offline cutover function is not an automatic runtime writer. The installer/update flow must enumerate authoritative registered workspaces plus verified host bindings, suspend existing scheduler launches and prove all pre-upgrade writers (including host/MCP/CLI children) are stopped, commit the verified new runtime before deleting any source ledger, then invoke the same bundled offline function and resume only the previous enabled service state. On any failure, retain the source ledger and return a resumable, visible upgrade failure; never permit a rollback to old binaries after source retirement. Current gateway checks accept ordinary upgrades with a running gateway, the existing process scan only identifies legacy continuous workers, and scheduler reconciliation is post-commit; these do not yet prove ledger-writer quiescence. Do not release the cutover until synthetic existing-install tests cover these paths and recovery between import commit and cleanup. A repository-only script is not installed-user delivery. Signed release metadata `dataSchemaForwardReadableFrom` MUST equal the first actual SQLite-only released version assigned at release time (not an inherited older lower bound or guessed version); otherwise old-version rollback may falsely be advertised as readable. Validate the signed metadata and block publication if that gate is not met.
    - Switch all 12 active `principle-tree-ledger.ts` read/write implementations to SQLite transactions (using the existing canonical workspace `.state` argument validated at the core boundary, and `SqliteConnection` reuse within an existing transaction. The canonical state database path comes from the core path resolver, never an arbitrary legacy state directory).
    - Route all remaining direct JSON readers (including `reuse-retrieval.ts`, the 5 external readers, and `pd-cli`/`pd-console` models, after verifying frontend UI consumption of `ruleCount`/`rules` in `PrinciplesConsoleModel.ts`) through the unified `principles-core` SQLite read API, preserving `pd-console` model degradation and `nextAction` diagnostics without claiming corrupt storage is an empty ledger.
    - Move `rule-binding-revision.ts` and `principle-tree-ledger-adapter.ts` ledger-path locks into SQLite `BEGIN IMMEDIATE` transactions, and update `packages/principles-core/io-seam-registry.json`.
    - **Acceptance**: `npm run verify:merge`, `Export Surface Gate` (with approved signature baseline update), `pd-skills` `render:check`, CLI query E2E tests, `pd-console` degradation contract tests, and cross-package `pd-cli`/`pd-console`/`host-runtime`/`openclaw-plugin` suites green.
  - [ ] **P4-3d (Retire legacy JSON ledger artifacts)**:
    - **Prerequisites**: `P4-3c` merged + Owner confirmation that active local workspaces are migrated.
    - Move `isRecord` out of `packages/principles-core/src/principle-tree/ledger-codec.ts` (currently imported by `principle-tree-ledger-adapter.ts`), then remove all normal JSON file readers/writers and path locks. Retain only the standalone offline migration codec/import command until supported existing installations have migrated; it must verify the source and the reopened SQLite store before deleting the source, without a backup copy so all formal `principles` and `rule_candidate_bindings` live exclusively in `.pd/state.db`.
    - **Retain `packages/principles-core/src/ledger-file-lock.ts` in place (do not rename)** as long as `principle-tree-ledger-adapter.ts` (`candidate-coordination/` locks) still depends on `withLockAsync`.
    - **Acceptance**: `npm run verify:merge`, `Export Surface Gate`, and [ADR-0017](../adr/0017-principle-ledger-single-implementation.md) / storage contract tests green; 0 production readers/writers of `principle_training_state.json` remain in `packages/*/src` (existence-only cutover refusal is not a reader).

## 7. Progress Log

| Date | Milestone / PR | Summary |
| --- | --- | --- |
| 2026-12-19 | Baseline & Plan Created | Completed full-repo baseline audit (961k LOC, 95 raw DB sites, 15+ god files, 1,051 dev scripts) and established this 4-phase plan. |
| 2026-12-20 | P2-1a Landed (PR #3164) | Split `packages/host-runtime/src/governance-signal-admission.ts` (3,300L → facade + 4 internal modules; currently 2,165L on `main`) with 59/59 public exports preserved; included a regression-tested fix preventing dangling `diagnostician_task_id` when `recordPain` returns `skipped`. Remaining Stage-2 review / WorkBuddy gateway split tracked as `P2-1b`. |
| 2026-12-24 | P4-3 Added (PR #3285) | Audited `principle-tree-ledger.ts` on `main` (post-PR #3278 canonical UUID target enforcement): confirmed 14/26 exports have zero business callers and only `principles` + `ruleCandidateBindings` remain live. Added 4-step `P4-3` (`P4-3a`..`P4-3d`). |
| 2026-12-25 | EGM 5-Stage Review & Plan Reconciliation | Reconciled plan against `main` @ `832bc8ec1`: updated live metrics (prod `new Database(` 95 → 9; `P2-3`/`P2-4` initial splits landed), merged `sqlite-open.ts` / `workspace-database.ts` strategy onto `@principles/core`, moved `P4-2a` ADR ahead of `P3-3`/`P4-3b`, replaced `P4-3b` runtime auto-migration with Clean-Slate offline importer, added `P1-3` (`scripts/dev/` decoupling) and `P3-3` (baseline DDL consolidation), and fixed `P4-3` omissions (`openclaw-plugin` re-exports, `pd-skills` 2→4 rendering, `004` additive schema extension, `reuse-retrieval.ts` / `ledger-codec.ts` / `io-seam-registry.json`). |
