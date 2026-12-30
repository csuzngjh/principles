import type { GlobalPauseControl } from '../../shared/global-pause-contract.js';
import {
  SqliteConnection,
  SqliteActivationStateStore,
  SqlitePIArtifactStore,
  computeArtifactDigest,
  resolvePrincipleFromArtifact,
  extractPrincipleId,
  extractEvidenceRefs,
  PromotionReadinessReader,
  RuleHostWriter,
  SqliteActivationSafetyStore,
  isFeatureEnabled,
  RuleCodeOwnerDecisionService,
  collectOpenClawPromotionChecks,
  summarizeRuleCodeShadowEvents,
  buildPromotionEvidenceSnapshot,
  createRuntimeStateHandle,
  PrincipleTreeLedgerAdapter,
  previewApprovedRuleRevision,
  reviseApprovedRuleOnce,
  readPolicyShadowSummary,
} from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { policyEnforcementConstraintOf, isRulePolicyArtifactContent, validatePolicyEnforcement, type PolicyEnforcement } from '@principles/core/runtime/internalization/rule-policy-gate';
import type { ActivationStatusRecord, PIArtifactRecord, PIArtifactSnapshot, PromotionReadinessResult, PromotionEvidenceSnapshot, ActivationControlState, ActivationDecisionRecord, GlobalRuleCodePause, OwnerPromotionActor, OwnerPromotionResult } from '@principles/core/runtime';
import type { RecoveryCapabilityEvidence, RecoveryReachabilityEvidence } from '@principles/core/runtime';
import { singlePolicyEnforcementHost, createWorkspaceSourceRuleGovernance, resolvePromotionHostLiveness, resolveWorkspaceHostToolSemantics, readPromptActivationInjectionStatuses, operatorDeclaredBudgetResolution, runtimeBudgetObservationToResolution, selectConsoleRuntimeBudgetFacts, productionRouteRotationState, RUNTIME_BUDGET_OBSERVATION_STALE_REASON, RUNTIME_EVENT_LOG_CANDIDATE_DIRS, collectRuleCodeEventEntries, readDegradedEnforcement, evaluateRuleActivation, declaredPolicyEnforcementHost, loadActivePolicies, type PromptInjectionTargetHost, type DegradedEnforcementReading } from '@principles/host-runtime';
import { assertOwnerEnforcementActs, policyEnforcementOptionsOf, type PolicyEnforcementOptions } from './policy-enforcement-options.js';
import { PROMPT_BUDGET_HOST_KINDS } from '@principles/core/runtime';
import { loadPdConfig, computeFlagsFromLoadResult } from '../config/pd-config-store.js';
import { errorMessage } from '../utils/response.js';
import type { PromptActivationInjectionStatusWire, PromptInjectionRouteSummaryWire } from '../../shared/prompt-injection-contract.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  authorizeGovernanceAction,
  writeGovernanceAction,
  type GovernanceAuditWriter,
} from 'principles-disciple/governance-audit';
import type { ApprovedRuleRevisionRequest } from '../../shared/approved-rule-revision-contract.js';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';

/**
 * Type guard for parsed JSON objects (rc-2-no-as-bypass).
 * Replaces `as Record<string, unknown>` casts on untrusted contentJson.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value);
}

/**
 * ONE timestamp-window rule for every telemetry counter (PRI-1211 review fix).
 *
 * `Date.parse` returns NaN for malformed/empty timestamps, and NaN fails every
 * comparison — so a bare `timestamp < minimumTime` check silently ADMITS
 * invalid rows into the statistics. Future timestamps are excluded as well: a
 * window can never contain events that have not happened at the moment it is
 * summarized. Both bounds are inclusive.
 *
 * Pure: the caller supplies both bounds (no implicit clock dependency).
 */
function isTimestampInWindow(value: unknown, minimumTime: number, maximumTime: number): value is string {
  if (typeof value !== 'string') return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp >= minimumTime && timestamp <= maximumTime;
}

/**
 * PRI-491 — owner-observable activation record.
 *
 * Mirrors the CLI's `AnnotatedActivation` so the Console surfaces the same
 * mode / status / contextVersion / evidenceRefs / nextAction fields the owner
 * sees in `pd activation list`.
 */
export interface ActivationRecord {
  /** Bounded, reviewed wording of this specific prompt; not the Library family headline. */
  reviewedPromptPreview?: string;
  activationId: string;
  artifactId: string;
  principleId: string;
  channel: string;
  action: string;
  targetRef: string;
  activatedAt: string | null;
  /** When this activation was promoted from shadow to live (null for never-promoted). */
  promotedAt: string | null;
  /** When this activation was deactivated (null for active). */
  deactivatedAt: string | null;
  /**
   * Lifecycle mode derived from action.
   * - 'shadow' for code_tool_hook_shadow_activate
   * - 'live'   for code_tool_hook_live_activate
   * - undefined for unrecognized actions (cannot be safely mode-tagged).
   */
  mode?: 'shadow' | 'live';
  /**
   * Owner-visible status. Precedence: deactivated > active
   * ('suspended_by_flag' is retained on the union for schema compatibility).
   */
  status: 'active' | 'deactivated' | 'suspended_by_flag';
  /** Artifact context version derived from requiresContextVersion field. */
  contextVersion?: 'v1' | 'v2';
  /** Owner-labelled evidence refs preserved from the artifact (PRI-490). */
  evidenceRefs?: string[];
  /** Human-readable summary of evidenceRefs for display. */
  evidenceSummary?: string;
  /** Next CLI command the owner should run to act on this activation. */
  nextAction?: string;
  /** Present when the activation references a non-existent artifact. */
  warning?: string;
  enforcement?: 'eligible' | 'safety_isolated';
  /**
   * Would the production gate evaluate this rule? Present only for code_tool_hook
   * activations that are still active and whose artifact is a RulePolicy artifact.
   * `reasonCode` is the code before the first ':' of the gate's reason; the
   * Owner-facing wording and next step are mapped by the UI from that code.
   */
  evaluability?: ActivationEvaluability;
  legacyDecisionUnknown?: boolean;
  ownerReviewDueAt?: string;
  /**
   * PD_PROMPT_CAPACITY_V1 R-A3: current injection status for LIVE prompt
   * activations — positive single-item evidence per row (oversized carries
   * its own reason, window_excluded means it fits but the window is full).
   * Absent for non-prompt channels, deactivated rows, and when the status
   * reader itself degrades (see ActivationsResponse.promptInjectionRoute).
   */
  promptInjection?: PromptActivationInjectionStatusWire;
}

/** Server view of `evaluateRuleActivation`; `unknown` means the evaluation itself could not run. */
export type ActivationEvaluability =
  | { evaluable: true }
  | { evaluable: false; reasonCode: string }
  | { evaluable: 'unknown' };

export interface ActivationsResponse {
  activations: ActivationRecord[];
  /** 'ok' on success, 'degraded' when data is incomplete/missing. */
  status: 'ok' | 'degraded';
  /** Present when status is 'degraded' — explains why. */
  reason?: string;
  /** Present when status is 'degraded' — next operator action. */
  nextAction?: string;
  /**
   * Stable machine code for the degraded reason (rc-9 companion to `reason`):
   * the Owner-facing UI translates THIS, while `reason` stays the raw
   * operator/forensics detail. Undefined when status is 'ok'.
   */
  reasonCode?:
    | 'state_db_missing'
    | 'activation_table_missing'
    | 'dangling_artifact_references'
    /** Produced by ExaminerEvidenceModel's own catch when the read throws. */
    | 'activation_read_failed';
  /** R-A3/AC-01: route context for the per-activation injection statuses. */
  promptInjectionRoute?: PromptInjectionRouteSummaryWire;
  /**
   * PRI-1210: durable degraded-enforcement marker for this workspace. The
   * Console used to have no view of it at all. Three states: `healthy` (no
   * marker), `degraded` (a recorded RuleHost fail-open with reason + timing),
   * and `unknown` (marker unreadable/malformed — never rendered as healthy).
   *
   * Always set by `getActivations`. Optional on the interface because two
   * other read models (`ExaminerEvidenceModel`, `RuleCandidateBindingConsoleModel`)
   * build their own degraded fallbacks from an unavailable activations read and
   * do not own workspace enforcement facts; those payloads render as UNKNOWN,
   * never as healthy.
   */
  enforcement?: DegradedEnforcementReading;
  globalPause?: GlobalPauseControl;
}

/** What an Owner mutation of one rule acts on, all read from the same connection. */
interface MutableRuleCode {
  readonly store: SqliteActivationSafetyStore;
  readonly activation: ActivationStatusRecord;
  readonly artifactDigest: string;
  readonly artifact: PIArtifactSnapshot;
}

