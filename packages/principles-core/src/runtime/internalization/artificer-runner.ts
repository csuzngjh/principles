/**
 * ArtificerRunner — Implementation plan generator for the Internalization Engine (PRI-111).
 *
 * Migrated to extend BasePeerRunner (PRI-302). The shared lease → buildContext →
 * invoke → poll → fetch → validate → succeed/fail pipeline is now in the base
 * class. This file only contains Artificer-specific logic.
 *
 * Key constraints (ADR-0003):
 *   - Uses PDRuntimeAdapter for all LLM execution (no direct SDK calls)
 *   - Does NOT directly invoke Evaluator/RolloutReviewer (host layer enqueues)
 *   - No plugin-layer imports (core is infrastructure-agnostic)
 *   - Uses RuntimeStateManager for all state operations
 *
 * Trust boundary (Artificer is activation-capable, higher risk than upstream runners):
 *   - LLM output enters as `unknown`; only after validateOutput + lineage check
 *     can it be treated as ArtificerRuleOutput
 *   - sourceScribeArtifactId lineage consistency enforced in succeedTask (ERR-004)
 *   - Invalid activation/action/channel cannot succeed commit
 *   - Artifact write failure → retryOrFail, never silent
 *
 * Pipeline:
 *   1. acquireLease — isolated try/catch, lease_conflict is non-mutating
 *   2. resolve Scribe dependency from dependencyTaskIds
 *   3. fetch Scribe artifact via PIArtifactStore
 *   4. startRun with outputSchemaRef: 'artificer-rule-output'
 *   5. pollUntilTerminal (inherited)
 *   6. fetchOutput → validate as unknown → cast to ArtificerRuleOutput
 *   7. checkLineageIntegrity (sourceScribeArtifactId consistency, ERR-008)
 *   8. updateRunOutput → persist serialized output
 *   9. write PIArtifact → markTaskSucceeded with artificer:// resultRef
 *
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 * @see BasePeerRunner in runner/base-peer-runner.ts
 */
import type { RunHandle } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import type { ArtificerRuleOutput, ArtificerValidator, GoldenTraceCaseInput } from './artificer-output.js';
import type { BehaviorExamplePack } from './behavior-example-pack.js';
import { validateBehaviorExamplePack } from './behavior-example-pack.js';
import type { TaskRecord } from '../task-status.js';
import { PDRuntimeError, type PDErrorCategory, isPDErrorCategory } from '../error-categories.js';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '../config/pd-config-feature-flags.js';
import { hydratePITaskRecord, mergePITaskMetadata, createPITaskDiagnosticJson, type HumanReviewContext, type RepairPayload, type LastValidatorErrors, parseLastValidatorErrors, parseSeedSourcePainId, isFreshForNextAttempt } from './pitask-metadata.js';
import { extractIntentContract } from './intent-contract.js';
import { extractExecutionConditions } from './intent-contract.js';
import { assessIntentBasis, collectUpstreamNormalisedText, type ArtificerTrustedFactsPort } from './artificer-intent-preflight.js';
import { ArtificerPromptBuilder, boundPackForPrompt, type ArtificerDreamerContext, type ArtificerHostSemanticContext } from './artificer-prompt-builder.js';
import { projectDreamerProposals, summarizeCandidateDifferences } from './formation-context.js';

// PRI-741: the host semantic projection DTO travels with the runner options,
// so it is re-exported alongside them (barrel exports it from this module).
export type { ArtificerHostSemanticContext };
import { reconcileLineageEcho, selectTaskRevisionArtifact } from './peer-runner-contracts.js';
import type { PIArtifactStore } from './pi-artifact.js';
import {
  resolveRepairReplayContext,
  type RepairReplayContext,
} from './repair-replay-resolver.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import type {
  PeerRunnerOptions,
  PeerRunnerDeps,
  PeerRunnerResult,
  PeerRunnerValidationResult,
} from '../runner/peer-runner-types.js';
import type { EffectivePdConfig } from '../config/pd-config-types.js';
import { recoverSucceededPeerRunnerResult, type SucceededRunnerRecovery } from '../runner/succeeded-result-recovery.js';
import { verifyArtifactCandidateIdentity, type CandidateIdentityPort } from './candidate-identity.js';
import {
  assessPolicyDraft,
  buildPolicyGenerationInputPayload,
  generationFailureSummary,
  mergePolicyFactRequestIntoDiagnostic,
  policyArtifactContent,
  renderArtificerPolicyPrompt,
  revisionReportText,
  validateArtificerPolicyArtifactContent,
  validateArtificerPolicyGenerationOutput,
  type ArtificerPolicyArtifactContent,
  type ArtificerPolicyGenerationOutput,
  type ArtificerRunnerOutput as PolicyRunnerOutput,
  type DraftAssessment,
  type DraftFailure,
  type GenerationReport,
  type PolicyGenerationEvidenceProvider,
  type WorkspaceStrictness,
} from './artificer-policy-generation.js';

// ── Artificer-specific context ──────────────────────────────────────────────

/** Context built by ArtificerRunner.buildContext() and consumed by invokeRuntime(). */
interface ArtificerContext {
  readonly contextHash: string;
  readonly scribeArtifact: string | null;
  readonly sourceScribeArtifactId: string | null;
  /**
   * SPEC-RULECODE-QUALITY-001 A1 (R3): the scribe task's OWN dependency task
   * ids — the walk list for the upstream (philosopher) intent material the
   * defensive mirror must bind to. Empty when no scribe dependency resolved.
   */
  readonly scribeDependencyTaskIds: readonly string[];
  /**
   * Prior adversarial replay failures (PRI-428). Non-null only on Round-2+
   * retries inside runAdversarialLoop, read from the task's
   * PITaskMetadata.adversarialFeedback. Forwarded to the prompt builder so the
   * LLM can make targeted corrections.
   */
  readonly adversarialFeedback: string | null;
  /**
   * P1-1: Rollout-reviewer revision feedback. Non-null when this task was
   * reopened by rollout needs_revision routing (code_tool_hook channel).
   * Raw validated text from PITaskMetadata.revisionFeedback; appended to the
   * prompt so the artificer addresses each requiredChange.
   */
  readonly revisionFeedback?: string | null;
  /**
   * Dreamer candidate 5-dim context (PRI-508). Undefined when:
   * - scribe artifact lacks sourceTrace.dreamerArtifactId (pre-PRI-508 flows)
   * - dreamer artifact cannot be resolved (best-effort, non-blocking)
   * - dreamer artifact contentJson fails runtime validation
   * Lineage: scribe.sourceTrace.dreamerArtifactId → dreamer artifact → candidates[0] (rc-6).
   */
  readonly dreamerContext?: ArtificerDreamerContext;
  /**
   * Evaluator repair feedback (PRI-509). Non-null only on artificer repair
   * tasks seeded by evaluator needs_revision. Constructed by buildContext from
   * the task's PITaskMetadata.repairPayload (already validated by
   * isValidRepairPayload in pitask-metadata.ts). Forwarded to the prompt
   * builder so the LLM addresses each requiredChange instead of regenerating
   * blind. Null on Round-1 artificer tasks (backward compatible).
   *
   * Loop state freshness (rc-7, EP-05): repairPayload.repairIteration is
   * written at task creation time, never inferred at read. Each repair round
   * reads the current evaluator's feedback — never a cached value.
   *
   * PR B: this is the NO-REPLAY base string (concerns + required changes).
   * The deterministic replay evidence is carried separately by `replayContext`
   * so the Shared Information Plane can choose its channel (design §26/§35):
   *   - manifest focused  → `replay.*` fields carry it, base string is used;
   *   - flag off/fallback → the PR-A evidence block is appended here, because
   *     the replay evidence MUST survive the flag-off production path.
   */
  readonly repairFeedback: string | null;
  /**
   * The current task's validated RepairPayload (PR B). Ephemeral — it is the
   * already-durable task metadata, re-read here only so invokeRuntime can
   * re-render the feedback string with the channel-appropriate replay block.
   * It is never re-persisted and never gains `failedCases` (design §21).
   */
  readonly repairPayload?: RepairPayload;
  /**
   * PR-A resolved deterministic replay evidence (PR B). Present only when this
   * repair round's source replay ran and FAILED. Ephemeral: exists for this
   * buildContext/invokeRuntime pair, never persisted, never a second fact store
   * — the durable authority remains the source Evaluator artifact.
   */
  readonly replayContext?: RepairReplayContext;
  /**
   * PRI-700 因子 B (Owner 决策 2026-09-07): 上一次 attempt 的 validator
   * 拒绝全文。从 task.diagnosticJson 顶层 lastValidatorErrors 键读取
   * (parseLastValidatorErrors 已做信任边界验证)，仅在新鲜度判定通过
   * （sourceAttemptCount === 当前 attempt-1，isFreshForNextAttempt）时
   * 携带。修复 attempt N+1 的 prompt 因此携带 attempt N 被拒的确切
   * 契约原因——不再零新信息重试。Ephemeral，不回写、不进 RepairPayload。
   */
  readonly priorValidatorErrors?: LastValidatorErrors;
  /**
   * PRI-982 (SPEC-PD-IAER-001 §4.2): authoritative target channel, read from
   * the task's hydrated `pi_metadata.channel` (written deterministically by
   * the intake bridge at seed time — the runner NEVER guesses it from task
   * names or model text). `null` = metadata did not hydrate; every consumer
   * must then treat the task conservatively (fail closed toward the RuleCode
   * evidence contract), never as 'prompt'.
   */
  readonly channel: string | null;
  /** Authoritative principle id stamped on the scribe artifact row, when present. */
  readonly sourcePrincipleId?: string | null;
  /** Scribe revision count observed while selecting the current scribe artifact. */
  readonly scribeRevisionCount?: number;
}

// ── Result Types (backward-compatible exports) ───────────────────────────────

export type ArtificerRunnerResultStatus = 'succeeded' | 'failed' | 'retried';

