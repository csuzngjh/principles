# PD Forward Data Collection — Research Scope & MVP Plan

> **Status:** PLAN_ONLY v1.1 — review-remediated design; no prospective collection started
> **Date:** 2026-12-03
> **Baseline:** `origin/main` = `14acd9e018dd2cab8d35471096233659079f46f9`; PR branch pre-revision HEAD = `400bb1af4f22bb6403b68b452cd3dad2c2a3369c`
> **Scope:** current source code, tests, public aggregate reports, SPECs and contracts only. This plan did not read raw snapshots, blobs, controlled per-case data, production workspace data, or real host transcripts; it does not authorize collection.
> **v1.1 remediation:** corrects the v1.0 design so blocked decisions cannot disappear from the denominator, environment evidence is event-scoped rather than session-scoped, schema v3→v4 migration is explicit, three-host identity/matcher coverage is not overstated, and observation opportunities are never confused with complete behavior-deviation research samples.

## 0. Executive decision and boundary

**Recommended research priority remains C: forward real-host data construction.** The original strict T6 remains **SUSPENDED / BLOCKED**; the narrow pipeline-only study is **DEFERRED**; neither is deleted or rewritten by this plan.

The central v1.1 correction is:

> A forward research dataset must begin at the **observed decision opportunity**, normally the host-delivered PreToolUse boundary, not at the later `after_tool_call` row. `tool_calls` remains essential evidence of what actually executed, but it cannot be the denominator because a PD deny, approval stop, host interruption, or missing PostToolUse can mean no after-tool row ever exists.

PD is still **not ready to start real prospective collection**. The implementation order is:

1. obtain the written §2A exception required before migration implementation;
2. implement the P0 evidence-readiness patch set in a future code PR;
3. prove it with synthetic and production-path tests;
4. obtain the minimal Owner forward-observation authorization;
5. run a time-boxed data-quality pilot;
6. only then consider scale toward 30 / 50 / 100 independent source groups.

### Explicit non-goals

This document does **not**:

- implement code, schema, migration, hook, MCP, probe, or production-configuration changes;
- start real observation or modify production defaults;
- create a second Pain writer, parallel experiment database, new host adapter, or replacement Admission Probe;
- lower admission standards or reinterpret historical evidence;
- count historical 16 frozen cases, 106 Pain rows, or 21 historical candidate groups toward the forward milestones;
- convert a successful tool result or absence of Pain into confirmed behavioral correctness;
- authorize external model calls, Owner blind review, full transcript export, or copying raw content outside the authorized store;
- amend strict T6, T7b ordering, `PREREGISTRATION.md`, or any frozen experiment decision.

## 1. Current repository and dependency baseline

### 1.1 Relevant merged PR state

| PR | State at this baseline | Relevance |
| --- | --- | --- |
| #2861 | MERGED (`7c754e811f079d398eda1a6f12fecfcd53d482da`) | Phase 1.5 evidence chain and limits |
| #2871 | MERGED (`0cb87753fa69da985afdd7057bc5e2e8f58d75f0`) | current forward environment snapshot substrate |
| #2873 | MERGED (`ad9c2c0a7189070880516cee3ce6b867aea3452f`) | R4/T7b inventory and growth constraints |
| #2874 | MERGED (`d2c542dd713da5cc74d1a8e5c28b37a0070d8e60`) | strict T6 remains BLOCKED |
| #2875 | MERGED (`14acd9e018dd2cab8d35471096233659079f46f9`) | strict historical T6 structural unreachability |
| #2876 | OPEN, docs-only plan PR | this v1.1 remediation target |

### 1.2 Research-status decision

| Item | Status | Meaning |
| --- | --- | --- |
| Original strict T6 | **SUSPENDED / BLOCKED** | retained as historical contract/evidence; no further patch-the-past effort |
| Narrow pipeline-only study | **DEFERRED** | may later become a separately preregistered study; not started |
| Forward real-host data construction | **CURRENT PRIORITY** | evidence-quality infrastructure and pilot design only |

### 1.3 T6/T7b compatibility boundary

`docs/reports/PD_R4_T7B_DATASET_EXPANSION_PLAN.md` still states the hard ordering rule: **T7b starts only after T6**. This MVP plan does not override that frozen ordering and does not execute T7b.

Consequences:

- the forward pilot described here is evidence-quality preparation, not formal T7b expansion;
- forward opportunities must not be reported as T7b-expanded cases while the frozen ordering remains unchanged;
- because the T6 gap analysis explicitly leaves pre-T6 prospective observation to Owner judgment, **no real pilot event may start until Owner explicitly approves a bounded pre-T6 forward-observation pilot** under the minimal authorization in §13;
- if Owner later wants forward evidence to count toward formal T7b 50/100 targets before strict T6 completion, that is a separate explicit ordering/scope decision in addition to pilot authorization;
- this plan does not weaken or delete T6/T7b contracts, historical data, authorization records, or qualification results.

## 2. Current implementation truth verified from source

Legend: **VERIFIED** = current source/test evidence; **PARTIAL** = present but optional/host-dependent/not research-complete; **MISSING** = no trustworthy current producer; **UNKNOWN** = current source cannot prove real-world coverage.

### 2.1 Shared substrate

| Capability | Current state | Source truth and limitation |
| --- | --- | --- |
| Canonical trajectory store | VERIFIED | `packages/principles-core/src/runtime/trajectory-schema.ts` is the single DDL authority for `trajectory.db`; `TRAJECTORY_SCHEMA_VERSION = 3`. |
| Runtime initialization | PARTIAL | OpenClaw `initTrajectorySchema` / `TrajectoryDatabase.initSchema` and core `ensureTrajectorySchema` both delegate to `applyTrajectorySchemaBase`; raw writer/reader paths call `convergeTrajectorySchemaVersion`. Existing non-current versions fail closed. |
| Tool execution evidence | VERIFIED | `packages/host-runtime/src/production-pain-evidence.ts` writes after-tool rows into `tool_calls` with bounded sanitized params/result preview, outcome, host kind, project dir, `turn_id`, `tool_use_id` when supplied. |
| PreToolUse decision-opportunity record | **MISSING** | `createProductionHostRuntime` routes `before_tool_call` to `productionGate`; no opportunity row is written before gate evaluation. |
| PD-blocked decision retention | **MISSING as opportunity evidence** | gate blocks are accounted in existing gate/receipt paths, but there is no unified observation-opportunity denominator row linking decision, environment, execution absence, later Pain, and close-out. |
| Environment snapshot schema | VERIFIED | v3 `environment_snapshots` contains host/runtime/config/repo/workspace/flag columns plus payload digest fields. |
| Environment uniqueness | VERIFIED problem | v3 DDL contains `CREATE UNIQUE INDEX ... idx_environment_snapshots_capture_identity ON environment_snapshots(session_id, host_kind, capture_kind)`. This is a session/host/kind identity, not an event identity. |
| Environment capture timing | VERIFIED problem | `production-pain-evidence.ts` captures only inside the after-tool write path, once per session, with `captureKind='after_tool_call'`; `envCapturedSessions` is a process-local session set. It cannot represent multiple decision points. |
| Environment payload integrity | VERIFIED | `recordEnvironmentSnapshot` validates allow-listed string/null facts and writes `payload_json`/`payload_sha256`; malformed types throw. |
| First-writer provenance | **MISSING** | Admission Probe documents that current schema has no first-writer identity anchor; timestamps are not identity. |
| Pain capture | PARTIAL | Owner/manual correction and MCP-submit paths exist; host association can be verified in governance/submission context, but there is no uniform direct link from `pain_events` to a decision opportunity. |
| Non-Pain lifecycle | **MISSING** | no observation window, close event, close reason, or confirmed/non-confirmed distinction exists. |
| Admission Probe | PARTIAL | `scripts/dev/pd-lab/admission-probe.mjs` has robust historical admission, digest, authorization, source-group and environment validation; it is not yet a forward three-host opportunity validator. |
| Source groups | VERIFIED as mechanical baseline | same-session mechanical grouping exists; cross-session merge requires auditable approved review. Independence still requires review, not assumption. |

### 2.2 Three-host Pre/Post capability matrix

This matrix intentionally separates installation, matcher coverage, event delivery, identity completeness, event correlation, and analyzability. These are not interchangeable.

