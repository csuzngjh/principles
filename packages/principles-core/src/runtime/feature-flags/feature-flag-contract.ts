/**
 * Feature Flag Contract — PRI-239
 *
 * Pure types and validators for the MVP-Quiet feature flag registry.
 * No I/O — YAML loading lives in pd-cli.
 */

export const VALID_CATEGORIES = ['core', 'quiet', 'gone', 'legacy_retire'] as const;
export type FeatureFlagCategory = (typeof VALID_CATEGORIES)[number];

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// ── Flag identity aliases (PRI-609) ─────────────────────────────────────────
//
// One canonical runtime identity per behavior. Snake_case IDs that were
// historically registered as independent flags are now compatibility aliases
// only: they normalize onto the canonical camelCase ID BEFORE effective-flag
// computation, so a config key can never look valid while the production
// consumer (which reads the canonical ID) ignores it.
//
// Alias keys MUST NOT appear in DEFAULT_FEATURE_FLAGS — an alias is not a
// capability. Adding an entry here requires the canonical ID to be registered.
export const FEATURE_FLAG_ALIASES: Readonly<Record<string, string>> = {};

export interface FeatureFlagOverrideNormalization {
  /** User override map re-keyed onto canonical IDs. */
  normalized: Record<string, unknown>;
  /** Non-silent diagnostics for alias conflicts (canonical wins, never silently). */
  warnings: string[];
}

function enabledOfOverride(value: unknown): boolean | undefined {
  if (
    value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.hasOwn(value, 'enabled')
  ) {
    const { enabled } = value as Record<string, unknown>;
    if (typeof enabled === 'boolean') return enabled;
  }
  return undefined;
}

/**
 * Normalize user flag overrides onto canonical IDs (PRI-609).
 *
 * - Alias keys are re-keyed to their canonical ID.
 * - When both the canonical ID and an alias are configured with DIFFERENT
 *   enabled values, the conflict is reported as a warning and the canonical
 *   entry wins — the outcome is deterministic and observable, never silent.
 * - Dangerous keys are dropped here so every downstream consumer inherits the
 *   same rejection.
 */
export function normalizeFeatureFlagOverrides(
  userFlags: Record<string, unknown>,
): FeatureFlagOverrideNormalization {
  const normalized: Record<string, unknown> = {};
  const warnings: string[] = [];

  // Dangerous keys are rejected observably (same warning text the legacy
  // computeEffectiveFlags filter emitted) and never reach the normalized map.
  for (const key of Object.keys(userFlags)) {
    if (DANGEROUS_KEYS.has(key)) {
      warnings.push(`flag '${key}': dangerous key rejected`);
    }
  }

  // Pass 1: canonical keys occupy their slot first so an alias can never
  // override them, regardless of key iteration order.
  for (const key of Object.keys(userFlags)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    if (!Object.hasOwn(FEATURE_FLAG_ALIASES, key)) {
      normalized[key] = userFlags[key];
    }
  }

  // Pass 2: alias keys fill the canonical slot only when the raw canonical
  // key is absent.
  for (const key of Object.keys(userFlags)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    const aliasTarget = Object.hasOwn(FEATURE_FLAG_ALIASES, key)
      ? FEATURE_FLAG_ALIASES[key]
      : undefined;
    if (aliasTarget !== undefined && !Object.hasOwn(userFlags, aliasTarget)) {
      normalized[aliasTarget] = userFlags[key];
    }
  }

  // Pass 3: canonical + alias both configured → differing enabled values are
  // an explicit conflict (canonical wins, observably).
  for (const [alias, canonical] of Object.entries(FEATURE_FLAG_ALIASES)) {
    if (Object.hasOwn(userFlags, alias) && Object.hasOwn(userFlags, canonical)) {
      const aliasEnabled = enabledOfOverride(userFlags[alias]);
      const canonicalEnabled = enabledOfOverride(userFlags[canonical]);
      if (aliasEnabled !== canonicalEnabled) {
        warnings.push(
          `feature '${canonical}': conflicting values for canonical ID and alias '${alias}' — canonical value used (enabled=${String(canonicalEnabled)})`,
        );
      }
    }
  }

  return { normalized, warnings };
}

export interface FeatureFlagDefinition {
  id: string;
  category: FeatureFlagCategory;
  enabled: boolean;
  since: string;
  description?: string;
}

export interface EffectiveFeatureFlags {
  flags: Record<string, FeatureFlagDefinition>;
  source: 'defaults' | 'workspace_file';
  configPath: string;
  warnings: string[];
}

export interface ValidationResultOk {
  ok: true;
  value: FeatureFlagDefinition;
}

export interface ValidationResultErr {
  ok: false;
  errors: string[];
  source: string;
}

export type ValidationResult = ValidationResultOk | ValidationResultErr;

