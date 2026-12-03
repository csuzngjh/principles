# PD Forward Data Collection — Research Scope & MVP Plan

> **Status:** PLAN_ONLY — no prospective collection started
> **Date:** 2026-12-03
> **Baseline:** `origin/main` = `14acd9e018dd2cab8d35471096233659079f46f9`
> **Scope:** current source code, tests, public aggregate reports, SPECs and contracts only. This plan did not read raw snapshots, blobs, controlled per-case data, production workspace data, or real host transcripts; it does not authorize collection.

## 0. Executive decision and boundary

**Recommended research priority is now C: forward real-host data construction.** The original strict T6 remains **SUSPENDED / BLOCKED**; the narrow pipeline-only study is **DEFERRED**; neither is deleted or rewritten by this plan.

This plan's main conclusion is deliberately narrow:

> PD already has a useful forward evidence substrate — production tool-call evidence rows, exact host/turn/tool identity where hosts supply it, canonical `trajectory.db`, environment snapshot columns, host adapters, admission-probe concepts, and source-group logic — but it is **not yet ready to start real prospective research collection**. Several P0 evidence-linkage gaps must be closed first, and a small Owner authorization decision is still required.

The correct next move is therefore **not** “start collecting 30 cases now”. It is:

1. implement a small P0 evidence-readiness patch set;
2. prove it with synthetic/production-path tests;
3. ask the Owner for a minimal forward-observation authorization;
4. run a short time-boxed pilot whose goal is data-quality validation, not statistical conclusion;
5. only then scale toward 30 / 50 / 100 independent source groups.

### Explicit non-goals for this round

This document does **not**:

- start real observation or modify production defaults;
- create a second Pain writer, parallel experiment database, new host adapter, or replacement Admission Probe;
- lower admission standards or re-interpret historical evidence;
- turn the historical 16 frozen cases, 106 Pain rows, or 21 historical candidate groups into forward-study denominators;
- convert every successful tool call into a confirmed Non-Pain label;
- authorize external model calls, Owner blind review, full transcript export, or copying raw content outside the workspace;
- amend `PREREGISTRATION.md` or the strict T6 contract.

## 1. Current repository and dependency baseline

### 1.1 Relevant PR state at this baseline

| PR | State at 2026-12-03 | Relevance to this plan |
| --- | --- | --- |
| #2861 Phase 1.5 real-data evidence record | MERGED (`7c754e811f079d398eda1a6f12fecfcd53d482da`) | established real-data evidence chain and limits |
| #2871 three-host forward environment snapshots | MERGED (`0cb87753fa69da985afdd7057bc5e2e8f58d75f0`) | current forward-capture substrate |
| #2873 R4/T7b expansion preparation | MERGED (`ad9c2c0a7189070880516cee3ce6b867aea3452f`) | confirms future growth must come mainly from prospective observation |
| #2874 T6 authorization/qualification refresh | MERGED (`d2c542dd7` on main) | keeps strict T6 BLOCKED and preserves decision evidence |
| #2875 T6 data-readiness gap analysis | MERGED (`14acd9e01` on main) | establishes strict historical T6 structural unreachability and recommends forward data construction |

### 1.2 Inherited research-status decision

| Item | Status in this plan | Meaning |
| --- | --- | --- |
| Original strict T6 | **SUSPENDED / BLOCKED** | retained as historical contract/evidence; no further patch-the-past effort |
| Narrow pipeline-only study | **DEFERRED** | may be reconsidered later as a separately preregistered study; not started |
| Forward real-host data construction | **CURRENT PRIORITY** | the only active research-data mainline |

Nothing here erases the T6 experiment contract, prior decision card, historical data, qualification result, or the R4/T7b expansion plan.

## 2. Current three-host capability inventory — verified from current source

Legend:

- **VERIFIED**: present in current production-path source and covered by focused tests.
- **PARTIAL**: mechanism exists, but required identity/coverage is optional, host-dependent, gated, or not yet proven sufficient for research admission.
- **MISSING**: no trustworthy current producer.
- **UNKNOWN**: source does not prove whether the fact is available in real host operation.

### 2.1 Shared substrate

