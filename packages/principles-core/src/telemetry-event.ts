/**
 * TelemetryEvent schema for the Evolution SDK.
 *
 * TypeBox schema describing the shape of in-process evolution events.
 * The union below is the SINGLE registration authority for every event name
 * that flows through StoreEventEmitter: an unregistered name is silently
 * rewritten to `degradation_triggered` (ERR-060). scripts/check-telemetry-events.cjs
 * (verify:merge --strict since PRI-773) keeps this union two-way in sync with
 * the real emit sites — add a Type.Literal here in the same PR that adds the
 * emit call.
 */
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

// ---------------------------------------------------------------------------
// Event Type Union
// ---------------------------------------------------------------------------

/**
 * Telemetry event types (361 registered names after the PRI-773 catch-up —
 * see the family comments inside the union for per-family provenance).
 *
 * Historical note: the original D-07/D-08 design covered only 3 core events
 * (pain_detected / principle_candidate_created / principle_promoted) plus a
 * diagnostician_* monolith family; those were pruned in PRI-773 after their
 * emit sites disappeared (the live surface is the per-runner prefixed
 * families registered below).
 *
 * M2 state transition events (task/run lifecycle):
 * - lease_acquired, lease_released, lease_renewed, lease_expired
 * - task_retried, task_failed, task_succeeded
 * - run_completed
 *
 * M3 degradation events:
 * - degradation_triggered — graceful degradation fallback activated
 *
 * M6 runtime adapter events:
 * - runtime_adapter_selected — runtime adapter selected for invocation (pd diagnose TELE-01)
 * - runtime_invocation_started — runtime invocation started
 * - runtime_invocation_succeeded — runtime invocation succeeded
 * - runtime_invocation_failed — runtime invocation failed
 * - output_repair_attempted — PRI-71 schema repair attempted (bounded by maxRepairAttempts)
 * - output_extraction_failed — JSON extraction from LLM response failed (no parseable JSON found)
 * - output_schema_invalid — PRI-200 schema validation failed (before repair)
 * - output_repair_exhausted — PRI-200 repair loop exhausted, output still invalid
 * - output_path_chosen / output_path_fallback — PRI-271 weak-model output path
 * - llm_max_tokens_downshift — PRI-1011 output budget halved after a provider
 *   rejected it, so the retry goes out with a smaller budget
 */
