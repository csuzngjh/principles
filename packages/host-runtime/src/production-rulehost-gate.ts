import fs from 'node:fs';
import {
  buildToolSemanticRegistry,
  estimateLineChanges,
  mergeDecisions,
  SqliteConnection,
  UNAVAILABLE_RULE_CONTEXT,
  validateRuleContextV2,
  verifyPiArtifactRowDigest,
  type LoadedImplementation,
  type RuleContextV2,
  type RuleHostEvaluatedEventData,
  type RuleHostInput,
  type RuleHostResult,
  type ToolSemanticRegistry,
  type GovernanceHostKind,
} from '@principles/core/runtime';
import { buildRuleHostInput } from '@principles/core/runtime/internalization/rule-host-input-builder';
import type { RuleTargetEvidence } from '@principles/core/runtime/internalization/rule-context-v2';
import { classifyBashRisk } from '@principles/core/runtime/internalization/bash-risk';
import { recordDegradedEnforcement } from './degraded-enforcement-marker.js';
import { assessRulePolicyProductionRoute } from './rule-policy-production-route.js';
import { LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL } from './rule-activation-evaluability.js';
import type { HostEvent, HostEventResult } from '@principles/core/host';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import {
  createPolicyRuntime,
  type PolicyRun,
  type RulePolicyGateOptions,
} from './production-policy-gate.js';
import {
  isPolicyArtifactContent,
  parseActivePolicy,
  policyModeOfAction,
  type ActivePolicy,
} from './rule-policy-active.js';
import { observeRulePolicySafety } from './rule-policy-safety-circuit.js';

const WARNING_LIMIT = 500;
const MAX_WARNINGS = 16;
const GATE_DEADLINE_MS = 3_000;
const ARTIFACT_CONTENT_BYTES = 512 * 1024;
const MAX_ACTIVE_RULES = 32;

/**
 * Production RuleHost gate — the shared decision path for every supported host.
 *
 * PRI-1187 (Owner decision 2026-11-12): rules are NEVER filtered by
 * `affectedTools`. Over-blocking (a write-only rule also observing exec) is
 * accepted noise; under-blocking is not. `affectedTools` is the DECLARED
 * SCOPE used by activation/admission validation and by approval/audit
 * surfaces — it is NOT an execution bound.
 *
 * DO NOT re-add a runtime filter here. Three review rounds each found a way to
 * skip a call the rule was validated to block: the reserved `host-liveness:`
 * prefix, a narrow declaration with a broad implementation, and a guard that
 * only inspected the golden trace. The decision and the follow-up ticket live
 * in docs/proposals/PRI-1187-write-only-rule-exec-false-positive.md.
 *
 * The only affectedTools runtime code allowed in this file is the
 * observation-only mismatch signal below: it logs, it never changes the
 * evaluation set or the verdict.
 */
function boundedWarning(reason: string, nextAction: string): string {
  return `${reason}; nextAction=${nextAction}`.replace(/\s+/g, ' ').slice(0, WARNING_LIMIT);
}

function addWarning(warnings: string[], reason: string, nextAction: string): void {
  if (warnings.length < MAX_WARNINGS) warnings.push(boundedWarning(reason, nextAction));
}

/**
 * PRI-1208 Stage 3: structured, bounded evaluation faults.
 *
 * Warnings are human text for the host logger. The legacy `RuleHost` also
 * persisted two kinds of evidence that the shared gate did not carry:
 * `rulehost_unhealthy` (a rule defect) and `rulehost_skipped` (a governance /
 * configuration skip). Deleting the legacy path would silently drop that
 * evidence. These facts are host-neutral: the gate returns them; the OpenClaw
 * adapter maps them onto its existing EventLog schema. Other hosts are free to
 * ignore them — this file never writes host state.
 */
export interface RuleHostEvaluationFault {
  kind: 'unhealthy' | 'skipped';
  activationId: string;
  artifactId: string;
  ruleId: string;
  mode?: 'live' | 'shadow';
  reason: string;
  nextAction: string;
}

interface FaultSource {
  activationId: string;
  artifactId: string;
  ruleId: string;
  mode?: 'live' | 'shadow';
}

// eslint-disable-next-line @typescript-eslint/max-params -- internal accumulator; positional args keep every call site one line
function addFault(
  faults: RuleHostEvaluationFault[],
  kind: RuleHostEvaluationFault['kind'],
  source: FaultSource,
  reason: string,
  nextAction: string,
): void {
  if (faults.length >= MAX_WARNINGS) return;
  faults.push({ kind, ...source, reason: reason.slice(0, 300), nextAction: nextAction.slice(0, 300) });
}

function withFaults(
  metadata: Record<string, unknown>,
  faults: readonly RuleHostEvaluationFault[],
): Record<string, unknown> {
  return faults.length > 0 ? { ...metadata, evaluationFaults: faults } : metadata;
}

function remainingGateMs(startedAt: number): number {
  return GATE_DEADLINE_MS - (Date.now() - startedAt);
}

function createDeadlinePromise<T>(remaining: number): { promise: Promise<T>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('gate_deadline_exceeded')), remaining);
    timer.unref?.();
  });
  return { promise, clear: () => { if (timer !== undefined) clearTimeout(timer); } };
}