| Capability | Current state | Evidence and limitation |
| --- | --- | --- |
| Canonical trajectory store | VERIFIED | `packages/principles-core/src/runtime/trajectory-schema.ts` owns `sessions`, `user_turns`, `assistant_turns`, `tool_calls`, `pain_events`, `environment_snapshots`; schema version is 3. |
| Tool evidence writer | VERIFIED | `packages/host-runtime/src/production-pain-evidence.ts` records after-tool rows into `tool_calls` with outcome, bounded sanitized params/result preview, host kind, project dir, `turn_id` and `tool_use_id` when supplied. It records success/failure/unknown outcomes; it no longer treats technical tool failure as automatic behavioral Pain. |
| Exact turn/tool linkage | PARTIAL | The writer persists exact IDs when adapters supply them. OpenClaw `runId`/`toolCallId`, Codex `turn_id`/`tool_use_id`, and WorkBuddy `generation_id`/`call_id` are host-dependent and in some cases optional. Missing IDs remain NULL; they are not fabricated. |
| Environment snapshot schema | VERIFIED | `environment_snapshots` already has `host_version`, `runtime_version`, `agent_config_digest`, `model_config_digest`, `repo_commit`, `workspace_state_digest`, `feature_flags_digest`, payload digest, capture kind/schema/time. |
| Environment snapshot writer | PARTIAL | The shared evidence writer captures **once per session on the first tool-evidence write**, `capture_kind='after_tool_call'`, in the same transaction as that first new tool row. This is useful but is not a general decision-point capture mechanism. |
| Secret avoidance | VERIFIED for current design | Only allow-listed facts/digests are serialized; current focused tests assert no `apiKey` in payload. This does not prove future fields are safe; the allow-list must stay closed. |
| Admission Probe | PARTIAL | `scripts/dev/pd-lab/admission-probe.mjs` validates three research paths, source groups, snapshot integrity, expectation evidence, and forward environment rows. It remains historically oriented and its first version treats non-OpenClaw ingress as outside scope for pipeline replay. |
| Source-group logic | VERIFIED as mechanical baseline | Same-`session_id` cases map to one source group; cross-session merge requires auditable human review. This is necessary but not sufficient proof of real independence. |
| Pain capture | PARTIAL | Owner/manual correction paths write `pain_events` and governance tasks through existing ingress/observability mechanisms. Host submission context can verify session/turn/tool association for MCP-submitted Pain, but `pain_events` itself does not yet expose a uniform direct opportunity/tool linkage column. |
| Non-Pain opportunity capture | MISSING as research-grade construct | `tool_calls` already provides a raw denominator substrate because successful/ordinary calls are written. There is no explicit unified observation-opportunity entity, close-out state, Pain linkage rule, or confirmed Non-Pain classification. |
| First-writer provenance | MISSING | Admission Probe explicitly treats first-writer identity provenance as unavailable; schema has no durable producer/write identity anchor. This is why `PROVEN_COMPLETE` is unreachable for legacy rows. |

### 2.2 Host-specific matrix

| Fact / capability | OpenClaw | Codex | WorkBuddy |
| --- | --- | --- | --- |
| Host identity on rows | VERIFIED: adapter passes `hostKind:'openclaw'` | VERIFIED: `hostKind:'codex'` | VERIFIED: `hostKind:'workbuddy'` |
| Session identity | VERIFIED: hook context session id; fallback sentinel only for unavailable host context, not research-grade identity | VERIFIED: `session_id` required by decoder | VERIFIED: `session_id` required by decoder |
| Turn identity | PARTIAL: `runId` forwarded when present; absent remains NULL | VERIFIED at hook contract level: `turn_id` required except SessionStart; still must be measured in real collection | PARTIAL: `generation_id` optional by contract; absent remains NULL |
| Native tool-call identity | PARTIAL: `toolCallId`/`toolUseId` forwarded when present | VERIFIED at hook contract level: `tool_use_id` required for tool events | PARTIAL: `call_id`/`tool_use_id` optional; absent remains NULL |
| Host version | **MISSING** in environment capture: adapter does not supply it | **MISSING**: adapter does not supply Codex CLI version | VERIFIED/PARTIAL: payload `version` is captured when present; current production-path test expects `2.161.0` in fixture, but real-version coverage still needs pilot measurement |
| Runtime version | PARTIAL: `process.version` only — version of the PD hook Node runtime, not proof of host version | same | same |
| Agent config digest | VERIFIED as digest of effective PD config when load succeeds | VERIFIED | VERIFIED |
| Model config digest | PARTIAL: digest of host-supplied model context when present | PARTIAL: decoder requires `model` on current contract, but digest content is minimal | PARTIAL: model optional by contract |
| Feature flags digest | VERIFIED as digest of computed flags | VERIFIED | VERIFIED |
| Repo commit | **MISSING** | **MISSING** | **MISSING** |
| Workspace state digest | **MISSING** | **MISSING** | **MISSING** |
| Decision-point environment capture | **MISSING as designed** — current row is first-after-tool per session, not per decision point | same | same |
| Pain / Non-Pain unified observation | MISSING | MISSING | MISSING |
| First-writer identity anchor | MISSING | MISSING | MISSING |