export const TelemetryEventType = Type.Union([
  // M2: Task/Run state transition events
  Type.Literal('lease_acquired'),
  Type.Literal('lease_released'),
  Type.Literal('lease_renewed'),
  Type.Literal('lease_expired'),
  // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §5.2/§5.3 — heartbeat and
  // fencing observability. A lost lease and a rejected stale commit must be
  // countable, never inferred from absence of events.
  Type.Literal('lease_renewal_failed'),
  Type.Literal('lease_ownership_lost'),
  Type.Literal('stale_commit_rejected'),
  Type.Literal('execution_timing_resolved'),
  // SPEC-PD-PIPELINE-RELIABILITY-AND-EFFICIENCY-001 §6.2 — prompt projection
  // and budget refusal, so "why did this stage see less context" is answerable.
  Type.Literal('context_projection_applied'),
  Type.Literal('context_budget_exceeded'),
  Type.Literal('task_retried'),
  Type.Literal('task_failed'),
  Type.Literal('task_needs_human_review'),
  Type.Literal('task_succeeded'),
  Type.Literal('run_completed'),
// M3: Degradation events
  Type.Literal('degradation_triggered'),
  // M4: Diagnostician runner events — the monolithic diagnostician_* family
  // was pruned in PRI-773 (zero emit sites since the PRI-625 split pipeline;
  // the live surface is the prefixed diag_router_/diag_distiller_/diag_rootcause_
  // families registered in the PRI-773 catch-up block below).
  Type.Literal('diag_router_invariant_override'),
  // (PRI-371 core-grounding and M5 artifact-commit events were pruned in
  // PRI-773 together with the diagnostician_* monolith family above.)
  // M6: Runtime adapter events
  Type.Literal('runtime_adapter_selected'),
  Type.Literal('runtime_invocation_started'),
  Type.Literal('runtime_invocation_succeeded'),
  Type.Literal('runtime_invocation_failed'),
  Type.Literal('output_repair_attempted'),
  Type.Literal('output_extraction_failed'),
  Type.Literal('output_schema_invalid'),
  Type.Literal('output_repair_exhausted'),
  // PRI-271: Weak-model output path events
  Type.Literal('output_path_chosen'),
  Type.Literal('output_path_fallback'),
  // PRI-1011: provider rejected the requested output budget; the retry downshifts
  Type.Literal('llm_max_tokens_downshift'),
  // (context_budget_trimmed pruned in PRI-1338: its only emit site was the
  // ArtificerL2Adapter model-window trimmer, deleted with the free-code
  // generation path in task 21.2.)
  // PRI-67: Dreamer runner events
  Type.Literal('dreamer_task_leased'),
  Type.Literal('dreamer_context_built'),
  Type.Literal('dreamer_run_started'),
  Type.Literal('dreamer_run_failed'),
  Type.Literal('dreamer_output_invalid'),
  Type.Literal('dreamer_output_validated'),
  Type.Literal('dreamer_task_succeeded'),
  Type.Literal('dreamer_task_retried'),
  Type.Literal('dreamer_task_failed'),
  Type.Literal('dreamer_candidate_generated'),
  Type.Literal('dreamer_cancel_run_failed'),
  Type.Literal('dreamer_output_extraction_failed'),
  Type.Literal('dreamer_mark_succeeded_failed'),
  Type.Literal('dreamer_update_output_failed'),
  Type.Literal('dreamer_raw_output_snapshot_failed'),
  Type.Literal('dreamer_context_partial'),
  Type.Literal('dreamer_focused_recommendation_unavailable'),
  Type.Literal('dreamer_mark_failed_error'),
  Type.Literal('dreamer_mark_retry_error'),
  // PRI-new: Philosopher runner events (BasePeerRunner migration)
  Type.Literal('philosopher_task_leased'),
  Type.Literal('philosopher_context_built'),
  Type.Literal('philosopher_run_started'),
  Type.Literal('philosopher_run_failed'),
  Type.Literal('philosopher_output_invalid'),
  Type.Literal('philosopher_output_validated'),
  Type.Literal('philosopher_task_succeeded'),
  Type.Literal('philosopher_task_retried'),
  Type.Literal('philosopher_task_failed'),
  Type.Literal('philosopher_principle_candidate_generated'),
  Type.Literal('philosopher_cancel_run_failed'),
  Type.Literal('philosopher_mark_succeeded_failed'),
  Type.Literal('philosopher_update_output_failed'),
  Type.Literal('philosopher_raw_output_snapshot_failed'),
  Type.Literal('philosopher_dependency_not_succeeded'),
  Type.Literal('philosopher_lineage_resolve_failed'),
  Type.Literal('philosopher_lineage_partial'),
  Type.Literal('philosopher_artifact_write_failed'),
  Type.Literal('philosopher_wrong_task_kind'),
  Type.Literal('philosopher_output_extraction_failed'),
  Type.Literal('philosopher_mark_failed_error'),
  Type.Literal('philosopher_mark_retry_error'),
  // PRI-1216 (SIA v1.2): Philosopher diagnosis dependency + Scribe V2 assembly.
  Type.Literal('philosopher_diagnosis_unavailable'),
  Type.Literal('scribe_strategic_contract_assembled'),
  Type.Literal('scribe_strategic_contract_override'),
  // PRI-1215 (SIA v1.2): Stage A IntentSnapshot capture/persistence signals.
  Type.Literal('diag_rootcause_intent_hash_mismatch'),
  Type.Literal('diag_rootcause_intent_snapshot_capture_incomplete'),
  Type.Literal('diag_rootcause_intent_snapshot_cas_conflict'),
  Type.Literal('diag_rootcause_intent_snapshot_truncated'),
  // PRI-1215 (Intent Unification 2026-11-15): effective-section trust boundary.
  // A template / TODO section is not Owner intent, so these three signals make
  // the refusal observable instead of a silent strategic downgrade.
  Type.Literal('diag_rootcause_intent_doc_template_only'),
  Type.Literal('diag_rootcause_intent_sections_rejected'),
  Type.Literal('diag_rootcause_intent_tension_dropped_no_valid_sections'),
  // PRI-302: Artificer runner events (BasePeerRunner migration)
  Type.Literal('artificer_task_leased'),
  Type.Literal('artificer_context_built'),
  Type.Literal('artificer_run_started'),
  Type.Literal('artificer_run_failed'),
  Type.Literal('artificer_output_invalid'),
  Type.Literal('artificer_output_validated'),
  Type.Literal('artificer_task_succeeded'),
  Type.Literal('artificer_task_retried'),
  Type.Literal('artificer_task_failed'),
  Type.Literal('artificer_implementation_plan_generated'),
  Type.Literal('artificer_cancel_run_failed'),
  Type.Literal('artificer_mark_succeeded_failed'),
  Type.Literal('artificer_update_output_failed'),
  Type.Literal('artificer_raw_output_snapshot_failed'),
  Type.Literal('artificer_dependency_not_succeeded'),
  Type.Literal('artificer_lineage_resolve_failed'),
  Type.Literal('artificer_lineage_partial'),
  Type.Literal('artificer_artifact_write_failed'),
  Type.Literal('artificer_wrong_task_kind'),
  Type.Literal('artificer_output_extraction_failed'),
  Type.Literal('artificer_mark_failed_error'),
  Type.Literal('artificer_mark_retry_error'),
  // SPEC-PD-RULE-POLICY-001 task 27: policy_refiner runner events (BasePeerRunner family).
  Type.Literal('policy_refiner_task_leased'),
  Type.Literal('policy_refiner_context_built'),
  Type.Literal('policy_refiner_run_started'),
  Type.Literal('policy_refiner_run_failed'),
  Type.Literal('policy_refiner_output_invalid'),
  Type.Literal('policy_refiner_output_validated'),
  Type.Literal('policy_refiner_task_succeeded'),
  Type.Literal('policy_refiner_task_retried'),
  Type.Literal('policy_refiner_task_failed'),
  Type.Literal('policy_refiner_cancel_run_failed'),
  Type.Literal('policy_refiner_update_output_failed'),
  Type.Literal('policy_refiner_raw_output_snapshot_failed'),
  Type.Literal('policy_refiner_wrong_task_kind'),
  Type.Literal('policy_refiner_output_extraction_failed'),
  Type.Literal('policy_refiner_mark_failed_error'),
  Type.Literal('policy_refiner_mark_retry_error'),
  Type.Literal('policy_refiner_input_payload_persist_failed'),
  Type.Literal('policy_refiner_agent_draft_insert_failed'),
  Type.Literal('policy_refiner_agent_draft_inserted'),
  Type.Literal('policy_refiner_diag_llm_rate_limit_degraded'),
  Type.Literal('policy_refiner_artifact_write_failed'),
  Type.Literal('policy_refiner_no_change'),
  Type.Literal('policy_refiner_candidate_written'),
  Type.Literal('policy_refiner_completed'),
  // Owner-brief module phase 1: owner_brief runner events (BasePeerRunner family, runnerName + underscore + suffix).
  Type.Literal('owner_brief_task_leased'),
  Type.Literal('owner_brief_context_built'),
  Type.Literal('owner_brief_run_started'),
  Type.Literal('owner_brief_run_failed'),
  Type.Literal('owner_brief_output_invalid'),
  Type.Literal('owner_brief_output_validated'),
  Type.Literal('owner_brief_task_failed'),
  Type.Literal('owner_brief_task_retried'),
  Type.Literal('owner_brief_cancel_run_failed'),
  Type.Literal('owner_brief_raw_output_snapshot_failed'),
  Type.Literal('owner_brief_wrong_task_kind'),
  Type.Literal('owner_brief_output_extraction_failed'),
  Type.Literal('owner_brief_mark_failed_error'),
  Type.Literal('owner_brief_mark_retry_error'),
  Type.Literal('owner_brief_input_payload_persist_failed'),
  Type.Literal('owner_brief_agent_draft_insert_failed'),
  Type.Literal('owner_brief_agent_draft_inserted'),
  Type.Literal('owner_brief_diag_llm_rate_limit_degraded'),
  Type.Literal('owner_brief_task_succeeded'),
  Type.Literal('owner_brief_update_output_failed'),
  Type.Literal('owner_brief_artifact_write_failed'),
  Type.Literal('owner_brief_templated_fallback'),
  Type.Literal('owner_brief_rewrite_requested'),
  Type.Literal('owner_brief_retry_requested'),
  // PRI-982 (SPEC-PD-IAER-001 FR-02/FR-08): consumer-side evidence preflight.
  // readiness_checked records every gate verdict (payload carries the stable
  // FR-04 reasonCode / evidenceHash); blocked_on_owner_evidence carries the
  // Owner-recovery evidence for a task that just entered needs_human_review.
  Type.Literal('artificer_evidence_readiness_checked'),
  Type.Literal('artificer_blocked_on_owner_evidence'),
  // SPEC-RULECODE-QUALITY-001 A1 (PRI-995): consumer-side intent-basis
  // preflight. intent_basis_checked records every gate verdict (payload
  // carries the stable reasonCode + bounded detail); blocked_on_intent_basis
  // carries the review evidence for a task that just entered
  // needs_human_review on an intent/source-fault stop (never an Owner-fault
  // label for source faults).
  Type.Literal('artificer_intent_basis_checked'),
  Type.Literal('artificer_blocked_on_intent_basis'),
  // PRI-983 (SPEC-PD-IAER-001 FR-03/FR-06/FR-08): the authorized Owner
  // evidence operations — attach (selection persisted into pi_metadata, task
  // STAYS needs_human_review) and resume (digest-verified authority reset back
  // to pending). Payloads carry bounded references (revision / contentDigest /
  // previousAttemptCount / decidedBy), never raw trajectories (rc-8).
  Type.Literal('artificer_owner_evidence_attached'),
  Type.Literal('artificer_owner_evidence_resumed'),
  // PRI-302: Evaluator runner events (BasePeerRunner migration)
  Type.Literal('evaluator_task_leased'),
  Type.Literal('evaluator_context_built'),
  Type.Literal('evaluator_run_started'),
  Type.Literal('evaluator_run_failed'),
  Type.Literal('evaluator_output_invalid'),
  Type.Literal('evaluator_output_validated'),
  Type.Literal('evaluator_task_succeeded'),
  Type.Literal('evaluator_task_retried'),
  Type.Literal('evaluator_task_failed'),
  Type.Literal('evaluator_cancel_run_failed'),
  Type.Literal('evaluator_mark_succeeded_failed'),
  Type.Literal('evaluator_update_output_failed'),
  Type.Literal('evaluator_raw_output_snapshot_failed'),
  Type.Literal('evaluator_dependency_not_succeeded'),
  Type.Literal('evaluator_lineage_resolve_failed'),
  Type.Literal('evaluator_lineage_partial'),
  Type.Literal('evaluator_artifact_write_failed'),
  Type.Literal('evaluator_wrong_task_kind'),
  Type.Literal('evaluator_output_extraction_failed'),
  Type.Literal('evaluator_mark_failed_error'),
  Type.Literal('evaluator_mark_retry_error'),
  Type.Literal('evaluator_decision_recorded'),
  // PRI-302: Scribe runner events (BasePeerRunner migration)
  Type.Literal('scribe_task_leased'),
  Type.Literal('scribe_context_built'),
  Type.Literal('scribe_run_started'),
  Type.Literal('scribe_run_failed'),
  Type.Literal('scribe_output_invalid'),
  Type.Literal('scribe_output_validated'),
  Type.Literal('scribe_task_succeeded'),
  Type.Literal('scribe_task_retried'),
  Type.Literal('scribe_task_failed'),
  Type.Literal('scribe_principle_draft_generated'),
  // PRI-758/EP002-R3: scribe normalized a string-encoded intentContract carrier
  // before validation (glm-5.3-flash structured-output path evidence).
  Type.Literal('scribe_intent_contract_string_normalized'),
  Type.Literal('scribe_cancel_run_failed'),
  Type.Literal('scribe_mark_succeeded_failed'),
  Type.Literal('scribe_update_output_failed'),
  Type.Literal('scribe_raw_output_snapshot_failed'),
  // SPEC-PRI-1047: scribe consumed (or suppressed) the previous attempt's
  // validator rejections; anchoring material unavailable; success cleanup CAS.
  Type.Literal('scribe_prior_validator_errors_suppressed'),
  Type.Literal('scribe_anchor_material_unavailable'),
  Type.Literal('scribe_last_validator_errors_cleanup_conflict'),
  Type.Literal('scribe_dependency_not_succeeded'),
  Type.Literal('scribe_lineage_resolve_failed'),
  Type.Literal('scribe_lineage_partial'),
  Type.Literal('scribe_artifact_write_failed'),
  Type.Literal('scribe_wrong_task_kind'),
  Type.Literal('scribe_output_extraction_failed'),
  Type.Literal('scribe_mark_failed_error'),
  Type.Literal('scribe_mark_retry_error'),
  // PR #1856 (I2): ScribeRunner resolves the ledger principle identity through
  // the real chain (scribe → dreamer artifact → dreamer task seed candidateId →
  // ledger.listForCandidate) and stamps it at write time. Stamping is fail-soft,
  // so both non-stamp outcomes are observable events (ERR-060: never silently
  // dropped) — a failed ledger read and an unresolvable/ambiguous chain.
  Type.Literal('scribe_identity_stamp_failed'),
  Type.Literal('scribe_identity_stamp_skipped'),
  Type.Literal('scribe_identity_preflight_blocked'),
  // PRI-911A (I1+I3 writer boundary): EvaluatorRunner carries the bearer
  // principle's identity onto the RULE artifact. The carry is now a verified
  // stamp — success is recorded, and every refusal reports a SPEC §6.4 reason
  // (missing_identity / non_canonical_identity / invalid_identity /
  // identity_source_unavailable [PRI-915: unreadable ledger, transient — not
  // drift]) instead of falling back to a principleDraft title.
  Type.Literal('evaluator_identity_stamp_success'),
  Type.Literal('evaluator_identity_stamp_failed'),
  // PRI-911A: DreamerRunner refuses to propagate an LLM-asserted
  // `sourcePrincipleId` into the identity column. Only a Historical Core
  // Principle id (`T-NN`) can reach that point — the fabricated-id strip removes
  // everything else — and it is a registry entry, not a ledger identity. Not a
  // degradation: the value still rides in contentJson for display.
  Type.Literal('dreamer_identity_assertion_not_carried'),
  // PRI-846 review round: scribe-side formation resolver vocabulary (the same
  // consumer-forwarded resolver names as the evaluator_formation_* block —
  // this closes the pre-existing PRI-838 registration gap for the first
  // resolver consumer).
  Type.Literal('scribe_formation_context_failed'),
  Type.Literal('scribe_formation_context_invalid'),
  Type.Literal('scribe_formation_context_resolved'),
  Type.Literal('scribe_formation_context_skipped'),
  Type.Literal('scribe_formation_dreamer_artifact_missing'),
  // PRI-419: Dreamer L2 multi-turn agent loop telemetry.
  // - dreamer_l2_turn: emitted per tool-execution turn inside the L2 loop
  // - dreamer_l2_complete: emitted when the loop finishes (turnCount, toolsInvoked, usedFallback, retryCount)
  // - dreamer_l2_fallback_to_l1: emitted when L2 exhausts retries and falls back to L1 one-shot (PRI-420)
  Type.Literal('dreamer_l2_turn'),
  Type.Literal('dreamer_l2_complete'),
  Type.Literal('dreamer_l2_fallback_to_l1'),
  // (artificer_l2_attempt pruned in PRI-773: legacy write-test-fix loop event,
  // zero emit sites since PRI-439 replaced the loop.)
  // (artificer_l2_turn / artificer_l2_complete pruned in PRI-1338: the L2 agent
  // loop was the free-code generation path, physically deleted in task 21.2.)
  // PRI-634 PR-A: repair-round deterministic replay evidence resolution
  // (read-only, by reference, from the source Evaluator artifact).
  // - artificer_repair_replay_evidence_resolved: evidence block built
  //   (payload: sourceEvaluatorArtifactId, failedCaseCount, truncated).
  // - artificer_repair_replay_evidence_unavailable: diagnosticReplay says
  //   FAILED but the durable evidence cannot be resolved — the repair round
  //   refuses to blind-retry and fails loud (payload: reason, detail).
  Type.Literal('artificer_repair_replay_evidence_resolved'),
  Type.Literal('artificer_repair_replay_evidence_unavailable'),
  // PRI-819 R-06: the Layer 1/2 context-resolution telemetry members
  // (<kind>_manifest_resolution_insufficient, <kind>_context_truncated,
  // <kind>_context_lineage_unavailable, <kind>_required_context_evidence_unresolved,
  // evaluator_stage2_required_evidence_unavailable,
  // evaluator_stage1_output_contract_violation) and the Layer 0
  // <kind>_artifact_summary_* members were removed together with their emit
  // sites when the dormant progressive-disclosure flags were retired.
  // Executable RuleCode adversarial replay telemetry was retired with the RuleCode chain.
  // PRI-1015: legacy V2 artifacts without the system Owner-pack stamp route
  // through bounded Artificer regeneration; prompt-channel code is ignored.
  Type.Literal('evaluator_prompt_code_artifact_ignored'),
  // PRI-1015: no current host semantic proof, so no Codex V2 compatibility stamp.
  // PRI-741: emitted when the host-name parity replay case is intentionally
  // not generated (no host semantic projection, author name already host-real,
  // no host tool with the author's canonical kind) with a structured reason.
  // PRI-634 R4: needs_revision diagnostic replay outcome (evidence only — the
  // verdict is never overridden). diagnostic_passed = the deterministic gate
  // passed despite needs_revision; diagnostic_failed = the replay ran but did
  // not fully pass (or could not produce a result).
  // PRI-634 PR-A: merged real trace case IDs must be unique before the sandbox
  // runs — a duplicate would silently overwrite evidence Maps. The approved
  // binding path turns this into a permanent fail via the R3 terminal-state
  // guard; the needs_revision diagnostic path records it observably.
  // PRI-427: Evaluator rule artifact assembly telemetry.
  // - evaluator_rule_assembled: emitted after a rule artifact is written AND
  //   marked validated (payload: artifactId, affectedTools, traceCaseCount).
  // - evaluator_rule_assembly_failed: emitted when assembly degrades (missing
  //   code/trace, write failure, validation-update failure) with a structured
  //   reason. Non-fatal — principle artifact is already written.
  Type.Literal('evaluator_rule_assembly_failed'),
  // PRI-1146: the router context receipt must be reconstructible after a
  // restart, which requires the exact invocation message to be persisted. The
  // peer runners emit these when that write fails, so evidence loss is never
  // silent (the run then fails loud).
  Type.Literal('artificer_input_payload_persist_failed'),
  Type.Literal('diag_distiller_input_payload_persist_failed'),
  Type.Literal('diag_rootcause_input_payload_persist_failed'),
  Type.Literal('diag_router_input_payload_persist_failed'),
  Type.Literal('dreamer_input_payload_persist_failed'),
  Type.Literal('evaluator_input_payload_persist_failed'),
  Type.Literal('philosopher_input_payload_persist_failed'),
  Type.Literal('scribe_input_payload_persist_failed'),
  // ── PRI-773 catch-up: register the remaining real emit surface. ──
  // Every name below has a live this.emitEvent/emitRolloutReviewerEvent/
  // eventType call site in principles-core (verified by
  // scripts/check-telemetry-events.cjs). Before this PR they were silently
  // rewritten to degradation_triggered (ERR-060).
  // Artificer runner (PRI-302 family, expanded surface)
  Type.Literal('artificer_agent_draft_insert_failed'),
  Type.Literal('artificer_agent_draft_inserted'),
  Type.Literal('artificer_diag_llm_rate_limit_degraded'),
  // (artificer_lineage_echo_corrected pruned in PRI-1338: the lineage echo gate
  // only ever ran for the free-code output shape; policy envelopes are
  // runner-assembled with no model-controllable lineage surface.)
  Type.Literal('artificer_no_dependencies'),
  Type.Literal('artificer_no_scribe_artifact'),
  Type.Literal('artificer_prior_validator_errors_suppressed'),
  // PRI-1338 (task 21.1): policy generation terminal/degradation signals.
  // - artificer_policy_generation_unsupported: task input cannot be expressed
  //   as a RulePolicyV2; the terminal outcome is needs_human_review, not a retry.
  // - artificer_policy_lineage_artifact_invalid: recovered policy artifact
  //   failed envelope validation; the success claim is refused and the runner
  //   re-executes against the current input.
  Type.Literal('artificer_policy_generation_unsupported'),
  Type.Literal('artificer_policy_lineage_artifact_invalid'),
  Type.Literal('artificer_scribe_dep_selected'),
  // Dreamer runner (expanded surface)
  Type.Literal('dreamer_agent_draft_insert_failed'),
  Type.Literal('dreamer_agent_draft_inserted'),
  Type.Literal('dreamer_artifact_write_failed'),
  Type.Literal('dreamer_diag_llm_rate_limit_degraded'),
  Type.Literal('dreamer_lineage_echo_corrected'),
  Type.Literal('dreamer_lineage_partial'),
  Type.Literal('dreamer_lineage_resolve_failed'),
  // PRI-675: the model self-declared `valid: false` and the runner overrode it
  // with the runtime truth. Kept observable so a model that persistently
  // disagrees with its own schema-valid output stays measurable.
  Type.Literal('dreamer_self_attested_valid_overridden'),
  Type.Literal('dreamer_wrong_task_kind'),
  // Philosopher runner (expanded surface)
  Type.Literal('philosopher_agent_draft_insert_failed'),
  Type.Literal('philosopher_agent_draft_inserted'),
  Type.Literal('philosopher_diag_llm_rate_limit_degraded'),
  Type.Literal('philosopher_lineage_echo_corrected'),
  // Scribe runner (expanded surface)
  Type.Literal('scribe_agent_draft_insert_failed'),
  Type.Literal('scribe_agent_draft_inserted'),
  Type.Literal('scribe_diag_llm_rate_limit_degraded'),
  Type.Literal('scribe_lineage_echo_corrected'),
  // Evaluator runner (expanded surface)
  Type.Literal('evaluator_agent_draft_insert_failed'),
  Type.Literal('evaluator_agent_draft_inserted'),
  Type.Literal('evaluator_artificer_dep_selected'),
  Type.Literal('evaluator_completion_intent_finalize_terminal'),
  Type.Literal('evaluator_completion_intent_read_failed'),
  Type.Literal('evaluator_completion_intent_resumed'),
  Type.Literal('evaluator_completion_intent_stale_epoch'),
  Type.Literal('evaluator_completion_intent_stale_input'),
  Type.Literal('evaluator_completion_mark_applied_failed'),
  Type.Literal('evaluator_completion_record_failed'),
  Type.Literal('evaluator_diag_llm_rate_limit_degraded'),
  // PRI-846 review round: the formation-context resolver forwards its closed
  // 5-name vocabulary through the consumer's emitEvent callback, composed as
  // `${runnerName}_${suffix}` at runtime. Registered so StoreEventEmitter no
  // longer rewrites them to degradation_triggered (ERR-060); the union guard
  // sees them via the checker's resolveFormationContext dynamic site.
  Type.Literal('evaluator_formation_context_failed'),
  Type.Literal('evaluator_formation_context_invalid'),
  Type.Literal('evaluator_formation_context_resolved'),
  Type.Literal('evaluator_formation_context_skipped'),
  Type.Literal('evaluator_formation_dreamer_artifact_missing'),
  // PRI-843: Principle↔Pain mismatch disposition selected (the marker concern
  // was honored and the completion routes to Owner review).
  Type.Literal('evaluator_governance_effect_principle_pain_mismatch_selected'),
  Type.Literal('evaluator_intent_contract_absent_on_principle'),
  Type.Literal('evaluator_lineage_echo_corrected'),
  Type.Literal('evaluator_lineage_integrity_violation'),
  Type.Literal('evaluator_no_artificer_artifact'),
  Type.Literal('evaluator_no_dependencies'),
  Type.Literal('evaluator_no_principle_bearer_found'),
  Type.Literal('evaluator_owner_resolution_applying'),
  // pipeline-prompt-capacity (Requirement 5): evaluator prompt size vs the
  // Effective_Cap, one event per assembled prompt (or per over-ceiling failure).
  Type.Literal('evaluator_prompt_size'),
  Type.Literal('evaluator_owner_resolution_rejected_by_policy'),
  Type.Literal('evaluator_owner_resolution_stale_input'),
  // PRI-861: the painReasonSummary echo degrades observably at rule assembly
  // (no dreamer lineage / no resolvable diagnosis summary) — the approval card
  // keeps its generic trigger reason (rc-9, never silent).
  Type.Literal('evaluator_previous_evaluation_context_degraded'),
  Type.Literal('evaluator_principle_bearer_ambiguous'),
  // PRI-644: a prior-attempt validator rejection record existed but failed
  // the freshness gate (stale attempt / no lease) — re-feed suppression stays
  // observable, never silent (rc-9).
  Type.Literal('evaluator_prior_validator_errors_suppressed'),
  Type.Literal('evaluator_repair_loop_idempotent_reuse'),
  Type.Literal('evaluator_repair_loop_lineage_missing'),
  Type.Literal('evaluator_repair_loop_mark_review_failed'),
  Type.Literal('evaluator_repair_loop_max_iterations'),
  Type.Literal('evaluator_repair_loop_seeder_missing'),
  Type.Literal('evaluator_repair_loop_seeding_refused'),
  Type.Literal('evaluator_repair_dependency_identity_refused'),
  Type.Literal('evaluator_repair_loop_test_out_of_scope'),
  Type.Literal('evaluator_repair_task_seed_failed'),
  Type.Literal('evaluator_repair_task_seeded'),
  Type.Literal('evaluator_rule_principle_id_resolve_failed'),
  Type.Literal('evaluator_scribe_artifact_not_principle'),
  Type.Literal('evaluator_scribe_artifact_unresolvable'),
  Type.Literal('evaluator_source_validation_update_failed'),
  Type.Literal('evaluator_source_validation_update_not_found'),
  Type.Literal('evaluator_task_needs_human_review'),
  // Diag router runner (PRI-625 split pipeline)
  Type.Literal('diag_router_agent_draft_insert_failed'),
  Type.Literal('diag_router_agent_draft_inserted'),
  Type.Literal('diag_router_artifact_commit_failed'),
  Type.Literal('diag_router_artifact_committed'),

  Type.Literal('diag_router_cancel_run_failed'),
  Type.Literal('diag_router_candidate_registered'),
  Type.Literal('diag_router_context_built'),
  Type.Literal('diag_router_diag_llm_rate_limit_degraded'),
  Type.Literal('diag_router_mark_failed_error'),
  Type.Literal('diag_router_mark_retry_error'),

  Type.Literal('diag_router_output_extraction_failed'),
  Type.Literal('diag_router_output_invalid'),
  Type.Literal('diag_router_output_validated'),
  // P1-3: a persisted lastValidatorErrors record existed but did not belong to
  // the immediately preceding attempt, so it was NOT injected into the prompt.
  Type.Literal('diag_router_prior_validator_errors_suppressed'),
  Type.Literal('diag_router_router_completed'),
  Type.Literal('diag_router_run_failed'),
  Type.Literal('diag_router_run_started'),
  Type.Literal('diag_router_task_failed'),
  Type.Literal('diag_router_task_leased'),
  Type.Literal('diag_router_task_retried'),
  Type.Literal('diag_router_task_succeeded'),
  // PRI-1146: the router's trusted canonical principle exposure could not be
  // proven this run — the receipt records typed unavailable (never a guess).
  Type.Literal('diag_router_trusted_context_unavailable'),
  Type.Literal('diag_router_update_output_failed'),
  Type.Literal('diag_router_raw_output_snapshot_failed'),
  Type.Literal('diag_router_wrong_task_kind'),
  // Diag distiller runner (PRI-625 split pipeline)
  Type.Literal('diag_distiller_agent_draft_insert_failed'),
  Type.Literal('diag_distiller_agent_draft_inserted'),
  Type.Literal('diag_distiller_artifact_write_failed'),
  Type.Literal('diag_distiller_cancel_run_failed'),
  Type.Literal('diag_distiller_context_built'),
  Type.Literal('diag_distiller_diag_llm_rate_limit_degraded'),
  Type.Literal('diag_distiller_distiller_completed'),
  Type.Literal('diag_distiller_lineage_integrity_violation'),
  Type.Literal('diag_distiller_lineage_partial'),
  Type.Literal('diag_distiller_lineage_resolve_failed'),
  Type.Literal('diag_distiller_mark_failed_error'),
  Type.Literal('diag_distiller_mark_retry_error'),
  Type.Literal('diag_distiller_mark_succeeded_failed'),
  Type.Literal('diag_distiller_output_extraction_failed'),
  Type.Literal('diag_distiller_output_invalid'),
  Type.Literal('diag_distiller_output_validated'),
  Type.Literal('diag_distiller_run_failed'),
  Type.Literal('diag_distiller_run_started'),
  Type.Literal('diag_distiller_task_failed'),
  Type.Literal('diag_distiller_task_leased'),
  Type.Literal('diag_distiller_task_retried'),
  Type.Literal('diag_distiller_task_succeeded'),
  Type.Literal('diag_distiller_update_output_failed'),
  Type.Literal('diag_distiller_raw_output_snapshot_failed'),
  Type.Literal('diag_distiller_wrong_task_kind'),
  // Diag rootcause runner (PRI-625 split pipeline)
  Type.Literal('diag_rootcause_agent_draft_insert_failed'),
  Type.Literal('diag_rootcause_agent_draft_inserted'),
  Type.Literal('diag_rootcause_artifact_write_failed'),
  Type.Literal('diag_rootcause_cancel_run_failed'),
  Type.Literal('diag_rootcause_context_built'),
  Type.Literal('diag_rootcause_diag_llm_rate_limit_degraded'),
  Type.Literal('diag_rootcause_intent_doc_read_failed'),
  Type.Literal('diag_rootcause_lineage_partial'),
  Type.Literal('diag_rootcause_lineage_resolve_failed'),
  Type.Literal('diag_rootcause_mark_failed_error'),
  Type.Literal('diag_rootcause_mark_retry_error'),
  Type.Literal('diag_rootcause_mark_succeeded_failed'),
  Type.Literal('diag_rootcause_output_extraction_failed'),
  Type.Literal('diag_rootcause_output_invalid'),
  Type.Literal('diag_rootcause_output_validated'),
  Type.Literal('diag_rootcause_rootcause_completed'),
  Type.Literal('diag_rootcause_run_failed'),
  Type.Literal('diag_rootcause_run_started'),
  Type.Literal('diag_rootcause_task_failed'),
  Type.Literal('diag_rootcause_task_leased'),
  Type.Literal('diag_rootcause_task_retried'),
  Type.Literal('diag_rootcause_task_succeeded'),
  Type.Literal('diag_rootcause_update_output_failed'),
  Type.Literal('diag_rootcause_raw_output_snapshot_failed'),
  Type.Literal('diag_rootcause_wrong_task_kind'),
  // Rollout reviewer (PRI-653 family)
  Type.Literal('rollout_activation_candidate_resolved'),
  Type.Literal('rollout_activation_candidate_unresolved'),
  // PRI-917 PR3A: candidate intake failure in bridge loop (sibling isolation)
  Type.Literal('candidate_intake_failed'),
  // SPEC-CODEX-PAIN-CLOSURE-001 CR-03 (PRI-958): a full-gate admission
  // disposition failed to persist on the candidate row — intake/seed/consume
  // are blocked for that candidate this round (reason + nextAction included).
  Type.Literal('admission_persistence_failed'),
  // PRI-917 v0.3.2 §11: Semantic Reuse Evaluation Capability — observation
  // only. These events RECORD what the capability recommended; they are never
  // decision storage (the Owner's verdict lives exclusively in
  // Principle.reuseEvidence[]) and never influence intake outcomes.
  Type.Literal('reuse_evaluation_recommended'),
  Type.Literal('reuse_evaluation_unavailable'),
  // PRI-917 v0.3.3 (OD-PRI917-05): the auto-path Reuse Review Gate parked a
  // candidate for Owner review. Observation only — the Owner's verdict lives
  // exclusively in Principle.reuseEvidence[]; this event is never decision
  // storage and never influences outcomes by itself.
  Type.Literal('reuse_gate_triggered'),
  // SPEC-PD-PIPELINE-SPINE-001 D4 (PRI-1291): the automatic seed gate refused
  // a candidate whose RAW persisted recommendation kind is invalid or missing
  // — observation only; the durable refusal lives in the candidate's admission
  // processing record (awaiting_owner + blockedReason candidate_kind_invalid).
  Type.Literal('candidate_seed_refused'),
  // PRI-1146 (G6 / rc-9): the bridge's replay intake review skipped a
  // candidate because its persisted source payload was unparseable or a
  // retired non-V2 shape — the skip is recorded, never silent.
  Type.Literal('replay_review_source_invalid'),
  Type.Literal('rollout_completion_intent_finalize_terminal'),
  Type.Literal('rollout_completion_intent_resumed'),
  Type.Literal('rollout_completion_intent_stale_epoch'),
  Type.Literal('rollout_completion_mark_applied_failed'),
  Type.Literal('rollout_completion_record_failed'),
  Type.Literal('rollout_dispatch_not_wired'),
  Type.Literal('rollout_mark_human_review_failed'),
  Type.Literal('rollout_owner_resolution_applying'),
  Type.Literal('rollout_reviewer_artifact_write_failed'),
  Type.Literal('rollout_reviewer_cancel_run_failed'),
  Type.Literal('rollout_reviewer_context_built'),
  Type.Literal('rollout_reviewer_dependency_not_succeeded'),
  Type.Literal('rollout_reviewer_evaluator_dep_selected'),
  Type.Literal('rollout_reviewer_lineage_echo_corrected'),
  Type.Literal('rollout_reviewer_mark_failed_error'),
  Type.Literal('rollout_reviewer_mark_retry_error'),
  Type.Literal('rollout_reviewer_mark_succeeded_failed'),
  Type.Literal('rollout_reviewer_no_dependencies'),
  Type.Literal('rollout_reviewer_no_evaluator_artifact'),
  // PRI-720: principle semantic review mode events.
  Type.Literal('rollout_reviewer_no_scribe_artifact'),
  Type.Literal('rollout_reviewer_scribe_dep_selected'),
  Type.Literal('rollout_principle_validated'),
  Type.Literal('rollout_principle_validation_update_failed'),
  Type.Literal('rollout_principle_validation_update_not_found'),
  Type.Literal('rollout_reviewer_output_invalid'),
  Type.Literal('rollout_reviewer_output_validated'),
  Type.Literal('rollout_reviewer_run_failed'),
  Type.Literal('rollout_reviewer_run_started'),
  Type.Literal('rollout_reviewer_task_failed'),
  Type.Literal('rollout_reviewer_task_leased'),
  Type.Literal('rollout_reviewer_task_needs_human_review'),
  Type.Literal('rollout_reviewer_task_retried'),
  Type.Literal('rollout_reviewer_task_succeeded'),
  Type.Literal('rollout_reviewer_update_output_failed'),
  Type.Literal('rollout_reviewer_wrong_task_kind'),
  Type.Literal('rollout_revision_already_materialized'),
  Type.Literal('rollout_revision_not_wired'),
  Type.Literal('rollout_revision_record_failed'),
  Type.Literal('rollout_revision_route_failed'),
  Type.Literal('rollout_revision_routed'),
  // Pain Phase 0 (SPEC-PD-PAIN-SEMANTICS-AND-DETECTION-ARCHITECTURE-001 §6):
  // the admission event singles (admission_decision, diagnosis_task_created,
  // evidence_only_recorded, skipped_refused) were pruned — their only
  // producers were the dead admission-event factories with zero consumers.
  //
  // 2026-11-14 CLI usage audit: ONE durable line per `pd` process, written
  // directly by the CLI entry to the workspace's non-rotated telemetry sink
  // (`.pd/telemetry/critical-events.jsonl`). It does NOT flow through
  // StoreEventEmitter (no host runtime exists at argv-parse time), but the name
  // is registered here because this union is the single naming authority.
  Type.Literal('cli_invocation'),
]);

