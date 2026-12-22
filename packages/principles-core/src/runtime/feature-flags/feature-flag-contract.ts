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
  { id: 'automatic_pain_submission', category: 'quiet', enabled: true, since: '2026-11-20', description: 'B-class automatic Pain submission authorization (SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6; originally SPEC-PD-AGENT-PAIN-INGRESS-001 §9.6). Default ON per Owner directive (2026-12-02): explicit workspace override enabled=false pauses automatic Pain submission while keeping observation-only capture. Deliberately independent from built-in signal collection and background internalization.' },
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
  // Owner-brief generation stage (Owner-brief module, phase 1). Gates the stage that
  // asks a model for a plain-language brief of each pending approval subject — extra
  // model calls and cost per subject, so independent disablement is a real risk
  // control. Default OFF and STAGED: this phase registers the flag and the
  // owner_brief tasks and the Console projection.
  // flag-off must stay byte-identical to the pre-brief behavior. Roll back = leave
  // it off (or set enabled: false in .pd/config.yaml).
  { id: 'owner_brief_generation', category: 'quiet', enabled: false, since: '2026-12-17', description: 'Owner-brief generation stage: model calls that restate a pending approval subject in plain language, with a deterministic templated fallback. Default off; flag-off = no brief task is seeded or leased, and the approval flow is unchanged.' },

  // MVP-Quiet — opt-in or opt-out via config; enabled value varies per flag
  // Only flags with real consumption paths are registered (PRI-239 constraint)
  // PRI-763: painEvidenceAdmission / painEvidenceAdmissionDefault retired —
  // pain admission is unconditional Gate B (TriggerController); PRI-752/762
  // confirmed zero executable consumers; stale config keys now warn unknown.

  { id: 'diagnostician_async_cli', category: 'quiet', enabled: false, since: '2026-06-11', description: 'Async pain-record CLI — submit and return immediately, diagnosis runs in background. Default: false until orchestrator exists.' },
  // PRI-419: L2 multi-turn agent loop for the dreamer runner. Scoped single-runner exception
  // per ADR-0014 amendment (mirrors the 2026-06-10 diagnostician-split owner exception).
  // Default off; flips dreamer from one-shot completeSimple to a multi-turn agentLoop with
  // read-only tools. Roll back = flip flag, reverts to PiAiRuntimeAdapter with zero migration.
  { id: 'l2_dreamer', category: 'quiet', enabled: false, since: '2026-06-16', description: 'L2 multi-turn agent loop for the dreamer runner (PRI-419) — read-only tools + submit_output, scoped to dreamer only' },
  // PRI-435: Code-rule capability promoted to MVP-Core, default ON.
  // Atomic: ArtificerL2 + Evaluator. The RuleHost pipeline runs the adversarial
  // validate-test-replay loop through the policy generation contract when
  // enabled (task 21.2 deleted the free-code L2 assembly). As a core flag
  // it defaults ON and cannot be disabled by omission; explicit emergency disable
  // via `enabled: false` is honored with a warning (see computeEffectiveFlags).
  // The CLI handler still checks per-agent config (artificer + evaluator enabled)
  // before invoking the pipeline; misconfigured agents fail the readiness gate.
  { id: 'code_rule_capability', category: 'core', enabled: true, since: '2026-06-18', description: 'Code-rule capability (atomic: ArtificerL2 + Evaluator) for RuleHost pipeline — MVP-Core, default ON (PRI-435)' },


  // PRI-465: Intent Engineering MVP — default off; quiet flag.
  { id: 'intent_engineering', category: 'quiet', enabled: false, since: '2026-06-25', description: 'INTENT.md-grounded constructive friction and Stage-A intent tension diagnosis (PRI-465). Default off; flag-off = no INTENT read, no prompt injection, no intentTension.' },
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
  // PRI-532: Principle Receipt P1-a — agent self-report line. When on, the
  // directive block gains a footer instructing the agent to append one 📌 line
  // when a directive actually changes its behavior, and llm_output /
  // before_message_write capture writes self_reported ledger rows (deduped per
  // principle×session). Governs P1-a's own ledger writes. Default off;
  // flag-off = byte-identical template.
  { id: 'principle_receipt_self_report', category: 'quiet', enabled: false, since: '2026-08-16', description: 'Principle Receipt P1-a — agent self-report 📌 line (injection instruction + capture, PRI-532). Default off; flag-off = directive template unchanged, no capture.' },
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
  // OpenClaw background internalization consumer runs at most one diagnostician
  // task per 120s tick. L2 (Console request-driven) is NOT gated by this flag.
  // Default on: a diagnosed pain is the escalation path an Owner expects after a
  // pain signal, and flag-off leaves the task pending for L2 (not lost).
  // Roll back = set features.openclaw_diagnostician_consumer.enabled: false.
  { id: 'openclaw_diagnostician_consumer', category: 'quiet', enabled: true, since: '2026-11-11', description: 'L3 automatic diagnosis on the OpenClaw consumer tick (≤1 diagnostician task per 120s). Default on; flag-off = tasks stay pending for the Console request-driven path (L2), nothing is dropped.' },
  // Anonymous Product Telemetry v1 (PRI-595~603, "Collect signals, not users").
  // Maintainer release gate — INDEPENDENT of user consent (which lives in
  // ~/.pd/product-telemetry.json and must ALSO be 'granted'). Export requires
  // flag ON AND consent granted AND environment eligibility (host-runtime
  // product-telemetry/eligibility). One boolean-milestone snapshot per
  // installation/day over daily unlinkable IDs; zero content collection.
  // Flag-off = zero export attempts from any surface. Roll back = set
  // enabled: false in .pd/config.yaml.
  { id: 'anonymous_product_telemetry', category: 'quiet', enabled: false, since: '2026-08-26', description: 'Anonymous Product Telemetry v1 — opt-in daily boolean-milestone snapshot (initialized/pain/principle/activation/receipt presence+effect), daily unlinkable IDs, zero content collection. Default off; export also requires explicit consent (pd telemetry enable) + production eligibility.' },
  { id: 'workbuddy_live_keyword_pain', category: 'quiet', enabled: true, since: '2026-10-19', description: 'WorkBuddy live keyword Pain detection (SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6). Default ON per Owner directive (2026-12-02); explicit workspace override enabled=false disables live keyword detection while keeping explicit "PD记录痛苦：" intake active.' },
  // PRI-1171 P2 (ticket ⑥): the third host joins the unified trajectory
  // ingestion seam. Three gates: host.workbuddy AND this flag AND a granted
  // v3 consent record for hostKind=workbuddy. Unlike Codex, the WorkBuddy
  // runtime READS the real consent ledger instead of hard-coding 'granted'.
  // Default off; flag-off = zero transcript reads at hook/worker boundary.
  { id: 'workbuddy_conversation_ingestion', category: 'quiet', enabled: true, since: '2026-11-11', description: 'PRI-1171 unified trajectory ingestion — bounded WorkBuddy transcript ingestion through the shared seam (visible Owner utterances, assistant turns, reasoning, tool facts) into governance_observations in trajectory.db. Default ON per SPEC-PD-PAIN-DETECTION-UPGRADE-001 v0.6; explicit enabled=false stops transcript reads. Strictly fail-closed without an explicit Owner-confirmed granted v3 consent record for hostKind=workbuddy (W1).' },
  // PRI-1274 (B1): the one-time Workspace-level minimal identity-metadata
  // disclosure/authorization — SEPARATE from full conversation ingestion
  // (which requires explicit v3 consent) and from automatic Pain submission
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
  { id: 'host_identity_minimal_metadata', category: 'quiet', enabled: true, since: '2026-11-21', description: 'PRI-1274 B1 minimal identity-metadata authorization — allows persisting host session/turn/tool-call identity metadata (ids only, no content) from trusted MCP request _meta prebinding and the PostToolUse structured-receipt fallback. Default ON since SPEC-PD-ZERO-CONFIG-LEARNING-001 (Owner directive 2026-12-07): session/turn ids are pseudonymous metadata strictly weaker than the conversation bodies the learning authorization already covers, and an off-by-default second gate was the silent-degradation trap the zero-config posture removes. Explicit enabled:false in a workspace config remains honored; flag-off = Pain submissions stay legally unbound (blocked_by_consent), zero identity metadata persisted, no transcript reads.' },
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