| Capability layer | OpenClaw | Codex | WorkBuddy |
| --- | --- | --- | --- |
| Hook registration/install surface | VERIFIED: plugin registers `before_tool_call` and `after_tool_call` in `packages/openclaw-plugin/src/index.ts` | VERIFIED: `plugins/principles-disciple/hooks/hooks.json` | VERIFIED: `packages/workbuddy-adapter/plugin/hooks/hooks.json` |
| PreToolUse matcher coverage | PARTIAL/UNKNOWN: registration is event-level, not a PD matcher file; the host decides delivery. Security gate semantics are narrower than “every possible tool”; do not claim complete real-world coverage without measurement. | PARTIAL by configuration: the manifest literal is exactly `Bash|apply_patch|pd_submit_pain`. Effective host matching semantics and coverage of namespaced MCP Pain tool names are not fully proven; do not claim broader coverage. | VERIFIED manifest breadth: Pre matcher is `*`; effective coverage is limited to delivered, decoded events on an enabled runtime path and must be measured. |
| PostToolUse matcher coverage | PARTIAL/UNKNOWN: registered generically; host delivery must be measured. | VERIFIED matcher breadth: Post matcher is `.*`; failure semantics depend on host. | VERIFIED matcher breadth: Post and PostToolUseFailure are `*`. |
| Pre session identity | PARTIAL: event/context expose optional `sessionId`; current adapter can fall back internally to `openclaw:session-unavailable`, which must not be mistaken for a native id. | VERIFIED at decoder contract: `session_id` required. | VERIFIED at decoder contract: `session_id` required. |
| Pre turn identity | **UNPROVEN/MISSING for shared path**: `PluginHookBeforeToolCallEvent` does not declare `runId`; helper code can opportunistically read undeclared dynamic `runId`, but this is not a verified SDK contract and the shared HostEvent mapping does not forward it. | VERIFIED at decoder contract: `turn_id` required for PreToolUse. | PARTIAL: `generation_id` is optional and mapped only when present. |
| Pre native tool-call identity | **UNPROVEN/MISSING for shared path**: Before type does not declare `toolCallId`/`toolUseId`; `gate.ts` opportunistically reads dynamic fields for receipt accounting, but the shared mapping does not forward them. No verified fixture/contract proves universal availability. | VERIFIED at decoder contract: `tool_use_id` required for tool events. | PARTIAL: `call_id`/`tool_use_id` optional and mapped only when present. |
| Post turn/tool identity | PARTIAL: `runId` and `toolCallId` are declared optional on After type since OpenClaw 2026.11.x and are forwarded when present. | VERIFIED at decoder contract: required for tool events. | PARTIAL: optional. PostToolUseFailure normalization exists. |
| Pre→Post exact correlation | **UNKNOWN/NOT AVAILABLE in current shared evidence path** | Strong contract-level basis because both accepted sides carry `session_id`/`turn_id`/`tool_use_id`; still measure decode rejects, replay and redelivery rates. | Possible only when optional ids are present and decode succeeds; otherwise incomplete, never guessed. |
| Close/turn-boundary evidence | **MISSING in current PD wiring**: the plugin registers before/after tool hooks plus unrelated lifecycle callbacks, but no verified `agent_end`/`session_end` close binding for tool opportunities. | PARTIAL: `Stop` is registered and decoded as `turn_complete` with required `turn_id`; it is a candidate turn boundary, not automatically a sufficient research close. | PARTIAL: `Stop` is registered and decoded as `turn_complete`, but `generation_id` may be absent and no tool tuple is supplied; exact binding is conditional. |
| Decision-point coverage | Missing: no Pre opportunity writer | Missing plus matcher-limited denominator | Missing despite broad matcher |
| Current research analyzability | Not admission-ready for forward tool-action opportunities | Not admission-ready outside the effective delivered Pre scope; even inside it, opportunity/env/provenance implementation is missing | Not admission-ready where ids or close evidence are missing |

### 2.3 Important matcher consequence for Codex

Codex PostToolUse can write execution evidence for tools whose PreToolUse never reached PD because the Pre matcher excludes them or because host delivery/matching behavior differs. Such rows must be classified as **execution evidence without a PD-observed decision opportunity**; they must not be silently inserted into the controlled opportunity denominator. The manifest literal `Bash|apply_patch|pd_submit_pain` is verified, but native matcher semantics and whether namespaced MCP Pain names match that literal must be established from the supported host before assigning a precise cause. Keep `pre_hook_not_covered`, decode rejection, and unknown unmatched causes distinct. Expanding the matcher would change host behavior and requires separate Owner/product approval; this plan does not do so.

### 2.4 OpenClaw identity consequence

OpenClaw AfterToolUse identity capability must not be projected backward onto PreToolUse. The current facts are exact:

- `PluginHookAfterToolCallEvent` declares optional `runId` and `toolCallId` and the shared adapter forwards them, preferring `toolCallId` over legacy `toolUseId`;
- `PluginHookBeforeToolCallEvent` declares neither field;
- `gate.ts::evidenceToolIds` opportunistically reads dynamic `toolUseId` before `toolCallId` plus `runId` for receipt accounting — the reverse alias precedence from the After path — proving only that some payloads may carry them in some paths, not that the SDK contract guarantees them;
- shared tool dispatch reads `context.sessionId`; an event-only `sessionId` can fall through to `openclaw:session-unavailable` when context lacks it, so that sentinel must never be persisted as a native session id;
- the OpenClaw shared HostEvent construction currently adds turn/tool ids only for after-tool payloads.

Therefore forward design must treat OpenClaw Pre identity as **unproven until a real SDK contract or valid fixture demonstrates it**. If absent, record NULL/identity-incomplete; never hash params or timestamps into a fake native identity.

### 2.5 Current environment-fact provenance gaps

Current source wiring still has the following verified gaps:

| Fact | OpenClaw | Codex | WorkBuddy |
| --- | --- | --- | --- |
| `hostVersion` | absent from current facts | absent from current facts | present when the hook payload carries a non-empty `version`; otherwise NULL |
| `runtimeVersion` | `process.version` of the PD hook/runtime, not the host's own runtime | same limitation | same limitation |
| `agentConfigDigest` / `modelConfigDigest` / `featureFlagsDigest` | digest-or-null plumbing exists | digest-or-null plumbing exists | digest-or-null plumbing exists |
| `repoCommit` | no trusted current producer | no trusted current producer | no trusted current producer |
| `workspaceStateDigest` | no trusted current producer | no trusted current producer | no trusted current producer |

The schema can store these facts, but schema availability is not production provenance. Missing facts must remain NULL until a real host/workspace producer exists.

### 2.6 Existing conversation-trajectory acquisition is conditional

A complete behavior-deviation event requires more than tool rows. Current trajectory acquisition differs by host and is not automatically available:

| Host | Current trajectory evidence path | Research consequence |
| --- | --- | --- |
| OpenClaw | the plugin has `llm_output` / `before_message_write` trajectory collection paths, but delivery can depend on conversation access and fallback behavior; completeness must be measured, not assumed | potentially available, but continuity and permission coverage require validation |
| Codex | bounded transcript ingestion exists and is triggered at `Stop`, but it is gated by `codex_conversation_ingestion` plus consent/privacy controls; flag-off means zero transcript filesystem reads | without explicit authorization/enabling, complete-event trajectory evidence is absent |
| WorkBuddy | bounded transcript ingestion exists and is triggered at `Stop`/catch-up, but it is gated by `workbuddy_conversation_ingestion` plus the real consent ledger; flag-off means zero transcript filesystem reads | without explicit authorization/enabling, complete-event trajectory evidence is absent |

This creates a hard pilot tradeoff: if Owner does not authorize the existing bounded ingestion paths, the pilot can still validate opportunity/environment instrumentation, but rows must remain instrumentation evidence or incomplete candidates rather than complete research samples. The plan must not pretend hook-only evidence is a complete conversation trajectory.

## 3. Corrected core data model

### 3.1 Two layers that must never be conflated

| Layer | Meaning | Counting role |
| --- | --- | --- |
| **Tool-action opportunity** | one observed host decision opportunity at a PreToolUse boundary | denominator/input candidate for evidence construction |
| **Complete behavior-deviation event** | a complete-context research sample under `docs/concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md` | research-sample numerator only when complete |

A tool-action opportunity is not itself a complete research sample. A Pain row is not itself a complete research sample. A successful tool call is not itself a Non-Pain research sample.

A complete behavior-deviation event still requires the normative evidence in the concept document: relevant complete conversation trajectory, actual host action/result evidence, contemporaneous expectation evidence and host visibility, applicable principle/version context, actual-vs-expected relation with uncertainty, runtime/environment conditions, provenance, authorization, and deduplication.

