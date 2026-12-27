/**
 * SQLite connection factory for PD Runtime v2 state store.
 *
 * Clean-Slate schema authority: state.db has ONE baseline DDL. Existing
 * databases at any older baseline fail closed in normal runtime opens.
 * Explicit one-time installer maintenance is separate from this reader.
 */
import Database from 'better-sqlite3';
import * as fs from 'fs';
import { withLock } from '../../ledger-file-lock.js';
import { PDRuntimeError } from '../error-categories.js';
import { guardWorkspaceLeak } from './workspace-leak-guard.js';
import { resolveStateDbDir, resolveStateDbPath } from './storage-paths.js';
import { ensureLatePainReceiptSchema } from './sqlite-late-pain-receipt-store.js';
import { ensureSourceRuleAssociationFactsSchema } from './candidate/sqlite-source-rule-association.js';
import { ensureOwnerReviewedRuleBoundarySchema } from '../internalization/rule-policy/owner-reviewed-rule-boundary.js';
import { ensureSourceRulePrivateDraftSchema } from './candidate/sqlite-source-rule-private-draft.js';
import { ensurePolicyPushbackSendsSchema } from './rule-policy/sqlite-decision-ledger-store.js';
import { ensurePrincipleLedgerSchema } from './sqlite-principle-ledger-store.js';

export const STATE_DB_SCHEMA_VERSION = '005';
export const STATE_SCHEMA_BASELINE_INCOMPATIBLE_REASON_CODE = 'state_schema_baseline_incompatible';

const STATE_DB_BASELINE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS activation_control_states (
        activation_id TEXT PRIMARY KEY,
        enforcement TEXT NOT NULL CHECK (enforcement IN ('eligible', 'safety_isolated')),
        isolation_decision_id TEXT,
        version INTEGER NOT NULL CHECK (version >= 1),
        updated_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS activation_decisions (
        decision_id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        subject_kind TEXT NOT NULL CHECK (subject_kind IN ('activation', 'all_live_rulecode')),
        activation_id TEXT,
        artifact_id TEXT,
        artifact_digest TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('continue_observing', 'promote_live', 'reject_after_shadow', 'emergency_deactivate', 'global_emergency_pause', 'global_emergency_pause_release', 'safety_isolate', 'recover_to_shadow', 'supersede')),
        principal_kind TEXT NOT NULL CHECK (principal_kind IN ('configured_owner', 'system_safety', 'break_glass')),
        owner_id TEXT,
        policy_version TEXT,
        break_glass_reason TEXT,
        authentication_method TEXT NOT NULL CHECK (authentication_method IN ('console_token', 'cli_owner_credential', 'local_owner_session', 'system', 'local_break_glass')),
        credential_id TEXT,
        operator_kind TEXT CHECK (operator_kind IS NULL OR operator_kind = 'local_user'),
        operator_id TEXT,
        reason_code TEXT NOT NULL,
        note TEXT,
        evidence_snapshot_id TEXT,
        readiness_evaluation_id TEXT,
        evidence_snapshot_digest TEXT,
        enforcement_json TEXT,
        decided_at TEXT NOT NULL,
        CHECK (
          (subject_kind = 'activation' AND activation_id IS NOT NULL AND artifact_id IS NOT NULL AND artifact_digest IS NOT NULL)
          OR (subject_kind = 'all_live_rulecode' AND activation_id IS NULL AND artifact_id IS NULL AND artifact_digest IS NULL)
        ),
        CHECK (
          (principal_kind = 'configured_owner' AND owner_id IS NOT NULL AND policy_version IS NULL AND break_glass_reason IS NULL)
          OR (principal_kind = 'system_safety' AND owner_id IS NULL AND policy_version IS NOT NULL AND break_glass_reason IS NULL)
          OR (principal_kind = 'break_glass' AND owner_id IS NULL AND policy_version IS NULL AND break_glass_reason = 'local_no_auth_emergency')
        ),
        CHECK (
          (authentication_method IN ('console_token', 'cli_owner_credential', 'local_owner_session') AND credential_id IS NOT NULL)
          OR (authentication_method IN ('system', 'local_break_glass') AND credential_id IS NULL)
        ),
        CHECK ((operator_kind IS NULL AND operator_id IS NULL) OR (operator_kind = 'local_user' AND operator_id IS NOT NULL))
      );

CREATE TABLE IF NOT EXISTS activation_evidence_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        snapshot_digest TEXT NOT NULL UNIQUE,
        artifact_digest TEXT NOT NULL,
        lineage_refs TEXT NOT NULL,
        host_runtime_version TEXT NOT NULL,
        safety_gate_results TEXT NOT NULL,
        shadow_summary TEXT NOT NULL,
        configuration_version TEXT NOT NULL,
        redaction_metadata TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS activations (
        activation_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        artifact_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        action TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        activated_at TEXT NOT NULL,
        promoted_at TEXT,
        deactivated_at TEXT
      );

CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        confidence REAL,
        requested_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT,
        decision_note TEXT,
        rejection_reason TEXT
      , summary TEXT, trigger_reason TEXT, confidence_explanation TEXT, effect_description TEXT, rejection_effect TEXT, edited_at TEXT, edited_by TEXT, edit_reason TEXT, previous_artifact_id TEXT, artifact_digest TEXT);

CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        artifact_kind TEXT NOT NULL,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
      );

