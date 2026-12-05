/**
 * Feature Flag Lifecycle Registry — PRI-610
 *
 * Evidence-backed lifecycle decision for every quiet flag in
 * DEFAULT_FEATURE_FLAGS. This is the machine-checked census: the contract
 * test in __tests__/feature-flag-lifecycle.test.ts enforces that no quiet
 * flag exists without a lifecycle decision ("feature purgatory = 0").
 *
 * Decisions:
 * - KEEP_QUIET — real production consumer; stays quiet with explicit
 *   graduation + retirement criteria.
 * - GRADUATE   — default-on after validation (PRI-571 pattern); category
 *   stays quiet so config rollback remains available.
 * - RETIRE     — removal decided; carries the removal condition.
 * - STAGED     — registered ahead of an approved roadmap phase; activation
 *   wiring arrives with that phase (e.g. PRI-614 update convergence).
 *
 * Adding a new quiet flag REQUIRES a lifecycle entry here stating:
 * Purpose / Default / Rollback / Graduation criteria / Retirement criteria /
 * Exit path (see docs/process/feature-flag-lifecycle-census.md §New-flag rule).
 */

export type QuietFlagLifecycleDecision = 'KEEP_QUIET' | 'GRADUATE' | 'RETIRE' | 'STAGED';

export interface QuietFlagLifecycleEntry {
  decision: QuietFlagLifecycleDecision;
  /** Where the flag is consumed in production ('staged — none yet' for STAGED). */
  consumers: readonly string[];
  /** What evidence proves this decision (validation run, owner decision, roadmap issue). */
  evidence: string;
  /** YYYY-MM-DD decision date. */
  decided: string;
  /** REQUIRED for KEEP_QUIET/STAGED: what proves promotion to default-on/GATE B wiring. */
  graduationCriteria: string;
  /** REQUIRED for all: the condition under which the flag (and its code) disappears. */
  retirementCriteria: string;
}