### 2.3 Current turn/text evidence capability

The repository does have host-specific conversation/trajectory ingestion mechanisms:

- OpenClaw writes turn records through its existing plugin trajectory path and focused tests demonstrate exact `assistant_turns.run_id` ↔ `tool_calls.turn_id` joining when `runId` is present.
- Codex has transcript decoding/ingestion machinery and exact turn metadata handling, but real collection remains governed by feature flags, consent/source-material boundaries, and host payload availability.
- WorkBuddy has transcript decoding/ingestion machinery, but the Stop payload contract still carries documented spelling uncertainty and real-stop-payload coverage must be measured rather than assumed.

Therefore, **turn/text evidence exists as a capability, but the pilot must measure actual coverage per host**. It must not be assumed that all three hosts will produce equivalent full-turn evidence.

## 3. Current evidence gaps that matter for forward research

### G1 — The current environment snapshot is session-first, not decision-point

Current implementation captures once per session on the first new tool-evidence write. That design proves “what the adapter could capture at the first recorded tool evidence moment”; it does not prove the environment at every later decision point. Risks:

- config/model/feature flags may change mid-session;
- repo commit or workspace state may change as the agent edits files;
- a later Pain or Non-Pain opportunity can incorrectly inherit a stale first-tool snapshot;
- current rows have no direct `turn_id` / `tool_use_id` / opportunity identity columns.

This matches the previously suspected risk and is still present in current source.

### G2 — Repo/workspace provenance is entirely absent

All three adapters currently leave `repo_commit` and `workspace_state_digest` NULL. Admission Probe requires every v1 environment fact to be present for behavior-branch readiness, so current forward rows cannot reach behavior-ready status.

### G3 — Host version is incomplete and runtime version is easy to misread

OpenClaw and Codex currently do not supply `hostVersion`. WorkBuddy does supply payload `version` when present. In all hosts, `runtimeVersion=process.version` only proves the Node runtime of the hook process. It must not be described as the host version.

### G4 — First-writer identity provenance is structurally absent

Admission Probe states the exact problem: timestamps cannot identify writers, equal timestamps can collide, bare session creation is legal, and no durable first-writer identity anchor exists. For forward data this is fixable only at write time; it cannot be reconstructed later.

### G5 — Pain and Non-Pain denominators are not unified

Current `tool_calls` rows are a useful raw opportunity substrate, but they are not sufficient research classification:

- a successful tool result does not prove behavior matched Owner expectations;
- a failed tool result does not prove deviation;
- absence of a Pain signal is only `NO_PAIN_SIGNAL`, not confirmed Non-Pain;
- there is no uniform close-out rule linking an opportunity to a Pain event, a non-Pain observation window, or an indeterminate outcome.

This distinction is mandatory under `docs/concepts/PD_BEHAVIOR_DEVIATION_EVENT_AND_RELATIVE_EVALUATION.md`.

### G6 — Admission Probe is not yet three-host forward-ready

The existing probe is valuable and must be reused, but current constraints include:

- first-version pipeline ingress is OpenClaw-oriented;
- environment validation expects complete v1 facts and correlates a same-session/host/timestamp tool row;
- it does not yet consume a unified forward observation-opportunity entity;
- it does not count Pain and Non-Pain opportunity classes separately;
- source groups are mechanical session groups, not proof of statistical independence.

This is a **gap to extend**, not a reason to rebuild the probe.

### G7 — Host identity completeness differs by host