A closed Non-Pain episode is **control/denominator evidence**, not a behavior-deviation event. It may support relative evaluation only under an approved protocol; it must never be relabeled as a deviation sample.

### 3.2 Observation-opportunity record model — required, not optional

v1.0 considered deriving opportunities from `tool_calls`. That option is **removed**. Every actual PD-delivered PreToolUse event must create an opportunity before PD gate evaluation whenever evidence capture is enabled and the canonical store is available.

Planned minimal table in the same canonical `trajectory.db`:

`observation_opportunities` — one row per observed decision opportunity.

Required semantic fields; exact implementation names may be refined only if semantics remain unchanged:

| Field group | Required content |
| --- | --- |
| internal identity | `opportunity_id` primary key; explicitly PD-local, never represented as host-native identity |
| schema/authority | opportunity schema version, writer/producer version |
| host identity | `host_kind`; nullable exact `host_session_id`, `turn_id`, `native_tool_call_id`; plus identity completeness status/reason |
| decision input | tool name, canonical kind when known, bounded redacted pre-decision params projection plus a digest of that redacted canonical projection; if Owner authorization does not permit the projection, store the digest and mark decision-input evidence incomplete; no secrets |
| timing | Pre event receipt time, gate-decision time, execution-evidence time, close time when known |
| PD action | gate decision (`allow`, `modify`, `deny`, rule-verdict requireApproval, evaluation unavailable/error) and winning rule/activation reference when already available from existing gate metadata; this is PD's verdict, not proof of host approval state |
| execution dimension | `not_executed_pd_blocked`, `not_executed_host_or_user`, `executed`, `execution_unknown`, etc.; `approval_pending` may be set only from verified call-correlated host approval evidence |
| result dimension | latest observed success/failure/unknown/not-applicable, plus exact `tool_calls` row reference when a verified Post row exists; this is a derived invalidatable summary, not a replacement for the linked row |
| correlation | host-specific correlation rule version plus status (`exact_native_id`, `host_contract_incomplete`, `unmatched`, `ambiguous`, `pre_hook_not_covered` for orphan Post rows) |
| Pain dimension | no signal yet / exact linked Pain / ambiguous / outside approved window; linked Pain canonical id or row reference only when exact/auditable |
| close-out dimension | window state, close evidence kind, close time, close reason, final opportunity disposition |
| quality | invalid/excluded reason when malformed or out of scope |

The dimensions are deliberately separate. Do not collapse them into one success/failure enum.

### 3.3 Internal `opportunity_id` and idempotency