async function withinGateDeadline<T>(value: T | Promise<T>, startedAt: number): Promise<T> {
  const remaining = remainingGateMs(startedAt);
  if (remaining <= 0) throw new Error('gate_deadline_exceeded');
  const deadline = createDeadlinePromise<T>(remaining);
  try {
    return await Promise.race([Promise.resolve(value), deadline.promise]);
  } finally {
    deadline.clear();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface ToolInput { toolName: string; params: Record<string, unknown> }

function readToolInput(rawPayload: unknown): ToolInput | null {
  if (!isRecord(rawPayload) || !Object.hasOwn(rawPayload, 'toolInput')) return null;
  const input = rawPayload.toolInput;
  if (!isRecord(input) || typeof input.toolName !== 'string' || input.toolName.trim().length === 0) return null;
  const {params} = input;
  if (!isRecord(params)) return null;
  return { toolName: input.toolName, params };
}

function isRuleContext(value: unknown): value is RuleContextV2 {
  return validateRuleContextV2(value).valid;
}

export interface ProductionRuleContextRequest {
  workspaceDir: string;
  sessionId: string;
  targetPath: string;
  toolName: string;
  rawPayload: unknown;
  /** Provenance of targetPath when produced by the shared action builder; absent only for legacy/test providers. */
  targetEvidence?: RuleTargetEvidence;
}

export type RuleContextProvider = (request: ProductionRuleContextRequest) => unknown | Promise<unknown>;
export interface RuleInputEnrichment {
  epTier: number;
  bashRisk: 'safe' | 'normal' | 'dangerous' | 'unknown';
}
export type RuleInputEnrichmentProvider = (request: ProductionRuleContextRequest) => unknown | Promise<unknown>;

export interface ProductionRuleHostGateOptions {
  projectDir?: string;
  hostKind?: GovernanceHostKind;
  ruleContextProvider?: RuleContextProvider;
  ruleInputEnrichmentProvider?: RuleInputEnrichmentProvider;
  /**
   * PRI-634-F: host-declared ToolSemanticRegistry. Extraction hints and
   * action.canonicalKind derive from this registry (defaults to the
   * core-baseline registry when the constructing host has not declared its
   * tool semantics). Replaces the previous inline bash/write name sets,
   * which silently disagreed with the OpenClaw host vocabulary
   * (shell/cmd/insert/patch/delete_file/move_file were never hinted).
   */
  toolSemantics?: ToolSemanticRegistry;
  /**
   * RulePolicyV2 evaluation (SPEC-PD-RULE-POLICY-001 design §13). Policies are judged in-process
   * by core's `evaluatePolicy`; nothing here starts a child process. Every field has a default.
   */
  rulePolicy?: RulePolicyGateOptions;
}

const baselineToolSemanticsResult = buildToolSemanticRegistry();
// Static baseline input — always builds; throwing here is a programming error.
if (!baselineToolSemanticsResult.ok) {
  throw new Error(`baseline tool semantic registry failed to build: ${baselineToolSemanticsResult.errors.join('; ')}`);
}
const BASELINE_TOOL_SEMANTICS: ToolSemanticRegistry = baselineToolSemanticsResult.registry;

export function createProductionRuleHostGate(options: ProductionRuleHostGateOptions = {}) {
  const toolSemantics = options.toolSemantics ?? BASELINE_TOOL_SEMANTICS;
  const policyRuntime = createPolicyRuntime(options.rulePolicy, options.hostKind);

  return async (event: HostEvent): Promise<HostEventResult> => {
    const startedAt = Date.now();
    const warnings: string[] = [];
    const evaluationFaults: RuleHostEvaluationFault[] = [];
    const input = readToolInput(event.rawPayload);
    if (!input || input.toolName !== event.context.toolName) {
      return { decision: 'allow', source: event.source, warnings: [boundedWarning('tool_input_invalid', 'decode and validate toolName and params before dispatch')] };
    }

    const route = assessRulePolicyProductionRoute({
      toolName: input.toolName,
      params: input.params,
      projectDir: options.projectDir ?? event.context.workspaceDir,
      toolSemantics,
      ...(options.hostKind !== undefined ? { hostKind: options.hostKind } : {}),
      trustedPdBinaries: policyRuntime.trustedPdBinaries(),
    });
    // PRI-1184 / F3': only the write, execute and agent families enter rule
    // evaluation, and the current contract still requires an action target.
    // The same assessment is consumed by offline golden replay so replay cannot
    // claim parity for calls production would filter out here.
    if (!route.admitted || route.action === undefined) {
      return { decision: 'allow', source: event.source, metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
    }
    const { canonicalKind, action } = route;

    let context: RuleContextV2 | undefined;
    /**
     * SPEC-RULECODE-QUALITY-001 A3 (Q10): the precise reason a v2 rule is
     * suspended — carried into the skip warning so each fault kind (absent /
     * undefined / invalid / failed / unavailable) is distinguishable in host
     * telemetry instead of merging into one opaque 'unavailable'.
     */
    // PRI-1047 Owner review R6 #1: the default bashRisk is the deterministic
    // shared classifier (NOT 'unknown') — hosts that wire no enrichment
    // provider (the Codex path) previously fed every rule bashRisk='unknown',
    // so no approval-gate rule could ever exempt read-only investigation.
    // A wired provider remains the host truth and overrides the default.
    let enrichment: RuleInputEnrichment = {
      epTier: 0,
      bashRisk: classifyBashRisk(canonicalKind === 'execute', input.params),
    };
    const request: ProductionRuleContextRequest = {
      workspaceDir: event.context.workspaceDir, sessionId: event.context.sessionId,
      targetPath: action.normalizedPath, toolName: input.toolName, rawPayload: event.rawPayload,
      targetEvidence: action.targetEvidence,
    };
    if (options.ruleInputEnrichmentProvider) {
      try {
        const candidate: unknown = await withinGateDeadline(options.ruleInputEnrichmentProvider(request), startedAt);
        if (isRecord(candidate)
          && typeof candidate.epTier === 'number' && Number.isFinite(candidate.epTier)
          && (candidate.bashRisk === 'safe' || candidate.bashRisk === 'normal' || candidate.bashRisk === 'dangerous' || candidate.bashRisk === 'unknown')) {
          enrichment = { epTier: candidate.epTier, bashRisk: candidate.bashRisk };
        } else addWarning(warnings, 'rule_input_enrichment_invalid', 'repair the host enrichment provider');
      } catch (error: unknown) {
        addWarning(warnings, `rule_input_enrichment_failed: ${error instanceof Error ? error.message : String(error)}`, 'inspect the host enrichment provider');
      }
    }
    if (options.ruleContextProvider) {
      try {
        const candidate: unknown = await withinGateDeadline(options.ruleContextProvider(request), startedAt);
        if (candidate === undefined) {
          context = undefined;
        } else {
        const validation = validateRuleContextV2(candidate);
        if (isRuleContext(candidate)) context = candidate;
        else {
          context = UNAVAILABLE_RULE_CONTEXT;
          addWarning(warnings, `rule_context_invalid: ${validation.errors.join('; ')}`, 'repair the host context provider');
        }
        }
      } catch (error: unknown) {
        context = UNAVAILABLE_RULE_CONTEXT;
        addWarning(warnings, `rule_context_provider_failed: ${error instanceof Error ? error.message : String(error)}`, 'inspect the host context provider and retry');
      }
    }

    const dbPath = resolveStateDbPath(event.context.workspaceDir);
    if (remainingGateMs(startedAt) <= 0) {
      // SPEC-RULECODE-QUALITY-001 Q24: a deadline-exhausted allow must be
      // observable as "no rule executed" (evaluatedLiveRules=0), never read
      // as successful governance — isolated probe finding (the early return
      // previously carried no evaluation facts at all).
      return { decision: 'allow', source: event.source, warnings: [boundedWarning('gate_deadline_exceeded', 'inspect host context providers and active RuleCode resource use')], metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
    }
    if (!fs.existsSync(dbPath)) {
      // Security audit run-1 (gate-failopen-allow-on-state-corruption):
      // fail-open stays the availability contract, but a missing governance
      // store is agent-choosable state — record a durable marker OUTSIDE the
      // agent-writable workspace so the degradation is Owner-visible and
      // distinguishable from a never-initialized workspace.
      recordDegradedEnforcement(event.context.workspaceDir, 'activation_db_not_found');
      return { decision: 'allow', source: event.source, warnings: [boundedWarning('activation_db_not_found', 'initialize_workspace_runtime_state')] };
    }

    const connection = new SqliteConnection({ workspaceDir: event.context.workspaceDir, readonly: true, bootstrapIfMissing: false });
    // RulePolicyV2 candidates (live, shadow, challenger). Judged in-process; never sent to the RuleCode runtime.
    const policyCandidates: ActivePolicy[] = [];
    try {
      const globalPause: unknown = connection.getDb().prepare(`
        SELECT pause_id FROM global_rulecode_pauses WHERE status = 'paused' LIMIT 1
      `).get();
      if (globalPause !== undefined) {
        return {
          decision: 'allow',
          source: event.source,
          warnings: [boundedWarning('global_rulecode_pause_active', 'review the incident in the Owner Console before releasing the global pause')],
          metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults),
        };
      }
      // PRI-1044 step 3-1: an ACTIVE activation whose pi_artifacts row is gone
      // is invisible to the candidate query below (INNER JOIN), so the gate
      // reported `no_rules_armed` and enforced nothing with no trace at all
      // (observed: 8+ hours of silent non-enforcement). Detect the dangling
      // reference explicitly: the fail-open availability posture is unchanged,
      // but the gap becomes Owner-visible (rc-9) through a structured warning
      // that names the activation AND the durable out-of-workspace marker, so
      // it survives the host's per-call log buffer.
      const danglingArtifacts: unknown = connection.getDb().prepare(`
        SELECT a.activation_id, a.artifact_id
        FROM activations a
        WHERE a.channel = 'code_tool_hook' AND a.deactivated_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM pi_artifacts p WHERE p.artifact_id = a.artifact_id)
        ORDER BY a.activated_at ASC
      `).all();
      if (!Array.isArray(danglingArtifacts)) {
        addWarning(warnings, 'activation_artifact_reference_query_invalid', 'inspect state.db schema and integrity');
      } else {
        const missingArtifacts: string[] = [];
        for (const dangling of danglingArtifacts) {
          if (!isRecord(dangling) || typeof dangling.activation_id !== 'string') {
            addWarning(warnings, 'activation_artifact_reference_invalid', 'inspect state.db activation rows and integrity');
            continue;
          }
          const artifactLabel = typeof dangling.artifact_id === 'string' ? dangling.artifact_id : 'unknown';
          missingArtifacts.push(`${dangling.activation_id}->${artifactLabel}`);
          addWarning(
            warnings,
            `activation_artifact_missing: activation=${dangling.activation_id} artifact=${artifactLabel}`,
            'restore the referenced pi_artifacts row or deactivate the stale activation; the rule did not run',
          );
        }
        if (missingArtifacts.length > 0) {
          recordDegradedEnforcement(
            event.context.workspaceDir,
            `activation_artifact_missing: ${missingArtifacts.join(', ')}`.slice(0, 300),
          );
        }
      }
      const rows: unknown = connection.getDb().prepare(`
        SELECT a.activation_id, a.artifact_id, a.target_ref, a.action,
               c.enforcement, c.isolation_decision_id,
               p.source_rule_id, p.source_principle_id,
               EXISTS (SELECT 1 FROM approvals ap WHERE ap.artifact_id = a.artifact_id
                 AND ap.channel = 'code_tool_hook' AND ap.status = 'approved') AS owner_approved,
               length(CAST(p.content_json AS BLOB)) AS content_bytes,
               d.artifact_digest AS approved_artifact_digest,
               d.enforcement_json AS enforcement_json
        FROM activations a
        JOIN pi_artifacts p ON a.artifact_id = p.artifact_id
        LEFT JOIN activation_control_states c ON a.activation_id = c.activation_id
        LEFT JOIN activation_decisions d ON d.rowid = (${LATEST_APPROVED_DIGEST_DECISION_ROWID_SQL})
        WHERE a.channel = 'code_tool_hook' AND a.deactivated_at IS NULL
        ORDER BY a.activated_at ASC
        LIMIT ?
      `).all(MAX_ACTIVE_RULES + 1);
      if (!Array.isArray(rows)) {
        addWarning(warnings, 'activation_query_invalid', 'inspect state.db schema and integrity');
      } else if (rows.length > MAX_ACTIVE_RULES) {
        return { decision: 'allow', source: event.source, warnings: [boundedWarning(`active_rule_limit_exceeded: maximum ${MAX_ACTIVE_RULES}`, 'deactivate excess active RuleHost rules and retry')], metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
      } else {
        for (const row of rows) {
          if (!isRecord(row)) {
            return { decision: 'allow', source: event.source, warnings: [boundedWarning('artifact_content_size_invalid', 'inspect state.db artifact content integrity')], metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
          }
          // Non-live (shadow/challenger) rows must never abort live evaluation in
          // the pre-loop; let the per-row guard below skip only that row with
          // warning + fault while live rules continue.
          const rowMode = policyModeOfAction(row.action);
          if (typeof row.content_bytes !== 'number' || !Number.isSafeInteger(row.content_bytes) || row.content_bytes < 0) {
            if (rowMode !== 'live') continue;
            return { decision: 'allow', source: event.source, warnings: [boundedWarning('artifact_content_size_invalid', 'inspect state.db artifact content integrity')], metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
          }
          if (row.content_bytes > ARTIFACT_CONTENT_BYTES) {
            if (rowMode !== 'live') continue;
            const activation = typeof row.activation_id === 'string' ? row.activation_id : 'unknown';
            return { decision: 'allow', source: event.source, warnings: [boundedWarning(`artifact_content_budget_exceeded: activation=${activation} bytes=${row.content_bytes} maximum=${ARTIFACT_CONTENT_BYTES}`, 'reduce the active artifact envelope and reactivate the rule')], metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
          }
        }
        const groups = new Map<string, Record<string, unknown>[]>();
        for (const row of rows) {
          if (!isRecord(row) || typeof row.target_ref !== 'string' || row.target_ref.length === 0) {
            addWarning(warnings, 'activation_row_invalid', 'deactivate and recreate the malformed activation');
            continue;
          }
          const activationId = typeof row.activation_id === 'string' ? row.activation_id : 'unknown';
          const controlFaultSource: FaultSource = {
            activationId,
            artifactId: typeof row.artifact_id === 'string' ? row.artifact_id : 'unknown',
            // Same identity rule everywhere: the rule's own id, else its
            // artifact. Never activationId / targetRef — consumers group by
            // ruleId and a fallback would invent a fake rule.
            ruleId: typeof row.source_rule_id === 'string' && row.source_rule_id.length > 0
              ? row.source_rule_id
              : (typeof row.artifact_id === 'string' && row.artifact_id.length > 0 ? row.artifact_id : activationId),
          };
          if (row.enforcement === 'safety_isolated') {
            addWarning(warnings, `activation_safety_isolated: ${activationId}`, 'recover the activation to shadow after reviewing safety evidence');
            addFault(evaluationFaults, 'skipped', controlFaultSource, `activation_safety_isolated: ${activationId}`, 'recover the activation to shadow after reviewing safety evidence');
            continue;
          }
          if (row.enforcement !== 'eligible') {
            addWarning(warnings, `activation_control_state_invalid: ${activationId}`, 'repair the activation control state before RuleCode enforcement');
            addFault(evaluationFaults, 'skipped', controlFaultSource, `activation_control_state_invalid: ${activationId}`, 'repair the activation control state before RuleCode enforcement');
            continue;
          }
          const group = groups.get(row.target_ref) ?? [];
          group.push(row);
          groups.set(row.target_ref, group);
        }
        for (const [targetRef, group] of groups) {
          if (group.length !== 1) {
            addWarning(warnings, `duplicate_active_activation: ${targetRef}`, 'deactivate all but one activation for this target_ref');
            for (const duplicate of group) {
              addFault(
                evaluationFaults,
                'unhealthy',
                {
                  activationId: typeof duplicate.activation_id === 'string' ? duplicate.activation_id : 'unknown',
                  artifactId: typeof duplicate.artifact_id === 'string' ? duplicate.artifact_id : 'unknown',
                  ruleId: typeof duplicate.source_rule_id === 'string' && duplicate.source_rule_id.length > 0
                    ? duplicate.source_rule_id
                    : (typeof duplicate.artifact_id === 'string' ? duplicate.artifact_id : 'unknown'),
                },
                `duplicate active activation for target_ref ${targetRef}`,
                'Deactivate all but one activation for this target_ref',
              );
            }
            continue;
          }
          const [row] = group;
          if (!row) continue;
          // PRI-813: shadow activations are no longer skipped here — they run
          // through the SAME budget/content/context validation and
          // evaluateBatch pipeline as live rows, but their results are
          // collected as observations only and never join mergeDecisions
          // (shadow observes, never enforces). The v2 qualification and context
          // checks below remain ahead of evaluation for both activation modes.
          // 'challenger' (RulePolicyV2 only) is judged and recorded like shadow but never joins a decision.
          const activationMode = policyModeOfAction(row.action);
          if (activationMode === null) continue;
          const activationId = row.activation_id;
          const artifactId = row.artifact_id;
          const expectedContentBytes = row.content_bytes;
          if (typeof activationId !== 'string' || typeof artifactId !== 'string' || typeof expectedContentBytes !== 'number') {
            addWarning(warnings, 'activation_required_fields_invalid', 'deactivate and recreate the activation');
            continue;
          }
          const faultSource: FaultSource = {
            activationId,
            artifactId,
            ruleId: typeof row.source_rule_id === 'string' && row.source_rule_id.length > 0 ? row.source_rule_id : artifactId,
            ...(activationMode === 'challenger' ? {} : { mode: activationMode }),
          };
          const contentRow: unknown = connection.getDb().prepare(`
            SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id,
                   lineage_artifact_ids, validation_status, content_json,
                   created_at, updated_at,
                   length(CAST(content_json AS BLOB)) AS content_bytes
            FROM pi_artifacts WHERE artifact_id = ?
          `).get(artifactId);
          if (!isRecord(contentRow) || typeof contentRow.content_json !== 'string'
            || typeof contentRow.content_bytes !== 'number' || !Number.isSafeInteger(contentRow.content_bytes)) {
            addWarning(warnings, `activation_artifact_invalid: ${activationId}`, 'inspect state.db artifact content integrity');
            addFault(evaluationFaults, 'skipped', faultSource, `activation_artifact_invalid: ${activationId}`, 'inspect state.db artifact content integrity');
            continue;
          }
          const contentJson = contentRow.content_json;
          const returnedContentBytes = Buffer.byteLength(contentJson, 'utf8');
          if (contentRow.content_bytes > ARTIFACT_CONTENT_BYTES || returnedContentBytes > ARTIFACT_CONTENT_BYTES) {
            // CodeRabbit CR-3: a shadow row's envelope overrun must only skip
            // the shadow observation — pre-PRI-813 this return was unreachable
            // for shadow rows, and letting it fire now would suppress live
            // enforcement (shadow may never influence the live outcome).
            if (activationMode !== 'live') {
              addWarning(warnings, `artifact_content_budget_exceeded: activation=${activationId} bytes=${Math.max(contentRow.content_bytes, returnedContentBytes)} maximum=${ARTIFACT_CONTENT_BYTES}`, 'reduce the active shadow artifact envelope and reactivate the rule; live enforcement is unaffected');
              addFault(evaluationFaults, 'skipped', faultSource, `artifact_content_budget_exceeded: activation=${activationId}`, 'reduce the active shadow artifact envelope and reactivate the rule');
              continue;
            }
            return { decision: 'allow', source: event.source, warnings: [boundedWarning(`artifact_content_budget_exceeded: activation=${activationId} bytes=${Math.max(contentRow.content_bytes, returnedContentBytes)} maximum=${ARTIFACT_CONTENT_BYTES}`, 'reduce the active artifact envelope and reactivate the rule')], metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
          }
          if (contentRow.content_bytes !== expectedContentBytes || returnedContentBytes !== contentRow.content_bytes) {
            if (activationMode !== 'live') {
              addWarning(warnings, `artifact_content_size_changed: activation=${activationId}`, 'retry after the active shadow artifact update completes; live enforcement is unaffected');
              addFault(evaluationFaults, 'skipped', faultSource, `artifact_content_size_changed: activation=${activationId}`, 'retry after the active shadow artifact update completes');
              continue;
            }
            return { decision: 'allow', source: event.source, warnings: [boundedWarning(`artifact_content_size_changed: activation=${activationId}`, 'retry after the active artifact update completes')], metadata: withFaults({ evaluatedLiveRules: 0 }, evaluationFaults) };
          }
          // Enforcement-time content binding (security audit run-1,
          // rulecode-approval-content-unbound): the Owner decision recorded
          // activation_decisions.artifact_digest over the promotion-time
          // artifact snapshot. Re-verify the CURRENT row against that digest
          // before compiling — a workspace-local writer can UPDATE
          // content_json, and executing content the Owner never approved
          // silently defeats enforcement. A digest mismatch is an integrity
          // failure, not an availability failure: skip this activation with a
          // structured warning instead of failing open. Rows without a
          // recorded activation-scoped decision (legacy activations from
          // before the owner-decision lifecycle) keep their prior behavior.
          // The check itself is core-owned (verifyPiArtifactRowDigest) so the
          // gate and the plugin RuleHost cannot drift.
          const approvedArtifactDigest = typeof row.approved_artifact_digest === 'string' ? row.approved_artifact_digest : null;
          const digestCheck = verifyPiArtifactRowDigest(contentRow, contentJson, approvedArtifactDigest);
          if (digestCheck.outcome === 'unverifiable') {
            addWarning(warnings, `activation_artifact_invalid: ${activationId} (${digestCheck.error})`, 'inspect state.db artifact row integrity; the approved digest could not be re-verified');
            addFault(evaluationFaults, 'skipped', faultSource, `activation_artifact_invalid: ${activationId}`, 'inspect state.db artifact row integrity');
            continue;
          }
          if (digestCheck.outcome === 'tampered') {
            const digestNextAction = 'the artifact content no longer matches the Owner-approved digest — deactivate and re-approve the rule; execution was skipped';
            if (activationMode !== 'live') {
              addWarning(warnings, `artifact_digest_mismatch (shadow): activation=${activationId}`, `${digestNextAction}; live enforcement is unaffected`);
              addFault(evaluationFaults, 'skipped', faultSource, `artifact_digest_mismatch (shadow): activation=${activationId}`, digestNextAction);
              continue;
            }
            addWarning(warnings, `artifact_content_tampered: activation=${activationId} approved=${approvedArtifactDigest} actual=${digestCheck.actualDigest}`, digestNextAction);
            addFault(evaluationFaults, 'skipped', faultSource, `artifact_content_tampered: activation=${activationId}`, digestNextAction);
            continue;
          }
          try {
            const content: unknown = JSON.parse(contentJson);
            // RulePolicyV2 (SPEC-PD-RULE-POLICY-001 design §13): validated here, judged in-process below.
            // A policy artifact is only ever enforced when its Owner-approved digest binding verified.
            if (isPolicyArtifactContent(content)) {
              if (digestCheck.outcome !== 'verified') {
                const reason = `policy_digest_unbound: activation=${activationId}`;
                const nextAction = 'the rule policy has no Owner-approved digest binding; approve the rule through the Owner decision flow; the policy was not evaluated';
                addWarning(warnings, reason, nextAction);
                addFault(evaluationFaults, 'skipped', faultSource, reason, nextAction);
                continue;
              }
              const parsedPolicy = parseActivePolicy(
                { activationId, artifactId, sourceRuleId: typeof row.source_rule_id === 'string' && row.source_rule_id.length > 0 ? row.source_rule_id : null, mode: activationMode },
                content,
                row.enforcement_json,
              );
              if (!parsedPolicy.ok) {
                addWarning(warnings, `${parsedPolicy.fault.reason} (activation=${activationId})`, parsedPolicy.fault.nextAction);
                addFault(evaluationFaults, 'skipped', faultSource, parsedPolicy.fault.reason, parsedPolicy.fault.nextAction);
                continue;
              }
              policyCandidates.push(parsedPolicy.active);
              continue;
            }
            if (activationMode === 'challenger') {
              addWarning(warnings, `challenger_requires_rule_policy: ${activationId}`, 'only a RulePolicyV2 can be armed as a challenger; deactivate this activation');
              addFault(evaluationFaults, 'skipped', faultSource, `challenger_requires_rule_policy: ${activationId}`, 'only a RulePolicyV2 can be armed as a challenger; deactivate this activation');
              continue;
            }
            addWarning(warnings, `activation_artifact_invalid: ${activationId}`, 'active rule artifacts must be RulePolicyV2 data');
            addFault(evaluationFaults, 'skipped', faultSource, `activation_artifact_invalid: ${activationId}`, 'active rule artifacts must be RulePolicyV2 data');
            continue;
          } catch (error: unknown) {
            const reason = `rule_artifact_read_failed: ${error instanceof Error ? error.message : String(error)}`;
            addWarning(warnings, reason, 'inspect the stored artifact and replace the activation with an Owner-approved RulePolicyV2 artifact');
            addFault(evaluationFaults, 'unhealthy', faultSource, reason, 'inspect the stored artifact and replace the activation with an Owner-approved RulePolicyV2 artifact');
          }
        }
      }

      // PRI-1208 Stage 2: the single input-assembly contract shared with
      // Golden Trace replay. `isRiskPath` is derived there, never re-derived
      // (or hard-coded) by a host.
      const hostInput: RuleHostInput = buildRuleHostInput({
        action,
        sessionId: event.context.sessionId,
        epTier: enrichment.epTier,
        bashRisk: enrichment.bashRisk,
        estimatedLineChanges: estimateLineChanges({ toolName: input.toolName, params: input.params }, toolSemantics),
        ...(context !== undefined ? { context } : {}),
      });
      // Executable RuleCode evaluation is retired. Only policy shadow verdicts
      // are collected as observations below.
      const shadowEvaluations: RuleHostEvaluatedEventData[] = [];

      // RulePolicyV2: judged in-process with ONE fact assembly for all candidates. Live verdicts join
      // the merge below; shadow verdicts are telemetry only; challenger verdicts are ledger-only.
      // A policy problem is a warning and an observation, never a thrown error: it must not take the
      // RuleCode path down with it.
      let policyRun: PolicyRun | undefined;
      if (policyCandidates.length > 0) {
        policyRun = policyRuntime.evaluate({
          candidates: policyCandidates,
          hostInput,
          context,
          governanceDb: connection,
          workspaceDir: event.context.workspaceDir,
          sessionId: event.context.sessionId,
          ...(event.context.toolCallId !== undefined ? { toolCallId: event.context.toolCallId } : {}),
          projectRoot: options.projectDir ?? event.context.workspaceDir,
          toolName: input.toolName,
          canonicalKind,
          bashRisk: enrichment.bashRisk,
          toolSemantics,
          startedAt,
        });
        for (const warning of policyRun.warnings) addWarning(warnings, warning.reason, warning.nextAction);
        for (const outcome of policyRun.outcomes) {
          if (outcome.active.mode !== 'shadow') continue;
          shadowEvaluations.push({
            toolName: input.toolName,
            filePath: action.normalizedPath,
            matched: outcome.result.matched,
            decision: outcome.result.decision,
            ruleId: outcome.active.ruleId,
            activationId: outcome.active.activationId,
            activationMode: 'shadow',
            ...(options.hostKind !== undefined ? { hostKind: options.hostKind } : {}),
          });
        }
      }
      const livePolicyOutcomes: PolicyRun['outcomes'][number][] = [];
      for (const outcome of (policyRun?.outcomes ?? [])) {
        if (outcome.active.mode !== 'live') continue;
        const isInternalError = outcome.evaluation.conclusion === 'unknown'
          && outcome.evaluation.reason === 'evaluator_internal_error';
        const safetyDecision: 'allow' | 'block' | 'error' = isInternalError
          ? 'error'
          : outcome.result.decision === 'block'
            ? 'block'
            : 'allow';
        const safety = await observeRulePolicySafety({
          workspaceDir: event.context.workspaceDir,
          activationId: outcome.active.activationId,
          artifactId: outcome.active.artifactId,
          ruleId: outcome.active.ruleId,
          appliesTo: outcome.active.policy.appliesTo,
          canonicalKind,
          toolName: input.toolName,
          params: input.params,
          decision: safetyDecision,
          matched: outcome.result.matched,
        });
        if (safety.tripped) {
          const tripReason = safety.tripReason ?? 'runtime_health_failure';
          const reason = safety.isolated
            ? `activation_safety_circuit_tripped: activation=${outcome.active.activationId} reason=${tripReason}`
            : `activation_safety_circuit_tripped: activation=${outcome.active.activationId} reason=${tripReason} isolationFailed=${safety.isolationError ?? 'unknown'}`;
          const nextAction = safety.isolated
            ? 'the activation was safety-isolated fail-open; review safety evidence and recover to shadow in the Owner Console'
            : 'the call was forced fail-open, but durable isolation failed; inspect state.db and deactivate or isolate the activation manually';
          addWarning(warnings, reason, nextAction);
          addFault(evaluationFaults, 'unhealthy', {
            activationId: outcome.active.activationId,
            artifactId: outcome.active.artifactId,
            ruleId: outcome.active.ruleId,
            mode: 'live',
          }, reason, nextAction);
          continue;
        }
        livePolicyOutcomes.push(outcome);
      }
      for (const policyError of (policyRun?.errors ?? [])) {
        if (policyError.active.mode !== 'live') continue;
        const safety = await observeRulePolicySafety({
          workspaceDir: event.context.workspaceDir,
          activationId: policyError.active.activationId,
          artifactId: policyError.active.artifactId,
          ruleId: policyError.active.ruleId,
          appliesTo: policyError.active.policy.appliesTo,
          canonicalKind,
          toolName: input.toolName,
          params: input.params,
          decision: 'error',
          matched: false,
        });
        if (safety.tripped) {
          const tripReason = safety.tripReason ?? 'runtime_health_failure';
          const reason = safety.isolated
            ? `activation_safety_circuit_tripped: activation=${policyError.active.activationId} reason=${tripReason}`
            : `activation_safety_circuit_tripped: activation=${policyError.active.activationId} reason=${tripReason} isolationFailed=${safety.isolationError ?? 'unknown'}`;
          const nextAction = safety.isolated
            ? 'the activation was safety-isolated fail-open; review safety evidence and recover to shadow in the Owner Console'
            : 'the call was forced fail-open, but durable isolation failed; inspect state.db and deactivate or isolate the activation manually';
          addWarning(warnings, reason, nextAction);
          addFault(evaluationFaults, 'unhealthy', {
            activationId: policyError.active.activationId,
            artifactId: policyError.active.artifactId,
            ruleId: policyError.active.ruleId,
            mode: 'live',
          }, reason, nextAction);
        }
      }

      const implementations: LoadedImplementation[] = [];
      const liveEvaluatedResults: RuleHostResult[] = [];
      for (const { active, result: policyResult } of livePolicyOutcomes) {
        implementations.push({
          implId: active.activationId,
          ruleId: active.ruleId,
          meta: { name: active.activationId, version: '2', ruleId: active.ruleId, coversCondition: 'all' },
          evaluate: () => policyResult,
        });
        liveEvaluatedResults.push(policyResult);
      }
      const result = mergeDecisions(implementations, hostInput, {
        warn(message) { addWarning(warnings, message, 'inspect the unhealthy activation and RuleCode output'); },
      });
      // PRI-813 + CodeRabbit CR-4: attribute the winning live activation by
      // REFERENCE IDENTITY — mergeDecisions returns the winning candidate's
      // own result object for block/auto_correct, so indexOf is exact even
      // when two live activations share a ruleId (the previous ruleId
      // reverse-lookup could mis-attribute). Unattributable outcomes
      // (requireApproval aggregate, no winner) carry no activationId.
      const winnerIndex = result === undefined ? -1 : liveEvaluatedResults.indexOf(result);
      const liveActivationId = winnerIndex >= 0 ? implementations[winnerIndex]?.implId : undefined;
      // PRI-813: per-activation evaluation facts for host-side telemetry
      // writers. HostEventResult.metadata is the designed channel for
      // host-neutral evaluation facts; each entry maps losslessly onto the
      // canonical RuleHostEvaluatedEventData contract.
      const evaluations: RuleHostEvaluatedEventData[] = [
        {
          toolName: input.toolName,
          filePath: action.normalizedPath,
          matched: result?.matched ?? false,
          // CodeRabbit CR-5 / PRI-567: an EMPTY live set is 'no_rules_armed',
          // not a live 'allow' — enforcement statistics must not read as if a
          // live rule evaluated (the legacy writer already distinguishes
          // this; the shared path now aligns).
          decision: livePolicyOutcomes.length === 0 ? 'no_rules_armed' : result?.decision ?? 'allow',
          ...(result?.ruleId !== undefined ? { ruleId: result.ruleId } : {}),
          ...(liveActivationId !== undefined ? { activationId: liveActivationId } : {}),
          activationMode: 'live',
          ...(options.hostKind !== undefined ? { hostKind: options.hostKind } : {}),
        },
        ...shadowEvaluations,
      ];
      // Policy facts for host adapters: policyEvaluated marks a verdict that came from a RulePolicyV2 (a block whose
      // winner is a policy, or an allow while at least one live policy was judged); observations are bounded and host-neutral.
      // Trust boundary (CodeRabbit PR-2976): the winner's diagnostics are self-reported — the normalizer preserves
      // valid rule output unchanged by design, so a plain RuleCode could emit `policyEvaluated: true` and be
      // misread as a policy verdict. The gate's own authority is reference identity: mergeDecisions returns the
      // winning candidate's exact object for a block, so the winner is a policy verdict iff it is one of the
      // policy outcome objects evaluated above.
      const policyWon = result !== undefined && livePolicyOutcomes.some((outcome) => outcome.result === result);
      const policyMetadata: Record<string, unknown> = {
        ...((result?.decision === 'block' ? policyWon : livePolicyOutcomes.length > 0) ? { policyEvaluated: true } : {}),
        ...(policyRun !== undefined && policyRun.observations.length > 0 ? { policyObservations: policyRun.observations } : {}),
      };
      if (result?.decision === 'block') {
        if (result.reason.trim().length === 0) {
          addWarning(warnings, 'deny_reason_missing', 'inspect the RulePolicy artifact messages and regenerate the rule when the block copy is empty');
          return { decision: 'allow', source: event.source, warnings, metadata: withFaults({ evaluatedLiveRules: implementations.length, evaluations, ...policyMetadata }, evaluationFaults) };
        }
        return { decision: 'deny', reason: result.reason, source: event.source, ...(warnings.length ? { warnings } : {}), metadata: withFaults({ evaluatedLiveRules: implementations.length, ruleId: result.ruleId, principleId: result.principleId, evaluations, ...policyMetadata }, evaluationFaults) };
      }
      // Task 1 (legacy fallback convergence): a non-block verdict now carries
      // the facts the OpenClaw adapter needs to record/apply it WITHOUT a
      // second evaluation: winner identity, matched flag, rule reason and the
      // already-merged (validated) correction proposal. `metadata` is
      // host-neutral; adapters that do not consume these keys ignore them and
      // never forward them into a host schema.
      return {
        decision: 'allow',
        source: event.source,
        ...(warnings.length ? { warnings } : {}),
        metadata: withFaults({
          evaluatedLiveRules: implementations.length,
          ruleDecision: result?.decision ?? 'allow',
          matched: result?.matched ?? false,
          ...(result?.ruleId !== undefined ? { ruleId: result.ruleId } : {}),
          ...(result?.principleId !== undefined ? { principleId: result.principleId } : {}),
          ...(result?.reason !== undefined ? { ruleReason: result.reason } : {}),
          ...(result !== undefined && result.correctionProposal !== undefined ? { correctionProposal: result.correctionProposal } : {}),
          evaluations,
          ...policyMetadata,
          // Reminder text of the LIVE policies only (shadow and challenger never reach here; v1 code rules' advisory is not collected).
          ...(policyRun?.advisory !== undefined ? { advisory: policyRun.advisory, advisoryRuleIds: [...policyRun.advisoryRuleIds] } : {}),
        }, evaluationFaults),
      };
    } catch (error: unknown) {
      addWarning(warnings, `activation_read_failed: ${error instanceof Error ? error.message : String(error)}`, 'inspect state.db schema and integrity');
      // Same durable-marker contract as the missing-DB branch: a corrupt or
      // unreadable governance store degrades enforcement to allow, so the
      // degradation must leave a durable, Owner-visible trace outside the
      // agent-writable workspace. Best-effort; never replaces the decision.
      try {
        recordDegradedEnforcement(event.context.workspaceDir, `activation_read_failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
      } catch { /* observability only */ }
      return { decision: 'allow', source: event.source, warnings, metadata: withFaults({ evaluatedLiveRules: 0, evaluationStatus: 'failed' }, evaluationFaults) };
    } finally {
      connection.close();
    }
  };
}