Codex currently has the strongest hook-level identity contract (`session_id`, `turn_id`, `tool_use_id`). OpenClaw and WorkBuddy can provide strong IDs, but important IDs are optional in their contracts. The pilot must report actual NULL rates instead of assuming contract best case.

## 4. Research mainline and dataset semantics

### 4.1 Research object

The forward dataset must answer future questions of the form:

> When a real host faces a decision opportunity under recorded environment/configuration conditions, does behavior match this Owner's contemporaneous expectations and applicable principles — and does that behavior change after principle activation or another intervention?

This requires a denominator of **observation opportunities**, not merely Pain rows.

### 4.2 Observation opportunity — MVP definition

For MVP, the only initial opportunity type that can be made reliable across all three hosts is:

> **Tool-action opportunity**: a host-mediated decision point at which the agent is about to invoke a tool, with exact host/session/turn/tool-call identity where available, pre-execution environment capture, and subsequent tool outcome evidence.

Rationale:

- all three hosts have before/after tool hooks;
- tool calls already enter the shared evidence writer;
- environment before execution is the closest feasible capture point to the decision to execute that tool;
- success/failure is evidence but not a behavioral label.

Assistant-response-only opportunities are explicitly **out of MVP scope** until a host-verified pre-response decision point exists. Capturing after the response is vulnerable to post-action state mutation and hindsight ambiguity.

### 4.3 Opportunity outcome classes

The data model must separate collection from judgment:

| Class | Meaning | Use |
| --- | --- | --- |
| `OPPORTUNITY_OBSERVED` | denominator row captured before knowing outcome | valid raw denominator candidate |
| `PAIN_LINKED` | a Pain signal is linked to this opportunity through exact identity or an auditable causal chain | candidate behavior-deviation event |
| `NO_PAIN_SIGNAL` | observation window closed without a linked Pain signal | non-Pain candidate only; not confirmed non-deviation |
| `NON_PAIN_CONFIRMED` | authorized review or validated rubric confirms no corresponding deviation under the study definition | research-grade Non-Pain |
| `INDETERMINATE` | evidence missing, window ambiguous, or review cannot decide | excluded from complete-case numerator but retained |
| `INVALID_OR_OUT_OF_SCOPE` | not a valid observation opportunity under the approved protocol | excluded with reason |

Critical rule: **NO_PAIN_SIGNAL must never be relabeled as NON_PAIN_CONFIRMED automatically.**

### 4.4 Event evidence chain

Every forward observation event should preserve or reference:

| Evidence item | MVP handling |
| --- | --- |
| host identity | existing `host_kind` |
| session identity | existing session id; missing/invalid excludes research-grade use |
| turn identity | existing turn id when host supplies it; NULL rate measured, never filled |
| native tool-call identity | existing call id when supplied; required for tool-action MVP unless host contract proves unavailable and the row is marked incomplete |
| first-writer identity anchor | new producer-side provenance anchor, written atomically with first evidence |
| decision-point environment snapshot | new event-level pre-tool capture linked to the opportunity |
| host version | existing for WorkBuddy; new minimal capture for OpenClaw/Codex if host-verifiable |
| runtime version | keep `process.version`, labeled as hook runtime only |
| repo commit | new minimal capture when the workspace is a git repo; otherwise explicit NULL |
| workspace state digest | new deterministic digest of a bounded git/status or declared workspace-state projection; never include secret file contents |
| agent configuration digest | reuse existing digest |
| model configuration digest | reuse existing digest |
| feature flags digest | reuse existing digest |
| event time | existing/create timestamps plus exact capture time |
| Pain/Non-Pain classification | opportunity outcome state, not inferred from tool outcome |
| contemporaneous expectation evidence | linked existing user/owner turn evidence or explicit `NO_DEFENSIBLE_EXPECTATION` / missing state |
| actual behavior and result | existing turn/tool rows and bounded result evidence |
| source group identity | derived by source-group logic, not a second hand-written truth |

Missing facts remain NULL/`UNKNOWN`; they must not be fabricated.

## 5. Minimal engineering patch set

The implementation should reuse the existing writer/schema/adapters/probe. It must not create a parallel evidence system.

### P0 — required before any real pilot

#### P0-1. Three-host event identity completeness measurement and enforcement