export interface RuleCodeOwnerReview {
  activation: ActivationStatusRecord;
  artifact: { artifactId: string; digest: string; sourceTaskId: string; lineageArtifactIds: string[]; content: Record<string, unknown> | null };
  readiness: PromotionReadinessResult;
  controlState: ActivationControlState | null;
  decisions: ActivationDecisionRecord[];
  globalPause: GlobalRuleCodePause | null;
  ownerDecisionEnabled: boolean;
  runtimeCapability: { hostRuntimeVersion: string; shadowEvidence: boolean };
  liveMetrics: RuleCodeTelemetryMetrics;
  behaviorDrift: { approvedBlockRate: number | null; liveBlockRate: number | null; delta: number | null };
  /**
   * SPEC-PD-RULE-POLICY-IMPACT-001 R1: what the Owner may choose for this rule
   * and why the rest is not offered. Absent when the artifact carries no
   * readable policy; the page then offers nothing and says so.
   */
  repairHost?: string;
  policyEnforcementOptions?: PolicyEnforcementOptions;
  /**
   * The level the gate loads for this rule right now (the same loader the gate
   * uses); null when the rule is not running or no level is recorded. Shown
   * next to the choices so the Owner sees what is in effect and whether it can act.
   */
  policyEnforcement: PolicyEnforcement | null;
}

interface RuleCodeTelemetryWindow {
  eligible: number | null;
  matched: number | null;
  blocked: number | null;
  /**
   * PRI-1211 secondary figure: RAW `rulehost_unhealthy` event rows in the
   * window. Since PRI-1208 the writer emits at most one row per process for a
   * persistent defect, so this number is "rows written", not "failures".
   */
  unhealthy: number | null;
  /**
   * PRI-1211 primary figure: DISTINCT fault signatures in the window (see
   * `countRuleHostFaultSignatures`). `null` when it cannot be derived — never
   * folded into 0 and never conflated with the raw row count.
   */
  unhealthySignatures: number | null;
  /**
   * Why `unhealthySignatures` is/is not available:
   * - `ok` — every fault row carried the signature fields;
   * - `undedupable` — at least one row lacked them, so no deduplicated figure
   *   is reported (UNKNOWN, not 0);
   * - `unknown` — the telemetry source itself could not be read.
   */
  unhealthySignatureStatus: 'ok' | 'undedupable' | 'unknown';
  circuitTrips: number;
  toolDistribution: Record<string, number> | null;
}
interface RuleCodeTelemetryMetrics { last24Hours: RuleCodeTelemetryWindow; last7Days: RuleCodeTelemetryWindow; representativeSamples: { toolName: string; decision: string; pathCategory: string }[] }

export interface OwnerMutationInput {
  confirmed?: boolean;
  artifactId?: string;
  artifactDigest?: string;
  hostKind?: string;
  actor: OwnerPromotionActor;
  idempotencyKey: string;
  reasonCode: string;
  note?: string;
  /** Owner-chosen RulePolicy enforcement, validated by the authoritative promotion service. */
  enforcement?: unknown;
}

function isMissingTableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes('no such table');
}

/**
 * Bug-O L2 fix: adapt PIArtifactRecord (DB row) to PIArtifactSnapshot (activation
 * contract type). The two interfaces have identical fields but different names —
 * we use explicit field copy instead of `as` to comply with rc-2-no-as-bypass
 * and to surface future field drift as a compile error.
 */