export interface ArtificerRunnerResult {
  readonly status: ArtificerRunnerResultStatus;
  readonly taskId: string;
  readonly runId?: string;
  readonly artifactId?: string;
  readonly resultRef?: string;
  readonly contextHash?: string;
  readonly output?: ArtificerRuleOutput | PolicyRunnerOutput;
  readonly errorCategory?: PDErrorCategory;
  readonly failureReason?: string;
  readonly attemptCount: number;
}

// ── Constructor Options (backward-compatible exports) ────────────────────────

export interface ArtificerRunnerOptions {
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly defaultMaxAttempts?: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId?: string;
}

export interface ResolvedArtificerRunnerOptions {
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly defaultMaxAttempts: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId: string;
}

const DEFAULT_ARTIFICER_RUNNER_OPTIONS: Readonly<Omit<ResolvedArtificerRunnerOptions, 'owner' | 'runtimeKind'>> = {
  pollIntervalMs: 5_000,
  timeoutMs: 300_000,
  defaultMaxAttempts: 3,
  agentId: 'artificer',
} as const;

/** PRI-981 (rc-8): bounded preview of validator errors in evidence refusals. */
const EVIDENCE_ERROR_PREVIEW_LIMIT = 8;

export function resolveArtificerRunnerOptions(options: ArtificerRunnerOptions): ResolvedArtificerRunnerOptions {
  return {
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_ARTIFICER_RUNNER_OPTIONS.pollIntervalMs,
    timeoutMs: options.timeoutMs ?? DEFAULT_ARTIFICER_RUNNER_OPTIONS.timeoutMs,
    defaultMaxAttempts: options.defaultMaxAttempts ?? DEFAULT_ARTIFICER_RUNNER_OPTIONS.defaultMaxAttempts,
    owner: options.owner,
    runtimeKind: options.runtimeKind,
    agentId: options.agentId ?? DEFAULT_ARTIFICER_RUNNER_OPTIONS.agentId,
  };
}

// ── Dependencies (backward-compatible; extends PeerRunnerDeps) ───────────────

export interface ArtificerRunnerDeps extends PeerRunnerDeps {
  readonly ledgerIdentity?: CandidateIdentityPort;
  readonly validator: ArtificerValidator;
  /**
   * PRI-780: v2-only generation. The pack stays optional at the type level
   * only because task-driven constructors (consumer cycle, run-once) have no
   * Owner-labelled pack channel.
   *
   * PRI-982 (SPEC-PD-IAER-001 §4.2): a missing pack fails the attempt LOUD
   * for every channel EXCEPT an explicit `prompt` (that channel's legal
   * non-L2 pipeline is evidence-exempt; unknown channels fail closed toward
   * requiring evidence). An injected pack keeps full v2 echo protection on
   * every channel.
   */
  readonly behaviorExamplePack?: BehaviorExamplePack;
  /**
   * SPEC-RULECODE-QUALITY-001 A1 (PRI-995): host trusted-facts port for the
   * DEFENSIVE intent-basis guard (mirror of the consumer-cycle preflight, so
   * direct run-once/CLI invocation cannot bypass the entry gate — Q20).
   * Optional: absent + a scribe-declared required fact refuses generation
   * loudly before any LLM call.
   */
  readonly trustedFacts?: ArtificerTrustedFactsPort;
  /**
   * RulePolicy generation evidence port (Requirement 15.1-15.3). When present,
   * this runner uses the P-5 policy generation loop; the legacy free-code path
   * remains only until task 21.2 removes it.
   */
  readonly policyEvidence?: PolicyGenerationEvidenceProvider;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── PRI-508: Dreamer context extraction ─────────────────────────────────────

/**
 * Resolve the dreamer candidate context from the dreamer artifact referenced
 * by `scribe.sourceTrace.dreamerArtifactId`.
 *
 * PRI-839: this previously projected `candidates[0]` and silently discarded the
 * rest (PRI-835 §DC-3). Production has 31 of 33 dreamer artifacts carrying ≥2
 * candidates, so the upstream exploration cost was paid and then thrown away.
 * The projection is now a BOUNDED, priority-ranked SET — the shape validation,
 * per-field clamping and deterministic ranking live in
 * `formation-context.ts` (`projectDreamerProposals`), which the Scribe's
 * formation context also uses, so there is ONE definition of a projected
 * dreamer proposal rather than two divergent ones.
 *
 * The bounding idiom is not new to this file: `boundPackForPrompt`
 * (artificer-prompt-builder.ts, EP002-R4) already bounds the BehaviorExamplePack
 * at the same prompt boundary for the same reason — the persisted evidence
 * keeps full fidelity while the LLM receives a bounded preview.
 *
 * Trust boundary (rc-1, rc-2): scribe contentJson and dreamer contentJson are
 * untrusted. All field access uses Object.hasOwn (rc-5) and typeof / Array.isArray
 * guards (rc-4) — no `as` casts that bypass validation.
 *
 * Lineage consistency (rc-6): dreamerContext comes from the exact artifact
 * referenced by the scribe's sourceTrace.dreamerArtifactId — never inferred.
 *
 * Fail-loud / no silent fallback (rc-3, rc-9): when dreamerArtifactId is present
 * but the dreamer artifact cannot be resolved or fails validation, emits a
 * `dreamer_artifact_missing` / `dreamer_context_invalid` event so the gap is
 * observable. Returns undefined (best-effort, non-blocking) so the artificer
 * can still proceed with the scribe principle alone.
 *
 * The event vocabulary below is deliberately UNCHANGED from pre-PRI-839 so the
 * existing observability contract still holds.
 *
 * PRI-859: the resolved `dreamerArtifactId` travels out as a sibling of the
 * projection (never inside it) so buildContext can fold the lineage reference
 * into the context hash without changing the model-visible prompt.
 */
interface ResolvedDreamerContext {
  readonly dreamerContext: ArtificerDreamerContext;
  /** Provenance of the candidate set — the artifact the projection came from. */
  readonly sourceDreamerArtifactId: string;
}

async function resolveDreamerContext(params: {
  scribeContentJson: string;
  artifactStore: Pick<PIArtifactStore, 'getArtifactById'>;
  taskId: string;
  emitEvent: (eventName: string, taskId: string, payload: Record<string, unknown>) => void;
}): Promise<ResolvedDreamerContext | undefined> {
  const { scribeContentJson, taskId, emitEvent } = params;

  // Parse scribe contentJson as unknown — never trust the shape (rc-1).
  let scribeParsed: unknown;
  try {
    scribeParsed = JSON.parse(scribeContentJson);
  } catch {
    // Scribe contentJson malformed — cannot resolve dreamer lineage.
    emitEvent('dreamer_context_skipped', taskId, { reason: 'scribe_contentJson_unparseable' });
    return undefined;
  }
  // PRI-816 (R-01, rc-9): not-a-record was previously a silent return — the
  // dreamer five-dimension context vanished with no observable trace.
  if (!isRecord(scribeParsed)) {
    emitEvent('dreamer_context_skipped', taskId, { reason: 'scribe_content_not_record' });
    return undefined;
  }
  if (!Object.hasOwn(scribeParsed, 'sourceTrace') || !isRecord(scribeParsed.sourceTrace)) {
    // scribe has no sourceTrace — pre-PRI-508 flow, backward compatible.
    // PRI-816: now observable (rc-9) instead of a silent return.
    emitEvent('dreamer_context_skipped', taskId, { reason: 'sourceTrace_missing' });
    return undefined;
  }
  const { sourceTrace } = scribeParsed;
  if (!Object.hasOwn(sourceTrace, 'dreamerArtifactId') || sourceTrace.dreamerArtifactId === undefined) {
    // PRI-816: with the scribe now receiving an authoritative
    // sourceDreamerArtifactId, absence here is unusual — make it observable.
    emitEvent('dreamer_context_skipped', taskId, { reason: 'dreamerArtifactId_missing' });
    return undefined;
  }
  const { dreamerArtifactId } = sourceTrace;
  if (typeof dreamerArtifactId !== 'string' || dreamerArtifactId.trim() === '') {
    emitEvent('dreamer_context_skipped', taskId, { reason: 'dreamerArtifactId_not_string', dreamerArtifactId });
    return undefined;
  }

  // Fetch the dreamer artifact via the canonical source (rc-6 lineage).
  const dreamerArtifact = await params.artifactStore.getArtifactById(dreamerArtifactId);
  if (!dreamerArtifact) {
    // rc-9: observable event — do NOT silently swallow.
    emitEvent('dreamer_artifact_missing', taskId, { dreamerArtifactId });
    return undefined;
  }

  let dreamerParsed: unknown;
  try {
    dreamerParsed = JSON.parse(dreamerArtifact.contentJson);
  } catch {
    emitEvent('dreamer_context_invalid', taskId, { dreamerArtifactId, reason: 'contentJson_unparseable' });
    return undefined;
  }
  if (!isRecord(dreamerParsed)) {
    emitEvent('dreamer_context_invalid', taskId, { dreamerArtifactId, reason: 'content_not_record' });
    return undefined;
  }

  // PRI-839: one bounded projection shared with the scribe's formation context.
  const projection = projectDreamerProposals(dreamerParsed);

  if (projection.candidates.length === 0) {
    // No usable proposal. Preserve the pre-PRI-839 reason vocabulary so the
    // observability contract is unchanged even though the check is now set-wide.
    const candidatesField: unknown = dreamerParsed.candidates;
    let reason = 'missing_required_5dim_fields';
    if (!Array.isArray(candidatesField)) {
      reason = 'candidates_not_array';
    } else if (candidatesField.length === 0) {
      reason = 'candidates_empty';
    } else if (!isRecord(candidatesField[0])) {
      reason = 'candidate0_not_record';
    }
    emitEvent('dreamer_context_invalid', taskId, {
      dreamerArtifactId,
      reason,
      truncationNotes: projection.truncationNotes,
    });
    return undefined;
  }

  if (projection.truncationNotes.length > 0) {
    // rc-9: a partially usable set still carries an explicit trace of what was
    // dropped, so a quality regression can be traced back to the bound.
    emitEvent('dreamer_context_partial', taskId, {
      dreamerArtifactId,
      candidateCount: projection.candidates.length,
      omittedCandidateCount: projection.omittedCandidateCount,
      truncationNotes: projection.truncationNotes,
    });
  }

  return {
    dreamerContext: {
      candidates: projection.candidates,
      differenceSummary: summarizeCandidateDifferences(projection.candidates),
      omittedCandidateCount: projection.omittedCandidateCount,
    },
    sourceDreamerArtifactId: dreamerArtifactId,
  };
}

// ── PRI-509: Evaluator repair feedback formatting ───────────────────────────

/**
 * PRI-634 PR-A: render the resolved deterministic replay evidence for the
 * repair prompt. Each entry names the concrete caseId, the expected decision,
 * the actual decision (only when the rule really produced one), the sandbox
 * errorType, and a bounded safe message — never a bare "N failed" label.
 */
function formatReplayEvidenceBlock(context: RepairReplayContext): string {
  const lines: string[] = [
    `Deterministic Replay Evidence (resolved by reference from evaluator artifact ${context.sourceEvaluatorArtifactId}; total failed cases: ${context.failedCaseCount}):`,
  ];
  for (const violation of context.globalViolations) {
    lines.push(`- Global violation | ${violation}`);
  }
  if (context.globalViolationCount > context.globalViolations.length) {
    lines.push(`- (global violations truncated: ${context.globalViolationCount} durable, showing ${context.globalViolations.length})`);
  }
  for (const failure of [...context.systemFailures, ...context.traceFailures]) {
    const parts: string[] = [`Case: ${failure.caseId}`];
    if (failure.expectedDecision !== undefined) parts.push(`Expected: ${failure.expectedDecision}`);
    if (failure.actualDecision !== undefined) parts.push(`Actual: ${failure.actualDecision}`);
    parts.push(`Error: ${failure.errorType}`);
    if (failure.message !== undefined) parts.push(`Message: ${failure.message}`);
    // PD v2 Phase 1 closeout (2026-10-11): the failed case's defining input
    // (tool/params/context facts/authored rationale) — without it a template
    // mismatch names neither the action nor the context shape to fix.
    if (failure.caseInput !== undefined) parts.push(`Input: ${failure.caseInput}`);
    lines.push(`- ${parts.join(' | ')}`);
  }
  if (context.truncated) {
    const shown = context.systemFailures.length + context.traceFailures.length + context.globalViolations.length;
    // `failedCaseCount` is the pre-selection durable total and ALREADY includes
    // the forbidden-pattern entries that were partitioned into
    // `globalViolations` — adding `globalViolationCount` would double-count
    // them (P2 review finding, carried into PR B).
    lines.push(`- (evidence truncated: ${context.failedCaseCount} durable entries, showing ${shown} stratified representatives)`);
  }
  return lines.join('\n');
}

/**
 * Format a validated RepairPayload into a repairFeedback string for the
 * artificer prompt. The format is PoC-validated (Campaign 1 R2):
 *
 *   Previous attempt scored <previousScore> (needs_revision).
 *   Evaluator concerns:
 *   1. <concern1>
 *   2. <concern2>
 *   Required changes:
 *   1. <change1>
 *   2. <change2>
 *   Fix ALL the above.
 *
 * Trust boundary (rc-1, rc-2): the RepairPayload was already validated by
 * isValidRepairPayload in pitask-metadata.ts (called inside hydratePITaskRecord).
 * By the time we receive it here, requiredChanges is a non-empty readonly
 * string array and concerns is a readonly string array (possibly empty).
 * No further `as` casts or shape checks are needed — we treat the validated
 * payload as typed text input for the prompt.
 *
 * Loop state freshness (rc-7, EP-05): the caller passes the CURRENT task's
 * repairPayload — never a cached or stale value. repairIteration tells the
 * artificer which round it's in (1 = first repair, 2 = second repair).
 *
 * PRI-634 PR-A: when the caller resolved concrete replay evidence (read-only
 * from the source Evaluator artifact), the evidence block REPLACES the old
 * "(failed cases: N)" summary line — failure must increase information.
 */
function formatRepairFeedback(payload: RepairPayload, replayEvidence?: string): string {
  const concernsLines = payload.concerns.length > 0
    ? payload.concerns.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '(none)';
  const changesLines = payload.requiredChanges.map((c, i) => `${i + 1}. ${c}`).join('\n');
  // PRI-634 R4 (P1-2): surface the diagnostic replay evidence from the
  // rejecting evaluator round. Replay passing ≠ semantically correct (the
  // verdict stays needs_revision), but tells the Artificer what the
  // deterministic gate did observe — failed cases are actionable signals.
  const replayLines = payload.diagnosticReplay
    ? replayEvidence !== undefined
      ? [replayEvidence]
      : [
          `Deterministic adversarial replay: ${payload.diagnosticReplay.ran ? (payload.diagnosticReplay.passed ? 'PASSED' : 'FAILED') : 'not run'} (failed cases: ${payload.diagnosticReplay.failedCaseCount}). This is diagnostic evidence only — the evaluator verdict remains needs_revision.`,
        ]
    : [];
  // PRI-705 / PRI-703 Phase 2: 失败归因随载荷渲染 — "哪里失败/为什么/哪些
  // case 属于通道限制不得尝试满足"。缺失 = 未分类 (旧行为不变)。
  const attributionLines = payload.failureAttribution
    ? [
        `Failure attribution: ${payload.failureAttribution.attribution} — ${payload.failureAttribution.reason}.`,
      ]
    : [];
  return [
    `Previous attempt scored ${payload.previousScore} (needs_revision).`,
    ...replayLines,
    ...attributionLines,
    `Evaluator concerns:`,
    concernsLines,
    `Required changes:`,
    changesLines,
    `Fix ALL the above.`,
  ].join('\n');
}

function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => deepJsonEqual(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) return false;
  return leftKeys.every((key) => Object.hasOwn(right, key) && deepJsonEqual(left[key], right[key]));
}