`opportunity_id` is only a PD-local primary key. It must be derived from the **verified native identity key**, not from the decision input. Recommended form: `pd-opp-v1:<sha256>` over a domain separator plus the host-specific exact identity tuple (for example host kind, exact session id, exact turn id when part of that host's tool identity, and exact native tool-call id). The tuple composition must follow the host-verified uniqueness scope: if a native tool-call id is unique only within a turn, the turn id is mandatory; if any component required for uniqueness is absent, exact idempotency is unavailable.

The redacted decision-input digest is stored in a separate column. On a same-key redelivery:

- identical digest and event facts → idempotent no-op;
- different digest or conflicting event facts → preserve the first row, do not overwrite, increment/report a structured identity-conflict signal, and exclude the delivery from strict admission until reconciled.

If exact native identifiers are absent:

- do not fabricate them;
- do not use params hash/time ordering as if it were host identity;
- exact physical-event idempotency is not provable;
- the row may be stored with a locally generated unique id for diagnostics, but it is **identity-incomplete and not admission-ready** for the research denominator;
- repeated-delivery deduplication is guaranteed only for host-verified exact identity or another host-authoritative redelivery key.

This is a hard statistical-integrity rule, not an implementation inconvenience.

### 3.4 Relationship to `tool_calls`

`tool_calls` remains the authoritative execution-evidence table. The opportunity table must not duplicate full post execution payloads. It stores exact references plus derived, invalidatable lifecycle state:

- each host needs an explicit versioned correlation rule shared by live Post writes and any transcript/verified-outcome ingestion path;
- a matched PostToolUse row updates opportunity execution/result state only through that rule; multiple candidate matches are `ambiguous`, never nearest-in-time;
- live-first and ingestion-first write orders must reconcile to the same state; a row missing part of the correlation key cannot be treated as exact merely because other fields match;
- a deny produces no PostToolUse execution row in the normal case; the opportunity remains and records `not_executed_pd_blocked` with result `not_applicable`;
- a PD rule verdict of `requireApproval` is recorded as a PD verdict only; execution stays unknown unless a verified host approval request/outcome is correlated;
- a missing Post row never implies success, failure, or execution;
- orphan Post rows are retained in `tool_calls` and reported as coverage/correlation anomalies, not silently turned into opportunities;
- if the linked `tool_calls` row is later corrected, invalidated, or deleted under an authorized retention process, the derived opportunity state must be recomputed, versioned, or invalidated rather than left stale.

## 4. Event-level environment capture design

### 4.1 Required capture point and correlation

Each opportunity may have its own environment snapshot. The snapshot must be captured at the same PreToolUse boundary, after the host has delivered the decision event but before PD gate evaluation and before tool execution. This is the closest reliable host-visible capture point to the decision; it is not claimed to be the model's internal decision instant.

Planned changes:

- add a nullable `opportunity_id` field to `environment_snapshots`; do not duplicate turn/tool identity as independent columns because the opportunity row is their authority;
- use a new capture kind such as `decision_point_tool_action` and a new capture schema version such as `pd-environment-snapshot.v2`;
- include the same allow-listed facts plus event linkage in the digest payload for tamper evidence, while queries join through `opportunity_id`;
- keep v1 rows readable as legacy evidence but never backfill or guess their opportunity linkage;
- do not assume the existing `afterToolCallEnvironment` callback is sufficient: its current wiring runs in the after-tool evidence path, so the implementation must supply equivalent validated facts at the Pre boundary.

### 4.2 Replace, do not merely supplement, session-level identity

The existing unique index:

`idx_environment_snapshots_capture_identity(session_id, host_kind, capture_kind)`

must be explicitly dropped in the v4 migration. Keeping it would continue to prevent multiple independent captures in one session even if new columns were added.

Planned v4 uniqueness:

- event-scoped partial unique index on `(opportunity_id, capture_kind)` where `opportunity_id IS NOT NULL` — capture schema version is deliberately excluded so a later writer version cannot create a second decision-point snapshot for the same event;
- legacy-scoped partial unique index on `(session_id, host_kind, capture_kind)` where `opportunity_id IS NULL`, preserving the old write path's no-duplicate guarantee without letting it constrain event rows;
- non-unique lookup indexes on `(session_id, host_kind)` and `(opportunity_id)` as needed;
- legacy NULL-opportunity rows are not forced into the new event identity and remain non-event-linked.

In-process `envCapturedSessions` must not be the authority for forward capture. Database event identity and same-transaction probes provide idempotency. A process-local cache may remain only as a non-authoritative optimization, never as proof. Same-event redelivery with conflicting environment facts preserves the first capture and emits a conflict/quality signal; different events can never overwrite one another.

### 4.3 Facts and failure semantics

Required facts remain the existing allow-listed set: host kind/version, hook runtime version, agent/model config digests, feature-flags digest, repo commit, workspace-state digest, capture time, and event linkage. Secrets remain prohibited.

Missing facts remain NULL with a capability reason in validation output. A malformed value is a capture contract failure. Capture failure must not silently disappear; it degrades observably and the opportunity remains incomplete rather than admission-ready.

## 5. Schema v3 → v4 design

### 5.1 Current state and authority

Current source truth:

- `TRAJECTORY_SCHEMA_VERSION = 3` in `packages/principles-core/src/runtime/trajectory-schema.ts`;
- `applyTrajectorySchemaBase` creates fresh v3 databases and validates exact object DDL;
- fresh initialization currently inserts the version row, while `convergeTrajectorySchemaVersion` validates convergence and fails closed on old/drifted databases; these current facts must not be misdescribed as an already-centralized v4 writer;
- OpenClaw plugin initialization and core pain-record paths both delegate to this one schema authority;
- raw host-runtime writes and read-only consumers validate convergence before use.

v4 implementation must keep exactly one schema authority and centralize schema-version writes in that authority. No second migration module may become an alternative source of truth.

### 5.2 Clean-Slate conflict and required Owner exception

AGENTS.md §2A says not to add historical migration/backfill code without explicit written Owner approval. The current review instruction approves **only the design of** a v3→v4 migration and explicitly says not to implement migration code in this round. Therefore implementation remains blocked until Owner provides a separate written §2A exception naming the supported variation axis, owning consumer, and retirement condition. This document must not treat the review instruction as implementation authorization.

The migration must be explicit and controlled; it must not silently run as a hidden side effect inside ordinary host hooks.

### 5.3 Fresh v4 database path

A fresh v4 database is created directly by `applyTrajectorySchemaBase` with:

- all v3 tables/columns preserved in their current meanings;
- new `observation_opportunities` table;
- new canonical `evidence_write_provenance` table;
- new nullable `opportunity_id` column on `environment_snapshots`;
- new event-scoped and legacy-scoped partial unique indexes plus lookup indexes;
- no legacy all-rows session-scoped environment unique index;
- exactly one schema version row `4`, written through the canonical schema authority.

### 5.4 Existing v3 migration path

Planned migration owner: a canonical function in `trajectory-schema.ts`, for example `migrateTrajectorySchemaV3ToV4`, invoked by an explicit operator command/initialization path. The detailed command surface is implementation work, but the migration contract is fixed here.

Preconditions:

1. the database reads as schema version exactly `3`;
2. all v3 baseline objects validate without drift;
3. the operator has created/verified a consistent backup or approved snapshot according to the implementation command contract;
4. no host writers are active during migration;
5. unrelated/governance tables are left untouched.

Transactional steps, all in one `.immediate()` transaction:

1. re-check that exactly one version row exists and its value is `3`, and revalidate the v3 baseline inside the write transaction;
2. `ALTER TABLE environment_snapshots` to add nullable `opportunity_id` — NULL for every existing row;
3. create `observation_opportunities` empty;
4. create `evidence_write_provenance` empty;
5. drop `idx_environment_snapshots_capture_identity`;
6. create the event-scoped partial unique index, the legacy-scoped partial unique index, and supporting lookup indexes;
7. update the single `schema_version` row from 3 to 4 through the centralized canonical version-writing helper;
8. validate the complete canonical v4 object set and required columns before commit, explicitly rejecting the retired all-rows index and duplicate version rows. Canonical equality applies to authoritative tables/columns/indexes. Existing additive profile objects — for example OpenClaw analytics views such as the runtime-init views or `v_daily_metrics` — must be classified as derived profile objects, preserved or revalidated by their existing owner, and must not be mistaken for canonical schema drift or a second source of truth.

Failure and idempotency:

- SQLite DDL runs transactionally; any error rolls back the whole migration and leaves a valid v3 database;
- re-running on v4 validates and is a no-op;
- re-running on v3 retries the same migration;
- any other version or drift fails closed;
- a partially migrated database must not exist by contract; if observed, it is corruption/drift and fails closed rather than being repaired by deletion;
- deleting, rebuilding, or clearing historical databases is forbidden as a compatibility strategy.

Historical preservation:

- existing `tool_calls`, `pain_events`, turns, environment rows, governance tables and all other data remain unchanged, including SQLite rowids for rows referenced by future provenance; any later migration that cannot preserve those rowids must invalidate/re-key provenance explicitly rather than silently corrupting it;
- legacy environment rows keep NULL event linkage;
- no historical opportunity or first-writer provenance is fabricated;
- historical records remain incomplete where evidence was not captured contemporaneously.

### 5.5 Entry-point consistency

After implementation, these paths must converge on the same canonical v4 result:

- fresh initialization through OpenClaw `initTrajectorySchema` / `TrajectoryDatabase.initSchema` (Profile B/C, including its existing additive analytics views);
- core `ensureTrajectorySchema` creation path (Profile A, without those views);
- raw host-runtime writer convergence checks;
- read-only trajectory consumers;
- the explicit migration command/operator path.

“Same result” means the same authoritative tables, columns, indexes, version semantics and writer behavior. It does not mean erasing profile-owned additive views, retention-maintenance indexes, or pretending every profile has byte-identical object inventories. Fresh/migrated equality tests must therefore compare canonical schema plus explicitly declared profile allowances. Undeclared conflicting objects still fail closed. Implementation must inventory actual readers/writers by whether they enforce `schema_version` — including direct Console/read-model consumers that may query preserved tables without convergence — and document which consumers require coordinated restart or compatibility handling. Fresh v4 creation must be atomic across DDL, version insertion, and validation rather than leaving a partially initialized database visible after a crash.

Until migration is run, writers that require v4 must fail closed for evidence writing with an observable `trajectory_schema_migration_required`-style reason, without breaking the host tool decision path. Evidence degradation must be visible; it must not masquerade as a clean observation.

### 5.6 Coordinated rollout and retention interaction

Schema cutover must be coordinated:

1. deploy/upgrade consumer and writer binaries in a controlled window;
2. quiesce or stop host writers/readers that hold the workspace database;
3. take the approved backup/snapshot;
4. run the explicit migration once;
5. reopen with v4-aware binaries and verify a smoke write/read;
6. verify migration using a v3 fixture that includes the supported additive profile objects and retention indexes;
7. only then re-enable ordinary host operation.

Old v3-aware processes will reject v4 and upgraded v4-aware processes will reject unmigrated v3. That fail-closed mismatch is preferable to silent corruption, but the rollout plan must not leave production evidence writers degraded unnoticed. Ingestion/checkpoint behavior must be tested so post-cutover writes are not skipped or lost.

Existing retention already deletes `tool_calls`, `assistant_turns`, and `user_turns` after the configured retention period — 90 days by default — while `environment_snapshots` and `pain_events` are not in that table plan. A forward opportunity/provenance row that survives after its linked execution or turn evidence is deleted would become a misleading shell. Before real collection, the implementation and Owner authorization must define one coherent retention bundle for opportunities, event-linked environment rows, execution/turn evidence, provenance, and derived dispositions. Do not change production retention defaults in this plan. If authorized retention is shorter than the research-use period, affected events must become non-analyzable/invalidated rather than remain apparently complete.

## 6. First-writer provenance — retained and corrected

### 6.1 Purpose

First-writer provenance answers: which real writer first created durable trajectory evidence for this session, and does that first referenced evidence row still survive? It is not a Pain property and must not rewrite Pain content.

### 6.2 Minimal canonical model

Planned `evidence_write_provenance` in the same `trajectory.db`:

- unique composite claim on `(host_kind, session_id)` — a raw session id alone is not host-scoped and may collide;
- first evidence writer kind;
- first evidence table and rowid;
- exact source-event identity when host-verified;
- inception status defaulting to `unknown`, with a positive `observed_from_inception` value only when host-authoritative session-start evidence and continuous capture coverage from that boundary both exist;
- earliest durable write observed by PD as a separately qualified fact — this is not the same as proving the host session's true first write;
- identity completeness status/reason, including `not_observed_from_inception` for sessions already active when v4 migration occurs, capture was enabled mid-session, writer availability is uncertain, or a resumed session has no surviving PD rows;
- writer/producer schema version and write time;
- small digest of canonical provenance facts.

No provenance claim is made for sessionless CLI Pain writes, sentinel/unavailable session identities such as `openclaw:session-unavailable`, or evidence producers that have not been enumerated and wired. First-row survival proves survival of that referenced row only; it does not prove that the whole intervening trajectory survived.

### 6.3 Write rules

1. The first writer claims provenance atomically in the same transaction as its first evidence write.
2. `INSERT` claim semantics are first-write-wins; later writes never overwrite.
3. Same physical event redelivery is idempotent when host identity is exact.
4. A different later writer cannot masquerade as first writer.
5. Missing host identity remains NULL/unknown.
6. Sessions already present or in flight at migration, sessions resumed with no surviving PD rows, sessions whose capture was enabled mid-session, and sessions with a first-write failure before a later success all default to inception UNKNOWN; the next writer must not be misrepresented as the historical first writer.
7. A positive inception claim requires positive host-authoritative start evidence plus continuous authorized capture coverage from that boundary. Absence of earlier rows in `trajectory.db` is not proof.
8. Every eligible producer — including host turn writers, live tool-evidence writers, ingestion/verified-outcome writers, and core Pain writers — must be enumerated before any completeness claim uses provenance.
9. Bare session creation without evidence is not itself proof of trajectory completeness.
10. If no first evidence writer can be proven, Admission Probe keeps completeness UNKNOWN/INCOMPLETE.

This is a small provenance extension of existing write paths, not a duplicate provenance service.

## 7. Observation lifecycle and Non-Pain close-out

### 7.1 Required independent dimensions

| Dimension | Examples |
| --- | --- |
| observation | pre-event observed / malformed / not observed |
| PD action | allow / modify / deny / rule-verdict requireApproval / evaluation failed or unavailable |
| execution | executed / not executed because PD blocked / not executed because host or user stopped / verified host approval pending / unknown |
| execution result | success / failure / unknown / not applicable |
| Pain linkage | none observed yet / exact linked Pain / ambiguous / outside window |
| closure | open / closed by verified lifecycle event / closed by approved observation rule / not closable |
| behavior classification | unevaluated / pain candidate / no-pain signal / confirmed non-pain / indeterminate |

### 7.2 Scenario rules

| Scenario | Required disposition |
| --- | --- |
| Pre observed, PD denies | opportunity retained; execution `not_executed_pd_blocked`; result `not_applicable`; no post row required |
| Pre observed, PD allows/modifies and Post success matches exactly | execution evidence linked; result success, but behavior correctness remains unevaluated |
| Pre observed, Post failure matches exactly | execution evidence linked; result failure, but deviation is not automatic |
| PD rule verdict is requireApproval | record the verdict separately; execution remains unknown unless a verified, call-correlated host approval request exists |
| Verified host approval request | approval-pending until host approval/deny/execution evidence; never auto-close |
| Pre observed, no matching Post | unresolved; execution unknown unless reliable host lifecycle evidence proves non-execution; otherwise INDETERMINATE |
| Session ends/crashes before close | open opportunity becomes INDETERMINATE or explicitly not closable; never forced Non-Pain |
| Pain arrives after execution | link only through exact identity or auditable causal chain; otherwise ambiguous |
| Window closes and the Pain/linkage channel is settled with no Pain | `NO_PAIN_SIGNAL` only |
| Tool succeeds | never sufficient for Non-Pain confirmation |

### 7.3 Close definition

`NO_PAIN_SIGNAL` means the approved observation mechanism did not observe a linked Pain before a reliable close boundary. It is not a claim that behavior matched expectations.

`NON_PAIN_CONFIRMED` requires all of:

1. opportunity identity and environment linkage complete enough for the study protocol;
2. execution/result evidence complete or legitimately not applicable because PD blocked execution;
3. the observation window is reliably closed under an Owner-approved rule;
4. hook/matcher coverage for the relevant tool class is sufficient or the gap is explicitly excluded from the measured population;
5. no linked Pain exists in the approved window;
6. positive, evidence-cited adjudication under an Owner-approved rubric confirms that the host's proposed behavior — not merely the executed result — matched the contemporaneous applicable expectation;
7. proposed behavior, actual execution, and PD intervention are scored separately; a prevented deviation cannot be certified as unaffected correct behavior;
8. the adjudication sampling rule includes prespecified review across signal and no-signal opportunities, including blocked actions, so reporting sensitivity is not unknown.

If any requirement is missing, the state remains `NO_PAIN_SIGNAL` or INDETERMINATE. No fixed time-window length is invented here.

### 7.4 Host-specific close evidence

| Host | Current verified close evidence | Forward rule |
| --- | --- | --- |
| Codex | `Stop` is registered and decoded as `turn_complete` with required `turn_id`; `SessionEnd` is not wired in the current decoder/manifest. | Candidate turn boundary only. Owner must decide whether turn-complete plus the approved observation window is sufficient. |
| WorkBuddy | `Stop` is registered and decoded as `turn_complete`, but `generation_id` is optional and no tool-call tuple is supplied. | Candidate only when exact turn/session binding exists; otherwise opportunities remain open/INDETERMINATE. |
| OpenClaw | no currently wired `agent_end`/`session_end` close binding for tool opportunities; unrelated lifecycle callbacks do not prove closure. | No automatic close. Owner-approved instrumentation/rule required; until then Non-Pain confirmation is impossible for OpenClaw. |

Hosts or opportunities without reliable close evidence remain INDETERMINATE. `NO_PAIN_SIGNAL` may be emitted only after the close rule itself is approved and the close evidence is exact.

### 7.5 Pain-channel settlement and late invalidation

Close evidence alone is insufficient if the Pain channel is still unsettled. The close rule must define:

1. an observation deadline/cutoff and the host-specific moment when all evidence that could bear on that cutoff is expected to have been ingested or reconciled;
2. pending, ambiguous, or not-yet-reconciled Pain/linkage evidence — any such evidence that could change the label keeps the opportunity INDETERMINATE;
3. duplicate close events, which must be idempotent rather than extending the window;
4. late-arriving but in-window Pain/linkage evidence, which invalidates or supersedes a prior `NO_PAIN_SIGNAL`/confirmation instead of leaving a stale label;
5. work placement: because WorkBuddy handles `turn_complete` in an adapter branch that can return before shared dispatch, its close observation must be captured before that early return rather than only in a downstream shared close handler.

## 8. Complete research sample boundary

Following `docs/concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md`, dataset reporting must distinguish:

| Category | Meaning | Counting |
| --- | --- | --- |
| candidate signal | Pain/opportunity entry without complete linked context | not a complete sample |
| linked but incomplete event | some trajectory/action/expectation/environment evidence exists, but required pieces are missing | not a complete sample |
| complete analyzable behavior-deviation event | all required context, time ordering, provenance, authorization and dedupe evidence exist | may count as a deviation sample |
| complete closed control episode | a Non-Pain or no-deviation comparison episode closed and adjudicated under the approved protocol | control/denominator evidence only; not a deviation sample |
| non-analyzable event | key evidence inaccessible, unauthorized, conflicting, deleted, or identity unverifiable | excluded with reason |

Mandatory consequences:

- one opportunity is not one complete behavior-deviation sample;
- one successful tool row is not one Non-Pain sample;
- multiple Pain rows in one session are not multiple independent cases by default;
- forward growth metrics must report opportunities, deviation events, and control episodes separately;
- analysis strata must separate unmodified allows, PD-modified actions, PD-blocked proposals, approval-pending/unknown execution, and evaluation failures; they are not interchangeable outcomes;
- expectation evidence must carry its own visibility/cutoff class so post-action clarifications cannot leak into decision-time inputs;
- Pain volume increasing does not prove dataset expansion.

### 8.1 Forward evidence-chain checklist

A forward event evidence package should expose, or explicitly mark missing:

1. host identity and host version;
2. session identity;
3. turn identity;
4. native tool-call identity;
5. PD-local `opportunity_id` (never passed off as native identity);
6. first-writer/inception provenance with uncertainty state;
7. pre-gate decision-point environment snapshot;
8. hook runtime version, accurately labeled;
9. repo commit and workspace-state digest;
10. agent/model configuration digests;
11. feature-flags digest;
12. event/gate/execution/close times;
13. Pain/Non-Pain/indeterminate lifecycle classification;
14. contemporaneous expectation evidence, visibility and time proof;
15. actual proposed/executed behavior and result evidence;
16. source-group identity as a later reviewed/derived fact, not fabricated at write time.

Every field must come from a real host, real writer, authorized trajectory record, or explicit reviewed derivation. Missing evidence remains missing.

## 9. Admission Probe forward extension

### 9.1 Reuse constraint

Reuse `scripts/dev/pd-lab/admission-probe.mjs` and its existing historical behavior. Do not copy it into a second probe. The forward extension should add a versioned input contract and validation path while keeping historical inputs byte-for-byte semantically unchanged.

### 9.2 Forward validation responsibilities

The extended probe must validate at least:

1. input dataset/manifest digest, real-vs-synthetic declaration, schema/producer versions and authorization scope;
2. exact opportunity identity completeness by host;
3. matcher coverage class, including Codex tools outside the current Pre matcher;
4. no fabricated native ids;
5. event-scoped environment digest, fact completeness, capture time before gate/execution, and exact opportunity linkage;
6. pre/post correlation status and ambiguity;
7. execution/result/closure state consistency;
8. Pain linkage exactness and window consistency;
9. first-writer provenance presence, inception status, producer coverage, and survival of referenced first evidence;
10. source-group derivation, mechanical-vs-reviewed group separation, independence-review evidence, and frozen membership/eligibility before readiness calculation;
11. separation of raw opportunities, no-pain signals, confirmed non-pain, control episodes, complete deviation events, and admission-ready independent groups;
12. task-boundary and trajectory-continuity evidence for any claimed complete event, including required middle turns rather than only first-row survival;
13. material output/artifact availability sufficient for the approved use; preview-only evidence remains incomplete;
14. applicable principle/version context at the decision time;
15. expectation visibility and cutoff correctness, including rejection of post-action clarification leakage even when clarification precedes Pain submission;
16. evidence-cited actual-versus-expected behavior determination, including evidence anchors, scope and uncertainty; without it a Pain-linked event cannot count as a complete deviation event;
17. retention/withdrawal status: deleted or revoked evidence invalidates prior completeness rather than leaving a stale PASS;
18. continued isolation, authorization, snapshot integrity, and fail-closed behavior for historical data.

### 9.3 Host-specific validation

- **OpenClaw:** validate whether Pre identity exists by actual contract/fixture. Absent run/tool identity means incomplete, never guessed. After-only capability cannot backfill Pre identity.
- **Codex:** validate exact `session_id`/`turn_id`/`tool_use_id` for accepted decoded tool events. Keep matcher-not-covered, decode rejection, ingestion mismatch, and unknown unmatched Post causes distinct; do not assume the manifest literal proves namespaced MCP coverage.
- **WorkBuddy:** validate optional `generation_id`/`call_id`; absent ids lower identity completeness, while present-but-malformed consumed ids reject decoding. Both are exclusions/incompleteness, never facts to guess around. Coverage is limited to delivered, decoded events on an enabled runtime path.

## 10. Minimal implementation patch set — design only

### P0-1. Pre-decision opportunity writer

Extend the existing outermost `before_tool_call` production boundary so opportunity persistence happens **before** gate evaluation and before any PD tool-class scoping/filter that could otherwise drop the event. Prefer a narrow wrapper/helper in host-runtime that uses the canonical store, not a new service.

Required behavior:

- write one opportunity for every actually delivered Pre event in the approved observation scope;
- define the measured population as delivered/decoded/in-scope events, and expose delivered/persisted/deduplicated/linkable/closed/adjudicated funnel counts separately; never claim coverage of events that never reached PD;
- when decode/malformed-input failure prevents a valid HostEvent from existing, record a coverage-loss diagnostic where the architecture permits it; do not fabricate a normal opportunity or place it in the denominator;
- capture failure degrades observably and never turns into a clean admission-ready row;
- gate decision then updates the same opportunity in a controlled transaction or clearly ordered write;
- no production behavioral decision may depend on research-write success.

### P0-2. Event-level environment capture

Move forward capture from after-tool/session-first to pre-gate/event-scoped capture. Preserve the old v1 path only as legacy/diagnostic evidence. Remove session-level dedup authority for event capture. The existing `afterToolCallEnvironment` wiring is proof of fact validation/plumbing only; it is not proof of Pre-boundary capture capability.

The same P0 item must supply missing facts through verified producers or leave them NULL: trusted repo commit and bounded workspace-state digest for all three hosts, plus trustworthy OpenClaw/Codex host-version provenance if a real source exists. `runtimeVersion` must remain labeled as the PD hook Node runtime unless a host-runtime producer proves otherwise.

### P0-3. Schema v4 migration

Implement the explicit migration contract in §5 with fresh/migrated equality tests and no destructive repair.

### P0-4. Host identity verification and forwarding

- Codex: forward already decoded required ids into opportunity rows; measure decode rejects/replays separately because accepted rows cannot be NULL.
- WorkBuddy: forward optional ids only when present; measure absent-id and malformed-id decode-reject rates separately.
- OpenClaw: first establish the real PreToolUse SDK contract. If valid fixtures/source prove `runId`/`toolUseId`/`toolCallId`, declare and forward them through the shared mapping with one consistent alias precedence. If not, keep NULL/incomplete and restrict strict admission accordingly.
- Every host gets a versioned correlation rule shared by live Post and ingestion/verified-outcome paths; multiple matches are ambiguous and write-order reconciliation is tested. P0 must change both existing writer directions, not only the opportunity join: lookup, insert, and upgrade use the same verified full host key; Codex transcript `hostTurnId` must be carried through the verified-outcome mapper instead of dropped; partial rows remain unlinked and must not suppress or consume a later full-key write; conflicting same-key evidence quarantines the affected opportunity. Tests cover live-first, ingestion-first, partial-to-full arrival, and host-permitted call-id reuse across turns.

Do not expand hook matchers in this patch set merely to increase coverage.

### P0-5. Pain linkage and lifecycle close-out

Link Pain only through exact native identity, verified submission/receipt context, or an auditable rule. Implement close-out states without inventing a fixed window. Missing close evidence remains INDETERMINATE. Implement host-specific close binding honestly: Codex Stop is a candidate turn boundary, WorkBuddy Stop is conditional on exact binding, and OpenClaw currently has no wired close boundary.

### P0-6. First-writer provenance

Implement canonical first-write provenance in existing write transactions.

### P0-7. Admission Probe forward validation

Extend the existing probe as in §9, preserving historical behavior.

### P0-8. Retention/withdrawal coherence

Before real collection, reconcile the new evidence bundle with the existing 90-day retention engine. Use the existing policy/control surface where possible; do not create a parallel archive. Define whether authorized forward evidence is retained long enough for the approved research use, and define invalidation when deletion or withdrawal removes linked evidence.

### P1 follow-ups

- source-group independence review workflow;
- quality dashboards/reports for NULL rates, matcher gaps, unmatched Post rows, write degradation, ambiguous correlations, and close failures;
- dataset versioning and weekly growth reports;
- host/task/type diversity reporting;
- reporting/automation polish for withdrawal and retention outcomes already enforced under P0-8.

## 11. Dataset growth route — corrected counting

Report separately at every milestone:

1. raw observed PreToolUse opportunities;
2. out-of-scope or invalid opportunities;
3. PD-blocked opportunities;
4. approval-pending opportunities;
5. executed opportunities with exact Post linkage;
6. unmatched/ambiguous opportunities;
7. raw Pain rows;
8. exactly linked Pain opportunities;
9. `NO_PAIN_SIGNAL` opportunities;
10. `NON_PAIN_CONFIRMED` opportunities;
11. indeterminate opportunities;
12. candidate signals;
13. linked-but-incomplete events;
14. complete analyzable behavior-deviation events;
15. mechanical source clusters produced by session/group heuristics;
16. reviewed independent source groups with frozen lineage/membership;
17. strict admission-ready independent groups;
18. deviation-bearing, control-bearing, mixed, and unqualified reviewed groups;
19. synthetic/derived rows — always excluded from real counts.

### Milestones

| Stage | Target | Acceptance condition |
| --- | ---: | --- |
| Pilot | no fixed case target | all P0 mechanisms work; pre-approved pass/extend/stop quality thresholds are evaluated for the measured population |
| Stage 1 | 30 reviewed independent forward source groups | inventory growth target only; membership/lineage frozen; each counted group meets the same per-group eligibility rule and has at least one complete analyzable deviation event or complete approved control episode; deviation-bearing/control-bearing/mixed counts disclosed separately |
| Stage 2 | 50 reviewed independent source groups | same per-group eligibility rule; stable quality across multiple weeks against pre-approved thresholds; dominance/diversity and class balance disclosed; no synthetic inflation |
| Stage 3 | 100 reviewed independent source groups | same per-group eligibility rule; sustained governance, retention, independence review, class-balanced reporting and quality monitoring |

These are inventory growth/evidence-quality milestones, not statistical conclusions or study-readiness claims. Historical groups do not count. Mechanical clusters, reviewed groups, study-qualified groups, deviation-bearing groups, control-bearing groups, and mixed groups must be reported side by side; unresolved or dependent clusters are quarantined rather than counted. Owner must freeze any class-specific minimums before the inventory is used for comparison readiness. If formal T7b counting is desired, the frozen ordering issue in §1.3 must be decided separately. No deviation-rate or treatment-effect estimate may be produced from these milestones without a separate analysis plan.

Recommended cadence after a passing pilot and defect repair: run Stage 1 as a **2–4 week quality-first accrual window** in ordinary real work, with weekly funnel/diversity reports. Do not extend sessions, repeat similar prompts, split sessions, or manufacture host diversity to hit the number. If 30 reviewed independent groups do not accrue naturally, report the shortfall and extend only with Owner approval. The same quality-first cadence continues for 50; the route to 100 should be re-planned only after the 50-case quality distribution is known.

## 12. First pilot design — unchanged intent, corrected denominator

Suggested timebox after P0 + authorization: **5 working days**.

Pilot success requires:

1. each approved host writes Pre-decision opportunities without interfering with normal operation;
2. blocked calls that are actually delivered and persisted remain in the measured denominator with correct execution/result dimensions, while undelivered/unpersisted ingress loss is measured or explicitly unknown;
3. exact identity coverage, matcher coverage, decode rejection, write degradation, unmatched Post and approval ambiguity are measured per host/tool class;
4. each in-scope opportunity has an event-linked pre-gate environment snapshot or an explicit incomplete reason;
5. repeat deliveries are idempotent where host identity supports exact idempotency, and conflicting same-key deliveries preserve first evidence plus a conflict signal;
6. no fabricated ids or guessed linkage exist;
7. no-pain close states are accurate and unclosable opportunities remain INDETERMINATE;
8. opportunities, Pain rows, deviation events, control episodes, mechanical clusters, and reviewed source groups are reported separately;
9. Admission Probe accepts valid forward fixtures and rejects malformed/migrating/legacy-confused, hindsight-leaking, preview-only, revoked, or deleted-evidence fixtures;
10. pre-approved quantitative thresholds for write loss, missing IDs, ambiguous joins, unresolved closure and adjudication disagreement produce an explicit pass/extend/stop outcome;
11. no secrets or unrelated raw content are captured.

### 12.1 Missingness-aware pilot metric contract

Before E1, Owner must freeze a metric contract, not merely a few scalar thresholds. For every gate metric the contract must state:

- unit of observation;
- numerator;
- denominator;
- eligible host/tool/task stratum;
- minimum stratum size;
- treatment of unknown/unobservable cases;
- pass/extend/stop threshold.

Missing IDs, write failures, ambiguous joins, and unresolved closure count against the eligible ingress population wherever that population can be observed. Adjudication disagreement is measured only over cases with comparable adjudications; review coverage is a separate gate so unreviewed ingress cannot dilute disagreement. If the denominator is unobservable, review coverage is insufficient, or the adjudication sample is too small, the affected gate is **unevaluable**, not passing. Strict-admission subsets remain separate from engineering-pilot survival metrics. A host or stratum with zero adjudicated observations cannot be treated as having zero disagreement.

### 12.2 Evidence feasibility matrix

Engineering-pilot success and strict study admission are different gates. Each required criterion must have an explicit source, authority, and unavailable disposition. Minimum matrix:

| Criterion | Required source/authority | If unavailable |
| --- | --- | --- |
| opportunity identity | host-verified Pre identity tuple | identity-incomplete; excluded from strict admission |
| decision input | bounded redacted pre-decision projection/digest | incomplete decision evidence |
| decision-point environment | pre-gate event-linked v2 snapshot and verified fact producers | incomplete; missing facts stay NULL |
| execution result | exact correlated `tool_calls` row or proven non-execution | execution unknown/INDETERMINATE |
| conversation trajectory continuity | authorized host trajectory/ingestion records with task boundaries and middle-turn continuity | incomplete candidate, not complete event |
| contemporaneous expectation visibility | decision-time source evidence with visibility/cutoff class | expectation unknown; no gold-label inference |
| actual-vs-expected behavior determination | evidence-cited comparison with anchors, scope and uncertainty under the approved protocol | no complete deviation-event count |
| applicable principle/version | principle/activation/version state at decision time | context incomplete |
| material outputs/artifacts | authorized durable result/artifact evidence, not preview-only when full output is material | incomplete for strict analysis |
| first-writer/inception | positive host start evidence plus continuous capture coverage | UNKNOWN; earliest observed write reported separately |
| close and Pain settlement | approved close rule plus settled Pain/linkage channel | open/INDETERMINATE before settlement; no `NO_PAIN_SIGNAL` may be emitted |
| Non-Pain confirmation | approved positive adjudication rubric/sample | no confirmed label |
| retention/withdrawal | coherent retention/withdrawal dependency enforcement | prior completeness/label invalidated |

Strict fact requirements are not lowered to make the pilot pass. A metadata-only pilot may pass instrumentation gates while complete-event yield remains unavailable; that is an honest limited result, not strict study admission.

Stop immediately on production interference, secret capture, inability to separate real/synthetic data, event-linked environment failure, unexplained duplication, or Owner withdrawal.

## 13. Minimal Owner decisions required

These are fields of one compact Owner decision card, not a request to recreate the old D2–D6 batch or a large authorization process.

1. Written §2A exception for v3→v4 migration implementation, naming variation axis, owning consumer, and retirement condition; design approval in this document is not implementation approval.
2. Explicit approval that a bounded forward-observation pilot may run before strict T6 resolution, without making it formal T7b execution.
3. Hosts in scope and any host-specific exclusions.
4. Observation purpose, measured population, eligible strata, and time range.
5. Whether Codex's currently narrow Pre matcher remains a declared scope boundary for the pilot or whether a separate host-behavior change may be considered later.
6. Allowed evidence for capture: opportunity metadata, bounded redacted decision input, exact ids, environment digests/facts, execution references, minimal expectation evidence.
7. Separate purpose-bound access scopes for snapshot creation, research reads, Admission Probe validation, and adjudication; capture authorization alone does not imply permission to open snapshots/transcripts or adjudicate content. Existing host-ingestion consent gates remain binding.
8. Excluded evidence: secrets, credentials, unrelated transcripts/files, external sharing, unauthorized full-fidelity export.
9. Storage location, retention period, withdrawal/deletion mechanism, including interaction with the existing 90-day retention default.
10. Close rule for Non-Pain: whether existing host lifecycle events suffice, and if not, the explicit approved window/rule.
11. Non-Pain adjudication rubric and sampling rule; absent approval, pilot stops at `NO_PAIN_SIGNAL` and no `NON_PAIN_CONFIRMED` labels are issued.
12. Quantitative pilot pass/extend/stop metric contract: units, numerators, denominators, per-stratum minimums, treatment of unknowns, class-specific minimums for later inventory use, and thresholds for write loss, missing identity, ambiguous joins, unresolved closure, and adjudication disagreement.
13. Whether the existing bounded Codex/WorkBuddy transcript-ingestion paths and any OpenClaw conversation-access-dependent collection may be enabled for pilot workspaces; default recommendation is no expansion beyond existing authorized hook payloads, with the explicit consequence that complete samples then remain unavailable.
14. Operational stop/rollback constraints.

## 14. Required regression-test design for the future implementation PR

These are design requirements only; none is implemented by this document.

| # | Required regression coverage |
| ---: | --- |
| 1 | Each host's real-shape PreToolUse fixture creates exactly one opportunity before gate evaluation. |
| 2 | A PD-denied tool call retains an opportunity with `not_executed_pd_blocked` and no fabricated execution result. |
| 3 | An exact successful PostToolUse links to its Pre opportunity and preserves result success without inferring behavioral correctness. |
| 4 | An exact failed PostToolUse/PostToolUseFailure links without inferring behavioral deviation. |
| 5 | Multiple tool calls in one session create multiple independent opportunities. |
| 6 | Multiple opportunities in one session each have independent event-linked environment snapshots. |
| 7 | Exact same-event redelivery is idempotent when authoritative ids exist. |
| 8 | Different events cannot overwrite each other's opportunity or environment rows, even with similar params. |
| 9 | Missing host ids remain NULL/incomplete and are excluded from strict admission rather than fabricated. |
| 10 | OpenClaw Pre→Post correlation tests are based on the verified SDK contract/fixtures; no After capability is projected backward. |
| 11 | Codex Post rows are classified only after host matcher semantics are established; matcher-not-covered, decode rejection, and unknown unmatched causes remain distinct. |
| 12 | WorkBuddy missing optional `generation_id`/`call_id` cases degrade to identity-incomplete/INDETERMINATE correctly. |
| 13 | A reliably closed no-Pain window yields only `NO_PAIN_SIGNAL` unless confirmation requirements are met. |
| 14 | An opportunity without reliable close evidence remains INDETERMINATE. |
| 15 | Pain arriving after execution links only through exact/auditable identity and never through timestamp guessing. |
| 16 | v3→v4 migration preserves every pre-existing row and leaves legacy environment opportunity linkage NULL. |
| 17 | Fresh v4 and migrated v3→v4 databases expose equivalent canonical schema objects plus explicitly declared profile allowances and behavior for new writes. |
| 18 | Completeness classification distinguishes candidate signal, linked incomplete event, complete analyzable event, and non-analyzable event. |
| 19 | Admission Probe preserves historical isolation/authorization behavior while validating forward opportunities. |
| 20 | Strict T6/T7b fixtures/contracts show no regression and no forward row is counted as formal T7b expansion without a separate decision. |
| 21 | Migration failure injection rolls back to valid v3 with no partial DDL state. |
| 22 | Concurrent same-event writers cannot duplicate exact-id opportunities; conflicting same-id content preserves first evidence and emits a conflict warning. |
| 23 | First-writer provenance is first-write-wins, survives redelivery, and detects deletion of the referenced first evidence row. |
| 24 | Environment capture occurs before gate/execution in the instrumented ordering test; a post-only capture is not accepted as decision-point evidence. |
| 25 | Same native identity with changed redacted input cannot create a second opportunity; first evidence is preserved and a conflict is reported. |
| 26 | Live-first and ingestion-first `tool_calls` write orders reconcile identically; rows missing part of the correlation key never exact-link, and multiple matches are ambiguous. |
| 27 | A PD requireApproval verdict does not by itself set approval-pending; only a verified correlated host approval request can. |
| 28 | Codex Stop, WorkBuddy Stop, and OpenClaw no-close fixtures follow the host-specific close matrix; unbound/unwired closes cannot emit `NO_PAIN_SIGNAL`. |
| 29 | Existing retention deletion or authorized withdrawal invalidates/recomputes dependent opportunity completeness instead of leaving stale PASS/confirmed labels. |
| 30 | A post-action clarification that precedes Pain submission is rejected as decision-time expectation leakage; pre-existing invisible instructions are also rejected. |
| 31 | Migration rejects duplicate schema-version rows and fails commit if the retired all-rows environment index or undeclared conflicting objects survive. |
| 32 | v3-aware old binaries and v4-aware upgraded binaries fail closed across the cutover without checkpoint loss or silent evidence degradation. |
| 33 | Mechanical clusters, reviewed independent groups, and study-qualified groups are counted separately; unresolved dependent groups never inflate milestones. |
| 34 | Partial ingestion-first `tool_calls` rows cannot suppress later full-key live writes; partial-to-full upgrade and call-id-reuse fixtures remain unlinked/ambiguous rather than falsely exact. |
| 35 | Resumed sessions with no surviving PD rows, capture enabled mid-session, and first-write-failure-then-success all keep inception UNKNOWN while preserving earliest-observed-write as a separate fact. |
| 36 | Pending/ambiguous Pain linkage blocks `NO_PAIN_SIGNAL`; late in-window Pain invalidates or supersedes an earlier no-signal/confirmed label; duplicate Stop is idempotent. |
| 37 | WorkBuddy close observation occurs before the adapter branch that can return early from `turn_complete`. |
| 38 | Migration succeeds on v3 fixtures containing supported additive views and retention indexes, while undeclared conflicting objects fail closed; fresh creation is atomic. |
| 39 | A stratum with unobservable denominator or zero adjudicated observations is unevaluable rather than passing. |
| 40 | Control-only, deviation-only, and mixed source groups are reported separately and cannot satisfy class-specific minimums by aggregation. |

## 15. Implementation acceptance standards

### Phase E0 — engineering readiness, no real data

Complete P0 items only after the written §2A migration-implementation exception exists, using synthetic fixtures and production-path tests. Acceptance requires:

- schema v4 fresh/migrated equivalence and coordinated-cutover behavior;
- blocked decisions retained within the measured delivered/persisted population;
- event-scoped environment capture proven ordered before gate/execution;
- no fabricated identity or guessed correlation;
- host-specific close, approval, and write-order reconciliation behavior proven;
- retention/withdrawal invalidation semantics defined and tested;
- existing production behavior and historical admission behavior unchanged;
- all required tests in §14 implemented or explicitly justified as not applicable with evidence.

### Phase E1 — authorized pilot

Starts only after the minimal Owner authorization, including explicit pre-T6 pilot ordering approval and pre-registered quality thresholds. Acceptance as §12.

### Phase E2/E3 — scale

Scale only after pilot quality review and continuing quality monitoring. No calendar-only progression.

## 16. Independent self-check after v1.1 remediation

| Question | v1.1 answer |
| --- | --- |
| Can blocked decisions disappear from the denominator? | Within the measured delivered/persisted population, no by design: Pre opportunity precedes gate and deny remains `not_executed_pd_blocked`. Events that never reach PD or whose evidence write fails are explicit coverage loss/unknown, not silently zero. |
| Is `tool_calls` still the denominator? | No. It is execution evidence only. |
| Are environment snapshots event-linked? | Yes in the v4 design; v1 rows remain legacy NULL-opportunity evidence and new forward captures join by `opportunity_id`. |
| Is old session-level uniqueness addressed? | Yes; migration explicitly drops `idx_environment_snapshots_capture_identity` and replaces it with separate event-scoped and legacy-scoped partial constraints. |
| Is schema migration explicit? | Yes; v3→v4 transaction, exact-version validation, idempotency, failure, entry-point consistency, and coordinated cutover are specified. |
| Are host capabilities overstated? | No. OpenClaw Pre identity is unproven; Codex matcher is narrow; WorkBuddy ids are optional. |
| Is missing identity fabricated? | No. It stays NULL/incomplete and is excluded from strict admission. |
| Is `NO_PAIN_SIGNAL` confirmed Non-Pain? | No. Confirmation requires closure, evidence completeness, coverage, positive evidence-cited adjudication, and an approved sampling rubric that separates proposed behavior, execution, and PD intervention. |
| Is an opportunity a complete sample? | No. The two layers are explicitly separate. |
| Does this alter T6/T7b? | No. Frozen decisions remain; even the real pilot requires explicit pre-T6 observation approval, and formal T7b counting requires a separate Owner ordering/scope decision. |
| Is there a second platform/probe/writer? | No. All proposed storage is in canonical `trajectory.db`; existing probe/writer/adapters are extended. |

## 17. Remaining unknowns and Owner decisions

### Technical unknowns to resolve before implementation or during instrumented validation

1. Whether OpenClaw's real current PreToolUse payload contract reliably carries `runId` and/or `toolUseId`/`toolCallId` across supported versions.
2. Real delivery rates of OpenClaw generic before/after hooks across all tool classes.
3. Real NULL rates for WorkBuddy `generation_id` and `call_id`.
4. Real close-event reliability for each host in normal and interrupted sessions, given that OpenClaw currently has no wired tool-opportunity close boundary.
5. Safest bounded workspace-state projection for git and non-git workspaces.
6. Whether existing Codex/WorkBuddy lifecycle events are sufficient close boundaries for the intended research question.
7. Real frequency and distribution of valid opportunities in ordinary work.
8. Real write-loss/degradation rates and whether independent host ingress counters exist for reconciliation.
9. Whether trustworthy OpenClaw/Codex host-version sources and safe repo/workspace-state producers exist in the supported runtime environments.

### Owner decisions still required

- written §2A approval for migration implementation;
- explicit approval for a bounded pre-T6 forward-observation pilot;
- host scope, measured population, eligible strata, and pilot dates;
- evidence/retention/withdrawal authorization, including the 90-day retention interaction;
- Non-Pain close rule, positive adjudication rubric, and review sampling rule;
- quantitative pilot pass/extend/stop thresholds;
- whether Codex matcher scope remains fixed for pilot;
- whether existing bounded transcript/conversation ingestion may be enabled, knowing that refusal limits the pilot to instrumentation/incomplete candidates;
- whether/when forward evidence may count as formal T7b expansion given the frozen T6→T7b ordering.

## 18. Final recommendation

**Keep C as the only current research-data mainline, but do not start real collection yet.**

The minimum honest sequence is:

1. obtain the written §2A migration-implementation exception;
2. implement the corrected P0 design;
3. prove schema migration, event ordering, host identity, blocked-call retention, and lifecycle close-out with tests;
4. obtain the minimal Owner authorization, including explicit pre-T6 pilot ordering, retention, close/adjudication, and quality-threshold decisions;
5. run a short pilot to measure actual host behavior;
6. scale only if the pre-approved quality gates pass.

If PD collects data without these corrections, it may produce more rows but not valid research evidence: blocked decisions would be missing, environment evidence would be stale or mislinked, host coverage would be uneven, and Non-Pain denominators would be biased. That would repeat the structural failure mode that made historical strict T6 unreachable.

**Decision confidence:** High that the v1.1 P0 corrections are necessary before real collection; Medium on host-specific coverage and cadence until instrumented pilot measurement exists.