function toSnapshot(record: PIArtifactRecord): PIArtifactSnapshot {
  return {
    artifactId: record.artifactId,
    artifactKind: record.artifactKind,
    sourceTaskId: record.sourceTaskId,
    sourcePrincipleId: record.sourcePrincipleId,
    sourceRuleId: record.sourceRuleId,
    lineageArtifactIds: record.lineageArtifactIds,
    validationStatus: record.validationStatus,
    contentJson: record.contentJson,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

// Use the same approved content binding and the same text selector as the
// runtime. A title taken from the principle family can describe an older draft.
function approvedPromptDigests(conn: SqliteConnection, actor?: OwnerPromotionActor): Map<string, string> {
  const digests = new Map<string, string>();
  if (actor?.principal.kind !== 'configured_owner'
    || (actor.authentication.method !== 'local_owner_session' && actor.authentication.method !== 'console_token')) return digests;
  try {
    const rows: unknown[] = conn.getDb().prepare(`
      SELECT artifact_id, MAX(artifact_digest) AS digest FROM approvals
      WHERE channel = 'prompt' AND status = 'approved'
        AND artifact_id IN (SELECT artifact_id FROM activations WHERE channel = 'prompt')
      GROUP BY artifact_id HAVING COUNT(*) = 1
    `).all();
    for (const row of rows) {
      if (isRecord(row) && typeof row.artifact_id === 'string' && typeof row.digest === 'string') {
        digests.set(row.artifact_id, row.digest);
      }
    }
  } catch {
    // Older workspaces may lack the approval digest. Keep history and its
    // controls available; never pass off the latest Library text as this version.
    return new Map();
  }
  return digests;
}

function reviewedPromptPreview(record: ActivationStatusRecord, artifact: PIArtifactRecord): string | undefined {
  if (record.channel !== 'prompt' || record.action !== 'prompt_activate' || !record.activatedAt
    || record.artifactId !== artifact.artifactId || !artifact.sourcePrincipleId) return;
  const resolved = resolvePrincipleFromArtifact({
    artifact_id: artifact.artifactId, artifact_kind: artifact.artifactKind,
    content_json: artifact.contentJson, validation_status: artifact.validationStatus,
    source_principle_id: artifact.sourcePrincipleId,
  }, record);
  if (!resolved.ok || resolved.principle.identityKind !== 'ledger_uuid'
    || resolved.principle.principleId !== artifact.sourcePrincipleId) return;
  const words = Array.from(resolved.principle.text.trim());
  if (!words.length) return;
  return words.length > 120 ? words.slice(0, 119).join('') + '…' : words.join('');
}

/**
 * Gate verdict for one active RulePolicy activation. `evaluateRuleActivation` reports `reason` as
 * `code: prose`; only the code is exposed. A throw maps to `unknown` by design: the UI renders it as
 * "cannot confirm", never as running, and the next read recomputes it.
 */
function readEvaluability(db: ReturnType<SqliteConnection['getDb']>, activationId: string, artifactId: string): ActivationEvaluability {
  try {
    const verdict = evaluateRuleActivation(db, activationId, artifactId);
    if (verdict.evaluable) return { evaluable: true };
    const reasonCode = verdict.reason.split(':', 1)[0]?.trim() ?? '';
    return reasonCode.length > 0 ? { evaluable: false, reasonCode } : { evaluable: 'unknown' };
  } catch {
    return { evaluable: 'unknown' };
  }
}

/** Validates an Owner-supplied enforcement; absent stays absent, invalid throws before any write. */
function parseOwnerEnforcement(input: OwnerMutationInput, operationLabel: string): PolicyEnforcement | undefined {
  if (input.enforcement === undefined) return undefined;
  const validation = validatePolicyEnforcement(input.enforcement);
  if (!validation.ok) throw new Error(`${operationLabel} requires a valid policy enforcement`);
  return validation.enforcement;
}

function makeActivationDecision(value: { activation: ActivationStatusRecord; artifactDigest: string; decision: 'continue_observing' | 'reject_after_shadow' | 'emergency_deactivate'; input: OwnerMutationInput }): ActivationDecisionRecord {
  const { activation, artifactDigest, decision, input } = value;
  return {
    decisionId: `decision-${randomUUID()}`,
    subject: { kind: 'activation', activationId: activation.activationId, artifactId: activation.artifactId, artifactDigest },
    decision, principal: input.actor.principal, authentication: input.actor.authentication,
    ...(input.actor.operator ? { operator: input.actor.operator } : {}), reasonCode: input.reasonCode,
    note: input.note?.trim() || null, evidenceSnapshotId: null, decidedAt: new Date().toISOString(),
  };
}

function unavailableShadowSummary(unavailableReason?: string): PromotionEvidenceSnapshot['shadowSummary'] {
  return {
    observed: null, matched: null, wouldBlock: null, wouldAllow: null,
    requireApproval: null, autoCorrect: null, errors: null, neutralControl: null,
    firstObservedAt: null, lastObservedAt: null,
    ...(unavailableReason !== undefined ? { unavailableReason } : {}),
  };
}

/**
 * PRI-577: RuleCode event telemetry candidate directories, in priority order.
 *
 * Runtime convention is `.pd/logs`, but the v1 EventLog writer
 * (openclaw-plugin `src/core/event-log.ts`) still emits `events_*.jsonl` under
 * `.state/logs`. No production code ever created `.pd/logs`, so scanning only
 * that path made every activation's shadow metrics report "unavailable" in the
 * console while real evaluations accumulated unread in `.state/logs`. Readers
 * scan both candidates until the writer migrates (ERR-031: both readers derive
 * from this same list — the single source is the host-runtime constant
 * `RUNTIME_EVENT_LOG_CANDIDATE_DIRS`, shared with the PRI-1017 budget
 * observation reader so the two readers can never drift).
 */
export const RULECODE_EVENT_LOG_CANDIDATE_DIRS: readonly string[] = RUNTIME_EVENT_LOG_CANDIDATE_DIRS;

// 5B: the scan itself lives in host-runtime so the Console Owner review and
// the CLI promotion path cannot drift. Kept as a re-export because existing
// tests import it from this module.
export { collectRuleCodeEventEntries };
export type { CollectedRuleCodeEventEntries } from '@principles/host-runtime';

export interface RuleHostFaultSignatureCount {
  /** Raw `rulehost_unhealthy` event rows in scope. */
  rawRows: number;
  /**
   * Distinct fault signatures. `null` when at least one row was missing the
   * signature fields — an incomplete dedup is reported as UNKNOWN rather than
   * as a plausible-looking number (PRI-1211).
   */
  distinctSignatures: number | null;
  /** Rows that could not be attributed to a signature (missing fields). */
  undedupableRows: number;
  status: 'ok' | 'undedupable';
}

/**
 * PRI-1211: count RuleHost fault SIGNATURES separately from raw event rows.
 *
 * The OpenClaw adapter (`openclaw-plugin/src/hooks/gate.ts`) deduplicates
 * faults in-process on
 * `stateDir|kind|mode|activationId|artifactId|reason`. The persisted row does
 * NOT carry `stateDir`, `kind` (it is the event type) or `mode`, so the
 * reader-visible signature is `activationId + artifactId + reason`:
 * `activationId` already fixes the activation's mode, and `stateDir` is the
 * log the rows were read from. Matching the producer key exactly is what makes
 * "N signatures" mean the same thing on both sides.
 *
 * Rows written before the producer deduplicated are still dedupable here — the
 * three fields were already required by the event schema; the count is the
 * number of distinct defects, independent of how many rows recorded them. A
 * row that DOES lack them cannot be deduplicated: it is counted as
 * `undedupableRows`, and `distinctSignatures` becomes `null` (never 0).
 *
 * Pure function: no I/O, no mutation of the entries. The window is
 * `[minimumTime, maximumTime]` (both inclusive) and is supplied by the caller;
 * rows with an invalid, empty, null or future timestamp are excluded.
 */
export function countRuleHostFaultSignatures(
  entries: readonly unknown[],
  activationId: string,
  window: { minimumTime: number; maximumTime: number },
): RuleHostFaultSignatureCount {
  const signatures = new Set<string>();
  let rawRows = 0;
  let undedupableRows = 0;
  for (const entry of entries) {
    if (!isRecord(entry) || !isTimestampInWindow(entry.ts, window.minimumTime, window.maximumTime)) continue;
    if (entry.type !== 'rulehost_unhealthy' || !isRecord(entry.data) || entry.data.activationId !== activationId) continue;
    rawRows += 1;
    const { artifactId, reason } = entry.data;
    if (typeof artifactId !== 'string' || artifactId === '' || typeof reason !== 'string' || reason === '') {
      undedupableRows += 1;
      continue;
    }
    signatures.add(`${artifactId}\u0000${reason}`);
  }
  return {
    rawRows,
    distinctSignatures: undedupableRows > 0 ? null : signatures.size,
    undedupableRows,
    status: undedupableRows > 0 ? 'undedupable' : 'ok',
  };
}

/**
 * PRI-1211 known gap (deliberately NOT fixed here): `rulehost_evaluated` carries
 * no field distinguishing "no armed rules" from "rule load failed", so these
 * eligible/matched counts cannot assert rule-load health. Closing that gap
 * requires adding a field at EMISSION time — a write-path change this
 * read/display-only task is explicitly forbidden from making. Recorded here so
 * nobody later reads the counts as proof that rules loaded.
 */
function readRuleCodeTelemetry(workspaceDir: string, activationId: string, options: { decisions: readonly ActivationDecisionRecord[]; promotionHostKind?: string; policyArtifact?: boolean }): { shadowSummary: PromotionEvidenceSnapshot['shadowSummary']; metrics: RuleCodeTelemetryMetrics } {
  const { decisions } = options;
  const countCircuitTrips = (minimumTime: number, maximumTime: number) => decisions.filter(decision => decision.decision === 'safety_isolate' && isTimestampInWindow(decision.decidedAt, minimumTime, maximumTime)).length;
  const now = Date.now();
  const unavailableWindow = (minimumTime: number, maximumTime: number): RuleCodeTelemetryWindow => ({ eligible: null, matched: null, blocked: null, unhealthy: null, unhealthySignatures: null, unhealthySignatureStatus: 'unknown', circuitTrips: countCircuitTrips(minimumTime, maximumTime), toolDistribution: null });
  if (options.policyArtifact === true) {
    return {
      shadowSummary: readPolicyShadowSummary({ workspaceDir, activationId, targetHostKind: options.promotionHostKind }),
      metrics: { last24Hours: unavailableWindow(now - 24 * 60 * 60 * 1000, now), last7Days: unavailableWindow(now - 7 * 24 * 60 * 60 * 1000, now), representativeSamples: [] },
    };
  }
  const collected = collectRuleCodeEventEntries(workspaceDir);
  if (collected.sourceDirsFound === 0) return { shadowSummary: unavailableShadowSummary('rulecode_event_log_source_missing'), metrics: { last24Hours: unavailableWindow(now - 24 * 60 * 60 * 1000, now), last7Days: unavailableWindow(now - 7 * 24 * 60 * 60 * 1000, now), representativeSamples: [] } };
  const { entries } = collected;
  const summarizeWindow = (minimumTime: number, maximumTime: number): RuleCodeTelemetryWindow => {
    let eligible = 0; let matched = 0; let blocked = 0; const tools: Record<string, number> = {};
    for (const entry of entries) {
      if (!isRecord(entry) || !isTimestampInWindow(entry.ts, minimumTime, maximumTime) || !isRecord(entry.data) || entry.data.activationId !== activationId) continue;
      if (entry.type === 'rulehost_unhealthy') continue;
      if (entry.type !== 'rulehost_evaluated' || entry.data.activationMode !== 'live') continue;
      eligible += 1; if (entry.data.matched === true) matched += 1; if (entry.data.decision === 'block') blocked += 1;
      if (typeof entry.data.toolName === 'string') tools[entry.data.toolName] = (tools[entry.data.toolName] ?? 0) + 1;
    }
    // PRI-1211: the raw row count and the deduplicated signature count are
    // TWO facts. `unhealthy` keeps the historical raw-row meaning; the
    // signature figure is additive and never replaces it.
    const faults = countRuleHostFaultSignatures(entries, activationId, { minimumTime, maximumTime });
    return { eligible, matched, blocked, unhealthy: faults.rawRows, unhealthySignatures: faults.distinctSignatures, unhealthySignatureStatus: faults.status, circuitTrips: countCircuitTrips(minimumTime, maximumTime), toolDistribution: tools };
  };
  const representativeSamples: RuleCodeTelemetryMetrics['representativeSamples'] = [];
  for (const entry of entries) {
    if (representativeSamples.length >= 6) break;
    if (!isRecord(entry) || entry.type !== 'rulehost_evaluated' || !isRecord(entry.data) || entry.data.activationId !== activationId || typeof entry.data.toolName !== 'string' || typeof entry.data.decision !== 'string') continue;
    const filePath = typeof entry.data.filePath === 'string' ? entry.data.filePath : '';
    representativeSamples.push({ toolName: entry.data.toolName, decision: entry.data.decision, pathCategory: path.extname(filePath) || (filePath ? 'workspace_path' : 'no_path') });
  }
  // SPEC-RULECODE-HOST-PROMOTION-001 B3: the promotion shadow summary counts
  // only samples attributed to the workspace's resolved promotion host —
  // another host's samples (and pre-attribution legacy rows) can never
  // satisfy this host's readiness threshold.
  return { shadowSummary: summarizeRuleCodeShadowEvents(entries, activationId, options.promotionHostKind), metrics: { last24Hours: summarizeWindow(now - 24 * 60 * 60 * 1000, now), last7Days: summarizeWindow(now - 7 * 24 * 60 * 60 * 1000, now), representativeSamples } };
}

export class ActivationsConsoleModel {
  private readonly workspaceDir: string;
  private readonly governanceAuditWriter: GovernanceAuditWriter;

  constructor(workspaceDir: string, governanceAuditWriter: GovernanceAuditWriter = writeGovernanceAction) {
    this.workspaceDir = workspaceDir;
    this.governanceAuditWriter = governanceAuditWriter;
  }

  async previewApprovedRuleRevision(activationId: string) {
    const handle = await createRuntimeStateHandle({ workspaceDir: this.workspaceDir, readonly: true, bootstrapIfMissing: false, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    try {
      const ledger = new PrincipleTreeLedgerAdapter({ stateDir: path.join(this.workspaceDir, '.state') });
      return await previewApprovedRuleRevision({ stateManager: handle.stateManager,
        ledger: { resolveForCandidate: async id => ledger.resolveCandidatePrincipleIdentity(id, 'rule'),
          withLockedRuleCandidateIdentity: (id, operation, connection) => ledger.withLockedRuleCandidateIdentity(id, operation, connection) }, activationId });
    } finally { await handle.close(); }
  }

  async reviseApprovedRuleOnce(activationId: string, input: ApprovedRuleRevisionRequest, actor: OwnerPromotionActor) {
    const handle = await createRuntimeStateHandle({ workspaceDir: this.workspaceDir, bootstrapIfMissing: false });
    try {
      const ledger = new PrincipleTreeLedgerAdapter({ stateDir: path.join(this.workspaceDir, '.state') });
      return await reviseApprovedRuleOnce({ stateManager: handle.stateManager,
        ledger: { resolveForCandidate: async id => ledger.resolveCandidatePrincipleIdentity(id, 'rule'),
          withLockedRuleCandidateIdentity: (id, operation, connection) => ledger.withLockedRuleCandidateIdentity(id, operation, connection) }, activationId, ...input, actor });
    } finally { await handle.close(); }
  }

  private async readGlobalPause(store: SqliteActivationSafetyStore, actor: OwnerPromotionActor | null): Promise<GlobalPauseControl> {
    const owner = actor?.principal.kind === 'configured_owner'
      && (actor.authentication.method === 'console_token' || actor.authentication.method === 'local_owner_session');
    const canPause = owner || (actor?.principal.kind === 'break_glass' && actor.authentication.method === 'local_break_glass');
    let current: GlobalRuleCodePause | null;
    try {
      current = await store.getActiveGlobalPause();
    } catch {
      // An unreadable latch is not proof it is clear. Preserve emergency containment.
      return { status: 'unknown', canPause };
    }
    if (!current) return { status: 'clear', canPause };
    if (!owner) return { status: 'paused', release: null };
    const config = loadPdConfig(this.workspaceDir);
    const release = config.ok && isFeatureEnabled(computeFlagsFromLoadResult(config), 'rulecode_owner_live_decision')
      ? { pauseId: current.pauseId, version: current.version } : null;
    return { status: 'paused', release };
  }

  async getActivations(targetHost?: PromptInjectionTargetHost, consoleActor?: OwnerPromotionActor | null): Promise<ActivationsResponse> {
    // PRI-1210: workspace-level fact, independent of the activation list — the
    // marker is read even when state.db is missing, because "the governance
    // store is unavailable" is exactly what produces the marker.
    const enforcement = readDegradedEnforcement(this.workspaceDir);
    const stateDbPath = resolveStateDbPath(this.workspaceDir);
    if (!fs.existsSync(stateDbPath)) {
      return { activations: [], status: 'degraded', reason: 'state.db not found — workspace may not be initialized', nextAction: 'Run pd runtime diagnostics to check workspace state', reasonCode: 'state_db_missing', enforcement };
    }

    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const controls: Pick<ActivationsResponse, 'globalPause'> = {};
    try {
      const safetyStore = new SqliteActivationSafetyStore(conn);
      if (consoleActor !== undefined) controls.globalPause = await this.readGlobalPause(safetyStore, consoleActor);
      const activationStore = new SqliteActivationStateStore(conn);
      const artifactStore = new SqlitePIArtifactStore(conn);

      let allActivations: ActivationStatusRecord[];
      try {
        allActivations = await activationStore.listAllActivations();
      } catch (err) {
        if (isMissingTableError(err)) {
          return { activations: [], status: 'degraded', reason: 'activation table not found — workspace may not be initialized', nextAction: 'Run pd runtime internalization integrity to check schema', reasonCode: 'activation_table_missing', enforcement, ...controls };
        }
        throw err;
      }

      // Build artifactId → principleId map. Bug-O L2 fix: use extractPrincipleId
      // (4-step fallback: column → parsed.principleId → parsed.sourcePrincipleId
      // → parsed.principleDraft.title) instead of only reading the column.
      // Without this, dreamer artifacts whose sourcePrincipleId was stripped
      // (non-core-principle case) would show 'unlinked' even when contentJson
      // carries a resolvable principleId.
      //
      // PRI-491: also collect contextVersion + evidenceRefs from contentJson so
      // the Console can show whether a rule will block and why. rc-1/rc-2:
      // contentJson is parsed as unknown and type-narrowed with typeof; never
      // `as`-cast without a prior typeof check.
      const artifactPrincipleMap = new Map<string, string | null>();
      const artifactMetadata = new Map<string, { contextVersion: 'v1' | 'v2'; evidenceRefs: string[] | null }>();
      const danglingArtifactIds = new Set<string>();
      const rulePolicyArtifactIds = new Set<string>();
      const digests = approvedPromptDigests(conn, consoleActor ?? undefined);
      const reviewed = new Map<string, PIArtifactRecord>();
      for (const activation of allActivations) {
        if (!artifactPrincipleMap.has(activation.artifactId)) {
          try {
            const artifact: PIArtifactRecord | null = await artifactStore.getArtifactById(activation.artifactId);
            if (!artifact) {
              danglingArtifactIds.add(activation.artifactId);
              artifactPrincipleMap.set(activation.artifactId, null);
            } else {
              const digest = digests.get(artifact.artifactId);
              if (digest && computeArtifactDigest(artifact) === digest) reviewed.set(artifact.artifactId, artifact);
              const principleId = extractPrincipleId(toSnapshot(artifact));
              artifactPrincipleMap.set(activation.artifactId, principleId);

              // PRI-491: extract contextVersion + evidenceRefs from contentJson.
              // rc-1: treat parsed JSON as unknown; rc-2: narrow with typeof.
              let parsedContent: Record<string, unknown> | null = null;
              try {
                const parsed: unknown = JSON.parse(artifact.contentJson);
                if (isRecord(parsed)) {
                  parsedContent = parsed;
                }
              } catch {
                // Malformed contentJson — treat as no metadata. Not dangling,
                // just unreadable; the principleId may still resolve via column.
              }
              const requiresCtxV2 = parsedContent !== null
                && Object.hasOwn(parsedContent, 'requiresContextVersion')
                && parsedContent.requiresContextVersion === 2;
              const contextVersion: 'v1' | 'v2' = requiresCtxV2 ? 'v2' : 'v1';
              const evidenceRefs = parsedContent !== null ? extractEvidenceRefs(parsedContent) : null;
              artifactMetadata.set(activation.artifactId, { contextVersion, evidenceRefs });
              if (isRulePolicyArtifactContent(parsedContent)) rulePolicyArtifactIds.add(activation.artifactId);
            }
          } catch (err) {
            if (isMissingTableError(err)) {
              artifactPrincipleMap.set(activation.artifactId, null);
            } else {
              throw err;
            }
          }
        }
      }

      const controlByActivation = new Map<string, ActivationControlState>();
      const hasPromotionDecision = new Set<string>();
      for (const activation of allActivations) {
        const control = await safetyStore.getControlState(activation.activationId);
        if (control) controlByActivation.set(activation.activationId, control);
        const decisions = await safetyStore.listDecisions(activation.activationId);
        if (decisions.some(decision => decision.decision === 'promote_live')) hasPromotionDecision.add(activation.activationId);
      }

      const facts: ActivationRecord[] = allActivations.map((record) => {
        const meta = artifactMetadata.get(record.artifactId);
        const contextVersion = meta?.contextVersion;
        const evidenceRefs = meta?.evidenceRefs ?? undefined;
        const evidenceSummary = evidenceRefs && evidenceRefs.length > 0
          ? `${evidenceRefs.length} evidence ref(s): ${evidenceRefs.slice(0, 3).join(', ')}${evidenceRefs.length > 3 ? '...' : ''}`
          : undefined;

        // Derive mode from action (shadow_activate -> shadow, live_activate -> live).
        const mode: 'shadow' | 'live' | undefined = record.action === 'code_tool_hook_shadow_activate'
          ? 'shadow'
          : record.action === 'code_tool_hook_live_activate'
            ? 'live'
            : undefined;

        // Derive status: deactivated > active (matches CLI).
        let status: 'active' | 'deactivated' | 'suspended_by_flag';
        let nextAction: string | undefined;
        if (record.deactivatedAt) {
          status = 'deactivated';
          nextAction = undefined;
        } else {
          status = 'active';
          if (mode === 'shadow') {
            nextAction = 'Keep shadow; promotion requires an authenticated Owner decision, immutable evidence bindings, and a passing Promotion Readiness result.';
          } else if (mode === 'live') {
            nextAction = `pd activation deactivate --activation-id ${record.activationId}`;
          } else {
            nextAction = undefined;
          }
        }

        const evaluability = status === 'active' && record.channel === 'code_tool_hook' && rulePolicyArtifactIds.has(record.artifactId)
          ? readEvaluability(conn.getDb(), record.activationId, record.artifactId)
          : undefined;
        const artifact = reviewed.get(record.artifactId);
        const preview = artifact && reviewedPromptPreview(record, artifact);
        const enriched: ActivationRecord = {
          ...(preview ? { reviewedPromptPreview: preview } : {}),
          activationId: record.activationId,
          artifactId: record.artifactId,
          principleId: artifactPrincipleMap.get(record.artifactId) ?? 'unlinked',
          channel: record.channel,
          action: record.action,
          targetRef: record.targetRef,
          activatedAt: record.activatedAt,
          promotedAt: record.promotedAt ?? null,
          deactivatedAt: record.deactivatedAt,
          mode,
          status,
          contextVersion,
          evidenceRefs,
          evidenceSummary,
          nextAction,
          enforcement: controlByActivation.get(record.activationId)?.enforcement,
          ...(evaluability ? { evaluability } : {}),
          ...(mode === 'live' && !hasPromotionDecision.has(record.activationId) ? {
            legacyDecisionUnknown: true,
            ownerReviewDueAt: new Date(new Date(record.promotedAt ?? record.activatedAt ?? Date.now()).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          } : {}),
        };
        if (danglingArtifactIds.has(record.artifactId)) {
          enriched.warning = `artifact_id "${record.artifactId}" does not exist in pi_artifacts - activation is orphaned`;
        }
        return enriched;
      });

      // PD_PROMPT_CAPACITY_V1 R-A3: per-live-prompt-activation injection
      // status with positive single-item evidence. Degradation is observable
      // (route summary carries the reason) and never turns a row "healthy"
      // by omission (rc-9 / AC-06).
      // PRI-1017: the status projection runs under the workspace's most
      // recent runtime budget OBSERVATION for the target host, so per-row
      // `budget` figures match the budget the last real injection used —
      // SPEC §6.1's same-budget rule for this surface too.
      let promptInjectionRoute: PromptInjectionRouteSummaryWire | undefined;
      let statusByActivation: Map<string, PromptActivationInjectionStatusWire> | undefined;
      try {
        const budgetFacts = selectConsoleRuntimeBudgetFacts({
          workspaceDir: this.workspaceDir,
          ...(targetHost !== undefined ? { targetHost } : {}),
        });
        const perHostBudget = new Map(
          [...budgetFacts.perHost].map(([hostKind, observation]) => [hostKind, runtimeBudgetObservationToResolution(observation)] as const),
        );
        // PRI-1020: hosts with no fresh observation fall back to the Owner's
        // declared basis (.pd/config.yaml promptBudget), same as the grouped
        // surface — observation wins when present.
        const configLoad = loadPdConfig(this.workspaceDir);
        const declaredConfig = configLoad.ok ? configLoad.effective.config.promptBudget : undefined;
        const declaredHosts = new Set<PromptInjectionTargetHost>();
        for (const hostKind of PROMPT_BUDGET_HOST_KINDS) {
          if (perHostBudget.has(hostKind)) continue;
          const declared = operatorDeclaredBudgetResolution(declaredConfig, hostKind);
          if (declared !== undefined) {
            perHostBudget.set(hostKind, declared);
            declaredHosts.add(hostKind);
          }
        }
        const report = await readPromptActivationInjectionStatuses({
          workspaceDir: this.workspaceDir,
          ...(targetHost !== undefined ? { targetHost } : {}),
          ...(budgetFacts.selected !== undefined
            ? { promptBudget: runtimeBudgetObservationToResolution(budgetFacts.selected) }
            : {}),
          ...(perHostBudget.size > 0 ? { perHostPromptBudget: Object.fromEntries(perHostBudget) } : {}),
        });
        // The status report resolved the route internally; bind the observation
        // to THAT host only. A stale observation is never presented as current.
        // PRI-1020: nor when a declared basis actually backed the route — the
        // stale marker would contradict the declared source label.
        const decidedHost = report.route.status === 'confirmed' ? report.route.hostKind : undefined;
        const usedObservation = decidedHost !== undefined ? budgetFacts.perHost.get(decidedHost) : undefined;
        const staleObservation = decidedHost !== undefined && usedObservation === undefined && !declaredHosts.has(decidedHost)
          ? budgetFacts.stalePerHost.get(decidedHost)
          : undefined;
        promptInjectionRoute = {
          status: report.route.status,
          ...(report.route.hostKind !== undefined ? { hostKind: report.route.hostKind } : {}),
          ...(report.route.route !== undefined ? { route: report.route.route } : {}),
          // PRI-1137: rotation truth of the ONE shared route is a route
          // fact, not a per-row re-derivation. Final review P1-1: three
          // states — an unbound multi-host workspace stays `unknown`, it is
          // never flattened into "all hosts are FIFO".
          productionRotation: productionRouteRotationState({
            workspaceDir: this.workspaceDir,
            ...(targetHost !== undefined ? { targetHost } : {}),
          }).state,
          ...(report.route.unconfirmedReason !== undefined ? { unconfirmedReason: report.route.unconfirmedReason } : {}),
          ...(report.route.nextAction !== undefined ? { nextAction: report.route.nextAction } : {}),
          ...(report.globalReason !== undefined ? { globalReason: report.globalReason } : {}),
          ...(report.budgetProvenance?.capacitySource !== undefined ? { budgetCapacitySource: report.budgetProvenance.capacitySource } : {}),
          ...(report.budgetProvenance?.capacityStatus !== undefined ? { budgetCapacityStatus: report.budgetProvenance.capacityStatus } : {}),
          ...(report.budgetProvenance?.contextWindowTokens !== undefined ? { budgetContextWindowTokens: report.budgetProvenance.contextWindowTokens } : {}),
          ...(staleObservation !== undefined
            ? { budgetFallbackReason: RUNTIME_BUDGET_OBSERVATION_STALE_REASON }
            : report.budgetProvenance?.fallbackReason !== undefined
              ? { budgetFallbackReason: report.budgetProvenance.fallbackReason }
              : {}),
          ...(usedObservation !== undefined ? { budgetObservedAt: usedObservation.observedAt } : {}),
        };
        statusByActivation = new Map(report.statuses.map((entry): [string, PromptActivationInjectionStatusWire] => [
          entry.activationId,
          {
            activationId: entry.activationId,
            status: entry.status,
            ...(entry.inCurrentWindow !== undefined ? { inCurrentWindow: entry.inCurrentWindow } : {}),
            ...(entry.costChars !== undefined ? { costChars: entry.costChars } : {}),
            ...(entry.budget !== undefined ? { budget: entry.budget } : {}),
            ...(entry.budgetScope !== undefined ? { budgetScope: entry.budgetScope } : {}),
            ...(entry.route !== undefined ? { route: entry.route } : {}),
            ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
            ...(entry.perHostFits !== undefined
              ? { perHostFits: entry.perHostFits.map((fit) => ({ hostKind: fit.hostKind, tierFit: fit.tierFit })) }
              : {}),
          },
        ]));
      } catch (err) {
        const message = errorMessage(err);
        promptInjectionRoute = {
          status: 'unconfirmed',
          unconfirmedReason: `injection_status_reader_failed: ${message}`,
          nextAction: 'check workspace .pd/state.db readability and the host declarations',
        };
      }
      for (const fact of facts) {
        if (fact.channel === 'prompt' && fact.status !== 'deactivated') {
          const entry = statusByActivation?.get(fact.activationId);
          if (entry !== undefined) fact.promptInjection = entry;
        }
      }

      // rc-9: surface dangling references instead of silently returning a degraded list.
      if (danglingArtifactIds.size > 0) {
        return {
          activations: facts,
          status: 'degraded',
          reason: `${danglingArtifactIds.size} activation(s) reference non-existent artifact_id(s): ${Array.from(danglingArtifactIds).join(', ')}`,
          nextAction: 'Run pd runtime internalization integrity to check for orphaned activations',
          reasonCode: 'dangling_artifact_references',
          promptInjectionRoute,
          enforcement,
          ...controls,
        };
      }

      return {
        activations: facts,
        status: 'ok',
        promptInjectionRoute,
        enforcement,
        ...controls,
      };
    } catch (err) {
      const message = errorMessage(err);
      return {
        activations: [],
        status: 'degraded',
        reason: `activation read failed: ${message}`,
        nextAction: 'Run pd runtime diagnostics to check workspace .pd/state.db readability',
        reasonCode: 'activation_read_failed',
        enforcement,
        ...controls,
      };
    } finally {
      try { conn.close(); } catch { /* best-effort */ }
    }
  }

  async getOwnerReview(activationId: string, ownerIdentityConfigured = false, options?: { ownerActor?: OwnerPromotionActor; routeContext?: { servedThroughAuthenticatedConsoleRoute: boolean } }): Promise<RuleCodeOwnerReview> {
    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    try {
      const activationStore = new SqliteActivationStateStore(conn);
      const artifactStore = new SqlitePIArtifactStore(conn);
      const safetyStore = new SqliteActivationSafetyStore(conn);
      const codeActivations = await activationStore.listCodeToolHookActivations(true);
      const matches = codeActivations.filter(record => record.activationId === activationId);
      if (matches.length !== 1) throw new Error(`Owner review requires exactly one RuleCode activation: ${activationId}`);
      const [activation] = matches;
      if (!activation) throw new Error(`Activation not found: ${activationId}`);
      const artifact = await artifactStore.getArtifactById(activation.artifactId);
      if (!artifact) throw new Error(`Artifact not found for activation: ${activation.artifactId}`);
      const digest = `sha256:${createHash('sha256').update(JSON.stringify(artifact), 'utf8').digest('hex')}`;
      const decisions = await safetyStore.listDecisions(activationId);
      // PRI-813: the promotion host contract follows the workspace's REAL
      // host declarations — a Codex (or multi-host) workspace no longer
      // inherits the OpenClaw capability claim (fail closed, null contract).
      // Resolved BEFORE telemetry so the shadow summary can attribute samples
      // to the SAME host the readiness checks will run against
      // (SPEC-RULECODE-HOST-PROMOTION-001 B3).
      const promotionHost = resolvePromotionHostLiveness(this.workspaceDir);
      // Review R4/P1: PER-CAPABILITY target-environment evidence, produced
      // fresh for THIS evaluation (never cached). Each entry states exactly
      // what it proved — no evidence is reused across capabilities:
      // - pd_status / rulecode_deactivate: the REAL pd CLI subprocess probes
      //   (shared host-runtime implementation; the status listing must
      //   contain this activation; deactivate runs its real --dry-run
      //   validation path — no audit write, no mutation);
      // - mode_declare / mode_waive: the REAL pd mode entries, refused
      //   with session_not_found after the trajectory lookup and before any
      //   write (a session id that cannot exist; nothing is recorded);
      // - rulecode_global_pause: the durable pause substrate of THIS
      //   workspace is writable — a transaction-rollback probe inserts a
      //   probe pause row, verifies it, rolls back, and asserts the table is
      //   unchanged afterwards. Substrate evidence only; the browser-to-HTTP
      //   entry path remains e2e/isolated-route-test evidence and is NOT
      //   claimed here;
      // - owner_review_access: THIS readiness evaluation is being served
      //   through a real authenticated Console HTTP route (the owner-review
      //   GET or the promote POST passed the signal down) — the entry exists,
      //   dispatches, authenticates, and binds to this workspace, observed
      //   right now.
      const recoveryCapabilities: RecoveryCapabilityEvidence[] = [];
      try {
        const { resolveCliRecoveryEntry, probeCliActivationStatus, probeCliDeactivateDryRun, probeCliModeDeclare, probeCliModeWaive } = await import('@principles/host-runtime');
        const cliEntry = resolveCliRecoveryEntry();
        if (cliEntry === null) {
          recoveryCapabilities.push(
            { capabilityId: 'pd_status', channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd CLI entry not found in this environment' },
            { capabilityId: 'rulecode_deactivate', channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd CLI entry not found in this environment' },
            { capabilityId: 'mode_declare', channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd CLI entry not found in this environment' },
            { capabilityId: 'mode_waive', channel: 'cli', ok: false, workspaceMatched: false, detail: 'pd CLI entry not found in this environment' },
          );
        } else {
          // Concurrent: four sequential subprocess probes would not fit one console request budget.
          recoveryCapabilities.push(...await Promise.all([
            probeCliActivationStatus({ cliEntry, workspaceDir: this.workspaceDir, expectedActivationId: activationId }),
            probeCliDeactivateDryRun({ cliEntry, workspaceDir: this.workspaceDir }),
            probeCliModeDeclare({ cliEntry, workspaceDir: this.workspaceDir }),
            probeCliModeWaive({ cliEntry, workspaceDir: this.workspaceDir }),
          ]));
        }
      } catch (error: unknown) {
        const detail = errorMessage(error);
        recoveryCapabilities.push(
          { capabilityId: 'pd_status', channel: 'cli', ok: false, workspaceMatched: false, detail: `cli probe failed: ${detail}` },
          { capabilityId: 'rulecode_deactivate', channel: 'cli', ok: false, workspaceMatched: false, detail: `cli probe failed: ${detail}` },
          { capabilityId: 'mode_declare', channel: 'cli', ok: false, workspaceMatched: false, detail: `cli probe failed: ${detail}` },
          { capabilityId: 'mode_waive', channel: 'cli', ok: false, workspaceMatched: false, detail: `cli probe failed: ${detail}` },
        );
      }
      recoveryCapabilities.push(this.probePauseSubstrate());
      recoveryCapabilities.push({
        capabilityId: 'owner_review_access',
        channel: 'console',
        ok: options?.routeContext?.servedThroughAuthenticatedConsoleRoute === true,
        workspaceMatched: options?.routeContext?.servedThroughAuthenticatedConsoleRoute === true,
        detail: options?.routeContext?.servedThroughAuthenticatedConsoleRoute === true
          ? undefined
          : 'this readiness evaluation was not served through an authenticated Console HTTP route (direct model call); the owner-review entry is therefore not evidenced',
      });
      const recoveryStoreProbe: RecoveryReachabilityEvidence = {
        source: 'console-route-served',
        ok: recoveryCapabilities.every(capability => capability.ok),
        workspaceMatched: recoveryCapabilities.every(capability => capability.workspaceMatched),
        capabilities: recoveryCapabilities,
      };
      let content: Record<string, unknown> | null = null;
      try { const parsed: unknown = JSON.parse(artifact.contentJson); if (isRecord(parsed)) content = parsed; } catch { /* readiness reports validation failure */ }
      const telemetry = readRuleCodeTelemetry(this.workspaceDir, activationId, { decisions, promotionHostKind: promotionHost.ok ? promotionHost.hostKind : undefined, policyArtifact: isRulePolicyArtifactContent(content) });
      const flags = computeFlagsFromLoadResult(loadPdConfig(this.workspaceDir));
      // PRI-634-F R3 (SPEC P1-1): promotion readiness evaluates through the
      // SAME workspace host-declaration resolver as CLI/Approvals — the bare
      // baseline must never serve as an existence proof here. Unresolvable
      // provenance degrades to the legacy readiness behavior (read-model
      // probe, not a mutation), consistent with the CLI readiness writer.
      const toolSemantics = resolveWorkspaceHostToolSemantics(this.workspaceDir);
      const writer = new RuleHostWriter();
      const reader = new PromotionReadinessReader({
        listCodeToolHookActivations: () => activationStore.listCodeToolHookActivations(true),
        getArtifactById: id => artifactStore.getArtifactById(id),
        computeArtifactDigest: value => `sha256:${createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')}`,
        validateProductionArtifact: value => writer.canActivate(value),
        collectHostChecks: async value => {
          const liveArtifacts: PIArtifactSnapshot[] = [];
          for (const active of codeActivations) {
            if (active.action !== 'code_tool_hook_live_activate' || active.deactivatedAt !== null) continue;
            const liveArtifact = await artifactStore.getArtifactById(active.artifactId);
            if (liveArtifact) liveArtifacts.push(liveArtifact);
          }
          return collectOpenClawPromotionChecks(value, {
            ownerIdentityConfigured,
            safetyControlsEnabled: isFeatureEnabled(flags, 'rulecode_safety_controls'),
            hostContract: promotionHost.ok ? promotionHost.hostContract : null,
            // SPEC-RULECODE-HOST-PROMOTION-001 B: the contract version the
            // resolver handed out — a shape-valid contract of the WRONG host
            // version must fail runtime_compatibility, not pass as-is.
            ...(promotionHost.ok ? { expectedHostContractVersion: promotionHost.hostRuntimeVersion } : {}),
            existingLiveArtifacts: liveArtifacts,
            // Review R3/P1: composition executes through the production
            // boundary and needs the same root the replay normalizes against.
            projectDir: this.workspaceDir,
            ...(toolSemantics.ok ? { toolSemantics: toolSemantics.registry } : {}),
            // Review R3/P1: console-side target-environment reachability —
            // prove the recovery controls' DURABLE SUBSTRATE is reachable
            // from this process by reading the same safety store the pause
            // handler writes (non-destructive). The authenticated owner
            // review route serving this very request is the entry evidence
            // for this surface; the Owner-browser → HTTP entry path is
            // e2e/isolated-test evidence, deliberately NOT claimed here.
            recoveryReachability: recoveryStoreProbe,
            validateProductionArtifact: candidate => writer.canActivate(candidate),
          });
        },
        buildEvidenceSnapshot: (checks, value, evaluationId) => {
          return buildPromotionEvidenceSnapshot({
            activationId,
            evaluationId,
            checks,
            artifact: value,
            expectedArtifactDigest: digest,
            // Bind the real authenticated actor; null (not a placeholder) when
            // the review is read without an Owner session.
            ownerIdentity: options?.ownerActor ?? null,
            hostRuntimeVersion: promotionHost.ok ? promotionHost.hostRuntimeVersion : promotionHost.reason,
            shadowSummary: telemetry.shadowSummary,
          });
        },
        newEvaluationId: () => `readiness-${randomUUID()}`,
        // The Owner's level is judged against the channels this workspace has proven.
        policyEnforcementHost: () => declaredPolicyEnforcementHost(this.workspaceDir),
      });
      let approvedBlockRate: number | null = null;
      let promotion: ActivationDecisionRecord | undefined;
      for (let index = decisions.length - 1; index >= 0; index -= 1) {
        const candidate = decisions[index];
        if (candidate?.decision === 'promote_live' && candidate.evidenceSnapshotId !== null) {
          promotion = candidate;
          break;
        }
      }
      if (promotion?.evidenceSnapshotId) {
        const row: unknown = conn.getDb().prepare('SELECT shadow_summary FROM activation_evidence_snapshots WHERE snapshot_id = ?').get(promotion.evidenceSnapshotId);
        if (isRecord(row) && typeof row.shadow_summary === 'string') {
          try {
            const summary: unknown = JSON.parse(row.shadow_summary);
            if (isRecord(summary) && typeof summary.observed === 'number' && summary.observed > 0 && typeof summary.wouldBlock === 'number') {
              approvedBlockRate = summary.wouldBlock / summary.observed;
            }
          } catch { /* malformed immutable evidence leaves drift unavailable */ }
        }
      }
      const live24 = telemetry.metrics.last24Hours;
      const liveBlockRate = live24.eligible !== null && live24.eligible > 0 && live24.blocked !== null
        ? live24.blocked / live24.eligible
        : null;
      const readiness = await reader.evaluate({ activationId, expectedArtifactId: artifact.artifactId, expectedArtifactDigest: digest });
      const live = activation.action === 'code_tool_hook_live_activate';
      const repairHost = live ? singlePolicyEnforcementHost(this.workspaceDir) : null;
      const constraint = live ? policyEnforcementConstraintOf(content) : null;
      return {
        activation,
        artifact: { artifactId: artifact.artifactId, digest, sourceTaskId: artifact.sourceTaskId, lineageArtifactIds: [...artifact.lineageArtifactIds], content },
        readiness,
        ...(repairHost ? { repairHost: repairHost.kind } : {}),
        policyEnforcementOptions: policyEnforcementOptionsOf(live
          ? constraint && repairHost ? { ...constraint, host: repairHost } : undefined
          : readiness.policyEnforcement),
        policyEnforcement: loadActivePolicies(conn).active.find((policy) => policy.activationId === activationId)?.enforcement ?? null,
        controlState: await safetyStore.getControlState(activationId),
        decisions,
        globalPause: await safetyStore.getActiveGlobalPause(),
        ownerDecisionEnabled: isFeatureEnabled(flags, 'rulecode_owner_live_decision'),
        runtimeCapability: {
          hostRuntimeVersion: promotionHost.ok ? promotionHost.hostRuntimeVersion : promotionHost.reason,
          shadowEvidence: promotionHost.ok ? promotionHost.hostContract.supportsShadowEvidence : false,
        },
        liveMetrics: telemetry.metrics,
        behaviorDrift: {
          approvedBlockRate,
          liveBlockRate,
          delta: approvedBlockRate === null || liveBlockRate === null ? null : liveBlockRate - approvedBlockRate,
        },
      };
    } finally { try { conn.close(); } catch { /* best effort */ } }
  }

  async continueObserving(activationId: string, input: OwnerMutationInput): Promise<{ decisionId: string }> {
    this.requireOwnerDecisionFeature();
    return this.withMutableRuleCode(activationId, async ({ store, activation, artifactDigest }) => {
      // Absent enforcement is inherited from the latest approval by the store; a supplied one must
      // be valid. Whether it may be written is the store's judgement, inside its transaction: it
      // keeps the approved level, so a supplied value is either that level (accepted, exactly as
      // inheriting it would be) or a change to it (refused as needing a new approval).
      const enforcement = parseOwnerEnforcement(input, 'Continue observing');
      return store.recordOwnerDecision({
        ...makeActivationDecision({ activation, artifactDigest, decision: 'continue_observing', input }),
        ...(enforcement === undefined ? {} : { enforcement }),
      }, input.idempotencyKey);
    });
  }

  async deactivateRuleCode(activationId: string, decision: 'reject_after_shadow' | 'emergency_deactivate', input: OwnerMutationInput): Promise<{ activationId: string; decisionId: string; deactivatedAt: string }> {
    if (decision === 'reject_after_shadow') this.requireOwnerDecisionFeature();
    return this.withMutableRuleCode(activationId, async ({ store, activation, artifactDigest }) =>
      authorizeGovernanceAction(
        path.join(this.workspaceDir, '.pd'),
        {
          action: 'deactivate',
          activationId,
          actor: 'owner',
          reasonCode: input.reasonCode,
          outcome: 'authorized',
        },
        () => store.deactivateWithDecision(
          makeActivationDecision({ activation, artifactDigest, decision, input }), input.idempotencyKey,
        ),
        this.governanceAuditWriter,
      ));
  }

  async recoverRuleCodeToShadow(activationId: string, expectedControlVersion: number, input: OwnerMutationInput): Promise<{ sourceActivationId: string; shadowActivationId: string; decisionId: string }> {
    this.requireOwnerDecisionFeature();
    return this.withMutableRuleCode(activationId, async ({ store, activation, artifactDigest, artifact }) => {
      // An Owner-selected enforcement must reach the recovery decision: the
      // route already accepts it, and silently dropping it made the recovered
      // shadow inherit a configuration the Owner did not choose (and left the
      // audit row unable to show the choice). Invalid values are refused here
      // rather than being written and failing later on read — and so is a level
      // that cannot act on this rule (e.g. block after a turn has ended).
      const enforcement = parseOwnerEnforcement(input, 'Recovery');
      assertOwnerEnforcementActs({ enforcement: input.enforcement, operationLabel: 'Recovery' }, artifact.contentJson, declaredPolicyEnforcementHost(this.workspaceDir));
      return store.recoverToShadow({
        ...makeActivationDecision({ activation, artifactDigest, decision: 'continue_observing', input }),
        decision: 'recover_to_shadow',
        ...(enforcement === undefined ? {} : { enforcement }),
      }, {
        expectedControlVersion, newActivationId: `activation-recovery-${randomUUID()}`, idempotencyKey: input.idempotencyKey,
        ...(input.reasonCode === 'repair_incompatible_live' ? { repair: {
          confirmed: input.confirmed === true, artifactId: input.artifactId ?? '', artifactDigest: input.artifactDigest ?? '',
          hostKind: input.hostKind ?? '', resolveHost: () => singlePolicyEnforcementHost(this.workspaceDir),
        } } : {}),
      });
    });
  }

  async pauseAllRuleCode(input: OwnerMutationInput): Promise<GlobalRuleCodePause> {
    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: false });
    try {
      const decision: ActivationDecisionRecord = {
        decisionId: `decision-${randomUUID()}`, subject: { kind: 'all_live_rulecode' }, decision: 'global_emergency_pause',
        principal: input.actor.principal, authentication: input.actor.authentication,
        ...(input.actor.operator ? { operator: input.actor.operator } : {}), reasonCode: input.reasonCode,
        note: input.note ?? null, evidenceSnapshotId: null, decidedAt: new Date().toISOString(),
      };
      return await authorizeGovernanceAction(
        path.join(this.workspaceDir, '.pd'),
        {
          action: 'global_pause',
          subject: 'all_live_rulecode',
          actor: 'owner',
          reasonCode: input.reasonCode,
          outcome: 'authorized',
        },
        () => new SqliteActivationSafetyStore(conn).pauseAllLive(decision, `pause-${randomUUID()}`, input.idempotencyKey),
        this.governanceAuditWriter,
      );
    } finally { try { conn.close(); } catch { /* best effort */ } }
  }

  async releaseRuleCodePause(pauseId: string, expectedVersion: number, input: OwnerMutationInput): Promise<GlobalRuleCodePause> {
    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: false });
    try {
      const decision: ActivationDecisionRecord = {
        decisionId: `decision-${randomUUID()}`, subject: { kind: 'all_live_rulecode' }, decision: 'global_emergency_pause_release',
        principal: input.actor.principal, authentication: input.actor.authentication,
        ...(input.actor.operator ? { operator: input.actor.operator } : {}), reasonCode: input.reasonCode,
        note: input.note ?? null, evidenceSnapshotId: null, decidedAt: new Date().toISOString(),
      };
      return await new SqliteActivationSafetyStore(conn).releaseGlobalPause(decision, { pauseId, expectedVersion, idempotencyKey: input.idempotencyKey });
    } finally { try { conn.close(); } catch { /* best effort */ } }
  }

  async promoteRuleCode(activationId: string, expected: { artifactId: string; artifactDigest: string; controlVersion: number; confirmed: boolean }, input: OwnerMutationInput & { routeContext?: { servedThroughAuthenticatedConsoleRoute: boolean } }): Promise<OwnerPromotionResult> {
    const flags = computeFlagsFromLoadResult(loadPdConfig(this.workspaceDir));
    const service = new RuleCodeOwnerDecisionService({
      ownerLiveDecisionEnabled: () => isFeatureEnabled(flags, 'rulecode_owner_live_decision'),
      safetyControlsEnabled: () => isFeatureEnabled(flags, 'rulecode_safety_controls'),
      readPromotionReceipt: async value => {
        const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: true, bootstrapIfMissing: false, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
        try { return await new SqliteActivationSafetyStore(conn).readPromotionReceipt(value); }
        finally { conn.close(); }
      },
      evaluateReadiness: async () => (await this.getOwnerReview(activationId, input.actor.principal.kind === 'configured_owner'
        && (input.actor.authentication.method === 'console_token' || input.actor.authentication.method === 'local_owner_session'), { ownerActor: input.actor, routeContext: input.routeContext })).readiness,
      commitPromotion: async value => {
        const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: false, bootstrapIfMissing: false });
        try {
          const store = this.createSourceBoundSafetyStore(conn);
          return await authorizeGovernanceAction(
            path.join(this.workspaceDir, '.pd'),
            {
              action: 'promote',
              activationId,
              actor: 'owner',
              reasonCode: input.reasonCode,
              outcome: 'authorized',
            },
            () => store.commitPromotion(value),
            this.governanceAuditWriter,
          );
        } finally { try { conn.close(); } catch { /* best effort */ } }
      },
      newDecisionId: () => `decision-${randomUUID()}`,
      now: () => new Date().toISOString(),
    });
    return service.promote({
      activationId, expectedArtifactId: expected.artifactId, expectedArtifactDigest: expected.artifactDigest,
      expectedControlVersion: expected.controlVersion, idempotencyKey: input.idempotencyKey,
      reasonCode: input.reasonCode, note: input.note, ...(input.enforcement !== undefined ? { enforcement: input.enforcement } : {}), confirmed: expected.confirmed,
    }, input.actor);
  }

  /**
   * SPEC R4/P1: non-destructive write-capability probe for the global-pause
   * substrate. Inserts a probe pause row inside an explicit transaction,
   * verifies it, ROLLS BACK, then asserts the table is unchanged (no probe
   * row, same row count). Pure substrate evidence for THIS workspace — the
   * browser-to-HTTP entry path is deliberately not claimed.
   */
  private probePauseSubstrate(): RecoveryCapabilityEvidence {
    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: false });
    try {
      const db = conn.getDb();
      const probeId = `recovery-probe-${randomUUID()}`;
      const before = db.prepare('SELECT COUNT(*) AS n FROM global_rulecode_pauses').get() as { n: number };
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("INSERT INTO global_rulecode_pauses (pause_id, status, incident_decision_id, release_decision_id, affected_activation_ids, paused_at, released_at, version) VALUES (?, 'paused', ?, NULL, '[]', ?, NULL, 1)")
          .run(probeId, `probe-${probeId}`, new Date().toISOString());
        const inserted = db.prepare('SELECT pause_id FROM global_rulecode_pauses WHERE pause_id = ?').get(probeId);
        if (inserted === undefined) throw new Error('probe pause row not visible inside the transaction');
      } finally {
        db.exec('ROLLBACK');
      }
      const after = db.prepare('SELECT COUNT(*) AS n FROM global_rulecode_pauses').get() as { n: number };
      const probeLeftover = db.prepare('SELECT pause_id FROM global_rulecode_pauses WHERE pause_id = ?').get(probeId);
      if (probeLeftover !== undefined || before.n !== after.n) {
        return { capabilityId: 'rulecode_global_pause', channel: 'console', ok: false, workspaceMatched: true, detail: 'rollback probe left state behind — substrate evidence rejected' };
      }
      return { capabilityId: 'rulecode_global_pause', channel: 'console', ok: true, workspaceMatched: true };
    } catch (error: unknown) {
      return { capabilityId: 'rulecode_global_pause', channel: 'console', ok: false, workspaceMatched: true, detail: `pause substrate probe failed: ${errorMessage(error)}` };
    } finally {
      try { conn.close(); } catch { /* best effort */ }
    }
  }

  private createSourceBoundSafetyStore(conn: SqliteConnection): SqliteActivationSafetyStore {
    const { machineSourceDecisionAuthority } = createWorkspaceSourceRuleGovernance(this.workspaceDir)(conn);
    return new SqliteActivationSafetyStore(conn, machineSourceDecisionAuthority);
  }

  private async withMutableRuleCode<T>(activationId: string, action: (rule: MutableRuleCode) => Promise<T>): Promise<T> {
    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: false });
    try {
      const activationStore = new SqliteActivationStateStore(conn);
      const artifactStore = new SqlitePIArtifactStore(conn);
      const matches = (await activationStore.listCodeToolHookActivations(true)).filter(value => value.activationId === activationId);
      if (matches.length !== 1) throw new Error(`RuleCode mutation requires exactly one activation: ${activationId}`);
      const [activation] = matches;
      if (!activation) throw new Error(`Activation not found: ${activationId}`);
      const artifact = await artifactStore.getArtifactById(activation.artifactId);
      if (!artifact) throw new Error(`Artifact not found for activation: ${activation.artifactId}`);
      const artifactDigest = `sha256:${createHash('sha256').update(JSON.stringify(artifact), 'utf8').digest('hex')}`;
      return await action({ store: this.createSourceBoundSafetyStore(conn), activation, artifactDigest, artifact });
    } finally { try { conn.close(); } catch { /* best effort */ } }
  }

  private requireOwnerDecisionFeature(): void {
    const flags = computeFlagsFromLoadResult(loadPdConfig(this.workspaceDir));
    if (!isFeatureEnabled(flags, 'rulecode_owner_live_decision')) throw new Error('feature_not_enabled: enable rulecode_owner_live_decision only after the rollout gate passes');
  }

  async deactivateActivation(activationId: string): Promise<{ ok: true } | { ok: false; reason: string; nextAction: string }> {
    const stateDbPath = resolveStateDbPath(this.workspaceDir);
    if (!fs.existsSync(stateDbPath)) {
      return { ok: false, reason: 'state.db not found — workspace may not be initialized', nextAction: 'Ensure the workspace has been initialized with PD before disabling activations.' };
    }

    const conn = new SqliteConnection({ workspaceDir: this.workspaceDir, readonly: false });
    try {
      const activationStore = new SqliteActivationStateStore(conn);

      try {
        const deactivated = await authorizeGovernanceAction(
          path.join(this.workspaceDir, '.pd'),
          {
            action: 'deactivate',
            activationId,
            actor: 'session',
            reasonCode: 'console_disable_confirmed',
            outcome: 'authorized',
          },
          () => activationStore.deactivateActivation(activationId, new Date().toISOString()),
          this.governanceAuditWriter,
        );
        if (!deactivated) {
          return { ok: false, reason: `Activation '${activationId}' not found or already inactive`, nextAction: 'Refresh the activation list and verify the activation ID is correct.' };
        }

        return { ok: true };
      } catch (err) {
        const message = errorMessage(err);
        return { ok: false, reason: `Failed to deactivate activation: ${message}`, nextAction: 'Check server logs for details. The activation state has not been changed.' };
      }
    } finally {
      try { conn.close(); } catch { /* best-effort */ }
    }
  }

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this -- lifecycle interface; connections are request-scoped
  dispose(): void {
    // Connections are opened and closed per-request; no persistent state.
  }
}