/**
 * PRI-780: the v2-only output contract. Every Artificer output must declare
 * requiresContextVersion: 2 and copy the Owner-labelled BehaviorExamplePack
 * obligations verbatim (goldenTraceCases protected fields + evidenceRefs).
 * A missing pack is itself an error — there is no v1 fallback contract.
 */
function validateV2OutputContract(
  output: unknown,
  pack: BehaviorExamplePack | undefined,
): string[] {
  if (!isRecord(output)) return [];
  const errors: string[] = [];
  if (output.requiresContextVersion !== 2) errors.push('v2 Artificer output must declare requiresContextVersion: 2');
  if (!pack) {
    errors.push('v2-only Artificer generation requires a BehaviorExamplePack (Owner-labelled evidence, PRI-780)');
    return errors;
  }
  if (!Array.isArray(output.goldenTraceCases)) {
    errors.push('v2 Artificer output must contain goldenTraceCases');
    return errors;
  }
  const expectedCases = [pack.sourceNegativeCase, ...pack.positiveCounterexamples];
  const protectedFields = ['kind', 'toolName', 'params', 'expectedDecision', 'ruleContext'] as const;
  for (const expected of expectedCases) {
    const actual = output.goldenTraceCases.find((entry: unknown) => isRecord(entry) && entry.caseId === expected.caseId);
    if (!isRecord(actual)) {
      errors.push(`Owner-labelled example ${expected.caseId} was omitted`);
      continue;
    }
    for (const field of protectedFields) {
      if (!deepJsonEqual(actual[field], expected[field])) {
        errors.push(`Owner-labelled example ${expected.caseId}.${field} was rewritten`);
      }
    }
  }
  // PRI-490: v2 output evidenceRefs must match pack evidenceRefs exactly.
  // LLM must copy evidenceRefs verbatim — no omission, reordering, or rewriting.
  const outputEvidenceRefs = output.evidenceRefs;
  if (!Array.isArray(outputEvidenceRefs)) {
    errors.push('v2 Artificer output must include evidenceRefs array');
  } else {
    const packRefs = [...pack.evidenceRefs];
    if (outputEvidenceRefs.length !== packRefs.length
      || !outputEvidenceRefs.every((ref: unknown, i: number) => typeof ref === 'string' && ref === packRefs[i])) {
      errors.push('v2 Artificer output evidenceRefs must exactly match behaviorExamplePack.evidenceRefs');
    }
  }
  return errors;
}

interface PolicyGenerationState {
  readonly finalModelOutput: ArtificerPolicyGenerationOutput;
  readonly finalRunId: string;
  readonly artifactContent?: ArtificerPolicyArtifactContent;
  readonly assessment?: DraftAssessment;
  readonly strictness: WorkspaceStrictness;
  readonly principleId: string;
}

function policySourcePainSummary(pack: BehaviorExamplePack): string {
  const source = pack.sourceNegativeCase;
  return [
    `Owner desired outcome: ${pack.ownerDesiredOutcome}`,
    `Source negative case ${source.caseId}: tool ${source.toolName}, expected decision ${source.expectedDecision}.`,
  ].join('\n');
}

function strictnessFromConfig(config: EffectivePdConfig | undefined): WorkspaceStrictness {
  return config?.config.workspace?.strictness ?? 'medium';
}

function validationAssessment(errors: readonly string[]): DraftAssessment {
  const failure: DraftFailure = { kind: 'validation', summary: errors.join('; '), details: [...errors] };
  return { ok: false, failures: [failure] };
}

type UnsupportedPolicyOutput = Extract<PolicyRunnerOutput, { readonly kind: 'unsupported' }>;

function isUnsupportedPolicyOutput(value: ArtificerRuleOutput | PolicyRunnerOutput): value is UnsupportedPolicyOutput {
  return isRecord(value) && value.kind === 'unsupported';
}

function isPolicyArtifactRunnerOutput(value: ArtificerRuleOutput | PolicyRunnerOutput): value is ArtificerPolicyArtifactContent {
  return isRecord(value) && Object.hasOwn(value, 'rulePolicy');
}