export function validateFeatureFlagRaw(raw: unknown, source: string): ValidationResult {
  const errors: string[] = [];

  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['input must be a non-null object'], source };
  }

  const obj = raw;

  const id = Object.hasOwn(obj, 'id') ? (obj as Record<string, unknown>).id : undefined;
  if (typeof id !== 'string' || id.length === 0) {
    errors.push('id must be a non-empty string');
  }

  const category = Object.hasOwn(obj, 'category') ? (obj as Record<string, unknown>).category : undefined;
  if (typeof category !== 'string' || !VALID_CATEGORIES.includes(category as FeatureFlagCategory)) {
    errors.push(`category must be one of: ${VALID_CATEGORIES.join(', ')}`);
  }

  const enabled = Object.hasOwn(obj, 'enabled') ? (obj as Record<string, unknown>).enabled : undefined;
  if (typeof enabled !== 'boolean') {
    errors.push('enabled must be a boolean');
  }

  const since = Object.hasOwn(obj, 'since') ? (obj as Record<string, unknown>).since : undefined;
  if (typeof since !== 'string' || since.length === 0) {
    errors.push('since must be a non-empty string');
  }

  const description = Object.hasOwn(obj, 'description') ? (obj as Record<string, unknown>).description : undefined;
  if (description !== undefined && typeof description !== 'string') {
    errors.push('description must be a string when present');
  }

  if (errors.length > 0) {
    return { ok: false, errors, source };
  }

  const value: FeatureFlagDefinition = {
    id: id as string,
    category: category as FeatureFlagCategory,
    enabled: enabled as boolean,
    since: since as string,
  };

  if (description !== undefined) {
    value.description = description as string;
  }

  return { ok: true, value };
}