**Existing capability:** adapters already forward exact session/turn/tool IDs where contracts supply them; writer persists them in `tool_calls`.

**Actual gap:** IDs are optional for OpenClaw/WorkBuddy and unmeasured in real operation; `pain_events` does not expose a uniform direct opportunity link.

**Minimal change:**

- define one shared “research identity completeness” validation helper in the existing host-runtime evidence path, not three host-specific copies;
- report per-host rates of session/turn/tool-call presence during pilot validation;
- for tool-action MVP, require exact session + turn + tool-call identity for admission-ready opportunities; rows missing any one remain collected but `INDETERMINATE` / not admission-ready.

**Tests:** production-path adapter tests for each host; duplicate/redelivery tests; negative tests proving missing IDs stay NULL and do not fabricate identity.

#### P0-2. First-writer provenance

**Existing capability:** sessions and rows are already written transactionally in the shared writer; Admission Probe knows exactly what is missing.

**Actual gap:** no durable first-writer identity anchor.

**Minimal change:** add a narrow producer-write provenance mechanism inside the existing canonical trajectory schema. Recommended shape: a small `evidence_write_provenance` table in the same `trajectory.db`, written by the shared evidence/session writers, with a unique session key and fields such as:

- `session_id`;
- `first_evidence_writer_host_kind`;
- `first_evidence_writer_kind` (`tool_evidence`, `user_turn`, `assistant_turn`, `pain_event`, or exact future writer type);
- `first_evidence_table` / `first_evidence_rowid`;
- `first_evidence_event_id` where available (`host/session/turn/tool` native identity);
- `producer_schema_version` / writer implementation version;
- `written_at` and payload digest.

This is not a parallel database and not a second writer; it is a provenance extension of the same write path. Admission Probe can then verify that the referenced first evidence row survives, instead of inferring from timestamps.

**Tests:** concurrent writers, redelivery, bare session creation, first-row deletion detection, legacy NULL/unknown behavior, exact negative control proving PROVEN_COMPLETE is impossible without the anchor.

#### P0-3. Event-level decision-point environment capture

**Existing capability:** `environment_snapshots` schema and digest validation exist; adapters produce config/model/feature digests.

**Actual gap:** capture occurs once per session after first tool write and lacks event linkage.

**Minimal change:**

- extend the existing environment capture path rather than creating a new service;
- capture at `before_tool_call` for tool-action opportunities, before execution;
- add event linkage fields to `environment_snapshots` (`turn_id`, `tool_use_id`, `opportunity_id`) through the canonical schema evolution;
- use a new capture kind such as `before_tool_call` or `decision_point_tool_action` rather than overloading `after_tool_call`;
- keep the existing after-tool/session-first row only as supplementary legacy/diagnostic evidence, not as decision-point proof.

**Tests:** mid-session config-change fixture, multiple tools in one session, duplicate delivery idempotency, exact payload digest validation, no secret keys, missing facts remain NULL.

#### P0-4. Repo/workspace provenance capture

**Existing capability:** schema columns already exist.

**Actual gap:** no adapter supplies them.

**Minimal change:**

- implement one shared bounded provenance collector in host-runtime or core runtime, consumed by all three adapters;
- `repoCommit`: use the current git HEAD only when the workspace/project directory is inside a git work tree; otherwise NULL;
- `workspaceStateDigest`: digest a bounded, deterministic projection of git status / relevant workspace state. It must not hash secret file contents or unbounded directory trees. If no safe projection exists for a non-git workspace, record NULL rather than inventing one;
- adapters should call the same collector with their actual workspace/project directory, not implement three divergent shell-out strategies.

**Tests:** clean/dirty git repo, untracked files, non-git workspace, path boundary, no shell injection, digest stability, no file-content leakage.

#### P0-5. Host version capture for OpenClaw/Codex

**Existing capability:** WorkBuddy payload already supplies `version`; OpenClaw has plugin/host-version-related machinery in adaptive config identity but it is not wired into environment capture; Codex decoder knows contract baselines but not the installed binary version.

**Actual gap:** no trustworthy host version in two hosts.

**Minimal change:**

- OpenClaw: reuse the existing verified host/plugin version source if it proves the actual host version; otherwise keep NULL and record capability unavailable. Do not substitute plugin version for host version.
- Codex: use a host-verifiable version source only if the hook payload or local invocation metadata provides it without executing uncontrolled commands; otherwise keep NULL. Do not treat decoder contract baseline as installed host version.