export const QUIET_FLAG_LIFECYCLE: Readonly<Record<string, QuietFlagLifecycleEntry>> = {
  correction_observer: {
    decision: 'GRADUATE',
    consumers: ['openclaw-plugin/src/service/correction-observer*', 'openclaw-plugin/src/index.ts', 'codex-adapter/src/worker/workspace-worker.ts', 'workbuddy-adapter/src/worker/workspace-worker.ts'],
    evidence: 'Default-on per Owner decision 2026-12-05: all three hosts use consent- and model-gated correction keyword optimization; deterministic keyword detection stays independent. Explicit workspace opt-outs are retained.',
    decided: '2026-12-05',
    graduationCriteria: 'MET 2026-12-05: Owner approved default-on with consent, model and worker boundaries retained; no claim of live precision improvement.',
    retirementCriteria: 'No dogfood activation for 6 months (ADR-0014 §2.5) or owner abandons LLM optimization path',
  },
  signal_collector: {
    decision: 'GRADUATE',
    consumers: ['openclaw-plugin/src/core/signal-collect*'],
    evidence: 'Graduated default-on 2026-09-15 (PRI-797, Owner directive): keyword-only detection was failing silently on unconfigured runtime profiles — semantic detection now defaults on, and an unconfigured profile degrades to keyword-only with a visible WARN + `pd config doctor` needs_setup instead of a silent gap. Rollback = explicit config override (features.signal_collector.enabled=false). Keyword path runs regardless (since 2026-06-30).',
    decided: '2026-09-15',
    graduationCriteria: 'MET 2026-09-15 (PRI-797 Owner directive): silent semantic-detection failure eliminated; unconfigured-profile gap surfaced as WARN + needs_setup',
    retirementCriteria: 'No dogfood activation for 6 months or signal merge design replaced',
  },
  automatic_pain_submission: {
    decision: 'KEEP_QUIET',
    consumers: ['openclaw-plugin signal-collector-host + emitPainDetectedEvent', 'host-runtime diagnostician-auto-run', 'pd-cli pain retry (dead-letter replay)'],
    evidence: 'B-class automatic Pain authorization gate (Pain Ingress SPEC §9.6): default-off workspace opt-in; OFF keeps automatic_hook signals observation-only — no LLM classification, no submit, no task, no pending-diagnosis persistence',
    decided: '2026-11-20',
    graduationCriteria: 'B-class automatic Pain evidence quality proven on dogfood workspaces (precision of automatic submissions at parity with owner-manual)',
    retirementCriteria: 'B-class path retired, or graduated to default-on once Owner evidence shows the authorization step adds no safety',
  },
  internalization_auto_consumer: {
    decision: 'KEEP_QUIET',
    consumers: ['host-runtime/src/internalization-consumer-cycle*', 'pd-cli runtime-internalization commands', 'codex-adapter workspace worker (PRI-624, via shared host-runtime consumer cycle)'],
    evidence: 'MVP core-loop liveness — advances ready internalization tasks (PRI-381; default-on since 2026-06-13). PRI-1278: the shared host-runtime consumer cycle is the single execution authority, driven exclusively by the PD Service Host bounded workers; flag-off = execution pause, never an evidence freeze.',
    decided: '2026-08-27',
    graduationCriteria: 'Core-loop closure validated (PR #1358, merged 2026-08-20) — promotion to core optional once stability window passes',
    retirementCriteria: 'Consumer removed from production auto-consumer wiring (would break INV-07 liveness — retire only with replacement)',
  },
  story_a_approval_completion: {
    decision: 'KEEP_QUIET',
    consumers: ['pd-console/src/server/models/ApprovalsConsoleModel*'],
    evidence: 'PRI-408 approval-completion orchestrator; default-on, disableable (since 2026-06-18)',
    decided: '2026-08-27',
    graduationCriteria: 'Approval queue operates through orchestrator without manual dispatch fallback for a stability window',
    retirementCriteria: 'Direct-writer activation path permanently removed from approvals surface',
  },
  feedback_channel: {
    decision: 'KEEP_QUIET',
    consumers: ['pd-console/src/server/routes/feedback-report*', 'openclaw-plugin feedback skill surface'],
    evidence: 'MVP seed feedback channel incl. submit ladder (PRI-543); default-on (since 2026-06-01)',
    decided: '2026-08-27',
    graduationCriteria: 'Channel is part of the default product experience already; category stays quiet for per-workspace disable',
    retirementCriteria: 'Owner removes the feedback product surface',
  },
  // gfi: RETIRED 2026-11-04 (GFI-COMPLETE-REMOVAL-001). Scoring kernel and all
  // observation surfaces deleted; flag moved to `gone`. Gone flags carry no
  // lifecycle entry (terminal state, enforced by feature-flag-lifecycle.test).
  // evolution_worker: RETIRED 2026-09-12 (PRI-752). Worker deleted in PRI-737;
  // flag moved to `gone` in feature-flag-contract.ts. Gone flags carry no
  // lifecycle entry (terminal state, enforced by feature-flag-lifecycle.test).
  // The 2026-12-01 quarantine window was superseded: the quarantined worker no
  // longer existed at retirement time (live: flag=off, evolution tables 0 rows).
  // empathy_observer: RETIRED 2026-09-12 (#1625, MVP-Gone wave; PRI-752's audit
  // verified zero executable readers). Gone flags carry no lifecycle entry.
  // painEvidenceAdmission / painEvidenceAdmissionDefault: RETIRED 2026-09-12 (PRI-763).
  // Flags removed from DEFAULT_FEATURE_FLAGS — zero executable consumers verified
  // (PRI-652-B1/PRI-752/PRI-762); admission is unconditional Gate B. Gone/deleted
  // flags carry no lifecycle entry (terminal state).
  diagnostician_async_cli: {
    decision: 'KEEP_QUIET',
    consumers: ['pd-cli/src/commands/pain-record.ts', 'principles-core pain-sign* async path'],
    evidence: 'Async pain-record submission (since 2026-06-11); default-off until orchestrator exists',
    decided: '2026-08-27',
    graduationCriteria: 'Background orchestrator shipped and validated',
    retirementCriteria: 'Async path abandoned (orchestrator descoped) — delete CLI path + flag',
  },
  diagnostician_core_grounding: {
    decision: 'KEEP_QUIET',
    consumers: ['principles-core/src/runtime/internaliz*/diagnostician prompt builders'],
    evidence: 'Core principle grounding in diagnostician prompt (Arm 2, since 2026-06-11); default-on',
    decided: '2026-08-27',
    graduationCriteria: 'Stable prompt feature; promotion to core optional',
    retirementCriteria: 'Prompt design drops grounding block',
  },
  diagnostician_split_pipeline: {
    decision: 'KEEP_QUIET',
    consumers: ['pd-cli/src/commands/diagnose.ts', 'pd-cli/src/commands/pain-retry.ts'],
    evidence: '3-stage split diagnostician (RootCause→Distiller→Router, since 2026-06-11); default-on',
    decided: '2026-08-27',
    graduationCriteria: 'Split pipeline is the operating default; promotion to core optional',
    retirementCriteria: 'Pipeline re-merged or diagnostician redesigned',
  },
  diagnostician_llm_degradation: {
    decision: 'GRADUATE',
    consumers: ['pd-cli/src/commands/diagnose.ts', 'principles-core diagnostician retry policy'],
    evidence: 'ADR-0019 graceful rate-limit degradation; graduated default-on PRI-571 (2026-08-24) after validation',
    decided: '2026-08-24',
    graduationCriteria: 'MET — PRI-571 graduation executed 2026-08-24',
    retirementCriteria: 'Flag-off legacy hard-fail branch deleted after stability window; flag then collapses to always-on',
  },
  l2_dreamer: {
    decision: 'KEEP_QUIET',
    consumers: ['openclaw-plugin/src/service/internaliz* dreamer runner', 'pd-cli runtime-adapter resolution'],
    evidence: 'PRI-419 L2 multi-turn agent loop for dreamer (since 2026-06-16); default-off, zero-migration rollback',
    decided: '2026-08-27',
    graduationCriteria: 'L2 loop quality validated over one-shot baseline on dogfood artifacts',
    retirementCriteria: 'Agent-loop direction abandoned for dreamer runner',
  },
  intent_engineering: {
    decision: 'KEEP_QUIET',
    consumers: [
      'openclaw-plugin/src/core/intent-doc-read* (safeReadIntentDoc flag-first read)',
      'openclaw-plugin/src/hooks/prompt.ts (INTENT friction block injection)',
      'openclaw-plugin/src/hooks/pain.ts + src/commands/pain.ts (Pain ingress passes the plugin reader into Stage A)',
      'host-runtime/src/intent-doc-reader.ts (neutral host reader — PRI-1229; consumed by pd-cli pain-record / diagnose / pain-retry, governance-signal-admission, host-runtime diagnostician-auto-run, codex-adapter + workbuddy-adapter workspace workers)',
      'principles-core diag-rootcause-runner (Stage A snapshot capture + prompt injection)',
      'principles-core formation-context (projectDiagnosisOutput / stripStrategicIntentFromFormationContext)',
      'principles-core dreamer-runner (predecessorOutput strategic strip when off)',
      'principles-core philosopher-runner (diagnosisArtifact strategic strip when off)',
      'principles-core scribe-runner (V2 assembly AND formation-context strategic strip when off)',
      'principles-core config/pd-config-feature-flags (isIntentAnchoringEnabled — the single predicate)',
      'pd-console/src/server/models/IntentPageModel.ts (Intent console surface)',
      'pd-console/src/server/routes/intent-decisions.ts (Intent Decision API flag gate)',
      'pd-cli intent command family + diagnosis entry points',
    ],
    evidence: 'PRI-465 INTENT.md-grounded constructive friction (since 2026-06-25); default-off. Unification (2026-11-15): the flag owns the WHOLE anchoring chain — Stage A snapshot capture, Dreamer predecessor output, Philosopher diagnosis artifact, Scribe formation context and V2 assembly all read the same isIntentAnchoringEnabled predicate. Flag off keeps persisted snapshots untouched and preserves root cause / pain / evidence / dreamer proposals. B-phase (2026-11-16, PRI-1229~1233): every production entry now passes a reader — OpenClaw hooks/commands keep the plugin reader; CLI pain record / diagnose / pain retry and host-runtime governance admission use the neutral host-runtime reader bound to the entry-provided effectiveConfig.',
    decided: '2026-08-27',
    graduationCriteria: 'Intent friction validated as owner-valued in dogfood workspace',
    retirementCriteria: 'INTENT.md direction descoped by owner',
  },
  rulecode_context_v2: {
    decision: 'GRADUATE',
    consumers: ['openclaw-plugin/src/hooks/gate.ts (buildRuleContextIfEnabled, legacy route)', 'openclaw-plugin/src/index.ts (shared-route ruleContextProvider)', 'openclaw-plugin/src/core/rule-host.ts (suspended_by_flag)', 'principles-core activation/writers/rule-host-writer.ts (canActivate v2 gate)', 'pd-cli runtime-internalization-run-rulehost (contextMode decision)', 'pd-cli runtime-activation (suspended_by_flag status)', 'pd-console ActivationsConsoleModel (suspended_by_flag status)', 'codex-adapter pd-hook (structured-unsupported warning; v2 rules suspended)'],
    evidence: 'PRI-780 Runtime Governance Context convergence — graduated to default-on 2026-09-13 per SPEC v2 + ADR 2026-06-28 amendment; real trajectory→assembler→RuleHostInput→decision chain verified; Codex structured-unsupported declaration landed before the flip (sequencing precondition)',
    decided: '2026-09-13',
    graduationCriteria: 'Executed: graduated to default-on 2026-09-13 (PRI-780). Every phase the original PRI-479 ADR anticipated had landed (schema+validators, trajectory assembler, both-route injection, activation/evaluation gating) and PRI-758 proved action-only rules cannot express complex principles',
    retirementCriteria: 'Context assembly becomes an unconditional part of the RuleHost contract (quiet flag entry removed) once the migration window closes and no workspace needs the config kill switch',
  },
  failed_tasks_observability: {
    decision: 'KEEP_QUIET',
    consumers: ['pd-console/src/server/routes/failed-task*', 'pd-console Failed Tasks page'],
    evidence: 'Task 7 failed-task list/view (since 2026-07-04); default-on for out-of-box operator value',
    decided: '2026-08-27',
    graduationCriteria: 'Already the default experience; promotion to core optional',
    retirementCriteria: 'Failed-task surface redesigned (flag collapses into new surface)',
  },
  evaluator_artificer_repair_loop: {
    decision: 'KEEP_QUIET',
    // PRI-779 reality sync: the former 'openclaw-plugin/src/service/auto-consume*'
    // glob no longer resolves (file renamed/moved). Verified executable reads
    // (both `isFeatureEnabled(flags, 'evaluator_artificer_repair_loop')`):
    // host-runtime/src/internalization-consumer-governance.ts:160 and
    // pd-cli/src/services/rulehost-pipeline-runner.ts:693.
    consumers: ['host-runtime/src/internalization-consumer-governance.ts', 'pd-cli/src/services/rulehost-pipeline-runner.ts'],
    evidence: 'PRI-509/P0-D repair loop; MVP_CORE_LOOP_CONTRACT INV-02 (needs_revision out-edge); production-wired since 2026-08-18; default-on',
    decided: '2026-08-27',
    graduationCriteria: 'INV-02 liveness depends on it — promotion to core warranted',
    retirementCriteria: 'Repair loop becomes unconditional part of the consumer contract',
  },
  artificer_output_retry: {
    decision: 'GRADUATE',
    consumers: ['openclaw-plugin internaliz* artificer runner', 'pd-cli rulehost-pipeline runner'],
    evidence: 'Flag graduated to default-on 2026-08-29 (PRI-621). Live 2026-08-28 evidence: 5/6 internalization chains dead-ended at artificer output_invalid (permanent, no retry) while dreamer recovered from the SAME error category via the base retry policy (task 48371236 dreamer: attempt 1 output_invalid → attempt 2 succeeded); Codex E2E Issue 2 (2026-08-20) originally validated the retry semantics. Retry is bounded by task.maxAttempts=3, so real failures still surface.',
    decided: '2026-08-29',
    graduationCriteria: 'Executed: retry improves completion without masking real failures — dreamer same-category self-heal observed live; artificer chains recover instead of dead-ending (PRI-621 recovery plan)',
    retirementCriteria: 'Codex host output contract fixed upstream (submit_rulecode reliable) — retry unnecessary',
  },
  // artifact_summary_redundancy / context_manifest_budget / progressive_evaluator:
  // RETIRED 2026-09-18 (PRI-819 R-06, Owner decision). The dormant
  // progressive-disclosure design never graduated; the runtime readers and
  // gated Layer 0/1/2 branches were deleted in the same change. Flags moved to
  // `gone` tombstones in feature-flag-contract.ts. Gone flags carry no
  // lifecycle entry (terminal state, enforced by feature-flag-lifecycle.test).
  prompt_full_pipeline: {
    decision: 'KEEP_QUIET',
    consumers: ['principles-core intake-to-internalization-bridge seeding (pipelineMode)', 'host-runtime governance-signal-admission', 'openclaw-plugin hooks/pain', 'pd-console settings toggle (PATCH /api/v1/config/features)'],
    evidence: 'PRI-720 Owner directive 2026-09-15: channel-aware DAG is the default topology (prompt/defer skip the RuleCode sub-chain); this flag is the Owner-required escape hatch forcing newly seeded prompt chains through the full legacy pipeline for test scenarios and explicit full-pipeline runs. Default-off keeps standard topology; per-chain seed-time application means toggling never reinterprets in-flight chains.',
    decided: '2026-09-15',
    graduationCriteria: 'Not a graduation candidate — it is a permanent Owner control surface (like a rollback lever), not an unfinished feature; stays quiet by design',
    retirementCriteria: 'Only if the full-pipeline path is retired entirely (Owner decision); otherwise permanent',
  },
  principle_receipt_block_copy: {
    decision: 'GRADUATE',
    consumers: ['openclaw-plugin/src/hooks/gate-block-helper.ts (block copy)'],
    evidence: 'PRI-530 enriched block copy; graduated default-on PRI-571 (2026-08-24)',
    decided: '2026-08-24',
    graduationCriteria: 'MET — PRI-571 graduation executed 2026-08-24',
    retirementCriteria: 'Generic-template branch deleted after stability window; flag collapses to enriched copy',
  },
  principle_receipt_ledger: {
    decision: 'GRADUATE',
    consumers: ['openclaw-plugin ledger writers', 'host-runtime product-telemetry milestone readers'],
    evidence: 'PRI-531 durable application history; graduated default-on PRI-571 (2026-08-24)',
    decided: '2026-08-24',
    graduationCriteria: 'MET — PRI-571 graduation executed 2026-08-24',
    retirementCriteria: 'Ledger becomes unconditional durability contract; flag-off branch removed',
  },
  principle_receipt_self_report: {
    decision: 'KEEP_QUIET',
    consumers: ['openclaw-plugin/src/core/principle-applica* (self-report capture)', 'host-runtime active-principle-prompt*'],
    evidence: 'PRI-532 P1-a agent self-report 📌 line (since 2026-08-16); default-off pending agent-compliance validation',
    decided: '2026-08-27',
    graduationCriteria: 'Self-report line proven reliable across hosts (agents actually append 📌 when behavior changes)',
    retirementCriteria: 'Self-report mechanism abandoned (ledger covers evidence need)',
  },
  principle_governance_projection_v2: {
    decision: 'GRADUATE',
    consumers: ['pd-console/src/server/routes/principles* (per-principle projection)'],
    evidence: 'PRI-549 read-only governance projection; graduated default-on PRI-571 (2026-08-24)',
    decided: '2026-08-24',
    graduationCriteria: 'MET — PRI-571 graduation executed 2026-08-24',
    retirementCriteria: 'Pre-projection detail view branch deleted; projection becomes the only view',
  },
  failed_task_recovery_console: {
    decision: 'KEEP_QUIET',
    consumers: ['pd-console/src/server/routes/failed-task* recover endpoint', 'pd-console Failed Tasks recovery button'],
    evidence: 'Governance Recovery Actions v1; owner decision default-on (2026-08-24); flag-off = read-only console',
    decided: '2026-08-24',
    graduationCriteria: 'Recovery actions validated without misuse on live workspace',
    retirementCriteria: 'Recovery becomes core console capability (flag collapses)',
  },
  pain_diagnosis_persistence: {
    decision: 'KEEP_QUIET',
    consumers: ['principles-core diagnostician stage-A prompt', 'PainSignalBridge persistence'],
    evidence: 'Pain diagnosis persistence (since 2026-08-23, PR #1389); default-off pending review merge + validation',
    decided: '2026-08-27',
    graduationCriteria: 'Root-cause attribution proven accurate in dogfood pain diagnoses',
    retirementCriteria: 'Attribution persistence direction descoped',
  },
  openclaw_diagnostician_consumer: {
    decision: 'KEEP_QUIET',
    consumers: ['pd openclaw worker --once consumer cycle (Service-Host-driven)', 'host-runtime runPendingDiagnosticianOnce'],
    evidence: 'SPEC-PD-AGENT-PAIN-INGRESS-001 v0.8 §8.4: L3 automatic diagnosis is the default escalation path; shipped default-on because the pre-feature behaviour had NO automatic diagnosis at all, so enabling cannot regress an existing flow. Flag-off degrades to L2 (Console request-driven) with tasks left pending, never dropped.',
    decided: '2026-11-11',
    graduationCriteria: 'Real OpenClaw workspace evidence: at least one pain submitted via pd_submit_pain is automatically diagnosed by the consumer tick (T36 served with a real task transition, not only the reason string) — only then promote to GRADUATE',
    retirementCriteria: 'L3 automatic diagnosis is removed from the product, or the ladder becomes fully request-driven',
  },
  governance_experience_v1: {
    decision: 'GRADUATE',
    consumers: ['pd-console/src/server/routes/governance* experience endpoint', 'pd-console Focus page'],
    evidence: 'Governance Experience Snapshot v1.5.1 (PRI-584~587, PR #1409 merged); validated on live workspace 2026-08-29 (action-0): flag probe true with user_config, endpoint 200 returning real snapshot (ownerIdentityConfiguration=missing, rulecode_owner_decision=blocked/owner_identity_missing with nextAction configure_owner); explains-only design (ERR-102 guard)',
    decided: '2026-08-29',
    graduationCriteria: 'MET — graduated default-on 2026-08-29 after live-workspace validation (flag probe true, endpoint 200 + real snapshot)',
    retirementCriteria: 'Legacy Focus view deleted (snapshot becomes the only experience) or feature descoped',
  },
  anonymous_product_telemetry: {
    decision: 'KEEP_QUIET',
    consumers: ['host-runtime/src/product-telemetry/service*', 'pd-cli/src/commands/telemetry.ts'],
    evidence: 'Anonymous Product Telemetry v1 (PRI-595~603, PR #1419 merged); maintainer release gate, default-off; export also requires explicit consent',
    decided: '2026-08-27',
    graduationCriteria: 'Maintainer flips release gate after dogfood period (consent UX + data quality validated)',
    retirementCriteria: 'Telemetry program cancelled — delete exporter + flag',
  },
  codex_conversation_ingestion: {
    decision: 'KEEP_QUIET',
    consumers: ['codex-adapter/src/pd-hook.ts ingestion gate', 'codex-adapter/src/ingestion/*', 'host-runtime/src/governance-observation-store.ts'],
    evidence: 'Codex Governance Closure Slice A (PRI-622; SPEC rev 2 §17, Owner MVP exception ADR-0020 §11 / G0 decision package APPROVED 2026-08-29); default-off opt-in, privacy boundary = flag-off means zero transcript filesystem reads (test-spied)',
    decided: '2026-08-29',
    graduationCriteria: 'Slices A–D complete + R1 consent UX verified on installed path + opt-in dogfood release with no privacy/lineage P1 + explicit Owner default-on decision (SPEC §17)',
    retirementCriteria: 'Codex conversation ingestion descoped, or graduated and observability confirms stable default-on (flag collapses into host.codex contract)',
  },
  workbuddy_conversation_ingestion: {
    decision: 'KEEP_QUIET',
    consumers: ['workbuddy-adapter/src/pd-hook.ts', 'workbuddy-adapter/src/ingestion/ingestion.ts', 'workbuddy-adapter/src/worker/workspace-worker.ts'],
    evidence: 'PRI-1171 P2 unified trajectory ingestion (decoder in PR #2534, wiring in tickets ⑤/⑥); default-off opt-in; three gates = host.workbuddy + this flag + granted v3 consent record; flag-off means zero transcript filesystem reads (port-spy invariant)',
    decided: '2026-11-11',
    graduationCriteria: 'End-to-end evidence that WorkBuddy observations reach governance_observations with real Owner utterances, consent UX verified on installed path, no privacy/lineage P1, and an explicit Owner default-on decision',
    retirementCriteria: 'WorkBuddy conversation ingestion descoped, or graduated and observability confirms stable default-on (flag collapses into host.workbuddy contract)',
  },
  host_identity_minimal_metadata: {
    decision: 'KEEP_QUIET',
    consumers: ['pd-mcp-server/src/submit-assembly.ts prebind authorization gate', 'codex-adapter/src/ingestion/pain-receipt-fallback.ts receipt fallback authorization gate'],
    evidence: 'PRI-1274 B1 (SPEC-PD-FEEDBACK-RESILIENCE-001 v0.7 §G2): the one-time Workspace-level minimal identity-metadata disclosure/authorization, deliberately SEPARATE from codex_conversation_ingestion and automatic_pain_submission; default-off = submissions stay legally unbound (blocked_by_consent) and no identity metadata is persisted from _meta prebind or the PostToolUse receipt fallback',
    decided: '2026-11-21',
    graduationCriteria: 'B1 T1/T2 acceptance green on an isolated install with the flag enabled plus revoked-path evidence; Owner default-on decision after dogfooding confirms the metadata-only scope holds (no content persisted)',
    retirementCriteria: 'Identity prebind becomes an unconditional part of the pd_submit_pain contract (Owner decides the disclosure step adds no safety), or the B1 binding design is replaced',
  },
  workbuddy_live_keyword_pain: {
    decision: 'KEEP_QUIET',
    consumers: ['workbuddy-adapter/src/pd-hook.ts', 'host-runtime/src/governance-signal-admission.ts'],
    evidence: 'SPEC-PD-CROSS-HOST-KEYWORD-PAIN-001 P0; Owner opt-in; live current user only; no transcript reads. 2026-11-05 audit: WorkBuddy ingress has no persisted observation writer, so automatic candidates always end as observation_only (never a Pain row) — the capability is UNSUPPORTED in WorkBuddy; the explicit "PD记录痛苦：" prefix is the only intake.',
    decided: '2026-10-19',
    graduationCriteria: 'A persisted WorkBuddy observation writer + Live host E2E + latency + explicit Owner default-on decision',
    retirementCriteria: 'Feature removed or replaced with explicitly approved migration',
  },
  'host.workbuddy': {
    decision: 'KEEP_QUIET',
    consumers: ['workbuddy-adapter plugin hook entry (pd-hook wrapper)', 'workbuddy-adapter workspace/worker entrypoints'],
    evidence: 'WorkBuddy host adapter (SPEC workbuddy-host-adapter v0.3.0 OD-03, Owner startup authorization 2026-10-12); quiet default-off — install never enables; Phase 0 probes P01–P06 verified the real host contract (engine 2.161.0) before implementation',
    decided: '2026-10-12',
    graduationCriteria: 'Real-host governance loop E2E green on the installed path (injection/gate/evidence/approval/withdrawal) + regression of OpenClaw/Codex + explicit Owner default-on decision',
    retirementCriteria: 'WorkBuddy host descoped, or graduated to core (mirrors host.codex contract after default-on decision)',
  },
  'host.workbuddy.adaptive_activation': {
    decision: 'KEEP_QUIET',
    consumers: ['workbuddy-adapter/src/pd-hook.ts'],
    evidence: 'PRI-1105: WorkBuddy UserPromptSubmit uses the shared Native-gap selector only with a native generation_id.',
    decided: '2026-11-12',
    graduationCriteria: 'An approved native-host delivery and real scoring trial supports enabling this host.',
    retirementCriteria: 'Retire the flag if this host path is dropped or graduates.',
  },
  'host.openclaw.adaptive_activation': {
    decision: 'KEEP_QUIET',
    consumers: ['openclaw-plugin/src/index.ts'],
    evidence: 'PRI-1105: OpenClaw selection requires a current message with admission identity and preserves the existing fixed mapping.',
    decided: '2026-11-12',
    graduationCriteria: 'An approved native-host delivery and real scoring trial supports enabling this host.',
    retirementCriteria: 'Retire the flag if this host path is dropped or graduates.',
  },
  'host.codex.adaptive_activation': {
    decision: 'KEEP_QUIET',
    consumers: ['codex-adapter/src/pd-hook.ts', 'host-runtime/src/adaptive-priority-provider.ts'],
    evidence: 'PRI-1170 (parent PRI-1105): independent quiet flag for the Codex UserPromptSubmit Adaptive Activation. Default OFF and independent of host.codex — flag-off is byte-identical Native output with ZERO selection requests (proven through the real hook entry in packages/codex-adapter/tests/pd-hook-adaptive.test.ts). PRI-1122 live batch: rollback passed; selection value undetermined.',
    decided: '2026-11-10',
    graduationCriteria: 'An approved small-batch run card shows the frozen protocol completes inside 10 s with the right assembly outcome, then an explicit Owner default-on decision',
    retirementCriteria: 'Adaptive Activation descoped for Codex, or graduated into the host.codex contract (flag collapses into the existing host flag)',
  },
};