// ── ArtificerRunner ──────────────────────────────────────────────────────────

/** Options for the ArtificerRunner. */
export interface ArtificerRunnerOptions extends PeerRunnerOptions {
  /** Effective PD config forwarded to BasePeerRunner (ADR-0019). */
  readonly effectiveConfig?: EffectivePdConfig;
  /**
   * PRI-741: optional host semantic projection (real host tool names + kinds
   * from the ToolSemanticRegistry host layer). Forwarded to the prompt builder
   * so generation anchors on canonicalKind + host-dispatchable tool names.
   * Undefined = prompt unchanged (backward compatible).
   */
  readonly hostSemanticContext?: ArtificerHostSemanticContext;
}

export class ArtificerRunner extends BasePeerRunner<ArtificerContext, ArtificerRuleOutput | PolicyRunnerOutput> {
  private readonly validator: ArtificerValidator;
  private readonly behaviorExamplePack: BehaviorExamplePack | undefined;
  /** SPEC-RULECODE-QUALITY-001 A1: defensive intent-basis guard's trusted-facts port. */
  private readonly trustedFacts: ArtificerTrustedFactsPort | undefined;
  private readonly hostSemanticContext: ArtificerHostSemanticContext | undefined;
  private readonly ledgerIdentity: CandidateIdentityPort | undefined;
  private readonly policyEvidence: PolicyGenerationEvidenceProvider | undefined;
  private readonly policyGenerationStates = new Map<string, PolicyGenerationState>();

  constructor(deps: ArtificerRunnerDeps, options: ArtificerRunnerOptions) {
    super(deps, options, {
      runnerName: 'artificer',
      expectedTaskKind: 'artificer',
      defaultAgentId: 'artificer',
      resultRefPrefix: 'artificer',
      effectiveConfig: options.effectiveConfig,
    });
    this.validator = deps.validator;
    this.behaviorExamplePack = deps.behaviorExamplePack;
    this.trustedFacts = deps.trustedFacts;
    this.hostSemanticContext = options.hostSemanticContext;
    this.ledgerIdentity = deps.ledgerIdentity;
    this.policyEvidence = deps.policyEvidence;
  }

  /**
   * PRI-700 因子 B（评审 P1 修正）：lastValidatorErrors 回喂的新鲜度由
   * 持久化来源标识判定——isFreshForNextAttempt（pitask-metadata.ts，
   * sourceAttemptCount === 当前 attempt-1），取代原先的进程内消费集合：
   * 运行时错误不清除记录时，attempt N+2 或进程重启后的重试不得复用
   * attempt N 的旧错误（EP-05 loop state freshness）。Suppression 在唯一
   * 消费点发单个事件（rc-9）。
   */

  // ── Abstract implementations ───────────────────────────────────────────────

