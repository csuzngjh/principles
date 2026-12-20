# ADR-0032: Dual SQLite Boundary (`trajectory.db` vs `.pd/state.db`) and Single-DB Merge Evaluation

| Field | Value |
| --- | --- |
| Status | **Proposed — Recommendation: Keep Dual-DB Separation (No-Go on Physical Merge)** |
| Date | 2026-12-20 |
| Supersedes | 无 |
| Superseded by | 无 |
| Related | `PLAN-PD-ARCH-SLIMDOWN-001` Phase 4 (`PRI-1361` P4-2), Phase 3 (`PRI-1360` unified SQLite connection guard — PRs #3166, #3167, #3170), `SPEC-PD-TR-001` (Trajectory Retention), ADR-0031 |
| Decision evidence | Full monorepo audit of `origin/main` (`ec6daae47`): 39 tables in `.pd/state.db`, 32 tables in `.state/trajectory.db`, 38 cross-DB production files, and `governance-continuation.ts` crash-recovery analysis |

---

## 1. Context

`PLAN-PD-ARCH-SLIMDOWN-001` Phase 3 (`PRI-1360`, completed across PRs #3166, #3167, and #3170) unified all SQLite connection creation across the monorepo behind `@principles/core` (`SqliteConnection` / `openCoreSqliteDatabase` in `sqlite-open.ts`) and `@principles/host-runtime` (`openSqliteDatabase` in `workspace-database.ts`) and enforced a zero-raw `new Database(...)` CI guard.

Phase 4 (`PRI-1361` P4-2) asks a follow-on architectural question:

> Should `.state/trajectory.db` and `.pd/state.db` be physically merged into a single workspace SQLite database in order to eliminate cross-DB crash-recovery compensation in `reconcileGovernanceContinuation`?

Before proposing any storage migration, this ADR audits the exact schema, write-concurrency, retention/revocation, and crash-recovery boundaries of both databases on `origin/main` (`ec6daae47`).

---

## 2. Current-State Inventory (Verified on `origin/main` `ec6daae47`)

### 2.1 Table Ownership & Workload Profiles

| Dimension | `.pd/state.db` (Governance Control Plane) | `.state/trajectory.db` (Telemetry & Observation Plane) |
| --- | --- | --- |
| **Table count** | **39 tables** (30 core tables in `sqlite-connection.ts` + 9 sidecar governance tables) | **32 tables** (19 core tables in `trajectory-schema.ts` + 13 `host-runtime` observation/admission/cue/audit/inbox tables) |
| **Schema version table** | `schema_version(version TEXT PRIMARY KEY)` (e.g. `'003'`) | `schema_version(version INTEGER NOT NULL)` (e.g. `3`) + `governance_observation_schema_version(version INTEGER NOT NULL)` |
| **Primary contents** | Durable governance state: `tasks`, `runs`, `artifacts`, `pi_artifacts`, `principle_candidates`, `approvals`, `activations`, `policy_decisions`, `intent_decisions`, `mode_declarations`, `design_gate_declarations`, `intervention_evidence_records` | High-churn host telemetry & observation substrate: `sessions`, `user_turns`, `assistant_turns`, `tool_calls`, `pain_events`, `signal_confirmations`, `observation_opportunities`, `governance_rollouts`, `governance_observations`, `governance_signal_admissions`, `governance_cue_state`, `governance_cue_feedback`, `idle_audit_*` |
| **Write profile** | Low-frequency, transactional control-plane transitions (CLI, workers, console mutations) | High-frequency, append-heavy ingestion from host hooks (`openclaw`, `codex`, `workbuddy`) |
| **Retention & deletion** | Durable; no automatic TTL purge | Subject to `trajectory-retention.ts` batch deletes + explicit `VACUUM` (`SPEC-PD-TR-001`) |
| **Privacy & consent revocation** | Governance decisions persist independently of raw transcript revocation (re-verified via consent ledger) | Revocable raw/sanitized transcripts & observations swept by `source-revocation-sweep.ts` |

### 2.2 Cross-DB Production Touchpoints

A repository-wide audit identifies **38 production files** referencing both `trajectory.db` and `.pd/state.db`. Categorizing them by access pattern shows an asymmetric boundary:

1. **Read-only cross-DB projections & health diagnostics (34+ files)**:
   - Console read models (`EvidenceChainConsoleModel.ts`, `GovernanceConsoleModel.ts`, `RuleCandidateBindingConsoleModel.ts`, `pipeline-health-metrics.ts`, `ingestion-flow-status.ts`)
   - Telemetry & CLI inspection (`milestone-readers.ts`, `pain-recall-read-model.ts`, `mode.ts`, `rule.ts`, `runtime-init.ts`, `pain-inbox.ts`)
   - Installers, path contracts, and guards (`storage-paths.ts`, `workspace-database.ts`, `workspace-leak-guard.ts`, `workbuddy-host-installer.ts`)
   - None of these require cross-DB ACID write transactions.
2. **Lifecycle maintenance & revocation sweeps (2 files)**:
   - `trajectory-retention.ts` (prunes `trajectory.db` while reading retention/decision metadata)
   - `source-revocation-sweep.ts` (sweeps revoked host observations/transcripts across stores)
3. **Cross-DB write coordination (1 narrow seam)**:
   - `packages/host-runtime/src/governance-continuation.ts` (`ensureGovernanceContinuation` + `reconcileGovernanceContinuation`), called by `codex-adapter` / `workbuddy-adapter` workspace workers and `pd codex reconcile`.
   - It bridges an admitted marker in `trajectory.db:governance_signal_admissions` to a pending Diagnostician task in `.pd/state.db:tasks` and evidence promotion in `trajectory.db:governance_observations`.

---

## 3. Options Evaluated

### Option A: Keep Dual-DB Separation and Formalize the Outbox Boundary (Recommended)

Retain `.state/trajectory.db` (Telemetry & Observation Plane) and `.pd/state.db` (Governance Control Plane) as two separate SQLite databases opened through the unified Phase 3 connection layer, and treat `governance_signal_admissions` → `tasks` as an explicit **Transactional Outbox** seam.

### Option B: Physically Merge into a Single Workspace SQLite Database

Consolidate all 71 tables into one SQLite file (e.g. `.pd/state.db`), resolving the `schema_version` table collision and migrating all 38 production callers, installers, retention jobs, and 60+ test/golden DB fixtures.

---

## 4. Comparative Analysis

| Criterion | Option A: Keep Dual DBs (Recommended) | Option B: Merge into Single DB |
| --- | --- | --- |
| **SQLite single-writer lock contention** | **Isolated.** High-frequency hook writes (`tool_calls`, `user_turns`, `governance_observations`) and `trajectory-retention.ts` batch deletes/VACUUM never block control-plane task/approval/activation writes in `state.db`. | **Regressed.** Every hook ingestion burst, retention batch delete, or `VACUUM` contends on the single SQLite writer lock with governance task transitions and Console mutations, increasing `SQLITE_BUSY` risk. |
| **Crash-recovery elimination** | `reconcileGovernanceContinuation` remains (~180 lines of bounded, idempotent, well-tested outbox reconciliation). | **Does NOT eliminate reconciliation.** Governance continuation still crosses non-SQLite boundaries (JSON Principle Ledger, host rollout transcripts, consent ledger), so idempotent crash recovery is still mandatory. |
| **Privacy, retention & blast radius** | **Clean separation.** Revoking/pruning/rebuilding `trajectory.db` cannot corrupt or lock durable governance assets (approvals, activations, intent docs, rule-policy decisions). | **Coupled blast radius.** A retention bug, WAL bloat, or corruption in high-churn telemetry threatens durable governance history in the same file. |
| **Schema collision & migration cost** | **Zero migration risk.** No `schema_version` type collision (`TEXT` vs `INTEGER`), no installer/golden-fixture churn, zero user-workspace downtime. | **High migration cost.** Must rename/unify incompatible `schema_version` tables, rewrite 38 production files + 60+ test/golden fixtures, and maintain dual-path upgrade/rollback logic for existing workspaces. |

---

## 5. Decision

**Decision: No-Go on physically merging `trajectory.db` and `.pd/state.db` (Adopt Option A).**

The original hypothesis—that merging both databases would remove crash-recovery complexity—does not hold under code inspection:

1. `reconcileGovernanceContinuation` is already a clean, bounded, idempotent outbox reconciler isolated to a single module (`governance-continuation.ts`), and cannot be removed by a SQLite merge because continuation also spans host transcript files and the JSON Principle Ledger.
2. Keeping the high-churn, TTL-pruned, consent-revocable **Telemetry & Observation Plane** (`trajectory.db`) physically isolated from the low-churn, durable **Governance Control Plane** (`.pd/state.db`) prevents SQLite single-writer contention (`SQLITE_BUSY`) and protects durable governance records from telemetry retention/VACUUM blast radius.
3. Phase 3 (`PRI-1360`) already eliminated the real maintenance pain (95+ ad-hoc raw `new Database(...)` sites) by unifying connection opening, WAL pragmas, and busy timeouts behind a single connection layer.

### Frozen Architectural Contract (Dual-Plane Boundary)

1. **Plane ownership**:
   - `.pd/state.db` owns durable governance workflow state (`tasks`, `runs`, `principle_candidates`, `approvals`, `activations`, `policy_*`, `intent_*`).
   - `.state/trajectory.db` owns host observations, conversation turns, tool telemetry, pain events, cue feedback, and retention-managed diagnostics.
2. **No new cross-DB write seams**: Any new workflow crossing from `trajectory.db` into `.pd/state.db` must reuse the existing idempotent outbox/reconciliation pattern (`governance_signal_admissions` → `reconcileGovernanceContinuation`) rather than introducing ad-hoc two-phase writes.
3. **Unified connection discipline**: Both databases remain strictly governed by the Phase 3 zero-raw-SQLite guards (`packages/principles-core/src/runtime/store/sqlite-open.test.ts` and `packages/host-runtime/tests/workspace-database.test.ts`).

---

## 6. Re-Evaluation Triggers & Future Rollback / Merge Runbook

Re-open this decision **only if** all three of the following become true:

1. A second independent cross-DB write seam emerges that cannot be modeled as an idempotent outbox and causes measurable operational failures;
2. `trajectory.db` retention/revocation is decoupled from long-lived write locks (or moved to a separate archival store); and
3. The JSON Principle Ledger is also migrated into SQLite, making single-transaction governance atomicity actually achievable.

If a future ADR authorizes merging the two databases, it must follow this mandatory phased migration & rollback plan:

1. **Namespace collision resolution**: Rename `trajectory.db`'s `schema_version` to `trajectory_schema_version` prior to table import (never overload `state.db`'s `TEXT` `schema_version`).
2. **Offline atomic copy with backup**: Acquire exclusive workspace locks on both DBs, snapshot `.pd/state.db` and `.state/trajectory.db` to `.pd/backups/pre-merge-<timestamp>/`, copy tables via SQLite `ATTACH DATABASE` inside a single transaction, and verify row-count parity + `PRAGMA integrity_check`.
3. **Rollback**: Because the original `.state/trajectory.db` and pre-merge `.pd/state.db` backups remain intact until an explicit post-soak cleanup command, rollback restores both files atomically and reverts the binary version without data loss.