export const DEFAULT_FEATURE_FLAGS: FeatureFlagDefinition[] = [
  // MVP-Core — always enabled, cannot be disabled
  { id: 'prompt', category: 'core', enabled: true, since: '2026-05-24', description: 'Prompt injection for principle application' },
  { id: 'code_tool_hook', category: 'core', enabled: true, since: '2026-05-24', description: 'Code tool hook for rule host enforcement' },
  { id: 'rulecode_safety_controls', category: 'core', enabled: true, since: '2026-08-21', description: 'Durable RuleCode safety isolation authority. Default ON; emergency enforcement shutdown remains the code_tool_hook core flag.' },
  { id: 'rulecode_owner_live_decision', category: 'core', enabled: true, since: '2026-08-21', description: 'Owner-reviewed RuleCode shadow-to-live decision authority. Default ON after the readiness, authenticated Console, CLI, audit, and rollback rollout gates passed; flag-off refuses promotion.' },
  { id: 'defer_archive', category: 'core', enabled: true, since: '2026-05-24', description: 'Defer/archive activation writer' },
  { id: 'correction_observer', category: 'quiet', enabled: false, since: '2026-06-02', description: 'Optional LLM optimization service for correction keywords; synchronous correction detection remains active independently' },
  { id: 'signal_collector', category: 'quiet', enabled: true, since: '2026-06-30', description: 'Unified signal collection host (correction + empathy upstream merge). NOTE: keyword detection (high-precision phrases) runs regardless of this flag; this flag only gates the LLM deep-judgment path (ambiguous terms / missed keywords). Default ON per Owner directive 2026-09-15 (PRI-797): when the runtime profile is unconfigured the classifier degrades to keyword-only and the gap is surfaced as a visible WARN + pd config doctor needs_setup — never silently. AUDIT-P2-04 (2026-10-21): this flag also owns the periodic batch confirmation of persisted signal_confirmations (bounded: at most 20 rows per 15-min cycle, one classifier call per row, zero model calls when the queue is empty or the classifier is unconfigured); the keyword-optimization observer stays gated separately by correction_observer.' },
  { id: 'internalization_auto_consumer', category: 'quiet', enabled: true, since: '2026-06-13', description: 'Bounded auto-consumer for dreamer internalization tasks — prevents ready tasks from pending forever (PRI-381; quiet flag, default on, disableable via config)' },
  { id: 'automatic_pain_submission', category: 'quiet', enabled: false, since: '2026-11-20', description: 'B-class automatic Pain submission authorization (SPEC-PD-AGENT-PAIN-INGRESS-001 §9.6). Workspace-scoped Owner opt-in: OFF (default/missing) = automatic_hook signals stay observation-only — no Stage-2 LLM classification for pain routing, no Pain submission, no Diagnostician task, no pending-diagnosis persistence, no auto intake. Deliberately independent from signal_collector (signal detection capability) and internalization_auto_consumer (task execution scheduler): neither is an authorization to submit Pains.' },
  // PRI-419 amendment: internalization auto-consumer full-chain scope.
  // Extends auto-consumer advancement from dreamer-only to the full peer-runner
  // chain (dreamer→philosopher→scribe→artificer→evaluator→rollout_reviewer)
  // so artifacts reach validation_status='validated' and the rollout review
  // completes unattended. rollout_reviewer is INCLUDED in the full-chain scan
  // scope: it is an AI review stage, not a human gate — its approve_rollout
  // output only dispatches a recommendation, which the ActivationDispatcher
  // routes into the Owner approval queue (PRI-811 Phase B); the human gate is
  // the approval queue (Console), never this runner. Manual advancement via
  // `pd runtime internalization run-once --runner rollout_reviewer` is explicit
  // operator execution and stays available regardless of this flag.
  // Maintainer-approved MVP-Core (2026-08-12): default ON. Roll back = set
  // enabled: false in .pd/config.yaml → auto-consumer reverts to dreamer-only
  // (DEFAULT_CONSUMER_RUNNER_KINDS). The scope sets are independent: see
  // FULL_CHAIN_CONSUMER_RUNNER_KINDS vs DEFAULT_CONSUMER_RUNNER_KINDS in
  // internalization-consumer-decision.ts.
  { id: 'internalization_full_chain', category: 'core', enabled: true, since: '2026-08-12', description: 'PRI-419 amendment: auto-consumer advances dreamer→…→evaluator→rollout_reviewer (full chain) so artifacts reach validated and the approval queue is populated unattended. The human gate is the approval queue (Console), not the rollout_reviewer CLI trigger. Default ON; flag-off = dreamer-only.' },
  // PRI-720 (Owner directive 2026-09-15): explicit escape hatch for the
  // channel-aware job graph. Default OFF = standard channel-aware topology
  // (prompt/defer_archive chains skip the RuleCode sub-chain). Flag ON forces
  // NEWLY SEEDED prompt/defer_archive chains to run the full legacy linear
  // graph (artificer + evaluator + adversarial replay) — for test scenarios
  // and explicit full-pipeline runs. Applied at seed time per chain (in-flight
  // chains keep their seeded topology); toggled via Console settings or
  // `.pd/config.yaml` features section. Distinct from internalization_full_chain,
  // which gates the auto-consumer's leased runner scope, not chain topology.
  { id: 'prompt_full_pipeline', category: 'quiet', enabled: false, since: '2026-09-15', description: 'PRI-720: force prompt/defer_archive internalization chains through the full legacy pipeline (artificer + evaluator + replay) instead of the channel-aware short path. Default OFF (channel-aware); flag ON affects only newly seeded chains. Owner-facing switch: Console settings toggle or `.pd/config.yaml` features section.' },
  // PRI-408: Story A approval-completion orchestrator. Replaces the demo direct-writer
  // activation path with a formal ApprovalCompletionService that validates approval state,
  // enforces idempotency, and dispatches via ActivationDispatcher with rolloutDecision='approved'.
  // Registered as quiet (default on, disableable) so operators can turn off the new orchestrator
  // without affecting already-activated data — falling back to manual dispatch.
  { id: 'story_a_approval_completion', category: 'quiet', enabled: true, since: '2026-06-18', description: 'Story A approval-completion orchestrator (PRI-408) — formal service replacing demo direct-writer activation; quiet flag, default on, disableable via config' },

  // MVP-Quiet — opt-in or opt-out via config; enabled value varies per flag
  // Only flags with real consumption paths are registered (PRI-239 constraint)
  { id: 'feedback_channel', category: 'quiet', enabled: true, since: '2026-06-01', description: 'MVP seed feedback channel — privacy-preserving report drafts. PRI-543: flag scope extended to also cover the feedback SUBMIT ladder (ingest relay / gh CLI / mailto / export-file channels + submit endpoints). Flag-off = submit endpoints 403 + submit UI hidden; config `feedback:` segment and channel parameters still available.' },
  // PRI-738: migration routing retired; gone tombstones reject stale overrides observably.
  { id: 'release_manager_shadow', category: 'gone', enabled: false, since: '2026-08-25', description: 'Retired PRI-738: signed ReleaseManager checks are unconditional; no legacy comparison.' },
  { id: 'release_manager_write_authority', category: 'gone', enabled: false, since: '2026-09-06', description: 'Retired PRI-738: ReleaseManager is the sole update authority; no alternate writer.' },
  // GFI retired 2026-11-04 (GFI-COMPLETE-REMOVAL-001): scoring kernel, session
  // state and every observation surface were deleted, so the flag has no
  // runtime owner. `gone` tombstone rejects stale overrides observably.
  { id: 'gfi', category: 'gone', enabled: false, since: '2026-05-24', description: 'Retired 2026-11-04: Global Friction Index removed; no runtime owner remains.' },
  // PRI-752: worker code deleted in PRI-737; flag entry moved to `gone` here
  // (the "separate change" PRI-737 deferred). The census retirement window
  // (2026-12-01) was superseded — its subject, the quarantined worker, no
  // longer exists; live evidence: flag=off, 0 rows in evolution_tasks/events.
  { id: 'evolution_worker', category: 'gone', enabled: false, since: '2026-06-01', description: 'Legacy evolution worker heartbeat (worker deleted in PRI-737; flag locked off, retired 2026-09-12 PRI-752)' },
  // empathy_observer retired in PRI-751 (reality re-verified by PRI-752's
  // audit): zero executable readers. The signal-collector refactor moved
  // empathy detection to signal-collector-host (unconditional keyword path)
  // and the observer service never materialized; the Console Control Center
  // manages the `internalAgents.empathyObserver` agent binding instead
  // (feature-flag-governance.md §3.2). Kept as a gone tombstone per the
  // census lifecycle contract so a stale `enabled: true` override is
  // rejected observably; the '共情观察器' label in pd-console enum-labels
  // doubles as the agent display name for the cost hint.
  { id: 'empathy_observer', category: 'gone', enabled: false, since: '2026-06-02', description: 'Empathy observer service for sentiment checking — retired (PRI-751, reality re-verified PRI-752): detection moved to signal-collector-host; gone tombstone' },
  // PRI-763: painEvidenceAdmission / painEvidenceAdmissionDefault retired —
  // pain admission is unconditional Gate B (TriggerController); PRI-752/762
  // confirmed zero executable consumers; stale config keys now warn unknown.

  { id: 'diagnostician_async_cli', category: 'quiet', enabled: false, since: '2026-06-11', description: 'Async pain-record CLI — submit and return immediately, diagnosis runs in background. Default: false until orchestrator exists.' },
  { id: 'diagnostician_core_grounding', category: 'quiet', enabled: true, since: '2026-06-11', description: 'Core principle grounding in diagnostician prompt (Arm 2)' },
  // internalization_core_grounding retired in PRI-751 (reality re-verified by
  // PRI-752's audit): no production reader ever materialized — the
  // dreamer/philosopher/scribe runners enable core grounding unconditionally
  // via their own `coreGrounding: true` runner-option defaults. Kept as a gone
  // tombstone per the census lifecycle contract so a stale `enabled: true`
  // override is rejected observably instead of silently honoring a future
  // re-registration of the same ID.
  { id: 'internalization_core_grounding', category: 'gone', enabled: false, since: '2026-06-16', description: 'Core principle grounding in internalization prompt builders — retired (PRI-751, reality re-verified PRI-752): unconditional runner behavior; gone tombstone' },
  { id: 'diagnostician_split_pipeline', category: 'quiet', enabled: true, since: '2026-06-11', description: '3-stage split diagnostician pipeline (RootCause→Distiller→Router)' },
  // ADR-0019: Diagnostician LLM rate-limit graceful degradation. On persistent rate-limit,
  // mark task failed with `rate_limit` errorCategory + emit `diag_llm_rate_limit_degraded`
  // telemetry (observable degradation, rc-9). Graduated to default-on (PRI-571,
  // 2026-08-24) after validation; flag-off = legacy hard-fail behavior (rate_limit
  // errors flow through retryOrFail → max_attempts_exceeded).
  { id: 'diagnostician_llm_degradation', category: 'quiet', enabled: true, since: '2026-07-03', description: 'Diagnostician LLM rate-limit graceful degradation — on persistent rate-limit, emit diag_llm_rate_limit_degraded telemetry + rate_limit errorCategory instead of max_attempts_exceeded (ADR-0019). Default ON (graduated PRI-571, 2026-08-24); flag-off = hard fail (legacy behavior).' },
  // PRI-419: L2 multi-turn agent loop for the dreamer runner. Scoped single-runner exception
  // per ADR-0014 amendment (mirrors the 2026-06-10 diagnostician-split owner exception).
  // Default off; flips dreamer from one-shot completeSimple to a multi-turn agentLoop with
  // read-only tools. Roll back = flip flag, reverts to PiAiRuntimeAdapter with zero migration.
  { id: 'l2_dreamer', category: 'quiet', enabled: false, since: '2026-06-16', description: 'L2 multi-turn agent loop for the dreamer runner (PRI-419) — read-only tools + submit_output, scoped to dreamer only' },
  // PRI-435: Code-rule capability promoted to MVP-Core, default ON.
  // Atomic: ArtificerL2 + Evaluator. The RuleHost pipeline runs the adversarial
  // write-test-fix loop with the ArtificerL2Adapter when enabled. As a core flag
  // it defaults ON and cannot be disabled by omission; explicit emergency disable
  // via `enabled: false` is honored with a warning (see computeEffectiveFlags).
  // The CLI handler still checks per-agent config (artificer + evaluator enabled)
  // before invoking the pipeline; misconfigured agents fail the readiness gate.
  { id: 'code_rule_capability', category: 'core', enabled: true, since: '2026-06-18', description: 'Code-rule capability (atomic: ArtificerL2 + Evaluator) for RuleHost pipeline — MVP-Core, default ON (PRI-435)' },


  // PRI-465: Intent Engineering MVP — default off; quiet flag.
  { id: 'intent_engineering', category: 'quiet', enabled: false, since: '2026-06-25', description: 'INTENT.md-grounded constructive friction and Stage-A intent tension diagnosis (PRI-465). Default off; flag-off = no INTENT read, no prompt injection, no intentTension.' },
  // PRI-479: RuleContext v2 — foundation flag for the rule-code context vision
  // (spec: docs/archive/superpowers/specs/2026-06-27-rulecode-context-vision-design.md).
  // PRI-780 (2026-09-13): graduated to default-ON — Runtime Governance Context
  // is the default governance path (ADR 2026-06-28 amendment). Category stays
  // quiet so an explicit `enabled: false` in .pd/config.yaml remains the
  // migration-period kill switch (context absent; v2 generation refused).
  { id: 'rulecode_context_v2', category: 'quiet', enabled: true, since: '2026-06-27', description: 'RuleContext v2 — runtime governance context. Default ON since 2026-09-13 (PRI-479 foundation, PRI-780 convergence); explicit config disable = migration kill switch. See ADR 2026-06-28 amendment and docs/archive/superpowers/specs/2026-06-27-rulecode-context-vision-design.md' },
  // Task 7: Failed tasks observability — list/view failed pipeline tasks.
  // Unsolicited new code defaults to MVP-Quiet (ADR-0014 §2.5). Default-on so
  // operators can list failed tasks out of the box; disable via .pd/config.yaml:
  // failed_tasks_observability: { enabled: false }.
  { id: 'failed_tasks_observability', category: 'quiet', enabled: true, since: '2026-07-04', description: 'Failed tasks observability — list/view failed pipeline tasks' },
  // PRI-509/P0-D: Evaluator→Artificer repair loop. When evaluator returns needs_revision,
  // auto-seed an artificer repair task carrying the evaluator's requiredChanges/concerns
  // as repairPayload. Repair iteration capped at 2 rounds; on the 3rd needs_revision the
  // task enters needs_human_review (fail loud, EP-03). Default ON since MVP core-loop
  // closure (MVP_CORE_LOOP_CONTRACT INV-02: needs_revision MUST have an automatic
  // revision out-edge; INV-07 liveness) and now wired in the production auto-consumer
  // (previously intentionally NOT wired — audit ISSUE-005). The commit gate
  // (commitNextTaskProposal single transition decision) guarantees needs_revision
  // never ALSO seeds a normal successor. Roll back = set enabled: false in config
  // (restores legacy dead-end behavior for diagnosis only).
  { id: 'evaluator_artificer_repair_loop', category: 'quiet', enabled: true, since: '2026-07-04', description: 'PRI-509/P0-D: Evaluator→Artificer repair loop — auto-seed artificer repair on needs_revision (2-round cap → needs_human_review). Default ON (INV-02 liveness); production-wired in auto-consumer since 2026-08-18.' },
  // Issue 2 (Codex E2E): artificer pipeline fails with `output_invalid` when the
  // LLM returns malformed output instead of calling submit_rulecode. `output_invalid`
  // is in ArtificerRunner.permanentErrorCategories → immediate permanent failure,
  // no fallback. This quiet flag moves `output_invalid` OUT of
  // permanentErrorCategories so the base runner's retry policy (bounded by
  // task.maxAttempts) retries it instead of failing permanently.
  // GRADUATED default-on 2026-08-29 (PRI-621): every other peer runner already
  // retries output_invalid; artificer was the sole permanent-failure outlier,
  // dead-ending 5/6 internalization chains on one malformed LLM response.
  // Flag-off = legacy behavior: output_invalid is permanent. Roll back = set
  // enabled: false in .pd/config.yaml (quiet category keeps the override path).
  { id: 'artificer_output_retry', category: 'quiet', enabled: true, since: '2026-08-20', description: 'Issue 2/PRI-621: retry Artificer `output_invalid` (malformed LLM output, e.g. missed submit_rulecode) via the base retry policy (max 3 attempts) instead of permanent failure. Graduated default-on 2026-08-29 — aligns artificer with every other peer runner; flag-off reverts output_invalid to permanent (legacy).' },
  // PRI-819 R-06 (Owner decision 2026-09-18): the three dormant
  // progressive-disclosure flags are retired — their runtime readers and the
  // gated Layer 0/1/2 branches were deleted in the same change. Kept as gone
  // tombstones per the census lifecycle contract so a stale `enabled: true`
  // override is rejected observably instead of being silently ignored.
  { id: 'artifact_summary_redundancy', category: 'gone', enabled: false, since: '2026-07-26', description: 'Internalization progressive disclosure Layer 0 (writer-side ArtifactSummary envelope) — retired PRI-819 R-06: runtime reader and gated branch deleted; gone tombstone' },
  { id: 'context_manifest_budget', category: 'gone', enabled: false, since: '2026-07-26', description: 'Internalization progressive disclosure Layer 1 (manifest + budget context injection) — retired PRI-819 R-06: runtime reader and gated branch deleted; gone tombstone' },
  { id: 'progressive_evaluator', category: 'gone', enabled: false, since: '2026-07-26', description: 'Internalization progressive disclosure Layer 2 (two-stage evaluation) — retired PRI-819 R-06: runtime reader and gated branch deleted; evaluator is single-stage only; gone tombstone' },
  // ADR-0020: Codex CLI host adapter. Flipped to MVP-Core (default ON) on
  // 2026-08-12 after PRI-282 E2E validation passed (pd-hook stdin/stdout
  // contract, output whitelist, HostAdapter decode/encode for all 4 events).
  // Roll back = set host.codex.enabled: false in .pd/config.yaml.
  { id: 'host.codex', category: 'core', enabled: true, since: '2026-08-11', description: 'ADR-0020: Codex CLI host adapter. Default ON (flipped 2026-08-12 after PRI-282 E2E). Flag-off = pd-hook.js outputs {} + exit 0 + SystemLogger records skip (rc-9). Disable via .pd/config.yaml: host.codex: { enabled: false }.' },
  // PRI-1170 Adaptive Activation: model-assisted incremental principle selection
  // on the Codex UserPromptSubmit hook. INDEPENDENT of host.codex (that flag is
  // the whole PD hook). Default OFF; enabling also requires a complete pi-ai
  // runtime profile + API key, otherwise the hook stays on Native. Flag-off =
  // byte-identical Native output and zero model requests.
  { id: 'host.workbuddy.adaptive_activation', category: 'quiet', enabled: false, since: '2026-11-12', description: 'Opt-in Decisions scoring for the WorkBuddy Native principle gap. Requires a current UserPromptSubmit generation_id.' },
  { id: 'host.openclaw.adaptive_activation', category: 'quiet', enabled: false, since: '2026-11-12', description: 'Opt-in Decisions scoring for the OpenClaw Native principle gap. Requires a host-admitted current user message and ID.' },
  { id: 'host.codex.adaptive_activation', category: 'quiet', enabled: false, since: '2026-11-10', description: 'PRI-1170 Adaptive Activation (Codex UserPromptSubmit). Independent quiet flag, default OFF. Enable via .pd/config.yaml: host.codex.adaptive_activation: { enabled: true } plus a configured internalAgents.defaultRuntime pi-ai profile. Flag-off = native output unchanged, zero model requests.' },
  // WorkBuddy host adapter (SPEC workbuddy-host-adapter v0.3.0, OD-03). Third
  // ADR-0020 host. Quiet, default OFF: install does NOT enable; the user
  // opts in explicitly. Flag-off = the WorkBuddy hook entry emits neutral JSON
  // + exit 0 with an observable skip record (rc-9), no dispatch, no
  // transcript access. Enable via .pd/config.yaml: host.workbuddy: { enabled: true }.
  { id: 'host.workbuddy', category: 'quiet', enabled: false, since: '2026-10-12', description: 'WorkBuddy host adapter (ADR-0020 third host, SPEC workbuddy-host-adapter v0.3.0 OD-03). Default OFF; explicit user opt-in required. Flag-off = neutral JSON + exit 0 + observable skip, no dispatch, no transcript reads.' },
  // PRI-1137: gone tombstone. The shared host runtime is the ONLY route for every
  // host; the OpenClaw legacy injection route and its per-workspace gate were
  // deleted. The id is kept so an old `.pd/config.yaml` entry stays recognizable
  // (and is reported as a no-op), but a stale `enabled: true` can never re-open
  // the retired route.
  { id: 'abstraction_layer_v1', category: 'gone', enabled: false, since: '2026-08-13', description: 'Retired by PRI-1137: shared host runtime is the only route for all hosts (OpenClaw legacy route deleted). Gone tombstone; a stale enabled:true is inert.' },
  // PRI-530: Principle Receipt P0 — enriched RuleHost block copy. When off,
  // the block message keeps the existing generic English template (byte
  // identical); when on, blockReason carries principle attribution (title
  // fallback chain, approval date, optional painReasonSummary source line).
  // Quiet; graduated to default-on (PRI-571, 2026-08-24) after live validation.
  // Roll back = set enabled: false in .pd/config.yaml (generic template returns).
  { id: 'principle_receipt_block_copy', category: 'quiet', enabled: true, since: '2026-08-15', description: 'Principle Receipt P0 — enriched RuleHost block copy with principle attribution (title/approval date/source summary, PRI-530). Default ON (graduated PRI-571, 2026-08-24); flag-off = generic block template unchanged.' },
  // PRI-531: Principle Receipt ledger — durable application history. When off,
  // no rows are written and console receipt surfaces show a degraded state with
  // reason + nextAction. Quiet; graduated to default-on (PRI-571, 2026-08-24)
  // so the Owner sees principle application evidence out of the box.
  { id: 'principle_receipt_ledger', category: 'quiet', enabled: true, since: '2026-08-15', description: 'Principle Receipt ledger — durable principle_applications history (effect/presence two-level semantics, PRI-531). Default ON (graduated PRI-571, 2026-08-24); flag-off = no ledger writes.' },
  // PRI-532: Principle Receipt P1-a — agent self-report line. When on, the
  // directive block gains a footer instructing the agent to append one 📌 line
  // when a directive actually changes its behavior, and llm_output /
  // before_message_write capture writes self_reported ledger rows (deduped per
  // principle×session). Governs P1-a's own ledger writes; principle_receipt_ledger
  // governs the P1-b write points. Default off; flag-off = byte-identical template.
  { id: 'principle_receipt_self_report', category: 'quiet', enabled: false, since: '2026-08-16', description: 'Principle Receipt P1-a — agent self-report 📌 line (injection instruction + capture, PRI-532). Default off; flag-off = directive template unchanged, no capture.' },
  { id: 'principle_governance_projection_v2', category: 'quiet', enabled: true, since: '2026-08-20', description: 'Read-only per-principle Owner governance projection (PRI-549). Default ON (graduated PRI-571, 2026-08-24); flag-off preserves the pre-projection Principle Detail experience.' },
  // Governance Recovery Actions v1 — Console-side recovery for failed /
  // needs_human_review internalization tasks (POST /api/v1/failed-tasks/:id/recover
  // + Recovery button on the Failed Tasks page). Reuses RecoverySweepService and
  // the extracted owner-retry sequence; CLI behavior unchanged. Default on
  // (owner decision 2026-08-24); flag-off = Console stays read-only
  // (endpoint 403 + button hidden). Roll back = set enabled: false in
  // .pd/config.yaml.
  { id: 'failed_task_recovery_console', category: 'quiet', enabled: true, since: '2026-08-23', description: 'Governance Recovery Actions v1 — Owner-triggered recovery of failed / needs_human_review tasks from Console (failed→pending via RecoverySweepService; needs_human_review→pending via owner authority reset). Default on (2026-08-24 owner decision); flag-off = Console read-only.' },
  // Pain diagnosis persistence (SPEC: PD Pain Diagnosis Persistence Enhancement).
  // Gates BOTH halves of one feature so the disable path is a single flag:
  //   1. Stage A prompt gains the Evidence First Attribution block
  //      (People/Design/Assumption/Tooling chosen strictly from evidence).
  //   2. PainSignalBridge.onDiagnosisComplete persists the diagnostician's
  //      root-cause attribution into state.db pain_diagnoses, keyed by the
  //      canonical pain_id (logical link — pain_events lives in trajectory.db).
  // Default off; flag-off = no pain_diagnoses writes AND the Stage A prompt
  // is byte-identical to the pre-feature prompt. Roll back = set enabled: false.
  { id: 'pain_diagnosis_persistence', category: 'quiet', enabled: false, since: '2026-08-23', description: 'Persist diagnostician root-cause attribution to pain_diagnoses (state.db, keyed by canonical pain_id) + Evidence First attribution rules in the Stage A prompt. Default off; flag-off = no writes, prompt byte-identical.' },
  // L3 — automatic diagnosis in OpenClaw (SPEC-PD-AGENT-PAIN-INGRESS-001 §8.4 /
  // TECHNICAL-DESIGN §8.4). Gates ONE half of the degradation ladder: the
  // OpenClaw internalization_auto_consumer service runs at most one diagnostician
  // task per 120s tick. L2 (Console request-driven) is NOT gated by this flag.
  // Default on: a diagnosed pain is the escalation path an Owner expects after a
  // pain signal, and flag-off leaves the task pending for L2 (not lost).
  // Roll back = set features.openclaw_diagnostician_consumer.enabled: false.
  { id: 'openclaw_diagnostician_consumer', category: 'quiet', enabled: true, since: '2026-11-11', description: 'L3 automatic diagnosis on the OpenClaw consumer tick (≤1 diagnostician task per 120s). Default on; flag-off = tasks stay pending for the Console request-driven path (L2), nothing is dropped.' },
  // Governance Experience Snapshot v1.5.1 (PRI-584~587). Read-only workspace
  // governance experience: batch collector reuses the existing projection
  // (deriveOwnerGovernanceView) once per workspace; GET /api/v1/governance/experience
  // serves one snapshot; Console Focus consumes it when enabled. Explains only —
  // never authorizes (ERR-102). Default on (graduated 2026-08-29 after live-workspace
  // validation); disable via .pd/config.yaml features.governance_experience_v1.enabled: false
  // (flag-off = endpoint 403 before any DB access, legacy Focus experience unchanged).
  { id: 'governance_experience_v1', category: 'quiet', enabled: true, since: '2026-08-24', description: 'Governance Experience Snapshot v1.5.1 — read-only workspace governance experience (batch projection + GET /api/v1/governance/experience + Console Focus integration). Default on (graduated 2026-08-29); flag-off via config = endpoint 403 (no DB access) and legacy Focus behavior preserved.' },
  // Anonymous Product Telemetry v1 (PRI-595~603, "Collect signals, not users").
  // Maintainer release gate — INDEPENDENT of user consent (which lives in
  // ~/.pd/product-telemetry.json and must ALSO be 'granted'). Export requires
  // flag ON AND consent granted AND environment eligibility (host-runtime
  // product-telemetry/eligibility). One boolean-milestone snapshot per
  // installation/day over daily unlinkable IDs; zero content collection.
  // Flag-off = zero export attempts from any surface. Roll back = set
  // enabled: false in .pd/config.yaml.
  { id: 'anonymous_product_telemetry', category: 'quiet', enabled: false, since: '2026-08-26', description: 'Anonymous Product Telemetry v1 — opt-in daily boolean-milestone snapshot (initialized/pain/principle/activation/receipt presence+effect), daily unlinkable IDs, zero content collection. Default off; export also requires explicit consent (pd telemetry enable) + production eligibility.' },
  // Codex Governance Closure Slice A (PRI-622; SPEC rev 2 §17, ADR-0020 §11.2).
  // Gates ONLY bounded conversation ingestion for the Codex host: reading the
  // transcript the authenticated hook itself supplies, projecting visible
  // user/assistant/tool facts into governance_observations in trajectory.db.
  // Default off; flag-off = the Codex hook never opens or reads any transcript
  // (zero filesystem calls at the transcript boundary) and no observations are
  // written — prompt injection, RuleHost, and existing tool evidence are
  // unchanged. Broader Codex kill switch remains host.codex.
  { id: 'workbuddy_live_keyword_pain', category: 'quiet', enabled: false, since: '2026-10-19', description: 'UNSUPPORTED in WorkBuddy (2026-11-05 audit): the ingress evidence gate has no persisted observation writer, so automatic candidates are always observation_only and never become Pain rows. Keep off; the only intake is the explicit "PD记录痛苦：" prefix.' },
  { id: 'codex_conversation_ingestion', category: 'quiet', enabled: false, since: '2026-08-29', description: 'Codex Governance Closure Slice A — bounded governance-observation ingestion from the authenticated Codex Stop-hook transcript (visible user/assistant/tool facts only, ≤32 turns/≤7 days operational window, promotion substrate). Default off; flag-off = zero transcript reads, no observation writes, existing Codex behavior unchanged.' },
  // PRI-1171 P2 (ticket ⑥): the third host joins the unified trajectory
  // ingestion seam. Three gates: host.workbuddy AND this flag AND a granted
  // v3 consent record for hostKind=workbuddy. Unlike Codex, the WorkBuddy
  // runtime READS the real consent ledger instead of hard-coding 'granted'.
  // Default off; flag-off = zero transcript reads at hook/worker boundary.
  { id: 'workbuddy_conversation_ingestion', category: 'quiet', enabled: false, since: '2026-11-11', description: 'PRI-1171 unified trajectory ingestion — bounded WorkBuddy transcript ingestion through the shared seam (visible Owner utterances, assistant turns, reasoning, tool facts) into governance_observations in trajectory.db. Default off; flag-off = zero transcript reads, no observation writes, and existing WorkBuddy hook/worker behavior is unchanged. Requires a granted conversation-ingestion consent record for hostKind=workbuddy.' },
  // PRI-1274 (B1): the one-time Workspace-level minimal identity-metadata
  // disclosure/authorization — SEPARATE from full conversation ingestion
  // (codex_conversation_ingestion) and from automatic Pain submission
  // (automatic_pain_submission). When granted, host-generated MCP request
  // `_meta` may pre-bind the submission session at the ORIGINAL Pain/Task
  // write, and the PostToolUse structured-receipt fallback may restore the
  // same task's identity — persisting ONLY sessionId/submissionTurnId/
  // toolCallId/receipt identity fields (never prompt, reason, anchor text,
  // tool input/output or transcript). Default off; flag-off = submissions
  // stay legal unbound with reason blocked_by_consent and no identity is
  // persisted from either path. A single Pain submission consent NEVER
  // implies this authorization, and this flag never implies conversation
  // ingestion.
  { id: 'host_identity_minimal_metadata', category: 'quiet', enabled: false, since: '2026-11-21', description: 'PRI-1274 B1 minimal identity-metadata authorization — allows persisting host session/turn/tool-call identity metadata (ids only, no content) from trusted MCP request _meta prebinding and the PostToolUse structured-receipt fallback. Default off; flag-off = Pain submissions stay legally unbound (blocked_by_consent), zero identity metadata persisted, no transcript reads.' },
  // MVP-Gone — permanently disabled, cannot be re-enabled
  { id: 'nocturnal', category: 'gone', enabled: false, since: '2026-05-24', description: 'Nocturnal trinity pipeline (retired)' },
  { id: 'idle_trigger', category: 'gone', enabled: false, since: '2026-05-24', description: 'Idle trigger for background processing (retired)' },
  // New user onboarding wizard — first-visit redirect to /welcome + demo story-a
  // trigger endpoint. Maintainer-approved MVP-Core (2026-07-01): promoted from
  // MVP-Quiet (default-off) to MVP-Core (default-on) after explicit maintainer
  // approval. As a core flag it defaults ON and cannot be disabled by omission;
  // explicit emergency disable via `enabled: false` is honored with a warning
  // (see computeEffectiveFlags core-flag branch, mirrors PRI-435 code_rule_capability).
  { id: 'new_user_onboarding', category: 'core', enabled: true, since: '2026-07-01', description: 'New user onboarding wizard — first-visit redirect to /welcome + demo story-a trigger endpoint. Maintainer-approved MVP-Core (2026-07-01): default-on; emergency disable via .pd/config.yaml: new_user_onboarding: { enabled: false }.' },
];