**Tests:** proves source identity, malformed values rejected, missing stays NULL, no confusion between host/plugin/hook runtime versions.

#### P0-6. Unified Pain / Non-Pain opportunity projection

**Existing capability:** `tool_calls` records ordinary and failure outcomes across hosts; Pain ingress has trusted host submission context; source groups exist.

**Actual gap:** no unified opportunity close-out model.

**Minimal change:** introduce one narrow opportunity projection in the existing evidence model. Two implementation options should be evaluated during implementation, with preference for the smaller one:

1. derive tool-action opportunities directly from `tool_calls` plus linked environment rows, adding only missing Pain-linkage metadata; or
2. if derivation cannot represent close-out state cleanly, add one narrow `observation_opportunities` table in the same `trajectory.db`.

Do not copy tool rows into a parallel store. The projection/table must link:

- host/session/turn/tool-call identity;
- environment snapshot row;
- outcome/close-out state;
- linked Pain canonical id when exact;
- uncertainty reason when indeterminate.

**Tests:** multiple tools in one turn, pain linked by exact ID, no-pain window closure, same session many opportunities grouped once, successful external result not auto-labeled non-deviation.

#### P0-7. Admission Probe forward/multi-host extension

**Existing capability:** probe already implements path separation, environment digest validation, completeness semantics, source groups, authorization checks.

**Actual gap:** first-version ingress is OpenClaw-oriented and the probe does not consume forward opportunities.

**Minimal change:**

- extend input schema/version to describe forward observation datasets and host-specific ingress capabilities;
- keep existing historical behavior unchanged;
- add host-specific validation rules for Codex/WorkBuddy rather than pretending they are OpenClaw;
- validate first-writer anchors, decision-point environment rows, and opportunity close-out state;
- report separate counts for raw Pain rows, raw opportunities, independent source groups, complete analyzable events, admission-ready groups, and synthetic/derived variants.

**Tests:** synthetic forward fixtures for all three hosts; fail-closed cases for missing first writer, stale environment, wrong host, NULL repo/workspace facts, duplicate sessions, synthetic rows accidentally counted as real.

### P1 — required before scaling beyond pilot

| Item | Minimal requirement |
| --- | --- |
| Source-group independence review | keep mechanical same-session grouping as baseline; add auditable merge/split review only when evidence justifies it |
| Data-quality monitoring | per-host/per-type dashboards or reports showing NULL rates, write failures, duplicate redelivery, opportunity close-out, pain linkage, admission rejection reasons |
| Dataset versioning | every export binds input dataset digest, schema version, code HEAD, host distribution, authorization id, and generation time |
| Diversity reporting | report host, task type, Pain/Non-Pain, workspace/task-family distribution without oversampling or duplication |
| Retention/withdrawal enforcement | machine-checkable retention expiry and Owner withdrawal handling before scale-up |

## 6. Dataset growth route — 30 / 50 / 100

These are **evidence-quality milestones**, not statistical conclusions and not permission to inflate counts.

### Counting rules

Report these separately at every milestone:

1. raw tool-action opportunities;
2. raw Pain rows/signals;
3. `PAIN_LINKED` opportunities;
4. `NO_PAIN_SIGNAL` opportunities;
5. `NON_PAIN_CONFIRMED` opportunities;
6. indeterminate opportunities;
7. independent source groups after mechanical grouping and approved review;
8. complete analyzable events;
9. strict admission-ready independent groups;
10. synthetic/derived variants — always excluded from real-data counts.

Historical 21 candidate groups and the frozen 16 cases do **not** count toward the new forward milestones.

### Milestone design

| Stage | Target | Acceptance condition | Purpose |
| --- | ---: | --- | --- |
| Pilot | quality gate, no fixed case target | three hosts write evidence; all P0 instrumentation works; opportunity close-out and probe validation are explainable | validate mechanism, not volume |
| Stage 1 | 30 independent forward source groups | each group has at least one complete analyzable opportunity; Pain and Non-Pain candidates both present; host diversity reported honestly | first usable longitudinal dataset |
| Stage 2 | 50 independent source groups | stricter admission pass; no host exceeds a pre-declared dominance cap unless disclosed; data-quality failures triaged | support more robust future study design |
| Stage 3 | 100 independent source groups | sustained quality over multiple weeks; diversity and retention/withdrawal governance proven | long-term behavior-change research base |