  /**
   * Permanent error categories for the artificer runner.
   *
   * `output_invalid` is intentionally excluded so BasePeerRunner's bounded
   * retry policy (maxAttempts) can recover from malformed LLM outputs,
   * matching every other peer runner.
   */
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set<PDErrorCategory>([
      'storage_unavailable',
      'workspace_invalid',
      'capability_missing',
      'cancelled',
      'input_invalid',
    ]);
  }

  async buildContext(taskId: string): Promise<ArtificerContext> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) {
      throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    }

    const piTask = hydratePITaskRecord(task);
    const deps = piTask?.dependencyTaskIds ?? [];
    // PRI-982 (SPEC-PD-IAER-001 §4.2): the authoritative channel rides the
    // context so invokeRuntime/validateOutput can apply the evidence contract
    // per channel. `null` (metadata did not hydrate) must read as
    // code_tool_hook-conservative downstream — never as an exemption.
    const channel: string | null = piTask?.channel ?? null;

    // PRI-428: carry prior adversarial replay failures into the prompt when
    // this is a Round-2+ retry. Validated as non-empty string by the metadata
    // parser; null when absent (Round 1 / non-loop invocations).
    const adversarialFeedback = typeof piTask?.adversarialFeedback === 'string'
      && piTask.adversarialFeedback.trim() !== ''
      ? piTask.adversarialFeedback
      : null;

    // PRI-509: carry evaluator repair feedback into the prompt when this is
    // an artificer repair task seeded by evaluator needs_revision. The
    // repairPayload was already validated by isValidRepairPayload in
    // pitask-metadata.ts (called inside hydratePITaskRecord); we treat the
    // hydrated value as typed text input and format it for the prompt.
    // rc-7 (loop state freshness): repairPayload comes from the CURRENT task's
    // diagnosticJson — never a cached or inferred value. repairIteration tells
    // the artificer which round it's in (1 = first repair, 2 = second repair).
    //
    // PRI-634 PR-A: when the diagnostic replay ran and FAILED, the concrete
    // evidence is resolved BY REFERENCE from the source Evaluator artifact
    // (read-only; no facts are copied into RepairPayload). If the durable
    // evidence cannot be resolved, the repair round fails loud
    // (repair_replay_evidence_unavailable) instead of consuming a blind LLM
    // retry — failure must increase information (SPEC §27).
    let repairFeedback: string | null = null;
    let repairPayload: RepairPayload | undefined;
    let replayContext: RepairReplayContext | undefined;

    // PRI-700 因子 B: 上一次 attempt 的 validator 拒绝全文回喂。新鲜度由
    // 持久化来源标识判定（sourceAttemptCount === 当前 attempt-1）：运行时
    // 错误不清除记录也不会串 attempt，进程重启同理（评审 P1 修正——原
    // 进程内消费集合在重启后丢失，旧错误会被再次注入）。从当前 task 的
    // diagnosticJson 顶层读取（与 pi_metadata 信封并列），trust boundary
    // 由 parseLastValidatorErrors 守卫。
    const priorValidatorErrors = parseLastValidatorErrors(task.diagnosticJson);
    const attemptIsFresh = priorValidatorErrors !== null
      && isFreshForNextAttempt(priorValidatorErrors, this.currentLeasedAttempt);

    if (piTask?.repairPayload) {
      const payload = piTask.repairPayload;
      repairPayload = payload;
      if (payload.diagnosticReplay?.ran === true && payload.diagnosticReplay.passed === false) {
        const resolution = await resolveRepairReplayContext({
          sourceEvaluatorTaskId: payload.sourceEvaluatorTaskId,
          deps: {
            artifactStore: this.artifactStore,
            getTask: (tid: string) => this.stateManager.getTask(tid),
          },
        });
        if (resolution.ok) {
          // PR B: keep the resolved evidence object ephemeral on the context.
          // The prompt channel is chosen in invokeRuntime (design §26).
          replayContext = resolution.context;
          this.emitEvent('repair_replay_evidence_resolved', taskId, {
            sourceEvaluatorTaskId: payload.sourceEvaluatorTaskId,
            sourceEvaluatorArtifactId: resolution.context.sourceEvaluatorArtifactId,
            failedCaseCount: resolution.context.failedCaseCount,
            truncated: resolution.context.truncated,
          });
        } else {
          this.emitEvent('repair_replay_evidence_unavailable', taskId, {
            sourceEvaluatorTaskId: payload.sourceEvaluatorTaskId,
            reason: resolution.reason,
            detail: resolution.detail,
            nextAction: 'verify_source_evaluator_artifact_durability_before_repair_retry',
          });
          throw new PDRuntimeError(
            'input_invalid',
            `repair_replay_evidence_unavailable: diagnosticReplay reported FAILED (failed cases: ${payload.diagnosticReplay.failedCaseCount}) but the replay evidence could not be resolved from evaluator task ${payload.sourceEvaluatorTaskId} (${resolution.reason}: ${resolution.detail}). Refusing to consume a blind repair LLM round.`,
          );
        }
      }
      // Base string carries concerns + required changes only; the replay
      // evidence is appended in invokeRuntime according to the chosen channel.
      repairFeedback = formatRepairFeedback(payload);
    }

    // PR B: ephemeral repair/replay evidence for the Shared Information Plane.
    // Both are read-only views of already-durable facts; neither is persisted
    // here and neither widens RepairPayload (design §21/§28).
    // PRI-700 因子 B: 上一次 attempt 的 validator 拒绝全文——同为 durable
    // 事实的只读视图，仅在新鲜度判定通过时携带（回喂窗口）。
    if (priorValidatorErrors !== null && !attemptIsFresh) {
      this.emitEvent('prior_validator_errors_suppressed', taskId, {
        recordedAt: priorValidatorErrors.recordedAt,
        errorCount: priorValidatorErrors.errors.length,
        sourceAttemptCount: priorValidatorErrors.sourceAttemptCount,
        currentAttempt: this.currentLeasedAttempt,
        reason: this.currentLeasedAttempt === undefined
          ? 'no_lease_context'
          : 'stale_source_attempt',
      });
    }
    const repairEvidenceExtras = {
      ...(repairPayload !== undefined ? { repairPayload } : {}),
      ...(replayContext !== undefined ? { replayContext } : {}),
      ...(priorValidatorErrors !== null && attemptIsFresh
        ? { priorValidatorErrors }
        : {}),
    };

    // P1-1 (外部复核): rollout needs_revision 路由到 artificer (code 渠道) 时,
    // revisionFeedback 携带 reviewer requiredChanges — 与 repairPayload 同等
    // 注入 prompt,避免"路由到 artificer 但反馈丢失"。rc-7: 从当前任务元数据读取。
    const revisionFeedback = typeof piTask?.revisionFeedback === 'string' && piTask.revisionFeedback.trim() !== ''
      ? piTask.revisionFeedback
      : null;

    if (deps.length === 0) {
      this.emitEvent('no_dependencies', taskId, {});
      return { contextHash: 'empty', scribeArtifact: null, sourceScribeArtifactId: null, scribeDependencyTaskIds: [], adversarialFeedback, repairFeedback, revisionFeedback, channel, sourcePrincipleId: null, scribeRevisionCount: 0, ...repairEvidenceExtras };
    }

    for (const depId of deps) {
      const depTask = await this.stateManager.getTask(depId);
      if (!depTask) continue;
      if (depTask.taskKind !== 'scribe') continue;
      if (depTask.status !== 'succeeded') {
        this.emitEvent('dependency_not_succeeded', taskId, {
          depTaskId: depId,
          depStatus: depTask.status,
        });
        continue;
      }

      const artifacts = await this.artifactStore.listBySourceTaskId(depId);
      if (artifacts.length > 0) {
        const firstArtifact = selectTaskRevisionArtifact(depTask, artifacts, hydratePITaskRecord(depTask)?.revisionCount ?? 0);
        if (!firstArtifact) continue;
        const artifactRef = firstArtifact.artifactId;
        this.emitEvent('scribe_dep_selected', taskId, {
          depTaskId: depId,
          artifactId: firstArtifact.artifactId,
        });

        // PRI-508: resolve dreamer candidate 5-dim context from the dreamer
        // artifact referenced by scribe.sourceTrace.dreamerArtifactId.
        // Best-effort: undefined when absent or invalid (backward compatible).
        // rc-9: emits observable events on resolution failure — no silent fallback.
        const resolvedDreamer = await resolveDreamerContext({
          scribeContentJson: firstArtifact.contentJson,
          artifactStore: this.artifactStore,
          taskId,
          emitEvent: (eventName, tId, payload) => this.emitEvent(eventName, tId, payload),
        });

        // PRI-859 (CIL-001): the context hash must cover the evidence the
        // prompt actually carries (the scribe/evaluator contextRefs rule) —
        // the dreamer candidate set is model-visible but its provenance id
        // was dropped here, so a dreamer artifact re-upsert could serve a
        // cache identity predating the candidate change.
        const contextRefs = [
          artifactRef,
          ...(resolvedDreamer !== undefined
            ? [resolvedDreamer.sourceDreamerArtifactId]
            : []),
        ];

        return {
          contextHash: BasePeerRunner.hashContextRefs(contextRefs),
          scribeArtifact: firstArtifact.contentJson,
          sourceScribeArtifactId: firstArtifact.artifactId,
          scribeDependencyTaskIds: hydratePITaskRecord(depTask)?.dependencyTaskIds ?? [],
          adversarialFeedback,
          repairFeedback,
          revisionFeedback,
          channel,
          sourcePrincipleId: firstArtifact.sourcePrincipleId ?? null,
          scribeRevisionCount: hydratePITaskRecord(depTask)?.revisionCount ?? 0,
          ...repairEvidenceExtras,
          ...(resolvedDreamer !== undefined ? { dreamerContext: resolvedDreamer.dreamerContext } : {}),
        };
      }
    }

    this.emitEvent('no_scribe_artifact', taskId, {});
    return { contextHash: 'empty', scribeArtifact: null, sourceScribeArtifactId: null, scribeDependencyTaskIds: [], adversarialFeedback, repairFeedback, channel, sourcePrincipleId: null, scribeRevisionCount: 0, ...repairEvidenceExtras };
  }

  async invokeRuntime(taskId: string, context: ArtificerContext): Promise<RunHandle> {
    if (!context.scribeArtifact || !context.sourceScribeArtifactId) {
      throw new PDRuntimeError('input_invalid', 'Scribe dependency artifact not resolved');
    }
    let authoritativePrincipleId = context.sourcePrincipleId ?? null;
    if (context.channel !== 'prompt' && this.ledgerIdentity) {
      const source = await this.artifactStore.getArtifactById(context.sourceScribeArtifactId);
      if (!source) throw new PDRuntimeError('input_invalid', 'candidate_identity_unavailable:scribe_missing');
      const identity = await verifyArtifactCandidateIdentity(source, {
        ledger: this.ledgerIdentity,
        getArtifactById: id => this.artifactStore.getArtifactById(id),
        getTaskDiagnosticJson: async id => (await this.stateManager.getTask(id))?.diagnosticJson ?? null,
      });
      authoritativePrincipleId = identity.principleId;
    }

    let scribeArtifactInput: unknown;
    try {
      scribeArtifactInput = JSON.parse(context.scribeArtifact);
    } catch {
      scribeArtifactInput = context.scribeArtifact;
    }
    // PRI-703 Phase 1：intent contract 从完整 scribe 工件提取
    //（manifest 收窄路径已随 PRI-819 R-06 退役，工件不再被替换）。
    const fullScribeArtifact = scribeArtifactInput;

    // PR B (design §26): the replay-evidence channel. The manifest channel was
    // retired with PRI-819 R-06 (context_manifest_budget gone); the PR-A
    // bounded evidence block is the unconditional channel, so the replay
    // evidence never depended on a quiet flag being on.
    let { repairFeedback } = context;
    const { replayContext, repairPayload } = context;
    if (replayContext !== undefined && repairPayload !== undefined) {
      repairFeedback = formatRepairFeedback(repairPayload, formatReplayEvidenceBlock(replayContext));
    }

    // PRI-703 Phase 1: extract from the FULL scribe artifact (captured before
    // the focused-manifest narrowing — see the comment at the capture site).
    const intentContract = extractIntentContract(fullScribeArtifact);
    // SPEC-RULECODE-QUALITY-001 A1: extracted here, consumed by the defensive
    // intent guard AFTER the PRI-780/981 pack guards below — the older
    // evidence contracts keep their diagnostic priority, so a task missing
    // its pack still reports behavior_example_pack_missing, not the intent
    // verdict (CI round 1: guard order flipped the stable marker).
    const executionConditions = extractExecutionConditions(fullScribeArtifact);

    // PRI-780: v2-only generation for the RuleCode sub-chain. Task-driven
    // callers (consumer cycle, run-once) have no Owner-labelled pack channel;
    // a missing pack fails this attempt LOUD before any LLM call — never a
    // v1/action-only fallback.
    //
    // PRI-981 (SPEC-PD-IAER-001 FR-05): the refusal is now a STRUCTURED
    // PDRuntimeError('input_invalid') instead of a plain Error. Plain Errors
    // classify as execution_failed → the base runner retried them
    // (production: 385 `behavior_example_pack_missing` L2 failures burned as
    // execution_failed / max_attempts_exceeded). `input_invalid` is a
    // permanent category for the artificer runner, so the task fails
    // directly with no retry, no L1 fallback, no fresh budget. The stable
    // `behavior_example_pack_missing` marker stays in the message for the
    // historical audit and the PRI-780 B2 contract; reasonCode + nextAction
    // travel in `details`, which the base runner persists to the task
    // diagnostic (PRI-559 P0-2 path) so the evidence gap is actionable.
    //
    // PRI-982 (SPEC-PD-IAER-001 §4.2): the requirement is CHANNEL-SCOPED.
    // Only an explicit `prompt` channel is exempt — that channel's legal
    // non-L2 pipeline produces text-principle output without Owner-labelled
    // evidence (production: 40 successes on that pipeline; downstream
    // assessArtificerCodeBearing + RuleHost activation gates still enforce
    // C-03/C-05). Missing/unresolvable/unknown channels fail closed toward
    // REQUIRING evidence — the runner never guesses.
    if (this.behaviorExamplePack === undefined && context.channel !== 'prompt') {
      throw new PDRuntimeError(
        'input_invalid',
        'behavior_example_pack_missing: v2-only Artificer generation requires a BehaviorExamplePack '
          + '(Owner-labelled evidence, PRI-780 / SPEC-PD-IAER-001 FR-05); '
          + 'this failure lands the task terminal-failed — recover it first and attach evidence (see nextAction)',
        {
          reasonCode: 'owner_behavior_examples_required',
          nextAction: 'this task is terminal-failed; the executable out-chain is: '
            + 'pd runtime recovery failed-tasks --confirm (returns it to pending) → '
            + 'the consumer evidence preflight parks it in needs_human_review → '
            + 'pd runtime internalization evidence attach --confirm → '
            + 'pd runtime internalization evidence resume --confirm',
        },
      );
    }

    // PRI-981 (SPEC-PD-IAER-001 FR-05) defensive guard: even when the entry
    // preflight is bypassed, an injected pack that fails the one shared
    // validator must never reach the model. Bounded error list (rc-8);
    // same permanent `input_invalid` classification as the missing case.
    // PRI-982: applies only to an actually-INJECTED pack — a pack-absent
    // prompt-channel task passed the channel-scoped guard above legally.
    if (this.behaviorExamplePack !== undefined) {
      const packValidation = validateBehaviorExamplePack(this.behaviorExamplePack);
      if (!packValidation.valid) {
        const boundedErrors = packValidation.errors.slice(0, EVIDENCE_ERROR_PREVIEW_LIMIT);
        const overflow = packValidation.errors.length - boundedErrors.length;
        throw new PDRuntimeError(
          'input_invalid',
          `behavior_example_pack_invalid: injected BehaviorExamplePack failed validateBehaviorExamplePack`
            + ` (${boundedErrors.join('; ')}${overflow > 0 ? ` …[+${overflow} more]` : ''})`
            + ' — SPEC-PD-IAER-001 FR-05 defensive guard',
          {
            reasonCode: 'owner_behavior_examples_invalid',
            nextAction: 'owner must re-attach valid labelled evidence; this task is terminal-failed, so the executable out-chain is: '
              + 'pd runtime recovery failed-tasks --confirm (returns it to pending) → '
              + 'the consumer evidence preflight parks it in needs_human_review → '
              + 'pd runtime internalization evidence attach --confirm → '
              + 'pd runtime internalization evidence resume --confirm',
            validationErrors: boundedErrors,
          },
        );
      }
    }

    // SPEC-RULECODE-QUALITY-001 A1 (Q20) — DEFENSIVE intent-basis guard:
    // mirrors the consumer-cycle preflight so direct run-once/CLI invocation
    // cannot bypass the entry gate. Re-derives from the CURRENT scribe
    // artifact every attempt (a stored verification record is never a pass
    // token, Q13); any stop verdict refuses generation LOUD, permanently
    // (input_invalid), BEFORE any LLM call. The generator alone can never
    // decide its own principle is exempt from its declared trusted facts.
    // Runs AFTER the PRI-780/981 pack guards so those older contracts keep
    // their stable diagnostic markers (CI round 1).
    if (context.channel !== 'prompt') {
      // R3: the defensive mirror binds the upstream material through the SAME
      // shared resolver the entry gate uses — the mirror must agree with the
      // gate, never be weaker.
      const upstreamMaterial = await collectUpstreamNormalisedText(
        (depId) => this.stateManager.getTask(depId),
        (sourceTaskId) => this.artifactStore.listBySourceTaskId(sourceTaskId),
        {
          scribeDependencyTaskIds: context.scribeDependencyTaskIds,
          formationSource: {
            scribeContentJson: context.scribeArtifact ?? '',
            artifactStore: this.artifactStore,
            lookupTask: async (formationTaskId) => {
              const task = await this.stateManager.getTask(formationTaskId);
              if (!task) return null;
              const hydrated = hydratePITaskRecord(task);
              return {
                taskKind: task.taskKind,
                status: task.status,
                dependencyTaskIds: hydrated?.dependencyTaskIds ?? [],
                canonicalSourcePainId: parseSeedSourcePainId(task.diagnosticJson),
              };
            },
            taskId,
          },
        },
      );
      const assessment = assessIntentBasis({
        scribeArtifact: { artifactId: context.sourceScribeArtifactId, contentJson: context.scribeArtifact },
        upstreamMaterial,
        ...(this.trustedFacts !== undefined ? { trustedFacts: this.trustedFacts } : {}),
        taskId,
      });
      if (assessment.status !== 'executable') {
        throw new PDRuntimeError(
          'input_invalid',
          `intent_basis_unverified: ${assessment.reasonCode} — ${assessment.detail}`,
          {
            reasonCode: assessment.reasonCode,
            nextAction: `${assessment.nextAction} The task is terminal-failed; recover it via pd runtime recovery failed-tasks --confirm once the intent basis is repaired, then the consumer intent preflight re-verifies it.`,
          },
        );
      }
    }

    if (this.policyEvidence !== undefined) {
      return this.invokePolicyRuntime({
        taskId,
        context,
        scribeArtifactInput,
        intentContract,
        authoritativePrincipleId,
      });
    }

    const builder = new ArtificerPromptBuilder();
    const { message, systemPrompt } = builder.buildPrompt({
      // PRI-982: the pack rides the prompt only when actually injected; a
      // pack-absent prompt-channel task builds its legal pack-less prompt.
      ...(this.behaviorExamplePack !== undefined ? { behaviorExamplePack: this.behaviorExamplePack } : {}),
      // PRI-982: caller-declared channel from pi_metadata (fail closed:
      // anything but an explicit 'prompt' declares the RuleCode contract).
      channel: context.channel === 'prompt' ? 'prompt' : 'code_tool_hook',
      taskId,
      contextHash: context.contextHash,
      scribeArtifact: scribeArtifactInput,
      sourceScribeArtifactId: context.sourceScribeArtifactId,
      adversarialFeedback: context.adversarialFeedback ?? undefined,
      // PRI-508: forward dreamer 5-dim context to artificer prompt so artificer
      // can produce implementations aligned with dreamer's badDecision/betterDecision intent.
      dreamerContext: context.dreamerContext,
      // PRI-509: forward evaluator repair feedback so artificer addresses each
      // requiredChange instead of regenerating blind. Undefined when absent
      // (prompt builder treats undefined as backward-compatible no-op).
      // PR B: channel-resolved — see the block above.
      repairFeedback: repairFeedback ?? undefined,
      // PRI-700 因子 B: forward the prior attempt's validator rejection text
      // so the repair attempt fixes the exact contract violations instead of
      // re-emitting the same invalid shape (18/18 death-loop breaker).
      priorValidatorErrors: context.priorValidatorErrors,
      // PRI-703 Phase 1: forward the scribe Owner-intent contract so rule
      // generation anchors to the explicit intent. extract returns null for
      // pre-contract artifacts → undefined keeps the prompt unchanged.
      intentContract: intentContract ?? undefined,
      // SPEC-RULECODE-QUALITY-001 A2: forward the machine-readable execution
      // conditions so generation knows which trusted external facts the
      // principle depends on (and never encodes a self-filled proxy for them).
      ...(executionConditions.conditions !== null ? { executionConditions: executionConditions.conditions } : {}),
      // PRI-741: forward the host semantic projection so generation matches by
      // canonicalKind and host-dispatchable tool names (undefined = prompt
      // unchanged when no host declaration is available).
      hostSemanticContext: this.hostSemanticContext,
      // PRI-714: language directive for implementationSummary/risks
      // (undefined = no directive; never touches implementationCode or
      // goldenTraceCases params).
      outputLanguage: this.resolvedOptions.outputLanguage,
    });
    // P1-1: rollout revision feedback 注入 (与 scribe 同模式; repairFeedback
    // 走 prompt builder 字段,revisionFeedback 是路由文本,直接附加)
    const finalMessage = context.revisionFeedback
      ? `${message}

<rollout_revision_feedback>
${context.revisionFeedback}
</rollout_revision_feedback>`
      : message;

    return this.runtimeAdapter.startRun({
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId },
      inputPayload: finalMessage,
      // Structured system context for L2's deterministic tools. This is the
      // same validated declaration/projection used to build the prompt, not
      // model-authored tool parameters or text scraped from that prompt.
      contextItems: executionConditions.conditions !== null ? [{ role: 'system', content: JSON.stringify({
        ruleCodeVerification: { version: 1, executionConditions: executionConditions.conditions, tools: this.hostSemanticContext?.tools ?? [],
          ...(this.behaviorExamplePack !== undefined ? { ownerCases: [boundPackForPrompt(this.behaviorExamplePack).sourceNegativeCase, ...boundPackForPrompt(this.behaviorExamplePack).positiveCounterexamples] } : {}),
        },
      }) }] : [],
      outputSchemaRef: 'artificer-rule-output',
      timeoutMs: this.resolvedOptions.timeoutMs,
      systemPrompt,
    });
  }

  private async resolvePolicyRuleVersioning(input: {
    readonly principleId: string;
    readonly artifactId: string;
  }): Promise<{ readonly versionSequence: number; readonly ruleLineageId: string }> {
    const listByPrinciple = this.artifactStore.listBySourcePrincipleId;
    if (listByPrinciple === undefined) return { versionSequence: 1, ruleLineageId: input.artifactId };
    const records = await listByPrinciple.call(this.artifactStore, input.principleId);
    let maxSequence = 0;
    let ruleLineageId: string | undefined;
    for (const record of records) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(record.contentJson);
      } catch {
        continue;
      }
      const validated = validateArtificerPolicyArtifactContent(parsed);
      if (!validated.ok) {
        if (isRecord(parsed) && Object.hasOwn(parsed, 'rulePolicy')) {
          this.emitEvent('policy_lineage_artifact_invalid', input.artifactId, { artifactId: record.artifactId });
        }
        continue;
      }
      if (validated.content.rulePolicy.principleId !== input.principleId) continue;
      maxSequence = Math.max(maxSequence, validated.content.meta.versionSequence);
      ruleLineageId ??= validated.content.ruleLineageId;
    }
    return {
      versionSequence: maxSequence + 1,
      ruleLineageId: ruleLineageId ?? input.artifactId,
    };
  }

  /** P-5 policy generation loop: validate → tests/matrix → replay → revise, at most three model rounds. */
  private async invokePolicyRuntime(input: {
    readonly taskId: string;
    readonly context: ArtificerContext;
    readonly scribeArtifactInput: unknown;
    readonly intentContract: unknown;
    readonly authoritativePrincipleId: string | null;
  }): Promise<RunHandle> {
    const { taskId } = input;
    if (this.behaviorExamplePack === undefined) {
      throw new PDRuntimeError('input_invalid', 'behavior_example_pack_missing: RulePolicy generation requires the source pain evidence pack', {
        reasonCode: 'owner_behavior_examples_required',
        nextAction: 'attach valid Owner-labelled evidence, then resume the task through the consumer evidence preflight',
      });
    }
    if (this.policyEvidence === undefined) {
      throw new PDRuntimeError('input_invalid', 'policy_generation_evidence_unavailable: no RulePolicy evidence provider was wired', {
        reasonCode: 'policy_generation_evidence_unavailable',
        nextAction: 'wire the host RulePolicy evidence provider before running artificer generation',
      });
    }
    if (input.authoritativePrincipleId === null || input.authoritativePrincipleId.trim() === '') {
      throw new PDRuntimeError('input_invalid', 'policy_principle_identity_missing: RulePolicy generation requires an authoritative principle id', {
        reasonCode: 'policy_principle_identity_missing',
        nextAction: 'repair the scribe artifact principle identity and create a new revision',
      });
    }
    const strictness = strictnessFromConfig(this.config.effectiveConfig);
    let sourceEvidence;
    try {
      sourceEvidence = await this.policyEvidence.prepareSource({ evidenceRefs: this.behaviorExamplePack.evidenceRefs });
    } catch (error) {
      throw new PDRuntimeError('input_invalid', `policy_source_evidence_unavailable: ${error instanceof Error ? error.message : String(error)}`, {
        reasonCode: 'policy_source_evidence_unavailable',
        nextAction: 'verify the pain-linked trajectory evidence is present and readable, then resume the task',
      });
    }

    const principle = isRecord(input.scribeArtifactInput) && isRecord(input.scribeArtifactInput.principleDraft)
      ? input.scribeArtifactInput.principleDraft
      : input.scribeArtifactInput;
    const basePayload = buildPolicyGenerationInputPayload({
      principle,
      intentContract: input.intentContract,
      sourcePainSummary: policySourcePainSummary(this.behaviorExamplePack),
      sourceCase: sourceEvidence.sourceCase,
      strictness,
    });
    const systemPrompt = renderArtificerPolicyPrompt();
    const attempts: { readonly round: number; readonly failures: readonly DraftFailure[] }[] = [];
    let revision = '';

    for (let round = 1; round <= 3; round += 1) {
      const handle = await this.runtimeAdapter.startRun({
        agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
        taskRef: { taskId },
        inputPayload: `${basePayload}${revision}`,
        contextItems: [],
        outputSchemaRef: 'artificer-policy-output',
        timeoutMs: this.resolvedOptions.timeoutMs,
        systemPrompt,
      });
      const status = await this.pollUntilTerminal(handle);
      if (status.status !== 'succeeded') return handle;
      const modelPayload = await this.fetchAndParseOutput(handle.runId, taskId);
      const outer = validateArtificerPolicyGenerationOutput(modelPayload);
      if (!outer.ok) {
        const assessment = validationAssessment(outer.errors);
        attempts.push({ round, failures: assessment.failures });
        if (round === 3) {
          throw new PDRuntimeError('input_invalid', `policy_generation_failed_after_3_rounds: ${generationFailureSummary(assessment)}`, {
            reasonCode: 'policy_generation_failed_after_3_rounds',
            generationReport: { rounds: round, strictness, attempts },
          });
        }
        revision = revisionReportText(assessment, strictness);
        continue;
      }
      if (outer.output.kind === 'unsupported') {
        this.policyGenerationStates.set(taskId, {
          finalModelOutput: structuredClone(outer.output),
          finalRunId: handle.runId,
          strictness,
          principleId: input.authoritativePrincipleId,
        });
        return handle;
      }

      const rawPolicy = { ...outer.output.policy, principleId: input.authoritativePrincipleId };
      const assessment = await assessPolicyDraft({
        rawPolicy,
        evidenceProvider: this.policyEvidence,
        evidenceRefs: this.behaviorExamplePack.evidenceRefs,
        strictness,
        env: {
          locale: this.resolvedOptions.outputLanguage === 'zh-CN' ? 'zh-CN' : 'en',
          platform: process.platform,
          effectiveExemptPrefixes: [],
        },
      });
      if (!assessment.ok || assessment.policy === undefined || assessment.test === undefined || assessment.matrixFailures === undefined || assessment.replay === undefined) {
        attempts.push({ round, failures: assessment.failures });
        if (round === 3) {
          throw new PDRuntimeError('input_invalid', `policy_generation_failed_after_3_rounds: ${generationFailureSummary(assessment)}`, {
            reasonCode: 'policy_generation_failed_after_3_rounds',
            generationReport: { rounds: round, strictness, attempts, lastAssessment: assessment },
          });
        }
        revision = revisionReportText(assessment, strictness);
        continue;
      }

      const artifactId = `pi-art-${taskId}-${this.requireExecutionRunId()}`;
      const versioning = await this.resolvePolicyRuleVersioning({ principleId: input.authoritativePrincipleId, artifactId });
      const generationReport: GenerationReport = {
        rounds: round,
        strictness,
        triggerBudget: assessment.replay.triggerShare,
        attempts,
        final: {
          test: assessment.test,
          matrixFailures: assessment.matrixFailures,
          replay: assessment.replay,
        },
      };
      const artifactContent = policyArtifactContent({
        policy: assessment.policy,
        versionSequence: versioning.versionSequence,
        ruleLineageId: versioning.ruleLineageId,
        inputContract: input.intentContract,
        generationReport,
      });
      this.policyGenerationStates.set(taskId, {
        finalModelOutput: structuredClone(outer.output),
        finalRunId: handle.runId,
        artifactContent,
        assessment,
        strictness,
        principleId: input.authoritativePrincipleId,
      });
      return handle;
    }
    throw new PDRuntimeError('input_invalid', 'policy_generation_failed_after_3_rounds: revision loop invariant exhausted');
  }

  /**
   * EP002-R4: restore Owner-labelled goldenTraceCases from the authoritative
   * (bounded) pack BEFORE validation. The v2 contract requires the artifact to
   * carry the Owner-labelled evidence verbatim — but demanding that the MODEL
   * transcribe multi-KB history windows byte-perfectly rejected honest echoes
   * on real-sized packs (live evidence: 2/2 L2 submissions succeeded, both
   * rejected as "was rewritten"). Mechanical restoration is strictly STRONGER
   * against fabrication: the model cannot rewrite what the code overwrites.
   * The model's own additional cases (different caseIds) pass through
   * untouched and still face full validation.
   */
  protected override async fetchAndParseOutput(runId: string, taskId: string): Promise<unknown> {
    const output = await super.fetchAndParseOutput(runId, taskId);
    if (this.policyEvidence !== undefined) return output;
    if (this.behaviorExamplePack === undefined
      || output === null || typeof output !== 'object' || Array.isArray(output)) {
      return output;
    }
    const record = output as Record<string, unknown>;
    const bounded = boundPackForPrompt(this.behaviorExamplePack);
    // This provenance is system-owned. It is independent of the model's echo
    // and is the Evaluator's source for Owner-labelled replay cases.
    record.ownerGoldenTraceCases = [bounded.sourceNegativeCase, ...bounded.positiveCounterexamples];
    if (!Array.isArray(record.goldenTraceCases)) return record;
    const authoritative = new Map<string, GoldenTraceCaseInput>();
    for (const ownerCase of [bounded.sourceNegativeCase, ...bounded.positiveCounterexamples]) {
      authoritative.set(ownerCase.caseId, ownerCase);
    }
    record.goldenTraceCases = record.goldenTraceCases.map((entry: unknown) => {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const {caseId} = (entry as Record<string, unknown>);
        const restored = typeof caseId === 'string' ? authoritative.get(caseId) : undefined;
        if (restored !== undefined) return restored;
      }
      return entry;
    });
    return record;
  }

  async validateOutput(output: unknown, taskId: string, context: ArtificerContext): Promise<PeerRunnerValidationResult> {
    if (this.policyEvidence !== undefined) {
      if (isRecord(output) && Object.hasOwn(output, 'rulePolicy')) {
        const artifact = validateArtificerPolicyArtifactContent(output);
        return artifact.ok
          ? { valid: true, errors: [] }
          : { valid: false, errors: artifact.errors, errorCategory: 'output_invalid' };
      }
      const outer = validateArtificerPolicyGenerationOutput(output);
      const state = this.policyGenerationStates.get(taskId);
      if (outer.ok && outer.output.kind === 'unsupported' && state !== undefined && deepJsonEqual(outer.output, state.finalModelOutput)) {
        return { valid: true, errors: [] };
      }
      return {
        valid: false,
        errors: outer.ok
          ? ['policy generation output does not match the assessed final model output']
          : outer.errors,
        errorCategory: 'output_invalid',
      };
    }

    const result = await this.validator.validate(output, taskId, context.sourceScribeArtifactId ?? undefined);
    // EP002-R4: the echo contract must compare against the SAME bounded
    // projection the prompt presented (the model can only copy what it
    // saw); validating against the raw pack would reject every honest
    // echo on real-sized workspaces.
    const modeErrors = this.behaviorExamplePack !== undefined
      ? validateV2OutputContract(output, boundPackForPrompt(this.behaviorExamplePack))
      : context.channel === 'prompt'
        ? []
        : validateV2OutputContract(output, undefined);

    // Trust-boundary: validator returns `string | undefined` for errorCategory.
    // Must not `as`-cast; validate at runtime (ERR-001, ERR-005).
    const rawCategory = result.errorCategory;
    let errorCategory: PDErrorCategory | undefined;
    if (rawCategory == null) {
      errorCategory = undefined;
    } else if (isPDErrorCategory(rawCategory)) {
      errorCategory = rawCategory;
    } else {
      return {
        valid: false,
        errors: [...result.errors, `invalid errorCategory: ${rawCategory}`],
        errorCategory: 'output_invalid',
      };
    }

    return {
      errors: [...result.errors, ...modeErrors],
      valid: result.valid && modeErrors.length === 0,
      errorCategory: errorCategory ?? (modeErrors.length > 0 ? 'output_invalid' : undefined),
    };
  }

  /** Resolve the current scribe input using the same revision authority as fresh execution. */
  private async resolveCurrentScribeInputArtifactId(task: TaskRecord): Promise<string> {
    const piTask = hydratePITaskRecord(task);
    if (!piTask) throw new PDRuntimeError('input_invalid', `artificer task ${task.taskId} metadata is malformed`);
    let scribeDependencyCount = 0;
    let artifactId: string | null = null;
    for (const dependencyTaskId of piTask.dependencyTaskIds) {
      const dependency = await this.stateManager.getTask(dependencyTaskId);
      if (!dependency || dependency.taskKind !== 'scribe') continue;
      scribeDependencyCount += 1;
      if (dependency.status !== 'succeeded') {
        throw new PDRuntimeError('input_invalid', `scribe dependency ${dependencyTaskId} is not succeeded (status: ${dependency.status})`);
      }
      const artifacts = await this.artifactStore.listBySourceTaskId(dependencyTaskId);
      const artifact = selectTaskRevisionArtifact(dependency, artifacts, hydratePITaskRecord(dependency)?.revisionCount ?? 0);
      if (!artifact) throw new PDRuntimeError('input_invalid', `current scribe artifact missing for ${dependencyTaskId}`);
      ({ artifactId } = artifact);
    }
    if (scribeDependencyCount !== 1 || !artifactId) {
      throw new PDRuntimeError('input_invalid', `artificer task ${task.taskId} must have exactly one scribe dependency (found ${scribeDependencyCount})`);
    }
    return artifactId;
  }

  /**
   * Recover an already-succeeded execution from durable evidence. This is the
   * terminal-task counterpart of run(): it never invokes the runtime and is
   * fail-closed when the persisted run/output/artifact evidence is incomplete.
   */
  async recoverSucceededResult(task: TaskRecord): Promise<SucceededRunnerRecovery<ArtificerRuleOutput | PolicyRunnerOutput>> {
    let currentScribeArtifactId: string;
    try {
      currentScribeArtifactId = await this.resolveCurrentScribeInputArtifactId(task);
    } catch (err) {
      return { outcome: 'invalid', reason: `current_input_unavailable:${err instanceof Error ? err.message : String(err)}` };
    }
    return recoverSucceededPeerRunnerResult<ArtificerRuleOutput | PolicyRunnerOutput>({
      task,
      expectedTaskKind: 'artificer',
      resultRefPrefix: this.config.resultRefPrefix,
      stateManager: this.stateManager,
      artifactStore: this.artifactStore,
      validateOutput: async (output, taskId) => {
        if (this.policyEvidence !== undefined) {
          const artifact = validateArtificerPolicyArtifactContent(output);
          return { valid: artifact.ok, errors: artifact.ok ? [] : artifact.errors };
        }
        return this.validator.validate(output, taskId, currentScribeArtifactId);
      },
      verifyRecoveredEvidence: ({ output, artifactOutput }) => (
        JSON.stringify(output) === JSON.stringify(artifactOutput)
          ? null
          : 'artifact_content_differs_from_authoritative_run_output'
      ),
    });
  }

  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: ArtificerRuleOutput | PolicyRunnerOutput,
    task: TaskRecord,
    contextHash: string,
    context: ArtificerContext,
  ): Promise<PeerRunnerResult<ArtificerRuleOutput | PolicyRunnerOutput>> {
    // Lineage consistency: sourceScribeArtifactId must match buildContext result (ERR-004, ERR-008).
    // RulePolicy envelopes do not carry the legacy echo fields; their lineage is authoritative
    // through the scribe artifact row and the artifact lineage list instead.
    if (!isPolicyArtifactRunnerOutput(output) && !isUnsupportedPolicyOutput(output)
      && (!context.sourceScribeArtifactId || output.sourceScribeArtifactId !== context.sourceScribeArtifactId)) {
      throw new PDRuntimeError(
        'output_invalid',
        `sourceScribeArtifactId mismatch: expected ${context.sourceScribeArtifactId ?? '(none)'}, got ${output.sourceScribeArtifactId}`,
      );
    }

    // Store output before marking succeeded
    try {
      await this.stateManager.updateRunOutput(runId, JSON.stringify(output));
    } catch (updateErr) {
      this.emitEvent('update_output_failed', taskId, {
        runId,
        errorMessage: updateErr instanceof Error ? updateErr.message : String(updateErr),
      });
      throw updateErr;
    }

    if (isUnsupportedPolicyOutput(output)) {
      const state = this.policyGenerationStates.get(taskId);
      if (state === undefined) {
        throw new PDRuntimeError('output_invalid', 'unsupported policy output missing its generation state');
      }
      const rawTask = await this.stateManager.getTask(taskId);
      const piTask = rawTask === null ? null : hydratePITaskRecord(rawTask);
      if (piTask === null) {
        throw new PDRuntimeError('storage_unavailable', `unsupported policy review context unavailable for task ${taskId}`);
      }
      const reviewContext: HumanReviewContext = {
        reasonCode: `unsupported:${output.reasonCode}`,
        sourceRunId: runId,
        revisionEpoch: piTask.revisionCount ?? 0,
        detail: output.explanation,
        createdAt: new Date().toISOString(),
      };
      const piDiagnosticJson = createPITaskDiagnosticJson(mergePITaskMetadata(piTask, { humanReviewContext: reviewContext }));
      const diagnosticJson = mergePolicyFactRequestIntoDiagnostic(piDiagnosticJson, output, state.principleId);
      const failureReason = `unsupported:${output.reasonCode}`;
      await this.stateManager.markTaskNeedsHumanReview({
        taskId,
        fence: this.requireLeaseFence(),
        runId,
        failureReason,
        diagnosticJson,
      });
      this.emitEvent('policy_generation_unsupported', taskId, {
        reasonCode: output.reasonCode,
        hasFactRequest: output.factRequest !== undefined,
      });
      return {
        status: 'failed',
        taskId,
        runId,
        failureReason,
        attemptCount: task.attemptCount,
      };
    }

    // Resolve lineage artifact IDs
    let lineageArtifactIds: string[] = [];
    let lineageHasRejected = false;
    try {
      const lineageResult = await this.resolveLineageArtifactIds(taskId);
      lineageArtifactIds = lineageResult.ids;
      lineageHasRejected = lineageResult.hasRejected;
    } catch (lineageErr) {
      this.emitEvent('lineage_resolve_failed', taskId, {
        runId,
        errorMessage: lineageErr instanceof Error ? lineageErr.message : String(lineageErr),
      });
    }

    if (lineageHasRejected) {
      this.emitEvent('lineage_partial', taskId, {
        runId,
        resolvedCount: lineageArtifactIds.length,
        warning: 'Some dependency artifact queries were rejected; lineage may be incomplete',
      });
    }

    // Write PIArtifact via artifactStore (idempotent upsert)
    const artifactId = `pi-art-${taskId}-${runId}`;
    const now = new Date().toISOString();
    try {
      await this.artifactStore.upsertArtifact({
        artifactId,
        artifactKind: 'principle',
        sourceTaskId: taskId,
        lineageArtifactIds,
        validationStatus: 'pending',
        ...(isPolicyArtifactRunnerOutput(output) ? { sourceRuleId: output.ruleId } : {}),
        ...(isPolicyArtifactRunnerOutput(output) && typeof context.sourcePrincipleId === 'string' ? { sourcePrincipleId: context.sourcePrincipleId } : {}),
        // Layer 0 (design §6.1, task 3.11): artificer's edge predecessor is
        // scribe. The dreamer 5-dim context still flows through the separate
        // PRI-508 `resolveDreamerContext` path (F2) — it does NOT enter
        // `predecessorSummary` (which holds exactly one edge predecessor).
        contentJson: JSON.stringify(output),
        createdAt: now,
        updatedAt: now,
      });
    } catch (artifactErr) {
      this.emitEvent('artifact_write_failed', taskId, {
        runId,
        errorMessage: artifactErr instanceof Error ? artifactErr.message : String(artifactErr),
      });
      return this.retryOrFail({
        taskId,
        task,
        errorCategory: 'artifact_commit_failed',
        failureReason: `PIArtifact write failed: ${artifactErr instanceof Error ? artifactErr.message : String(artifactErr)}`,
      });
    }

    // Mark task succeeded
    const resultRef = `${this.config.resultRefPrefix}://${runId}`;
    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }

    this.emitEvent('task_succeeded', taskId, {
      attemptCount: task.attemptCount,
      resultRef,
      implementationSummary: isPolicyArtifactRunnerOutput(output) ? `RulePolicy ${output.ruleId}` : output.implementationSummary,
    });

    return {
      status: 'succeeded',
      taskId,
      runId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: task.attemptCount,
    };
  }

  // ── Optional hooks ─────────────────────────────────────────────────────────

  /**
   * Re-inject taskId if stripped by stripLineageFields (PRI-272 / ERR-008).
   * Only fill when absent via Object.hasOwn — present-but-falsy values
   * must reach validation and fail loud (Runtime Contract Rule 3).
   *
   * generatedAt override is handled by the base class — subclasses must call
   * super.postFetchTransform() to inherit it.
   */
  protected override postFetchTransform(taskId: string, untrustedOutput: unknown, _context: ArtificerContext): void {
    if (this.policyEvidence !== undefined) {
      const state = this.policyGenerationStates.get(taskId);
      if (state?.artifactContent !== undefined && deepJsonEqual(untrustedOutput, state.finalModelOutput) && isRecord(untrustedOutput)) {
        for (const key of Object.keys(untrustedOutput)) Reflect.deleteProperty(untrustedOutput, key);
        Object.assign(untrustedOutput, state.artifactContent);
      }
      return;
    }
    super.postFetchTransform(taskId, untrustedOutput, _context);
    // Shared lineage echo gate (PRI-541). sourceScribeArtifactId is nullable
    // (rule-plan candidates with no scribe predecessor): when null there is
    // no authoritative value to reconcile, so only taskId is enforced.
    const topFields = [{ field: 'taskId', authoritativeValue: taskId }];
    const traceFields = [] as { field: string; authoritativeValue: string }[];
    if (_context.sourceScribeArtifactId !== null) {
      topFields.push({ field: 'sourceScribeArtifactId', authoritativeValue: _context.sourceScribeArtifactId });
      traceFields.push({ field: 'scribeArtifactId', authoritativeValue: _context.sourceScribeArtifactId });
    }
    const correctedFields = reconcileLineageEcho(untrustedOutput, {
      topFields,
      ...(traceFields.length > 0 ? { trace: { traceField: 'sourceTrace', fields: traceFields } } : {}),
    });
    if (correctedFields.length > 0) {
      this.emitEvent('lineage_echo_corrected', taskId, { correctedFields });
    }
  }

  protected override emitSuccessTelemetry(taskId: string, output: ArtificerRuleOutput | PolicyRunnerOutput): void {
    if (isPolicyArtifactRunnerOutput(output)) {
      this.emitEvent('implementation_plan_generated', taskId, {
        implementationSummary: `RulePolicy ${output.ruleId}`,
        affectedTools: output.rulePolicy.appliesTo,
        goldenTraceCaseCount: output.rulePolicy.tests.length,
      });
      return;
    }
    if (isUnsupportedPolicyOutput(output)) {
      this.emitEvent('implementation_plan_generated', taskId, {
        implementationSummary: `unsupported:${output.reasonCode}`,
        affectedTools: [],
        goldenTraceCaseCount: 0,
      });
      return;
    }
    this.emitEvent('implementation_plan_generated', taskId, {
      implementationSummary: output.implementationSummary,
      affectedTools: output.affectedTools,
      goldenTraceCaseCount: output.goldenTraceCases.length,
    });
  }
}

export { DEFAULT_ARTIFICER_RUNNER_OPTIONS };