CREATE TABLE IF NOT EXISTS commits (
        commit_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        artifact_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'committed',
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE,
        FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE,
        FOREIGN KEY (artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE
      );

CREATE TABLE IF NOT EXISTS dead_letter_pains (
        id TEXT PRIMARY KEY,
        pain_id TEXT NOT NULL,
        pain_data TEXT NOT NULL,
        failed_at TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        retried_at TEXT
      );

CREATE TABLE IF NOT EXISTS design_gate_declarations (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        source_ref TEXT NOT NULL,
        governance_workspace_path TEXT NOT NULL,
        project_workspace_path TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        task_ref TEXT NOT NULL,
        spec_path TEXT NOT NULL,
        spec_digest TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('approved','not_approved','not_required')),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        revoked INTEGER NOT NULL CHECK (revoked IN (0,1)),
        owner_id TEXT NOT NULL CHECK (length(trim(owner_id)) > 0),
        credential_id TEXT NOT NULL CHECK (length(trim(credential_id)) > 0),
        decided_at TEXT NOT NULL,
        UNIQUE(source_ref, revision)
      );

CREATE TABLE IF NOT EXISTS global_rulecode_pauses (
        pause_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('paused', 'released')),
        incident_decision_id TEXT NOT NULL UNIQUE,
        release_decision_id TEXT UNIQUE,
        affected_activation_ids TEXT NOT NULL,
        paused_at TEXT NOT NULL,
        released_at TEXT,
        version INTEGER NOT NULL CHECK (version >= 1)
      );