export function computeEffectiveFlags(
  userFlagsInput: Record<string, unknown>,
  defaults: FeatureFlagDefinition[],
  configPath: string,
): EffectiveFeatureFlags {
  const warnings: string[] = [];
  const flags: Record<string, FeatureFlagDefinition> = {};

  // PRI-609: normalize alias IDs onto canonical IDs before any computation so
  // a snake_case config key controls the same runtime flag its camelCase
  // production consumer reads.
  const { normalized: userFlags, warnings: aliasWarnings } = normalizeFeatureFlagOverrides(userFlagsInput);
  warnings.push(...aliasWarnings);

  const safeKeys = Object.keys(userFlags).filter(key => {
    if (DANGEROUS_KEYS.has(key)) {
      warnings.push(`flag '${key}': dangerous key rejected`);
      return false;
    }
    return true;
  });
  const hasUserFlags = safeKeys.length > 0;

  for (const def of defaults) {
    if (!Object.hasOwn(userFlags, def.id) || DANGEROUS_KEYS.has(def.id)) {
      flags[def.id] = { ...def };
      continue;
    }

    const override = userFlags[def.id];
    const isPlainObj = override !== null && override !== undefined && typeof override === 'object' && !Array.isArray(override);
    const enabledValue = isPlainObj && Object.hasOwn(override, 'enabled')
      ? (override as Record<string, unknown>).enabled
      : undefined;

    if (typeof enabledValue !== 'boolean') {
      flags[def.id] = { ...def };
      warnings.push(`flag '${def.id}': malformed override kept default (enabled must be boolean)`);
      continue;
    }

    // Gone flags can never be re-enabled
    if (def.category === 'gone') {
      flags[def.id] = { ...def };
      if (enabledValue) {
        warnings.push(`flag '${def.id}': gone flag cannot be re-enabled`);
      }
      continue;
    }

    // PRI-435: Core flags default ON and cannot be disabled by omission.
    // However, operators may explicitly set `enabled: false` for emergency disable
    // (e.g. `code_rule_capability.enabled: false` to halt the RuleHost pipeline).
    // This deliberate override is honored with a warning so the disable is observable
    // in logs/telemetry. Per-rule rollback remains `deactivate`.
    if (def.category === 'core') {
      if (enabledValue) {
        flags[def.id] = { ...def };
      } else {
        flags[def.id] = { ...def, enabled: false };
        warnings.push(`flag '${def.id}': core flag explicitly disabled via config (emergency disable)`);
      }
      continue;
    }

    // Quiet flags: accept valid user override
    flags[def.id] = {
      ...def,
      enabled: enabledValue,
    };
  }

  // Warn about unknown flags
  for (const key of safeKeys) {
    if (!Object.hasOwn(flags, key)) {
      warnings.push(`flag '${key}': unknown flag ignored`);
    }
  }

  return {
    flags,
    source: hasUserFlags ? 'workspace_file' : 'defaults',
    configPath,
    warnings,
  };
}