// eslint-disable-next-line @typescript-eslint/no-redeclare
export type TelemetryEventType = Static<typeof TelemetryEventType>;

// ---------------------------------------------------------------------------
// TelemetryEvent Schema
// ---------------------------------------------------------------------------

/**
 * Schema for an in-process telemetry event.
 *
 * Fields align with existing EvolutionLogEntry:
 * - traceId <-> EvolutionLogEntry.traceId
 * - timestamp <-> EvolutionLogEntry.timestamp
 * - sessionId <-> EvolutionLogEntry.sessionId
 * - payload <-> EvolutionLogEntry.metadata
 *
 * No PII fields. The agentId field is optional and contains only
 * system identifiers (e.g., 'main', 'builder'), never user data.
 */
export const TelemetryEventSchema = Type.Object({
  /** Event type (one of the 3 core types) */
  eventType: TelemetryEventType,
  /** Correlation trace ID for linking events across the pipeline */
  traceId: Type.String({ minLength: 1 }),
  /** ISO 8601 timestamp */
  timestamp: Type.String({ minLength: 1 }),
  /** Session identifier */
  sessionId: Type.String(),
  /** Agent identifier (system identifier only, no PII) */
  agentId: Type.Optional(Type.String()),
  /** Event-specific payload */
  payload: Type.Record(Type.String(), Type.Unknown()),
});