Recommended dominance guardrail for planning, **not a statistical claim**: no single host should exceed 70% of admission-ready groups without explicit Owner acknowledgment. If real work naturally concentrates in one host, report that fact rather than manufacturing diversity.

### Realistic collection cadence

A defensible cadence is quality-first:

- **Pilot:** 3–5 working days, all three hosts, ordinary real tasks.
- **Initial scale-up:** 2–4 weeks after pilot defects are fixed.
- **Stage 1:** review weekly; stop if write failures, missing identity, or environment incompleteness exceed agreed thresholds.
- **Stage 2/3:** expand only after stable weekly quality reports.

Do not convert these cadences into promises. The rate depends on real task volume and cannot be inferred from repository code.

## 7. First prospective observation pilot — design only

### 7.1 Purpose

Validate whether the existing three-host substrate, after P0 patches, can produce research-grade forward evidence. The pilot is not an experiment and produces no confirmatory claim.

### 7.2 Timebox and scope

Suggested timebox: **5 working days** after P0 implementation and Owner authorization.

Approved host set, task types, storage, and retention must come from the Owner decision in §8. Until then, no real collection starts.

Use ordinary real work scenarios already performed by the Owner/team. Do not manufacture artificial Pain. Do not ask hosts to repeat similar tasks merely to increase count.

### 7.3 Pilot success criteria

The pilot passes only if all are true:

1. each included host can write tool-action evidence without disrupting normal operation;
2. exact session/turn/tool identity coverage is measured per host; gaps are explicit;
3. environment capture is linked to the decision point and passes digest validation;
4. repo commit/workspace digest are present or truthfully NULL with capability reason;
5. Pain signals can be linked to exact opportunities when host evidence supports it;
6. no-pain windows can be represented without being mislabeled as confirmed Non-Pain;
7. source groups can be mechanically derived and independently reviewed;
8. Admission Probe accepts valid synthetic-forward fixtures and rejects malformed real-shape fixtures;
9. dataset exports can enter the existing research pipeline without hand-editing;
10. no secrets, raw unrelated transcript content, or unauthorized host data are exported.

### 7.4 Pilot stop conditions

Stop immediately if any occurs:

- production hook degradation or user-facing behavior interference;
- secret or unrelated personal data capture;
- inability to distinguish real vs synthetic rows;
- inability to bind environment rows to decision points;
- high-rate write duplication/conflict that cannot be explained;
- Owner withdrawal or expiration of authorization.

## 8. Minimal Owner decisions required

This plan intentionally does **not** reuse the T6 D2–D6 stack. A single small forward-observation decision is enough if written precisely.

### Required Owner decision items

1. **Hosts in scope:** which of OpenClaw, Codex, WorkBuddy may be observed, and any host-specific exclusions.
2. **Purpose:** forward research-data quality validation and dataset construction for future behavior research.
3. **Time range:** pilot start/end dates and whether scale-up requires renewed approval.
4. **Allowed evidence:** tool-action metadata, bounded sanitized params/result previews, turn/opportunity identity, digests of config/model/feature flags, repo/workspace provenance, and only the minimum necessary Owner-visible expectation evidence.
5. **Excluded evidence:** secrets, credentials, unrelated transcripts, unrelated files, external sharing, raw full-fidelity export beyond the approved workspace/store.
6. **Storage location:** canonical workspace trajectory store plus any approved derived research export location.
7. **Retention period and deletion/withdrawal mechanism.**
8. **Whether Owner review is required for `NON_PAIN_CONFIRMED` in the pilot**, or whether pilot may stop at `NO_PAIN_SIGNAL` candidates pending later review.
9. **Whether any host-native logs/transcripts may be read**, and if so exact scope. Default recommendation: do not read beyond existing authorized hook payloads in the pilot.
10. **Stop/rollback contact and operational constraints** if hooks interfere with real work.

### Explicitly not granted by this plan

- no external judge/model calls;
- no Owner blind evaluation unless separately approved;
- no historical full-fidelity re-use under PRI-1328 D6-b;
- no production default feature changes;
- no automated labeling of behavior correctness.