CREATE TABLE IF NOT EXISTS intent_decisions (
        id TEXT PRIMARY KEY,
        pain_id TEXT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        intent_doc_hash TEXT,
        source TEXT NOT NULL,
        evidence_strength TEXT NOT NULL,
        related_intent_fields TEXT NOT NULL,
        owner_action TEXT NOT NULL,
        evidence_refs TEXT NOT NULL,
        note TEXT,
        source_snapshot TEXT NOT NULL,
        evidence_strength_snapshot TEXT NOT NULL,
        related_intent_fields_snapshot TEXT NOT NULL,
        evidence_refs_snapshot TEXT NOT NULL,
        resulting_candidate_id TEXT,
        resulting_rule_candidate_id TEXT,
        patch_proposal_id TEXT,
        contract_digest TEXT,
        created_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS intent_doc_versions (
        id TEXT PRIMARY KEY,
        lang TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        content_snapshot TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS intervention_capability_declarations (
    host_kind TEXT NOT NULL CHECK (host_kind IN ('openclaw','codex','workbuddy')),
    capability TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('supported','unsupported','unknown')),
    adapter_version TEXT NOT NULL,
    channel TEXT NOT NULL,
    max_confirmation TEXT,
    note TEXT,
    declared_at TEXT NOT NULL,
    PRIMARY KEY (host_kind, capability)
  );

CREATE TABLE IF NOT EXISTS intervention_evidence_records (
    evidence_id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    observation_key TEXT NOT NULL,
    source_locator TEXT NOT NULL,
    record_kind TEXT NOT NULL CHECK (record_kind IN ('delivery','application','behavior_episode','effect','outcome')),
    principle_id TEXT,
    activation_id TEXT,
    delivery_key TEXT,
    episode_key TEXT,
    effect_key TEXT,
    correction_of TEXT,
    correction_reason TEXT,
    occurred_at TEXT,
    recorded_at TEXT NOT NULL,
    native_refs_json TEXT NOT NULL,
    content_ref_json TEXT,
    activation_ref_json TEXT,
    payload_json TEXT NOT NULL,
    record_digest TEXT NOT NULL,
    content_redacted_at TEXT,
    UNIQUE (source_kind, source_locator, observation_key)
  );

CREATE TABLE IF NOT EXISTS intervention_evidence_scope (
    scope_id TEXT PRIMARY KEY,
    established_at TEXT NOT NULL
  );

CREATE TABLE IF NOT EXISTS mode_declarations (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        record_kind TEXT NOT NULL CHECK (record_kind IN ('declaration','waiver')),
        host_kind TEXT NOT NULL,
        project_workspace_path TEXT NOT NULL,
        host_session_id TEXT NOT NULL CHECK (length(trim(host_session_id)) > 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        content_json TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        act_ids_json TEXT,
        scope_json TEXT,
        situation_class TEXT,
        waived_rule_id TEXT,
        cross_check_json TEXT,
        act_registry_version INTEGER NOT NULL,
        actor_kind TEXT NOT NULL CHECK (actor_kind = 'host_agent'),
        recorded_at TEXT NOT NULL,
        source_invocation_key TEXT UNIQUE,
        source_request_digest TEXT,
        CHECK ((source_invocation_key IS NULL AND source_request_digest IS NULL) OR
          (record_kind = 'declaration' AND source_invocation_key IS NOT NULL AND source_request_digest IS NOT NULL
           AND length(source_invocation_key) = 64 AND length(source_request_digest) = 64)),
        UNIQUE (host_kind, project_workspace_path, host_session_id, revision)
      );

CREATE TABLE IF NOT EXISTS pain_diagnoses (
        id TEXT PRIMARY KEY,
        pain_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        diagnosis_id TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('People','Design','Assumption','Tooling')),
        root_cause TEXT NOT NULL,
        evidence_json TEXT,
        confidence REAL,
        artifact_id TEXT,
        created_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS pending_agent_drafts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        pain_id TEXT,
        agent_draft TEXT NOT NULL,
        created_at TEXT NOT NULL,
        consumed_at TEXT
      );

CREATE TABLE IF NOT EXISTS pi_artifacts (
        artifact_id TEXT PRIMARY KEY,
        artifact_kind TEXT NOT NULL,
        source_task_id TEXT NOT NULL,
        source_principle_id TEXT,
        source_rule_id TEXT,
        lineage_artifact_ids TEXT NOT NULL DEFAULT '[]',
        validation_status TEXT NOT NULL DEFAULT 'pending',
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      , revision_epoch INTEGER NOT NULL DEFAULT 0 CHECK (revision_epoch >= 0));

CREATE TABLE IF NOT EXISTS policy_decisions (
        decision_id TEXT PRIMARY KEY CHECK (length(trim(decision_id)) > 0),
        rule_id TEXT NOT NULL CHECK (length(trim(rule_id)) > 0),
        rule_lineage_id TEXT NOT NULL CHECK (length(trim(rule_lineage_id)) > 0),
        artifact_id TEXT NOT NULL CHECK (length(trim(artifact_id)) > 0),
        activation_id TEXT NOT NULL CHECK (length(trim(activation_id)) > 0),
        mode TEXT NOT NULL CHECK (mode IN ('live','shadow','challenger')),
        host_kind TEXT NOT NULL CHECK (host_kind IN ('openclaw','codex','workbuddy')),
        project_workspace_path TEXT NOT NULL CHECK (length(trim(project_workspace_path)) > 0),
        host_session_id TEXT NOT NULL CHECK (length(trim(host_session_id)) > 0),
        tool_call_id TEXT NOT NULL CHECK (length(trim(tool_call_id)) > 0),
        decided_at TEXT NOT NULL,
        expr_result TEXT NOT NULL CHECK (expr_result IN ('true','false','unknown')),
        conclusion TEXT NOT NULL CHECK (conclusion IN ('unknown','satisfied','waived','observe','remind','block')),
        missing_json TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        facts_json TEXT NOT NULL,
        advisory_delivered INTEGER NOT NULL CHECK (advisory_delivered IN (0,1))
      );

CREATE TABLE IF NOT EXISTS policy_label_cases (
        case_id TEXT PRIMARY KEY CHECK (length(trim(case_id)) > 0),
        rule_lineage_id TEXT NOT NULL CHECK (length(trim(rule_lineage_id)) > 0),
        label_id TEXT NOT NULL UNIQUE,
        facts_json TEXT NOT NULL,
        expect TEXT NOT NULL CHECK (expect IN ('trigger','no_trigger')),
        description TEXT NOT NULL CHECK (length(trim(description)) > 0),
        created_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS policy_labels (
        label_id TEXT PRIMARY KEY CHECK (length(trim(label_id)) > 0),
        rule_lineage_id TEXT NOT NULL CHECK (length(trim(rule_lineage_id)) > 0),
        target_kind TEXT NOT NULL CHECK (target_kind IN ('decision','session','declaration')),
        target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
        label TEXT NOT NULL CHECK (label IN ('correct_block','false_positive','missed','substantive','perfunctory','unclear')),
        note TEXT,
        actor_kind TEXT NOT NULL CHECK (actor_kind IN ('owner','offline_review')),
        owner_id TEXT,
        created_at TEXT NOT NULL,
        CHECK ((actor_kind = 'owner' AND owner_id IS NOT NULL AND length(trim(owner_id)) > 0) OR (actor_kind = 'offline_review' AND owner_id IS NULL))
      );

CREATE TABLE IF NOT EXISTS fact_requests (
        request_id TEXT PRIMARY KEY CHECK (length(trim(request_id)) > 0),
        fingerprint TEXT NOT NULL UNIQUE CHECK (length(trim(fingerprint)) > 0),
        observe TEXT NOT NULL CHECK (length(trim(observe)) > 0),
        why TEXT NOT NULL CHECK (length(trim(why)) > 0),
        possible_source TEXT NOT NULL CHECK (length(trim(possible_source)) > 0),
        principle_ids_json TEXT NOT NULL,
        request_count INTEGER NOT NULL CHECK (request_count >= 1),
        status TEXT NOT NULL CHECK (status IN ('open','ticketed','implemented','declined')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS policy_session_counters (
        rule_id TEXT NOT NULL CHECK (length(trim(rule_id)) > 0),
        mode TEXT NOT NULL CHECK (mode IN ('live','shadow','challenger')),
        host_session_id TEXT NOT NULL CHECK (length(trim(host_session_id)) > 0),
        applicable_count INTEGER NOT NULL CHECK (applicable_count >= 1),
        first_at TEXT NOT NULL,
        last_at TEXT NOT NULL,
        PRIMARY KEY (rule_id, mode, host_session_id)
      );
CREATE TABLE IF NOT EXISTS principle_applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        principle_id TEXT NOT NULL,
        activation_id TEXT,
        rule_id TEXT,
        channel TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('effect','presence')),
        kind TEXT NOT NULL CHECK (kind IN ('rule_blocked','auto_correct_applied','self_reported','prompt_injected')),
        session_id TEXT,
        tool_name TEXT,
        file_path TEXT,
        digest TEXT,
        created_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS principle_candidates (
        candidate_id TEXT PRIMARY KEY,
        artifact_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        source_run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        confidence REAL,
        source_recommendation_json TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        consumed_at TEXT,
        recommendation_kind TEXT NOT NULL DEFAULT 'principle',
        trigger_pattern TEXT,
        action TEXT,
        abstracted_principle TEXT,
        admission_json TEXT,
        FOREIGN KEY (artifact_id) REFERENCES artifacts(artifact_id) ON DELETE CASCADE,
        FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE,
        FOREIGN KEY (source_run_id) REFERENCES runs(run_id) ON DELETE CASCADE,
        CHECK (status != 'consumed' OR consumed_at IS NOT NULL)
      );

CREATE TABLE IF NOT EXISTS reconciliation_cursor (
        scope TEXT PRIMARY KEY,
        last_updated_at TEXT NOT NULL,
        last_task_id TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        runtime_kind TEXT NOT NULL,
        execution_status TEXT NOT NULL DEFAULT 'queued',
        started_at TEXT NOT NULL,
        ended_at TEXT,
        reason TEXT,
        output_ref TEXT,
        input_payload TEXT,
        output_payload TEXT,
        error_category TEXT,
        attempt_number INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );

CREATE TABLE IF NOT EXISTS schema_version (
        version TEXT NOT NULL DEFAULT '000',
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      );

CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        task_kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        lease_owner TEXT,
        lease_expires_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        last_error TEXT,
        input_ref TEXT,
        result_ref TEXT,
        diagnostic_json TEXT,
        lease_generation INTEGER NOT NULL DEFAULT 0
      );

CREATE INDEX IF NOT EXISTS idx_activation_decisions_activation
        ON activation_decisions(activation_id, decided_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_activations_idempotency ON activations(idempotency_key);

CREATE INDEX IF NOT EXISTS idx_approvals_channel ON approvals(channel);

CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);

CREATE INDEX IF NOT EXISTS idx_artifacts_artifact_kind ON artifacts(artifact_kind);

CREATE INDEX IF NOT EXISTS idx_artifacts_run_id ON artifacts(run_id);

CREATE INDEX IF NOT EXISTS idx_artifacts_task_id ON artifacts(task_id);

CREATE INDEX IF NOT EXISTS idx_candidates_recommendation_kind ON principle_candidates(recommendation_kind);

CREATE INDEX IF NOT EXISTS idx_candidates_source_run_id ON principle_candidates(source_run_id);

CREATE INDEX IF NOT EXISTS idx_candidates_status ON principle_candidates(status);

CREATE INDEX IF NOT EXISTS idx_candidates_task_id ON principle_candidates(task_id);

CREATE INDEX IF NOT EXISTS idx_commits_artifact_id ON commits(artifact_id);

CREATE INDEX IF NOT EXISTS idx_commits_task_id ON commits(task_id);

CREATE INDEX IF NOT EXISTS idx_dead_letter_pains_pain_id ON dead_letter_pains(pain_id);

CREATE INDEX IF NOT EXISTS idx_dead_letter_pains_retried_at ON dead_letter_pains(retried_at);

CREATE INDEX IF NOT EXISTS idx_design_gate_binding_latest
        ON design_gate_declarations(project_workspace_path, host_session_id, sequence DESC);

CREATE INDEX IF NOT EXISTS idx_design_gate_source_revision
        ON design_gate_declarations(source_ref, revision DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_global_rulecode_one_active_pause
        ON global_rulecode_pauses(status) WHERE status = 'paused';

CREATE INDEX IF NOT EXISTS idx_ier_activation ON intervention_evidence_records(activation_id);

CREATE INDEX IF NOT EXISTS idx_ier_effect ON intervention_evidence_records(effect_key);

CREATE INDEX IF NOT EXISTS idx_ier_episode ON intervention_evidence_records(episode_key);

CREATE INDEX IF NOT EXISTS idx_ier_principle_time ON intervention_evidence_records(principle_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_intent_decisions_owner_action ON intent_decisions(owner_action);

CREATE UNIQUE INDEX IF NOT EXISTS idx_intent_decisions_pain_hash_action
            ON intent_decisions(pain_id, intent_doc_hash, owner_action, COALESCE(contract_digest, ''))
            WHERE pain_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_intent_decisions_pain_id ON intent_decisions(pain_id);

CREATE INDEX IF NOT EXISTS idx_intent_decisions_task_id ON intent_decisions(task_id);

CREATE INDEX IF NOT EXISTS idx_intent_doc_versions_lang
        ON intent_doc_versions(lang, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mode_declarations_session
        ON mode_declarations(host_kind, project_workspace_path, host_session_id, revision DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pa_presence_dedup
        ON principle_applications(principle_id, session_id) WHERE kind = 'prompt_injected';

CREATE INDEX IF NOT EXISTS idx_pa_principle_time ON principle_applications(principle_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pa_self_report_dedup
        ON principle_applications(principle_id, session_id) WHERE kind = 'self_reported';

CREATE INDEX IF NOT EXISTS idx_pain_diagnoses_pain_id ON pain_diagnoses(pain_id);

CREATE INDEX IF NOT EXISTS idx_pain_diagnoses_task_id ON pain_diagnoses(task_id);

CREATE INDEX IF NOT EXISTS idx_pending_agent_drafts_consumed_at ON pending_agent_drafts(consumed_at);

CREATE INDEX IF NOT EXISTS idx_pending_agent_drafts_task_id ON pending_agent_drafts(task_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_agent_drafts_task_unconsumed
        ON pending_agent_drafts(task_id) WHERE consumed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_pi_artifacts_artifact_kind ON pi_artifacts(artifact_kind);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pi_artifacts_idempotency ON pi_artifacts(source_task_id, artifact_kind, revision_epoch);

CREATE INDEX IF NOT EXISTS idx_pi_artifacts_source_task_id ON pi_artifacts(source_task_id);

CREATE INDEX IF NOT EXISTS idx_policy_decisions_lineage_time ON policy_decisions (rule_lineage_id, decided_at);

CREATE INDEX IF NOT EXISTS idx_policy_decisions_rule_session ON policy_decisions (rule_id, host_session_id, decided_at);

CREATE INDEX IF NOT EXISTS idx_policy_decisions_session ON policy_decisions (project_workspace_path, host_session_id, decided_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_decisions_physical_call
        ON policy_decisions (host_kind, project_workspace_path, host_session_id, tool_call_id, rule_id, mode);

CREATE INDEX IF NOT EXISTS idx_policy_labels_declaration_audit_target
        ON policy_labels (target_kind, target_id, rule_lineage_id, actor_kind);

CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at);

CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(execution_status);

CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id);

CREATE INDEX IF NOT EXISTS idx_tasks_created_at ON tasks(created_at);

CREATE INDEX IF NOT EXISTS idx_tasks_lease_expires_at ON tasks(lease_expires_at);

CREATE INDEX IF NOT EXISTS idx_tasks_session_id_hint ON tasks(json_extract(diagnostic_json, '$.sessionIdHint'));

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

CREATE INDEX IF NOT EXISTS idx_tasks_task_kind ON tasks(task_kind);

CREATE TRIGGER IF NOT EXISTS activation_decisions_no_delete
        BEFORE DELETE ON activation_decisions BEGIN SELECT RAISE(ABORT, 'activation decisions are immutable'); END;

CREATE TRIGGER IF NOT EXISTS activation_decisions_no_update
        BEFORE UPDATE ON activation_decisions BEGIN SELECT RAISE(ABORT, 'activation decisions are immutable'); END;

CREATE TRIGGER IF NOT EXISTS activation_evidence_snapshots_no_delete
        BEFORE DELETE ON activation_evidence_snapshots BEGIN SELECT RAISE(ABORT, 'activation evidence snapshots are immutable'); END;

CREATE TRIGGER IF NOT EXISTS activation_evidence_snapshots_no_update
        BEFORE UPDATE ON activation_evidence_snapshots BEGIN SELECT RAISE(ABORT, 'activation evidence snapshots are immutable'); END;

CREATE TRIGGER IF NOT EXISTS design_gate_declarations_no_delete
        BEFORE DELETE ON design_gate_declarations BEGIN SELECT RAISE(ABORT, 'design-gate declaration revisions are immutable'); END;

CREATE TRIGGER IF NOT EXISTS design_gate_declarations_no_update
        BEFORE UPDATE ON design_gate_declarations BEGIN SELECT RAISE(ABORT, 'design-gate declaration revisions are immutable'); END;

CREATE TRIGGER IF NOT EXISTS intervention_evidence_records_no_delete
    BEFORE DELETE ON intervention_evidence_records
    BEGIN
      SELECT RAISE(ABORT, 'intervention evidence records are immutable');
    END;

CREATE TRIGGER IF NOT EXISTS intervention_evidence_records_no_update
    BEFORE UPDATE ON intervention_evidence_records
    WHEN NOT (
      ((OLD.content_redacted_at IS NULL AND NEW.content_redacted_at IS NOT NULL) OR
       (OLD.content_redacted_at IS NOT NULL AND NEW.content_redacted_at IS OLD.content_redacted_at
        AND OLD.correction_reason IS NOT NULL AND OLD.correction_reason <> '[expired]' AND NEW.correction_reason = '[expired]'))
      AND julianday(CASE WHEN OLD.occurred_at IS NOT NULL AND OLD.occurred_at < OLD.recorded_at THEN OLD.occurred_at ELSE OLD.recorded_at END) <= julianday('now', CASE WHEN OLD.source_kind IN ('openclaw_plugin_event_log', 'codex_pd_hook_event_log', 'codex_governance_observation') AND NOT (OLD.source_kind = 'openclaw_plugin_event_log' AND OLD.source_locator LIKE 'openclaw-application-ledger:%') THEN '-7 days' ELSE '-90 days' END)
      AND NEW.evidence_id IS OLD.evidence_id
      AND NEW.scope_id IS OLD.scope_id
      AND NEW.source_kind IS OLD.source_kind
      AND NEW.observation_key IS OLD.observation_key
      AND NEW.source_locator IS OLD.source_locator
      AND NEW.record_kind IS OLD.record_kind
      AND NEW.principle_id IS OLD.principle_id
      AND NEW.activation_id IS OLD.activation_id
      AND NEW.delivery_key IS OLD.delivery_key
      AND NEW.episode_key IS OLD.episode_key
      AND NEW.effect_key IS OLD.effect_key
      AND NEW.correction_of IS OLD.correction_of
      AND (NEW.correction_reason IS OLD.correction_reason OR
           (OLD.correction_reason IS NOT NULL AND NEW.correction_reason = '[expired]'))
      AND NEW.occurred_at IS OLD.occurred_at
      AND NEW.recorded_at IS OLD.recorded_at
      AND NEW.native_refs_json IS OLD.native_refs_json
      AND NEW.content_ref_json IS OLD.content_ref_json
      AND NEW.activation_ref_json IS OLD.activation_ref_json
      AND NEW.record_digest IS OLD.record_digest
      AND json(NEW.payload_json) = CASE OLD.record_kind
        WHEN 'delivery' THEN json_remove(OLD.payload_json, '$.failureReason', '$.nonAttemptReason', '$.unsupportedNote')
        WHEN 'application' THEN json_remove(OLD.payload_json, '$.claimText')
        WHEN 'behavior_episode' THEN json_set(json_remove(OLD.payload_json, '$.inputPreview', '$.resultSummary'), '$.actionSummary', '[expired]')
        WHEN 'effect' THEN json_set(json_remove(OLD.payload_json, '$.disputeReason'), '$.observationSummary', '[expired]')
        WHEN 'outcome' THEN json_remove(json_set(OLD.payload_json, '$.observationSummary', '[expired]'), '$.feedbackText', '$.actorId')
        ELSE NULL
      END
      AND (json(NEW.payload_json) <> json(OLD.payload_json) OR NEW.correction_reason IS NOT OLD.correction_reason)
    )
    BEGIN
      SELECT RAISE(ABORT, 'intervention evidence records are immutable except authorized source retention text redaction');
    END;

CREATE TRIGGER IF NOT EXISTS mode_declarations_no_delete
        BEFORE DELETE ON mode_declarations BEGIN SELECT RAISE(ABORT, 'mode declaration records are immutable'); END;

CREATE TRIGGER IF NOT EXISTS mode_declarations_no_replace
        BEFORE INSERT ON mode_declarations
        WHEN EXISTS (
          SELECT 1 FROM mode_declarations
          WHERE host_kind = NEW.host_kind
            AND project_workspace_path = NEW.project_workspace_path
            AND host_session_id = NEW.host_session_id
            AND revision = NEW.revision
          OR source_invocation_key = NEW.source_invocation_key
        )
        BEGIN SELECT RAISE(ABORT, 'mode declaration records are immutable'); END;

CREATE TRIGGER IF NOT EXISTS mode_declarations_no_update
        BEFORE UPDATE ON mode_declarations BEGIN SELECT RAISE(ABORT, 'mode declaration records are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_decisions_no_delete
        BEFORE DELETE ON policy_decisions
        WHEN COALESCE(julianday(OLD.decided_at) > julianday('now', '-7 days'), 1)
        BEGIN SELECT RAISE(ABORT, 'policy decisions are append-only and can only be purged after the 7-day retention floor'); END;

CREATE TRIGGER IF NOT EXISTS policy_decisions_no_replace
        BEFORE INSERT ON policy_decisions
        WHEN EXISTS (SELECT 1 FROM policy_decisions WHERE decision_id = NEW.decision_id)
        BEGIN SELECT RAISE(ABORT, 'policy decisions are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_decisions_no_update
        BEFORE UPDATE ON policy_decisions
        WHEN NOT (
          OLD.advisory_delivered = 0 AND NEW.advisory_delivered = 1
          AND OLD.decision_id IS NEW.decision_id
          AND OLD.rule_id IS NEW.rule_id
          AND OLD.rule_lineage_id IS NEW.rule_lineage_id
          AND OLD.artifact_id IS NEW.artifact_id
          AND OLD.activation_id IS NEW.activation_id
          AND OLD.mode IS NEW.mode
          AND OLD.host_kind IS NEW.host_kind
          AND OLD.project_workspace_path IS NEW.project_workspace_path
          AND OLD.host_session_id IS NEW.host_session_id
          AND OLD.tool_call_id IS NEW.tool_call_id
          AND OLD.decided_at IS NEW.decided_at
          AND OLD.expr_result IS NEW.expr_result
          AND OLD.conclusion IS NEW.conclusion
          AND OLD.missing_json IS NEW.missing_json
          AND OLD.trace_json IS NEW.trace_json
          AND OLD.facts_json IS NEW.facts_json
        )
        BEGIN SELECT RAISE(ABORT, 'policy decisions are immutable except for a one-way advisory delivery receipt'); END;

CREATE TRIGGER IF NOT EXISTS policy_label_cases_no_delete
        BEFORE DELETE ON policy_label_cases BEGIN SELECT RAISE(ABORT, 'policy label cases are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_label_cases_no_replace
        BEFORE INSERT ON policy_label_cases
        WHEN EXISTS (SELECT 1 FROM policy_label_cases WHERE case_id = NEW.case_id OR label_id = NEW.label_id)
        BEGIN SELECT RAISE(ABORT, 'policy label cases are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_label_cases_no_update
        BEFORE UPDATE ON policy_label_cases BEGIN SELECT RAISE(ABORT, 'policy label cases are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_labels_no_delete
        BEFORE DELETE ON policy_labels BEGIN SELECT RAISE(ABORT, 'policy labels are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_labels_no_replace
        BEFORE INSERT ON policy_labels
        WHEN EXISTS (SELECT 1 FROM policy_labels WHERE label_id = NEW.label_id)
        BEGIN SELECT RAISE(ABORT, 'policy labels are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_labels_no_update
        BEFORE UPDATE ON policy_labels BEGIN SELECT RAISE(ABORT, 'policy labels are immutable'); END;

CREATE TRIGGER IF NOT EXISTS policy_session_counters_no_regress
        BEFORE UPDATE ON policy_session_counters
        WHEN NEW.rule_id IS NOT OLD.rule_id OR NEW.mode IS NOT OLD.mode
          OR NEW.host_session_id IS NOT OLD.host_session_id OR NEW.first_at IS NOT OLD.first_at
          OR NEW.applicable_count <= OLD.applicable_count
        BEGIN SELECT RAISE(ABORT, 'policy session counters can only increase'); END;

CREATE TRIGGER IF NOT EXISTS policy_session_counters_no_replace
        BEFORE INSERT ON policy_session_counters
        WHEN EXISTS (
          SELECT 1 FROM policy_session_counters
          WHERE rule_id = NEW.rule_id AND mode = NEW.mode AND host_session_id = NEW.host_session_id
        )
        BEGIN SELECT RAISE(ABORT, 'policy session counters can only increase'); END;
CREATE TRIGGER IF NOT EXISTS tasks_lease_acquire_requires_generation
      BEFORE UPDATE OF status ON tasks
      WHEN NEW.status = 'leased' AND OLD.status <> 'leased'
        AND NEW.lease_generation <= COALESCE(OLD.lease_generation, 0)
      BEGIN
        SELECT RAISE(ABORT, 'lease acquisition requires a new lease_generation');
      END;

CREATE TRIGGER IF NOT EXISTS tasks_preupgrade_lease_renewal_blocked
      BEFORE UPDATE OF lease_expires_at ON tasks
      WHEN OLD.status = 'leased' AND NEW.status = 'leased'
        AND COALESCE(OLD.lease_generation, 0) = 0
        AND NEW.lease_expires_at IS NOT NULL
        AND (OLD.lease_expires_at IS NULL OR NEW.lease_expires_at > OLD.lease_expires_at)
      BEGIN
        SELECT RAISE(ABORT, 'lease renewal requires a fenced lease_generation');
      END;
`;

export function normalizeSchemaSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').replace(/ IF NOT EXISTS/g, '').trim();
}

let expectedBaselineSql: Map<string, string> | null = null;

export function getExpectedStateBaselineSql(): ReadonlyMap<string, string> {
  if (expectedBaselineSql) return expectedBaselineSql;
  const baseline = new Database(':memory:');
  try {
    baseline.exec(STATE_DB_BASELINE_SCHEMA_SQL);
    const rows = baseline
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
      .all() as { type: string; name: string; sql: string }[];
    expectedBaselineSql = new Map(rows.map((row) => [`${row.type}:${row.name}`, normalizeSchemaSql(row.sql)]));
    return expectedBaselineSql;
  } finally {
    baseline.close();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface SqliteConnectionOptions {
  workspaceDir: string;
  readonly?: boolean;
  /** Allow a writable connection to create a missing state.db. Defaults to true for low-level store initialization; audited runtime entry points pass false. */
  bootstrapIfMissing?: boolean;
  /** Write-connection busy timeout in ms (default 5000). */
  busyTimeoutMs?: number;
}

export interface SqlitePragmaReport {
  journalMode: string;
  busyTimeout: number;
  synchronous: string;
  foreignKeys: boolean;
  healthy: boolean;
  issues: string[];
}

export class SqliteConnection {
  readonly workspaceDir: string;
  private db: Database.Database | null = null;
  private readonly dbPath: string;
  private readonly readonlyMode: boolean;
  private readonly bootstrapIfMissing: boolean;
  private readonly busyTimeoutMs: number;
  private readonly schemaInitWarnings: string[] = [];

  constructor(workspaceDirOrOpts: string | SqliteConnectionOptions) {
    const opts = typeof workspaceDirOrOpts === 'string'
      ? { workspaceDir: workspaceDirOrOpts }
      : workspaceDirOrOpts;
    const workspaceDir = guardWorkspaceLeak(opts.workspaceDir);
    this.workspaceDir = workspaceDir;
    const pdDir = resolveStateDbDir(workspaceDir);
    this.readonlyMode = opts.readonly ?? false;
    this.bootstrapIfMissing = opts.bootstrapIfMissing ?? true;
    if (opts.busyTimeoutMs !== undefined) {
      if (!Number.isInteger(opts.busyTimeoutMs) || opts.busyTimeoutMs < 0) {
        throw new PDRuntimeError(
          'input_invalid',
          `busyTimeoutMs must be a non-negative integer (got: ${opts.busyTimeoutMs})`,
          { nextAction: 'Pass a non-negative integer, or omit it to keep the 5000ms default.' },
        );
      }
      this.busyTimeoutMs = opts.busyTimeoutMs;
    } else {
      this.busyTimeoutMs = 5000;
    }
    if (!this.readonlyMode && this.bootstrapIfMissing && !fs.existsSync(pdDir)) {
      fs.mkdirSync(pdDir, { recursive: true });
    }
    this.dbPath = resolveStateDbPath(workspaceDir);
  }

  getSchemaInitWarnings(): string[] {
    return [...this.schemaInitWarnings];
  }

  private closeFailedOpen(): void {
    try { this.db?.close(); } catch { /* best-effort */ }
    this.db = null;
  }

  private readBaselineVersion(db: Database.Database = this.db as Database.Database): string | null {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_version'").get();
    if (!table) return null;
    const row = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get();
    return isRecord(row) && typeof row.version === 'string' ? row.version : null;
  }

  private validateBaselineObjects(db: Database.Database = this.db as Database.Database): string | null {
    const actualRows = db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
      .all() as { type: string; name: string; sql: string }[];
    const actual = new Map(actualRows.map((row) => [`${row.type}:${row.name}`, normalizeSchemaSql(row.sql)]));
    for (const [key, expectedSql] of getExpectedStateBaselineSql()) {
      if (actual.get(key) !== expectedSql) return `${key} drifted from baseline DDL`;
    }
    return null;
  }

  private refuseIncompatibleSchema(version: string | null): never {
    this.closeFailedOpen();
    throw new PDRuntimeError(
      'storage_unavailable',
      `state.db schema baseline is incompatible (found: ${version ?? 'unversioned'}, required: ${STATE_DB_SCHEMA_VERSION}). No automatic migration will be attempted.`,
      {
        reasonCode: STATE_SCHEMA_BASELINE_INCOMPATIBLE_REASON_CODE,
        nextAction: 'Prefer initializing another workspace. If in-place rebuild is unavoidable, stop every host and database writer, create and verify a consistent backup, archive state.db together with state.db-wal and state.db-shm when present, then run "pd runtime init --confirm --rebuild-preserve-data --workspace <dir>". That explicit rebuild archives the old database, recreates the current baseline, and imports rows; without that flag init refuses to overwrite or repair an incompatible existing database.',
      },
    );
  }

  getDb(): Database.Database {
    if (this.db) return this.db;
    // First-ever schema creation, not normal ledger access, needs a shared
    // coordinator: opening the SQLite file precedes writing its baseline
    // marker. Another first opener must not mistake that interval for a
    // pre-existing incompatible database. Recheck existence inside the lock;
    // an actual old/unversioned file still follows the strict refusal path.
    const bootstrapSuffix = '.bootstrap.lock';
    if (!this.readonlyMode && ((this.bootstrapIfMissing && !fs.existsSync(this.dbPath)) || fs.existsSync(this.dbPath + bootstrapSuffix))) {
      return withLock(this.dbPath, () => this.openDb(), { lockSuffix: bootstrapSuffix });
    }
    return this.openDb();
  }

  private openDb(): Database.Database {
    const existedBeforeOpen = fs.existsSync(this.dbPath);
    if (this.readonlyMode && !existedBeforeOpen) {
      throw new PDRuntimeError(
        'storage_unavailable',
        `state.db does not exist at ${this.dbPath}; readonly access will not create it.`,
        { nextAction: 'Run "pd runtime init --confirm --workspace <dir>" to initialize databases, then retry.' },
      );
    }
    if (!this.readonlyMode && !existedBeforeOpen && !this.bootstrapIfMissing) {
      throw new PDRuntimeError(
        'storage_unavailable',
        `state.db does not exist at ${this.dbPath}; this runtime entry point will not create it implicitly.`,
        { nextAction: 'Run "pd runtime init --confirm --workspace <dir>" to initialize databases, then retry.' },
      );
    }

    if (existedBeforeOpen) {
      const probe = new Database(this.dbPath, { readonly: true, fileMustExist: true, timeout: this.busyTimeoutMs });
      try {
        const version = this.readBaselineVersion(probe);
        if (version !== STATE_DB_SCHEMA_VERSION) {
          try { probe.close(); } catch { /* best-effort */ }
          this.refuseIncompatibleSchema(version);
        }
        const driftedObject = this.validateBaselineObjects(probe);
        if (driftedObject !== null) {
          try { probe.close(); } catch { /* best-effort */ }
          this.refuseIncompatibleSchema(`${version} (drifted object: ${driftedObject})`);
        }
      } finally {
        try { probe.close(); } catch { /* best-effort */ }
      }
    }

    this.db = this.readonlyMode
      ? new Database(this.dbPath, { readonly: true, fileMustExist: true, timeout: this.busyTimeoutMs })
      : new Database(this.dbPath);

    try {
      if (!this.readonlyMode) {
        this.db.pragma('journal_mode = WAL');
        this.db.pragma(`busy_timeout = ${this.busyTimeoutMs}`);
        this.db.pragma('synchronous = NORMAL');
        this.db.pragma('foreign_keys = ON');

        const journalMode = this.db.pragma('journal_mode', { simple: true });
        if (String(journalMode).toLowerCase() !== 'wal') {
          throw new PDRuntimeError('storage_unavailable', `Failed to set WAL journal mode (got: ${journalMode})`);
        }
        const busyTimeout = Number(this.db.pragma('busy_timeout', { simple: true }));
        if (busyTimeout !== this.busyTimeoutMs) {
          throw new PDRuntimeError('storage_unavailable', `Failed to set busy_timeout (got: ${busyTimeout}, expected: ${this.busyTimeoutMs})`);
        }
        const foreignKeys = this.db.pragma('foreign_keys', { simple: true });
        if (!foreignKeys) {
          throw new PDRuntimeError('storage_unavailable', `Failed to enable foreign keys (got: ${foreignKeys})`);
        }
      }

      if (!existedBeforeOpen) {
        this.db.transaction(() => this.initSchema()).immediate();
      }
    } catch (err) {
      if (err instanceof PDRuntimeError) {
        if (this.db) this.closeFailedOpen();
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.closeFailedOpen();
      throw new PDRuntimeError('storage_unavailable', `Required state.db initialization failed: ${message}`, {
        nextAction: 'Inspect .pd/state.db permissions and integrity; do not delete the file manually unless the Owner has backed it up.',
        originalError: message,
      });
    }

    return this.db;
  }

  getPragmaReport(): SqlitePragmaReport {
    if (!this.db) {
      return { journalMode: 'none', busyTimeout: 0, synchronous: 'unknown', foreignKeys: false, healthy: false, issues: ['database not opened'] };
    }
    try {
      const issues: string[] = [];
      const journalMode = String(this.db.pragma('journal_mode', { simple: true }));
      const busyTimeout = Number(this.db.pragma('busy_timeout', { simple: true }));
      const synchronous = String(this.db.pragma('synchronous', { simple: true }));
      const foreignKeys = Boolean(this.db.pragma('foreign_keys', { simple: true }));
      if (journalMode !== 'wal') issues.push(`journal_mode is ${journalMode}, expected wal`);
      if (busyTimeout < this.busyTimeoutMs) issues.push(`busy_timeout is ${busyTimeout}, expected >= ${this.busyTimeoutMs}`);
      if (!foreignKeys) issues.push('foreign_keys is OFF, expected ON');
      if (synchronous !== '1') issues.push(`synchronous is ${synchronous}, expected NORMAL`);
      return { journalMode, busyTimeout, synchronous, foreignKeys, healthy: issues.length === 0, issues };
    } catch {
      return { journalMode: 'error', busyTimeout: 0, synchronous: 'error', foreignKeys: false, healthy: false, issues: ['pragma read failed - database may be corrupted'] };
    }
  }

  getSchemaVersion(): string {
    const db = this.getDb();
    const row = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get();
    if (!isRecord(row) || typeof row.version !== 'string') return '000';
    return row.version;
  }

  setSchemaVersion(version: string): void {
    const db = this.getDb();
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(version);
  }

  private initSchema(): void {
    const db = this.db as Database.Database;
    db.exec(STATE_DB_BASELINE_SCHEMA_SQL);
    // Optional forward-readable extension; includes the relation in a
    // freshly rebuilt target so the existing preserve-data import copies it.
    ensureLatePainReceiptSchema(this);
    ensureSourceRuleAssociationFactsSchema(this);
    ensureSourceRulePrivateDraftSchema(this);
    ensureOwnerReviewedRuleBoundarySchema(this);
    ensurePolicyPushbackSendsSchema(this);
    ensurePrincipleLedgerSchema(this);
    if (this.readBaselineVersion() !== STATE_DB_SCHEMA_VERSION) {
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(STATE_DB_SCHEMA_VERSION);
    }
  }

  close(options?: { checkpoint?: boolean }): void {
    if (!this.db) return;
    try {
      // A pending transaction must be released (rolled back by close), not
      // checkpointed. A failed checkpoint must never skip closing the handle.
      if (options?.checkpoint !== false && !this.readonlyMode && !this.db.inTransaction) this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch { /* best effort checkpoint */ }
    finally {
      try { this.db.close(); } catch { /* best effort close */ }
      this.db = null;
    }
  }
}