export type TelemetryEvent = Static<typeof TelemetryEventSchema>;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface TelemetryEventValidationResult {
  valid: boolean;
  errors: string[];
  event?: TelemetryEvent;
}

/**
 * Validates an arbitrary object against the TelemetryEvent schema.
 *
 * Returns a structured result with:
 * - `valid`: whether the input conforms to the schema
 * - `errors`: human-readable list of validation failures
 * - `event`: the typed event (only present when valid)
 */
export function validateTelemetryEvent(input: unknown): TelemetryEventValidationResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { valid: false, errors: ['Input must be a non-null object'] };
  }

  const raw = input as Record<string, unknown>;

  // Validate ISO 8601 timestamp format
  if (
    typeof raw.timestamp === 'string' &&
    isNaN(Date.parse(raw.timestamp))
  ) {
    return { valid: false, errors: ['timestamp must be a valid ISO 8601 date string'] };
  }

  const errors = [...Value.Errors(TelemetryEventSchema, input)];
  if (errors.length > 0) {
    return {
      valid: false,
      errors: errors.map(
        (e) => `${e.path ? `${e.path}: ` : ''}${e.message}`,
      ),
    };
  }

  return {
    valid: true,
    errors: [],
    event: Value.Cast(TelemetryEventSchema, input),
  };
}