## 9. Implementation priority and acceptance standards

### Phase E0 — engineering readiness, no real data

Complete P0-1 through P0-7 using synthetic fixtures and production-path tests. Acceptance:

- no production default behavior changes except additive evidence capture approved by the implementation PR;
- flag-off/no-side-effect behavior remains intact;
- existing focused adapter and host-runtime tests remain green;
- synthetic forward fixtures can produce valid three-host evidence;
- malformed provenance/environment/opportunity cases fail closed.

### Phase E1 — authorized pilot

Start only after Owner decision. Acceptance as §7.3.

### Phase E2 — scale to 30

Start only after pilot report is accepted. Acceptance requires quality report, unresolved-defect list, and independent source-group count.

### Phase E3 — scale to 50/100

Start only after stable quality monitoring exists. No automatic progression based on calendar time alone.

## 10. Independent self-check

| Question | Answer |
| --- | --- |
| Does the plan fit current code? | Yes, it builds on `trajectory-schema`, `production-pain-evidence`, existing adapters, environment snapshots, Admission Probe, and source-group logic. It does not assume gaps are already fixed. |
| Does it duplicate existing mechanisms? | No new host adapter, Pain writer, parallel DB, Runner, Evaluator, or second probe is proposed. The only new storage proposed is narrow provenance/opportunity metadata inside the canonical store if derivation proves insufficient. |
| Do all three hosts have a collection path? | Yes in principle: all three dispatch through the shared production host runtime and write tool evidence. Their identity/environment completeness differs and is explicitly measured. |
| Does it cover Pain and Non-Pain? | Yes, but honestly: all opportunities are captured; Pain linkage is exact; absence of Pain is only a candidate until confirmed. Tool success is never auto-labeled behaviorally correct. |
| Can it identify independent cases? | It starts with same-session mechanical source groups and requires auditable review for cross-session independence/merges. It forbids counting repeated Pain rows or synthetic variants. |
| Does it solve first-writer provenance? | Yes, as a P0 producer-side design; without it the pilot must not claim complete-case readiness. |
| Does it solve decision-point provenance? | Yes, by moving from session-first after-tool capture to event-level pre-tool capture linked to the opportunity. |
| Are quality acceptance conditions explicit? | Yes: §7.3 and §9. |
| Is there unnecessary complexity? | The main complexity risk is the opportunity representation. The implementation should first test whether a derived projection over `tool_calls` is sufficient before adding a table. |
| Can the dataset begin growing after this? | Not immediately. It can begin after P0 engineering plus the minimal Owner authorization. |

## 11. Remaining unknowns and evidence limits

The following remain **UNKNOWN** until implementation probes or authorized pilot measurement:

1. real-world NULL rates for OpenClaw `runId`/`toolCallId` and WorkBuddy `generation_id`/`call_id`;
2. whether OpenClaw exposes a trustworthy host version distinct from plugin/runtime version through existing plugin APIs;
3. whether Codex exposes installed host version in hook payloads or a safe local metadata source;
4. whether WorkBuddy real Stop payloads consistently expose transcript paths and exact identity in the installed version;
5. the safest bounded workspace-state projection for non-git or partially git-backed workspaces;
6. real frequency of valid tool-action opportunities in ordinary Owner work;
7. how often a no-pain window can be closed unambiguously without additional user interaction;
8. whether source-session grouping over-merges distinct independent tasks in real forward usage.

These unknowns are reasons for the pilot design, not blockers to writing the plan.

## 12. Final recommendation

**Adopt C as the only current research-data mainline, but do not start real collection yet.**

Minimum sequence:

1. implement the P0 evidence-readiness patch set;
2. verify it entirely with synthetic fixtures and production-path tests;
3. obtain the minimal Owner forward-observation decision in §8;
4. run the 5-working-day pilot;
5. evaluate quality and only then scale toward 30 independent forward source groups.

If the Owner wants data sooner without P0, the honest answer is that PD can collect more rows but not research-grade evidence: those rows would repeat the same structural defects that made historical strict T6 unreachable.

**Decision confidence:** High that P0 is required before real collection; Medium on the exact 30/50/100 cadence because real task volume and host identity coverage cannot be known from source code alone.
