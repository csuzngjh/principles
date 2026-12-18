/**
 * EvaluatorRunner — Peer runner for principle evaluation (PRI-67).
 *
 * Migrated to extend BasePeerRunner (PRI-302). The shared lease → buildContext →
 * invoke → poll → fetch → validate → succeed/fail pipeline is now in the base
 * class. This file only contains Evaluator-specific logic.
 *
 * Key business semantics:
 *   - Evaluator approved → must validate the principle-bearing Scribe artifact,
 *     NOT the Artificer plan artifact. This is the critical lineage contract.
 *   - resolvePrincipleBearerArtifact uses sourceTrace.scribeArtifactId first,
 *     then falls back to lineage search. Ambiguous candidates → fail loud.
 *   - updateValidationStatus returning false → structured telemetry, no silent skip.
 *
 * ERR considerations:
 *   - ERR-001 / ERR-005: output is `unknown` until validateOutput passes.
 *   - ERR-004 / ERR-008: sourceTrace / scribeArtifactId / sourceArtificerArtifactId
 *     must be internally consistent.
 *   - ERR-018 / ERR-019: validationStatus update target must be the correct
 *     principle-bearing artifact, never stale or wrong.
 *   - ERR-025: tests must exercise real evaluator runner path.
 *   - ERR-048: activation write/read path must not break.
 *
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 * @see BasePeerRunner in runner/base-peer-runner.ts
 */
import type { RunHandle } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import { selectTaskRevisionArtifact } from './peer-runner-contracts.js';
import { verifyArtifactCandidateIdentity, type CandidateIdentityPort } from './candidate-identity.js';
import type { CandidateIdentityReceipt } from '../types/rule-candidate-binding.js';
import type {
  EvaluatorOutputV1,
  EvaluatorOutputV2,
  EvaluatorValidator,
} from './evaluator-output.js';
import { isEvaluatorOutputV2 } from './evaluator-output.js';
// PRI-911A: the identity shape gate is the SAME authority the activation
// boundary uses (PR #1856) — never re-implement a UUID parser here.
import { canonicalLedgerPrincipleId } from '../activation/low-risk-writers.js';
// PRI-634 A2 (authority migration): gate necessity derives from the durable
// Artificer artifact, not from optional LLM output shape.
import type { TaskRecord } from '../task-status.js';
import { PDRuntimeError, type PDErrorCategory } from '../error-categories.js';
import { hydratePITaskRecord, createPITaskDiagnosticJson, mergePITaskMetadata, artificerRepairTaskId, parseLastValidatorErrors, isFreshForNextAttempt, type RepairPayload, type PITaskMetadata, type RunnerDecision, type RunnerCompletionIntent, type HumanReviewContext, type LastValidatorErrors } from './pitask-metadata.js';
import { resolveEvaluatorArtificerDependencyIdentity, verifyRepairTaskIdentity } from './repair-task-identity.js';
import {
  HUMAN_REVIEW_REASON,
  planOwnerVerdictOverrideResume,
  markOwnerResolutionApplied,
  computeArtifactContentHash,
  type OwnerOverrideResumePlan,
} from './owner-review.js';
import { resolveEffectivePromptCap } from '../adapter/context-budget.js';
import { EvaluatorPromptBuilder, deriveRequirementLedger, type PreviousEvaluationContext, type HostToolCatalogFacts } from './evaluator-prompt-builder.js';
import { resolveFormationContext } from './formation-context.js';
import type { FormationContext, FormationTaskView } from './formation-context.js';
import type { OwnerEvidenceSelection } from './evidence-readiness.js';
import type { ArtificerHostSemanticContext } from './artificer-context.js';
import { normalizePeerValidationResult, reconcileLineageEcho, type InternalizationChannel, type PipelineTopologyMode, type ArtifactRef, type PITaskRecord } from './peer-runner-contracts.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import type {
  PeerRunnerOptions,
  PeerRunnerDeps,
  PeerRunnerResult,
  PeerRunnerValidationResult,
} from '../runner/peer-runner-types.js';
import type { EffectivePdConfig } from '../config/pd-config-types.js';
import { recoverSucceededPeerRunnerResult, type SucceededRunnerRecovery } from '../runner/succeeded-result-recovery.js';
import type { OutputLanguage } from '../language-directive.js';
import { extractIntentContract } from './intent-contract.js';
// PRI-426: single-round adversarial sandbox replay in succeedTask.
import { attributionFromLayer } from './failure-attribution.js';
// PRI-485 Phase 6: auto-generate 5 v2 adversarial cases (unavailable/truncation/
// alias/path/combination) to defend against false-positive blocks.
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';

/** Drop any model-shaped replay claim when this run did not execute the gate. */
function withoutAdversarialResult(output: EvaluatorOutputV1): EvaluatorOutputV1 {
  if (!isEvaluatorOutputV2(output)) return output;
  const { adversarialResult, ...sanitized } = output;
  void adversarialResult;
  return sanitized;
}

// ── Evaluator-specific context ────────────────────────────────────────────────

/** Context built by EvaluatorRunner.buildContext() and consumed by invokeRuntime(). */
interface EvaluatorContext {
  readonly contextHash: string;
  readonly artificerArtifact: string | null;
  readonly sourceArtificerArtifactId: string | null;
  /**
   * Scribe principle artifact contentJson (RuleHost MVP Activation, PRD Decision 12).
   * Loaded so the evaluator LLM can judge code intentConsistency/scopePrecision
   * against the original principle text. Null when no scribe artifact is resolvable
   * (scribeArtifactId missing/malformed or upstream artifact unavailable).
   */
  readonly scribeArtifact: string | null;
  readonly sourceScribeArtifactId: string | null;
  /**
   * PRI-630 收敛契约: 依赖 artificer 的 repairPayload (第 2+ 轮存在)。
   * 派生 previousEvaluation 注入 prompt — 上轮 decision/score/concerns/
   * requiredChanges(稳定 id)/repairIteration。
   */
  readonly dependencyRepairPayload?: RepairPayload;
  /** PRI-630: 由 dependencyRepairPayload 解析的上轮评估上下文 (首轮 undefined) */
  readonly previousEvaluation?: PreviousEvaluationContext;
  /**
   * PRI-843 (DC-4a): bounded formation-evidence projection (dreamer proposals +
   * source diagnosis + provenance) resolved from the scribe artifact's
   * authoritative `sourceTrace.dreamerArtifactId`. Undefined when the lineage id
   * is absent or the formation cannot be resolved — the prompt then keeps its
   * pre-PRI-843 shape exactly (legacy / degraded compatibility).
   */
  readonly formationContext?: FormationContext;
  /**
   * PRI-644 (PRI-700 factor B wiring): verbatim validator rejection reasons
   * from the immediately-preceding attempt, re-fed only when fresh
   * (sourceAttemptCount === leased attempt - 1). Undefined on first attempt
   * and when suppressed — the prompt then keeps its pre-PRI-644 shape exactly.
   * Ephemeral prompt context: NEVER part of contextHash (same posture as the
   * artificer — cache identity covers evidence, not feedback).
   */
  readonly priorValidatorErrors?: LastValidatorErrors;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * PRI-843: read the AUTHORITATIVE dreamer artifact id from the scribe principle
 * artifact's `sourceTrace.dreamerArtifactId`.
 *
 * The scribe runner injects that id from its own resolver-verified context
 * (scribe-runner lineage echo), so it is the only dreamer lineage this layer may
 * trust; the artificer's echo of the same field is model-authored and never
 * authoritative (SPEC "Lineage Source"). The scribe artifact here is untrusted
 * contentJson — guarded reads only, no `as` cast (rc-1 / rc-2 / rc-5). Returns
 * undefined when absent or malformed; the resolver then emits the observable
 * skip event (rc-9).
 */
function readDreamerArtifactIdFromScribeArtifact(contentJson: string | null): string | undefined {
  if (contentJson === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return undefined;
  }
  if (!isRecordValue(parsed) || !Object.hasOwn(parsed, 'sourceTrace')) return undefined;
  const sourceTrace = Reflect.get(parsed, 'sourceTrace');
  if (!isRecordValue(sourceTrace) || !Object.hasOwn(sourceTrace, 'dreamerArtifactId')) return undefined;
  const value = Reflect.get(sourceTrace, 'dreamerArtifactId');
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value;
}

/**
 * r6 review fix (P2-1, 2026-10-12): routing moved to the STRUCTURED
 * `evaluation.mismatchFindings` field. The old concerns-prefix scan produced a
 * live governance false positive: the judge wrote "[principle_pain_mismatch]
 * 无需触发——…" (a NEGATIVE sentence) and the startsWith() match routed the run
 * to human review. Free-text concerns are never a signal now; only entries in
 * the machine-consumed findings field route. Honoring is still gated on
 * formation context having actually been injected (see deriveGovernanceEffect):
 * without formation evidence a finding is hallucination, not signal.
 */
function hasPrinciplePainMismatchFinding(output: EvaluatorOutputV1): boolean {
  const findings = output.evaluation?.mismatchFindings;
  return Array.isArray(findings) && findings.length > 0;
}

/**
 * PRI-634 PR-A (review P1 2026-09-02): the `__*__` namespace is RESERVED for
 * sandbox system sentinels (__compile__ / __return_shape__ / …). The
 * GoldenTrace schema only requires a non-empty string, so an
 * Artificer/LLM-supplied real case could legally collide with a sentinel and
 * be mis-partitioned as a system failure by every downstream reader. Real
 * cases must not enter the reserved namespace — enforced pre-sandbox.
 */
/**
 * P0-B (verdict drift 完整性): rule assembly 的稳定输入。fresh 路径来自
 * buildContext 的内存结果;resume 路径从 durable lineage 重建 (store 按
 * output.sourceArtificerArtifactId 取 contentJson) — 瞬时内存 context 不得
 * 作为 recovery authority。
 */
interface RuleAssemblyInput {
  readonly artificerArtifact: string | null;
  readonly sourceArtificerArtifactId: string | null;
}

/**
 * Extract scribeArtifactId from an artificer artifact's contentJson (PRD Decision 12).
 * The contentJson is untrusted — parsed defensively with type guards, never as-cast
 * (Runtime Contract Rule 1/2/5). Returns null when the field is absent or malformed;
 * callers treat null as "code review degraded (no principle text)".
 *
 * Looks in two locations:
 *   1. top-level sourceTrace.scribeArtifactId (ArtificerRuleOutput contract)
 *   2. top-level sourceScribeArtifactId (ArtificerRuleOutput contract)
 */
function parseArtificerArtifactRecord(contentJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(contentJson);
    return isRecordValue(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractScribeArtifactId(artificerContentJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(artificerContentJson);
  } catch {
    return null;
  }
  if (!isRecordValue(parsed)) return null;

  // sourceTrace.scribeArtifactId
  const trace = Object.hasOwn(parsed, 'sourceTrace') ? parsed.sourceTrace : undefined;
  if (isRecordValue(trace)) {
    const fromTrace = Object.hasOwn(trace, 'scribeArtifactId') ? trace.scribeArtifactId : undefined;
    if (typeof fromTrace === 'string' && fromTrace.trim() !== '') return fromTrace;
  }
  // top-level sourceScribeArtifactId
  const direct = Object.hasOwn(parsed, 'sourceScribeArtifactId') ? parsed.sourceScribeArtifactId : undefined;
  if (typeof direct === 'string' && direct.trim() !== '') return direct;

  return null;
}

// ── Result Types (backward-compatible exports) ────────────────────────────────

export type EvaluatorRunnerResultStatus = 'succeeded' | 'failed' | 'retried';

export interface EvaluatorRunnerResult {
  readonly status: EvaluatorRunnerResultStatus;
  readonly taskId: string;
  readonly runId?: string;
  readonly artifactId?: string;
  readonly resultRef?: string;
  readonly contextHash?: string;
  readonly output?: EvaluatorOutputV1;
  readonly errorCategory?: PDErrorCategory;
  readonly failureReason?: string;
  readonly attemptCount: number;
}

// ── Constructor Options (backward-compatible exports) ─────────────────────────

/**
 * EvaluatorRunner options. Extends PeerRunnerOptions with an optional
 * RuleHost sandbox gate deps (PRI-426). When `gateDeps` is provided AND the
 * evaluator output is V2 (code-bearing), succeedTask runs a single-round
 * adversarial sandbox replay and populates `adversarialResult`.
 *
 * When `gateDeps` is absent, V2 outputs still validate but no replay runs —
 * this preserves backward compatibility for callers not yet wired to the
 * sandbox (e.g. V1-only test fixtures, pre-Phase-6 assembly).
 */
export interface EvaluatorRunnerOptions extends PeerRunnerOptions {
  /**
   * PRI-630 工具目录权威: runtime-authoritative host tool facts (readOnly /
   * write 工具名)。由宿主装配层注入;缺失时 prompt 声明 degraded 规则 —
   * 工具名差异不得成为 hard blocker。
   */
  readonly hostToolCatalog?: HostToolCatalogFacts;
  /**
   * PRI-741: host semantic projection (real host tool names + kinds from the
   * SAME registry provenance as gateDeps). Used ONLY to generate the
   * host-name parity replay case — the prompt itself is unchanged. Undefined =
   * no host-alias case is generated (observable skip event).
   */
  readonly hostSemanticContext?: ArtificerHostSemanticContext;
  /**
   * PR B (ADR-0019 pattern, mirrors ArtificerRunner): effective config for
   * feature flag resolution (e.g. the repair-loop and degradation flags).
   */
  readonly effectiveConfig?: EffectivePdConfig;
}

export interface ResolvedEvaluatorRunnerOptions {
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly defaultMaxAttempts: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId: string;
  /**
   * Owner's preferred language for review fields (PRI-714). Forwarded to
   * EvaluatorPromptBuilder so summary/concerns/requiredChanges/codeReview
   * explanations follow the owner's language. Undefined = no directive
   * (backward compatible).
   */
  readonly outputLanguage?: OutputLanguage;
}

/** Prompt_Size_Event `nearLimit` threshold: promptChars / effectiveCapChars at or above this (Requirement 5.2). */
const PROMPT_NEAR_LIMIT_RATIO = 0.8;

export const DEFAULT_EVALUATOR_RUNNER_OPTIONS: Readonly<Omit<ResolvedEvaluatorRunnerOptions, 'owner' | 'runtimeKind'>> = {
  pollIntervalMs: 5_000,
  timeoutMs: 300_000,
  defaultMaxAttempts: 3,
  agentId: 'evaluator',
} as const;

export function resolveEvaluatorRunnerOptions(options: EvaluatorRunnerOptions): ResolvedEvaluatorRunnerOptions {
  return {
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_EVALUATOR_RUNNER_OPTIONS.pollIntervalMs,
    timeoutMs: options.timeoutMs ?? DEFAULT_EVALUATOR_RUNNER_OPTIONS.timeoutMs,
    defaultMaxAttempts: options.defaultMaxAttempts ?? DEFAULT_EVALUATOR_RUNNER_OPTIONS.defaultMaxAttempts,
    owner: options.owner,
    runtimeKind: options.runtimeKind,
    agentId: options.agentId ?? DEFAULT_EVALUATOR_RUNNER_OPTIONS.agentId,
    outputLanguage: options.outputLanguage,
  };
}

// ── Dependencies (backward-compatible; extends PeerRunnerDeps) ────────────────

/**
 * PRI-509: Parameters for seeding an artificer repair task.
 *
 * The evaluator runner constructs the repairPayload (core logic — 6 fields
 * sourced from the current evaluator output) and resolves inherited lineage
 * from the dependency artificer task. The actual task record creation is
 * delegated to the plugin layer via `seedArtificerRepairTask` to preserve
 * the core/plugin boundary (core peer runners do NOT directly orchestrate
 * task creation — enforced by architecture-regression.test.ts).
 */
export interface SeedArtificerRepairParams {
  /** The repair payload (6 fields) constructed by the evaluator runner. */
  readonly repairPayload: RepairPayload;
  /** Scribe task IDs inherited from the original artificer task. */
  readonly inheritedDependencyTaskIds: readonly string[];
  /** Channel inherited from the original artificer task. */
  readonly inheritedChannel: InternalizationChannel;
  /** PRI-720: topology mode inherited from the original artificer task (full_chain override). */
  readonly inheritedPipelineMode?: PipelineTopologyMode;
  /** Timeout inherited from the original artificer task. */
  readonly inheritedTimeoutMs: number;
  /** Input artifact refs inherited from the original artificer task. */
  readonly inheritedInputArtifactRefs: readonly ArtifactRef[];
  /** Authorized Owner evidence selection inherited from the original Artificer task. */
  readonly ownerEvidenceSelection?: OwnerEvidenceSelection;
}

export interface EvaluatorRunnerDeps extends PeerRunnerDeps {
  readonly validator: EvaluatorValidator;
  /**
   * PRI-509: feature flag resolver for the evaluator→artificer repair loop.
   * When omitted or returns false, evaluator needs_revision follows the
   * legacy path (no repair task seeded). When returns true and the
   * decision is needs_revision, the evaluator seeds an artificer repair
   * task (up to 2 rounds) or marks the task needs_human_review on the
   * 3rd round (fail loud, EP-03).
   *
   * Injected by the plugin layer (which reads EffectivePdConfig); core
   * stays pure logic with no direct config coupling (D5).
   */
  readonly isRepairLoopEnabled?: () => boolean;
  /**
   * PRI-509: Seeder function for artificer repair tasks.
   *
   * The plugin layer implements this by serializing the repairPayload +
   * inherited metadata into diagnosticJson and calling stateManager
   * task-creation. Core peer runners must NOT call task-creation directly
   * (architecture-regression.test.ts enforces this boundary).
   *
   * Returns the newly created repair task's ID.
   */
  readonly seedArtificerRepairTask?: (params: SeedArtificerRepairParams) => Promise<string>;
  /**
   * PRI-911A — WRITER IDENTITY BOUNDARY (I1+I3). The ledger membership check the
   * rule-assembly stamp uses to verify a UUID it is about to carry forward
   * (`PrincipleTreeLedgerAdapter.hasPrinciple`). Optional and inject-only, same
   * shape as ScribeRunner's `ledgerIdentity` (PR #1856): core stays free of any
   * ledger I/O (D5), and when absent the shape gate still holds — the check is
   * what turns "UUID-shaped" into "UUID the ledger actually knows".
   *
   * PRI-915: `isAvailable` lets the stamp distinguish "a readable ledger does
   * not know this id" (invalid_identity, drift) from "the ledger cannot be
   * read right now" (identity_source_unavailable, transient).
   */
  readonly ledgerIdentity?: {
    readonly isAvailable: () => boolean;
    readonly hasPrinciple: (principleId: string) => boolean;
    readonly resolveForCandidate?: CandidateIdentityPort['resolveForCandidate'];
  };
}

/**
 * PRI-911A SPEC §6.4 — the identity writer's failure vocabulary. Every refusal
 * to carry a principle identity reports exactly one of these; there is no
 * "unknown" bucket, because an unclassified refusal is an unobservable one.
 *
 * - `missing_identity`       — the bearer artifact carries no identity at all
 *                              (its `source_principle_id` column is empty).
 * - `non_canonical_identity` — a value exists but it is content masquerading as
 *                              identity (philosopher title, `T-NN`, any text).
 * - `invalid_identity`       — UUID-shaped, but a READABLE ledger does not know
 *                              it (data drift; never upgraded to a guess).
 * - `identity_source_unavailable` — the ledger backing file exists but cannot
 *                              be read/parsed, so membership is not decidable
 *                              right now. Transient outage, NOT drift (PRI-915):
 *                              the id may be perfectly real; retry after the
 *                              ledger is repaired instead of treating it as
 *                              drift.
 * - `ambiguous_identity`     — more than one plausible identity (reported by
 *                              the bearer/lineage resolvers, which own that
 *                              comparison).
 */
export type IdentityStampFailureReason =
  | 'missing_identity'
  | 'non_canonical_identity'
  | 'invalid_identity'
  | 'identity_source_unavailable'
  | 'ambiguous_identity';

// ── EvaluatorRunner ───────────────────────────────────────────────────────────

export class EvaluatorRunner extends BasePeerRunner<EvaluatorContext, EvaluatorOutputV1> {
  private readonly validator: EvaluatorValidator;
  /**
   * Optional RuleHost sandbox gate deps (PRI-426). When present and the output
   * is V2, succeedTask runs a single adversarial sandbox replay. Absent = no
   * replay (backward compatible).
   */
  /**
   * PRI-509: feature flag resolver for the evaluator→artificer repair loop.
   * Null when the deps did not inject the resolver (= disabled, legacy path).
   */
  private readonly repairLoopEnabledResolver: (() => boolean) | null;
  /**
   * PRI-509: seeder function for artificer repair tasks.
   * Null when the deps did not inject the seeder (= repair seeding unavailable).
   */
  private readonly repairTaskSeeder: ((params: SeedArtificerRepairParams) => Promise<string>) | null;
  /** PRI-630: runtime-authoritative tool facts; null = catalog unavailable (degraded rule in prompt) */
  private readonly hostToolCatalog: HostToolCatalogFacts | null;
  /** PRI-741: host semantic projection for the host-name parity replay case; null = skipped. */
  private readonly hostSemanticContext: ArtificerHostSemanticContext | null;
  /**
   * PRI-714: owner's preferred language for review fields, forwarded into
   * the evaluator prompt (language directive on summary/concerns/…).
   * Undefined = no directive (backward compatible).
   */
  private readonly outputLanguage: OutputLanguage | undefined;
  /** PRI-911A: ledger membership authority for the rule-assembly identity stamp; null = shape gate only. */
  private readonly ledgerIdentity:
    | NonNullable<EvaluatorRunnerDeps['ledgerIdentity']>
    | null;

  constructor(deps: EvaluatorRunnerDeps, options: EvaluatorRunnerOptions) {
    super(deps, options, {
      runnerName: 'evaluator',
      expectedTaskKind: 'evaluator',
      defaultAgentId: 'evaluator',
      resultRefPrefix: 'evaluator',
      // PR B: forward effectiveConfig so the flag helpers (progressive
      // evaluator / manifest budget) can actually read the config (ADR-0019).
      effectiveConfig: options.effectiveConfig,
    });
    this.validator = deps.validator;
    this.repairLoopEnabledResolver = deps.isRepairLoopEnabled ?? null;
    this.repairTaskSeeder = deps.seedArtificerRepairTask ?? null;
    this.hostToolCatalog = options.hostToolCatalog ?? null;
    this.hostSemanticContext = options.hostSemanticContext ?? null;
    this.outputLanguage = options.outputLanguage;
    this.ledgerIdentity = deps.ledgerIdentity ?? null;
  }

  /**
   * Returns true iff the evaluator→artificer repair loop feature flag is on.
   */
  private isRepairLoopEnabled(): boolean {
    return this.repairLoopEnabledResolver !== null && this.repairLoopEnabledResolver() === true;
  }

  // ── Abstract implementations ────────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set(['storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid']);
  }

  async buildContext(taskId: string): Promise<EvaluatorContext> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) {
      throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    }

    const piTask = hydratePITaskRecord(task);
    const deps = piTask?.dependencyTaskIds ?? [];

    // PRI-644 (PRI-700 factor B wiring, mirrors artificer-runner): the
    // previous attempt's verbatim validator rejections are re-fed so attempt
    // N+1 is not a zero-information retry of the same prompt (the repair-
    // round requirementLedger death loop). Freshness comes from the
    // persisted sourceAttemptCount, not runtime state — restart-safe, and
    // suppression stays observable (rc-9).
    const priorValidatorErrors = parseLastValidatorErrors(task.diagnosticJson);
    const attemptIsFresh = priorValidatorErrors !== null
      && isFreshForNextAttempt(priorValidatorErrors, this.currentLeasedAttempt);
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

    if (deps.length === 0) {
      this.emitEvent('no_dependencies', taskId, {});
      throw new PDRuntimeError('input_invalid', 'Artificer dependency artifact ID not resolved');
    }

    const dependencyIdentity = await resolveEvaluatorArtificerDependencyIdentity({
      evaluatorTask: task,
      store: this.stateManager,
    });
    if (dependencyIdentity.kind === 'invalid') {
      this.emitEvent('repair_dependency_identity_refused', taskId, {
        reason: dependencyIdentity.reason,
        detail: dependencyIdentity.detail,
      });
      throw new PDRuntimeError('input_invalid', `artificer dependency identity invalid: ${dependencyIdentity.reason}`);
    }

    for (const depId of deps) {
      const depTask = await this.stateManager.getTask(depId);
      if (!depTask) continue;
      if (depTask.taskKind !== 'artificer') continue;
      if (depTask.status !== 'succeeded') {
        this.emitEvent('dependency_not_succeeded', taskId, {
          depTaskId: depId,
          depStatus: depTask.status,
        });
        continue;
      }

      const depPi = hydratePITaskRecord(depTask);
      const dependencyRepairPayload = depPi?.repairPayload;
      const artifacts = await this.artifactStore.listBySourceTaskId(depId);
      if (artifacts.length > 0) {
        const firstArtifact = selectTaskRevisionArtifact(depTask, artifacts, depPi?.revisionCount ?? 0);
        if (!firstArtifact) continue;
        const artifactRef = firstArtifact.artifactId;
        this.emitEvent('artificer_dep_selected', taskId, {
          depTaskId: depId,
          artifactId: firstArtifact.artifactId,
        });

        // PRD Decision 12: resolve the scribe artifact so the evaluator LLM can
        // judge code intentConsistency/scopePrecision against the principle text.
        // Extract scribeArtifactId from the artificer's sourceTrace (untrusted
        // contentJson — validated via type guards, never as-cast; Runtime Rule 1/2).
        let scribeRef = extractScribeArtifactId(firstArtifact.contentJson);
        if (scribeRef === null) {
          const parsedArtificer = parseArtificerArtifactRecord(firstArtifact.contentJson);
          if (parsedArtificer !== null && validateRulePolicyArtifactContent(parsedArtificer).ok) {
            for (const lineageId of firstArtifact.lineageArtifactIds) {
              const lineageArtifact = await this.artifactStore.getArtifactById(lineageId);
              if (lineageArtifact?.artifactKind === 'principle') {
                scribeRef = lineageId;
                break;
              }
            }
          }
        }
        let scribeContent: string | null = null;
        if (scribeRef) {
          const scribeArtifact = await this.artifactStore.getArtifactById(scribeRef);
          if (scribeArtifact && scribeArtifact.artifactKind === 'principle') {
            scribeContent = scribeArtifact.contentJson;
          } else {
            this.emitEvent('scribe_artifact_unresolvable', taskId, {
              scribeArtifactId: scribeRef,
              reason: scribeArtifact ? `wrong kind: ${scribeArtifact.artifactKind}` : 'not found',
              nextAction: 'code_review_degraded_without_principle_text',
            });
          }
        }

        // PRI-843 (DC-4a): resolve the formation evidence the scribe artifact's
        // authoritative dreamer lineage points at. Until now the evaluator held
        // the Rule and the Principle but never the pain/diagnosis they came
        // from — its verdict was structurally limited to "is the rule faithful
        // to the principle text" and could not ask "is the principle faithful
        // to the pain". Mirrors the scribe wiring (PRI-838): best-effort,
        // never blocking, degradation observable via resolver events (rc-9).
        const sourceDreamerArtifactId = readDreamerArtifactIdFromScribeArtifact(scribeContent);
        const formationContext = await resolveFormationContext({
          sourceDreamerArtifactId,
          artifactStore: this.artifactStore,
          lookupTask: (id) => this.lookupFormationTask(id),
          emitEvent: (eventName, eventTaskId, payload) => this.emitEvent(eventName, eventTaskId, payload),
          taskId,
        });

        // The context hash must cover the evidence the prompt actually carries
        // (the scribe contextRefs rule): otherwise replay/cache could serve a
        // prompt that predates the formation evidence.
        const contextRefs: string[] = [
          ...(scribeContent && scribeRef ? [artifactRef, scribeRef] : [artifactRef]),
          ...(formationContext !== undefined
            ? [
                formationContext.provenance.sourceDreamerArtifactId,
                ...(formationContext.provenance.sourceDiagnosisArtifactId !== null
                  ? [formationContext.provenance.sourceDiagnosisArtifactId]
                  : []),
              ]
            : []),
        ];
        // PRI-630: 修复轮 (repairPayload 存在) 时解析上轮评估上下文
        let previousEvaluation: PreviousEvaluationContext | undefined;
        if (dependencyRepairPayload) {
          previousEvaluation = await this.resolvePreviousEvaluation(
            taskId, dependencyRepairPayload, firstArtifact.contentJson,
          );
        }
        return {
          contextHash: BasePeerRunner.hashContextRefs(contextRefs),
          artificerArtifact: firstArtifact.contentJson,
          sourceArtificerArtifactId: firstArtifact.artifactId,
          scribeArtifact: scribeContent,
          sourceScribeArtifactId: scribeRef,
          ...(dependencyRepairPayload !== undefined ? { dependencyRepairPayload } : {}),
          ...(previousEvaluation !== undefined ? { previousEvaluation } : {}),
          ...(formationContext !== undefined ? { formationContext } : {}),
          ...(priorValidatorErrors !== null && attemptIsFresh ? { priorValidatorErrors } : {}),
        };
      }
    }

    this.emitEvent('no_artificer_artifact', taskId, {});
    throw new PDRuntimeError('input_invalid', 'Artificer dependency artifact not found');
  }

  async invokeRuntime(taskId: string, context: EvaluatorContext): Promise<RunHandle> {
    if (this.ledgerIdentity?.resolveForCandidate) {
      const source = context.sourceScribeArtifactId ? await this.artifactStore.getArtifactById(context.sourceScribeArtifactId) : null;
      if (!source) throw new PDRuntimeError('input_invalid', 'candidate_identity_unavailable:scribe_missing');
      await verifyArtifactCandidateIdentity(source, {
        ledger: { resolveForCandidate: this.ledgerIdentity.resolveForCandidate },
        getArtifactById: id => this.artifactStore.getArtifactById(id),
        getTaskDiagnosticJson: async id => (await this.stateManager.getTask(id))?.diagnosticJson ?? null,
      });
    }
    // Single-stage evaluation is the only path — the two-stage
    // progressive_evaluator branch was retired with PRI-819 R-06.
    let built: { readonly message: string; readonly systemPrompt: string };
    try {
      built = await this.buildEvaluatorPrompt(taskId, context);
    } catch (error) {
      this.emitPromptTooLargeEvent(taskId, error);
      // Same error object: base-peer-runner keeps classifying it (input_invalid,
      // permanent, one attempt, output_failure_details).
      throw error;
    }
    const { message, systemPrompt } = built;
    this.emitPromptSizeEvent(taskId, message, systemPrompt);
    return this.runtimeAdapter.startRun({
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId },
      inputPayload: message,
      contextItems: [],
      outputSchemaRef: 'evaluator-output',
      timeoutMs: this.resolvedOptions.timeoutMs,
      systemPrompt,
    });
  }

  /**
   * Requirement 5.1/5.2/5.4: report how close the assembled prompt is to the
   * Effective_Cap BEFORE the adapter call. The adapter's Capacity_Preflight
   * stays the model-capacity authority; this only observes.
   *
   * `getModelInfo` is optional and swallows its own resolution errors (it never
   * throws), so an unknown window arrives as "no window" and is recorded as
   * `capSource: 'runaway_ceiling'` (rc-9: the fallback is visible in the event).
   *
   * `ratio` is `promptChars / effectiveCapChars`; it is `null` when the cap is 0
   * (exhausted budget) because the quotient is undefined and `Infinity` is not
   * JSON-serializable. A zero cap always reports `nearLimit: true`.
   */
  private emitPromptSizeEvent(taskId: string, message: string, systemPrompt: string): void {
    const cap = resolveEffectivePromptCap(this.runtimeAdapter.getModelInfo?.() ?? null, systemPrompt);
    const promptChars = message.length;
    const ratio = cap.capChars > 0 ? promptChars / cap.capChars : null;
    this.emitEvent('prompt_size', taskId, {
      promptChars,
      effectiveCapChars: cap.capChars,
      capSource: cap.capSource,
      contextWindowTokens: cap.contextWindowTokens,
      ratio,
      nearLimit: ratio === null || ratio >= PROMPT_NEAR_LIMIT_RATIO,
    });
  }

  /**
   * Requirement 5.3: a prompt above the runaway ceiling never reaches
   * `message`; the serializer's structured error carries the sizes. Emits the
   * event for that error only; any other error is left to the caller untouched.
   */
  private emitPromptTooLargeEvent(taskId: string, error: unknown): void {
    if (!(error instanceof PDRuntimeError) || error.details?.finalFailureReason !== 'prompt_too_large') return;
    const { actualChars, limitChars, capSource } = error.details;
    this.emitEvent('prompt_size', taskId, {
      actualChars: typeof actualChars === 'number' ? actualChars : null,
      limitChars: typeof limitChars === 'number' ? limitChars : null,
      capSource: capSource === 'runaway_ceiling' || capSource === 'model_window' ? capSource : null,
      nearLimit: true,
    });
  }

  /**
   * PRI-843: narrow task view for formation-context resolution (the scribe
   * adapter, verbatim): phase identity lives on the task row, never on the
   * artifact, so the diagnostic predecessor can only be found via task lookup.
   */
  private async lookupFormationTask(taskId: string): Promise<FormationTaskView | null> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) return null;
    return {
      taskKind: task.taskKind,
      status: task.status,
      dependencyTaskIds: hydratePITaskRecord(task)?.dependencyTaskIds ?? [],
    };
  }

  /**
   * PRI-630 收敛契约 (SPEC §18.1): 解析上轮评估上下文 — 从 dependency
   * artificer 的 repairPayload.sourceEvaluatorTaskId 找到上轮 evaluator,
   * 读取其最近 principle artifact,按 rc-1/rc-2 守卫解析 evaluation 字段。
   * requirements 用稳定 id (req-1..N, 上轮 requiredChanges 顺序)。
   * 解析失败 → 结构化降级事件 + undefined (保持既有行为,可观测)。
   */
  private async resolvePreviousEvaluation(
    taskId: string,
    repairPayload: RepairPayload,
    repairArtifactContentJson: string,
  ): Promise<PreviousEvaluationContext | undefined> {
    const priorTaskId = repairPayload.sourceEvaluatorTaskId;
    const priorArtifactJson = await this.artifactStore
      .listBySourceTaskId(priorTaskId)
      .then((artifacts) => {
        let latest = null as { updatedAt: string; contentJson: string } | null;
        for (const a of artifacts) {
          if (a.artifactKind !== 'principle') continue;
          if (!latest || a.updatedAt > latest.updatedAt) latest = a;
        }
        return latest?.contentJson ?? null;
      })
      .catch(() => null);
    if (priorArtifactJson === null) {
      this.emitEvent('previous_evaluation_context_degraded', taskId, {
        priorEvaluatorTaskId: priorTaskId,
        reason: 'prior_evaluation_artifact_unavailable',
        repairIteration: repairPayload.repairIteration,
      });
      return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(priorArtifactJson);
    } catch {
      this.emitEvent('previous_evaluation_context_degraded', taskId, {
        priorEvaluatorTaskId: priorTaskId,
        reason: 'prior_evaluation_artifact_unparseable',
      });
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    // runtime-contract-exempt: ERR-001 object-guarded unknown property extraction; typeof guard follows immediately
    const {evaluation} = parsed as { evaluation?: unknown };
    if (typeof evaluation !== 'object' || evaluation === null) {
      this.emitEvent('previous_evaluation_context_degraded', taskId, {
        priorEvaluatorTaskId: priorTaskId,
        reason: 'prior_evaluation_shape_invalid',
      });
      return undefined;
    }
    const ev = evaluation as Record<string, unknown>;
    const decision = typeof ev.decision === 'string' ? ev.decision : 'needs_revision';
    const score = typeof ev.score === 'number' && Number.isFinite(ev.score) ? Math.min(1, Math.max(0, ev.score)) : 0;
    const toStringArray = (v: unknown, cap: number): string[] => {
      if (!Array.isArray(v)) return [];
      const out: string[] = [];
      for (const item of v.slice(0, cap)) {
        if (typeof item === 'string' && item.trim() !== '') out.push(item.slice(0, 500));
      }
      return out;
    };
    const concerns = toStringArray(ev.concerns, 10);
    const requiredChanges = toStringArray(ev.requiredChanges, 10);
    // PRI-630 P1 评审修复: 需求身份跨轮稳定 — 上轮 echo 的 requirementLedger
    // (若有) 中 still_open/regressed 条目保留原 id 与原 statement;本轮
    // requiredChanges 的非重述项作为新需求从最大序号递增。无 ledger 时
    // (首个修复轮) 退回顺序编号。
    let prevLedger: { id: string; statement: string; status: string }[] | undefined;
    if (Array.isArray(ev.requirementLedger)) {
      prevLedger = [];
      for (const entry of ev.requirementLedger) {
        if (entry === null || typeof entry !== 'object') continue;
        const rec = entry as { id?: unknown; statement?: unknown; status?: unknown };
        if (typeof rec.id !== 'string' || typeof rec.statement !== 'string') continue;
        if (rec.status !== 'resolved' && rec.status !== 'still_open' && rec.status !== 'regressed') continue;
        prevLedger.push({ id: rec.id, statement: rec.statement, status: rec.status });
      }
    }
    const requirements = deriveRequirementLedger(prevLedger, requiredChanges);
    // 修复说明: 当前 (被修复) artificer artifact 的声明性摘要 — 有界提取
    let repairSummary: string | undefined;
    try {
      const art = JSON.parse(repairArtifactContentJson) as unknown;
      if (typeof art === 'object' && art !== null) {
        // runtime-contract-exempt: ERR-001 object-guarded unknown property extraction; typeof guard follows immediately
        const { implementationSummary } = art as { implementationSummary?: unknown };
        if (typeof implementationSummary === 'string' && implementationSummary.trim() !== '') {
          repairSummary = implementationSummary.slice(0, 800);
        }
      }
    } catch {
      repairSummary = undefined;
    }
    return {
      decision,
      score,
      concerns,
      requirements,
      repairIteration: repairPayload.repairIteration,
      ...(repairSummary !== undefined ? { repairSummary } : {}),
    };
  }

  /**
   * Build the evaluator prompt from the full predecessor artifacts.
   */
  private async buildEvaluatorPrompt(
    taskId: string,
    context: EvaluatorContext,
  ): Promise<{ readonly message: string; readonly systemPrompt: string }> {
    let parsedArtificerArtifact: unknown = null;
    if (context.artificerArtifact) {
      try { parsedArtificerArtifact = JSON.parse(context.artificerArtifact); } catch { parsedArtificerArtifact = context.artificerArtifact; }
    }
    let parsedScribeArtifact: unknown = undefined;
    if (context.scribeArtifact) {
      try { parsedScribeArtifact = JSON.parse(context.scribeArtifact); } catch { parsedScribeArtifact = context.scribeArtifact; }
    }
    const builder = new EvaluatorPromptBuilder();
    const { message, systemPrompt } = builder.buildPrompt({
      taskId,
      contextHash: context.contextHash,
      artificerArtifact: parsedArtificerArtifact,
      scribeArtifact: parsedScribeArtifact,
      sourceArtificerArtifactId: context.sourceArtificerArtifactId ?? '',
      previousEvaluation: context.previousEvaluation,
      hostToolCatalog: this.hostToolCatalog ?? undefined,
      // Review round (2026-10-11): project the runner's existing host
      // semantic context (the same registry provenance the alias generator
      // uses) as the judge's kind authority. NOT derived from the catalog —
      // the catalog's writeTools is a risk grouping that includes
      // execute/agent-kind tools. Undefined when no host context → prompt
      // input stays without the field (backward compatible).
      hostToolKinds: this.hostSemanticContext && this.hostSemanticContext.tools.length > 0
        ? this.hostSemanticContext.tools.map((tool) => ({ rawToolName: tool.rawToolName, canonicalKind: tool.canonicalKind }))
        : undefined,
      // PRI-714: language directive for review fields (undefined = none).
      outputLanguage: this.outputLanguage,
      // PRI-703 Phase 1: the scribe artifact's Owner-intent contract is the
      // primary intentConsistency anchor. Extracted from the FULL parsed
      // scribe artifact (before any manifest narrowing — the contract is
      // injected as its own block). Absent on pre-contract artifacts →
      // undefined → prompt unchanged (backward compatible).
      //
      // SPEC §20.5 (2026-11-15): the Evaluator reads IntentContract **V1** only.
      // `extractIntentContract` ignores the V2 strategic fields by design — the
      // strategic behaviour the Owner approved is already expressed in V1
      // (`targetBehavior` / `forbiddenBehavior` / `validationExpectation`).
      // Do NOT extend the Evaluator to consume V2: relevance and conflict
      // legality are verified server-side by the approval gate.
      intentContract: extractIntentContract(parsedScribeArtifact) ?? undefined,
      // PRI-843: bounded formation evidence (undefined keeps the prompt payload
      // byte-identical to its pre-PRI-843 shape).
      formationContext: context.formationContext,
      // PRI-644: fresh validator rejections from the previous attempt
      // (undefined = first attempt / suppressed → prompt unchanged).
      priorValidatorErrors: context.priorValidatorErrors,
    });
    return { message, systemPrompt };
  }

  async validateOutput(output: unknown, taskId: string, context: EvaluatorContext): Promise<PeerRunnerValidationResult> {
    // PRI-630 P1 评审修复: 修复轮把上轮 requirement ids 传入做完整覆盖校验
    // (缺 priorRequirementStatuses 或漏 id → output_invalid),不再仅靠 prompt。
    const convergence = context.previousEvaluation
      ? { expectedRequirements: context.previousEvaluation.requirements.map((r) => ({ id: r.id, statement: r.statement })) }
      : undefined;
    const result = await this.validator.validate(output, taskId, context.sourceArtificerArtifactId ?? undefined, convergence);

    return normalizePeerValidationResult(result);
  }

  /**
   * Resolve the current input artifact an evaluator would read if it were
   * built now. Recovery and completion-intent resume must use the same input
   * authority as fresh execution; internally consistent stale output is not
   * evidence for the current artifact epoch.
   */
  private async resolveCurrentArtificerInput(task: TaskRecord): Promise<{
    readonly artifactId: string;
    readonly contentJson: string;
    readonly repairPayload?: RepairPayload;
  }> {
    const piTask = hydratePITaskRecord(task);
    if (!piTask) {
      throw new PDRuntimeError('input_invalid', `evaluator task ${task.taskId} metadata is malformed`);
    }
    const dependencyIdentity = await resolveEvaluatorArtificerDependencyIdentity({
      evaluatorTask: task,
      store: this.stateManager,
    });
    if (dependencyIdentity.kind === 'invalid') {
      throw new PDRuntimeError('input_invalid', `artificer dependency identity invalid: ${dependencyIdentity.reason}`);
    }
    let selected: {
      artifactId: string;
      contentJson: string;
      repairPayload?: RepairPayload;
    } | null = null;
    let artificerDependencyCount = 0;
    for (const dependencyTaskId of piTask.dependencyTaskIds) {
      const dependency = await this.stateManager.getTask(dependencyTaskId);
      if (!dependency || dependency.taskKind !== 'artificer') continue;
      artificerDependencyCount += 1;
      const dependencyPi = hydratePITaskRecord(dependency);
      if (!dependencyPi) {
        throw new PDRuntimeError('input_invalid', `artificer dependency ${dependencyTaskId} metadata is malformed`);
      }
      if (dependency.status !== 'succeeded') {
        throw new PDRuntimeError('input_invalid', `artificer dependency ${dependencyTaskId} is not succeeded (status: ${dependency.status})`);
      }
      const artifacts = await this.artifactStore.listBySourceTaskId(dependencyTaskId);
      let artifact;
      try {
        artifact = selectTaskRevisionArtifact(dependency, artifacts, dependencyPi.revisionCount ?? 0);
      } catch (err) {
        throw new PDRuntimeError('input_invalid', `current artificer revision artifact unavailable for ${dependencyTaskId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!artifact) {
        throw new PDRuntimeError('input_invalid', `current artificer artifact missing for ${dependencyTaskId}`);
      }
      selected = {
        artifactId: artifact.artifactId,
        contentJson: artifact.contentJson,
        ...(dependencyPi.repairPayload !== undefined ? { repairPayload: dependencyPi.repairPayload } : {}),
      };
    }
    if (artificerDependencyCount !== 1 || !selected) {
      throw new PDRuntimeError('input_invalid', `evaluator task ${task.taskId} must have exactly one artificer dependency (found ${artificerDependencyCount})`);
    }
    return selected;
  }

  /**
   * A completion intent is recovery authority only for the input artifact it
   * actually evaluated. If an upstream revision advanced before the terminal
   * write completed, the incomplete evaluation must not be finalized as a
   * verdict for the new artifact; returning false lets the normal execution
   * path build fresh context and overwrite the nonterminal intent.
   */
  private async completionIntentMatchesCurrentInput(
    taskId: string,
    intent: RunnerCompletionIntent,
  ): Promise<boolean> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) throw new PDRuntimeError('storage_unavailable', `task ${taskId} missing during completion-intent input validation`);
    const currentInput = await this.resolveCurrentArtificerInput(task);
    const output = await this.recoverIntentOutput(taskId, intent.sourceRunId, intent.decision);
    return output.sourceArtificerArtifactId === currentInput.artifactId;
  }

  private async ownerResolutionMatchesCurrentInput(
    taskId: string,
    resolution: { readonly sourceRunId: string; readonly machineDecision: RunnerDecision },
    leasedTask: TaskRecord,
  ): Promise<boolean> {
    const currentInput = await this.resolveCurrentArtificerInput(leasedTask);
    const output = await this.recoverIntentOutput(taskId, resolution.sourceRunId, resolution.machineDecision);
    return output.sourceArtificerArtifactId === currentInput.artifactId;
  }

  /**
   * Retire a pending Owner resolution whose evidence input was superseded
   * before application. The authority log row remains durable; the lease-
   * fenced conditional metadata write only changes its lifecycle status.
   */
  private async supersedeStaleOwnerResolution(
    taskId: string,
    leasedTask: TaskRecord,
    resolutionId: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const raw = await this.stateManager.getTask(taskId);
      const piTask = raw ? hydratePITaskRecord(raw) : null;
      if (!raw || !piTask?.ownerResolutions) {
        throw new PDRuntimeError('execution_failed', `owner resolution ${resolutionId} metadata unavailable`);
      }
      const target = piTask.ownerResolutions.find((resolution) => resolution.resolutionId === resolutionId);
      if (!target || target.status === 'superseded') return;
      if (target.status !== 'pending') {
        throw new PDRuntimeError('execution_failed', `owner resolution ${resolutionId} is no longer pending`);
      }
      const updatedResolutions = piTask.ownerResolutions.map((resolution) => (
        resolution.resolutionId === resolutionId
          ? {
              ...resolution,
              status: 'superseded' as const,
              supersededAt: new Date().toISOString(),
              supersededReason: 'input_artifact_stale',
            }
          : resolution
      ));
      const updated = await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(
        taskId,
        raw.diagnosticJson ?? null,
        { diagnosticJson: createPITaskDiagnosticJson(mergePITaskMetadata(piTask, { ownerResolutions: updatedResolutions })) },
        {
          expectedLeaseOwner: this.resolvedOptions.owner,
          ...(leasedTask.leaseGeneration !== undefined ? { expectedLeaseGeneration: leasedTask.leaseGeneration } : {}),
        },
      );
      if (updated) return;
    }
    throw new PDRuntimeError('execution_failed', `failed to supersede stale owner resolution ${resolutionId}`);
  }

  /** Prove that durable nonterminal review evidence already belongs to the current input artifact. */
  async hasCurrentInputEvidence(task: TaskRecord): Promise<boolean> {
    try {
      const piTask = hydratePITaskRecord(task);
      const sourceRunId = piTask?.completionIntent?.sourceRunId;
      if (!piTask || !sourceRunId) return false;
      const currentInput = await this.resolveCurrentArtificerInput(task);
      const run = (await this.stateManager.getRunsByTask(task.taskId)).find((candidate) => candidate.runId === sourceRunId);
      if (!run?.outputPayload) return false;
      const parsed: unknown = JSON.parse(run.outputPayload);
      const validation = await this.validator.validate(parsed, task.taskId, currentInput.artifactId);
      return validation.valid;
    } catch {
      return false;
    }
  }

  /**
   * Recover an already-succeeded evaluator execution from durable evidence.
   * The run output is authoritative for execution-time replay evidence; the
   * principle artifact may legitimately lack a late best-effort replay update,
   * so consistency is checked on stable verdict/lineage fields rather than by
   * requiring byte equality.
   */
  async recoverSucceededResult(task: TaskRecord): Promise<SucceededRunnerRecovery<EvaluatorOutputV1>> {
    let currentInput: Awaited<ReturnType<EvaluatorRunner['resolveCurrentArtificerInput']>>;
    try {
      currentInput = await this.resolveCurrentArtificerInput(task);
    } catch (err) {
      return { outcome: 'invalid', reason: `current_input_unavailable:${err instanceof Error ? err.message : String(err)}` };
    }
    let convergence: Parameters<EvaluatorValidator['validate']>[3];
    if (currentInput.repairPayload) {
      const previousEvaluation = await this.resolvePreviousEvaluation(task.taskId, currentInput.repairPayload, currentInput.contentJson);
      if (!previousEvaluation) {
        return { outcome: 'invalid', reason: 'repair_convergence_context_unavailable' };
      }
      convergence = { expectedRequirements: previousEvaluation.requirements.map((requirement) => ({ id: requirement.id, statement: requirement.statement })) };
    }
    return recoverSucceededPeerRunnerResult<EvaluatorOutputV1>({
      task,
      expectedTaskKind: 'evaluator',
      resultRefPrefix: this.config.resultRefPrefix,
      stateManager: this.stateManager,
      artifactStore: this.artifactStore,
      validateOutput: (output, taskId) => this.validator.validate(output, taskId, currentInput.artifactId, convergence),
      validateIncompleteAuthoritativeRun: ({ task: terminalTask, authoritativeRun, runs }) => {
        const piTask = hydratePITaskRecord(terminalTask);
        const intent = piTask?.completionIntent;
        if (!piTask || !intent) return 'authoritative_run_incomplete_without_completion_intent';
        if (intent.sourceRunId !== authoritativeRun.runId) return 'completion_intent_run_mismatch';
        if (intent.status !== 'applied') return `completion_intent_not_applied:${intent.status}`;
        if (intent.revisionEpoch !== (piTask.revisionCount ?? 0)) {
          return `completion_intent_epoch_mismatch:${intent.revisionEpoch}!=${piTask.revisionCount ?? 0}`;
        }
        const completionRuns = runs.filter((candidate) => (
          candidate.taskId === terminalTask.taskId
          && candidate.attemptNumber > authoritativeRun.attemptNumber
          && candidate.executionStatus === 'succeeded'
          && candidate.reason === 'task_completed'
          && candidate.errorCategory === undefined
        ));
        if (completionRuns.length !== 1) return `completion_run_not_unique:${completionRuns.length}`;
        if (typeof completionRuns[0]?.outputPayload === 'string' && completionRuns[0].outputPayload.length > 0) {
          return 'completion_run_carries_independent_output';
        }
        return null;
      },
      verifyRecoveredEvidence: ({ task: terminalTask, output, artifactOutput, runId }) => {
        if (output.taskId !== terminalTask.taskId) return 'output_task_id_mismatch';
        if (output.evaluation.decision !== artifactOutput.evaluation.decision) {
          return 'artifact_evaluation_decision_mismatch';
        }
        if ((output.sourceArtificerArtifactId ?? null) !== (artifactOutput.sourceArtificerArtifactId ?? null)) {
          return 'artifact_source_artificer_mismatch';
        }
        if (isEvaluatorOutputV2(output) && isEvaluatorOutputV2(artifactOutput)) {
          const runHasReplay = output.adversarialResult !== undefined;
          const artifactHasReplay = artifactOutput.adversarialResult !== undefined;
          if (runHasReplay !== artifactHasReplay) return 'artifact_adversarial_result_presence_mismatch';
          if (runHasReplay && artifactHasReplay
            && JSON.stringify(output.adversarialResult) !== JSON.stringify(artifactOutput.adversarialResult)) {
            return 'artifact_adversarial_result_conflicts_run_output';
          }
        }
        const piTask = hydratePITaskRecord(terminalTask);
        if (piTask) {
          const rawDecision = output.evaluation.decision;
          if (piTask.runnerDecision !== undefined && piTask.runnerDecision !== rawDecision) {
            return `runner_decision_mismatch:${piTask.runnerDecision}!=${rawDecision}`;
          }
          if (piTask.completionIntent !== undefined) {
            if (piTask.completionIntent.sourceRunId !== runId) return 'completion_intent_run_mismatch';
            if (piTask.completionIntent.status !== 'applied') {
              return `completion_intent_not_applied:${piTask.completionIntent.status}`;
            }
            if (piTask.completionIntent.revisionEpoch !== (piTask.revisionCount ?? 0)) {
              return `completion_intent_epoch_mismatch:${piTask.completionIntent.revisionEpoch}!=${piTask.revisionCount ?? 0}`;
            }
            if (piTask.completionIntent.decision !== rawDecision) {
              return `completion_intent_decision_mismatch:${piTask.completionIntent.decision}!=${rawDecision}`;
            }
          }
        }
        return null;
      },
    });
  }

  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: EvaluatorOutputV1,
    task: TaskRecord,
    contextHash: string,
    context: EvaluatorContext,
  ): Promise<PeerRunnerResult<EvaluatorOutputV1>> {
    // Lineage consistency: sourceArtificerArtifactId must match buildContext result (ERR-004).
    if (context.sourceArtificerArtifactId && output.sourceArtificerArtifactId !== context.sourceArtificerArtifactId) {
      throw new PDRuntimeError(
        'output_invalid',
        `sourceArtificerArtifactId mismatch: expected ${context.sourceArtificerArtifactId}, got ${output.sourceArtificerArtifactId}`,
      );
    }

    // PRI-634 R4 (P1): adversarialResult is a RUNTIME-OWNED field — the LLM
    // may emit it for backward compatibility (validator tolerates the shape),
    // but it MUST be stripped before the FIRST durable persistence. Only
    // executeDeterministicReplay writes it back. This prevents an LLM-forged
    // passed=true from being treated as a hard-gate authority by
    // buildOwnerDecisionReview (deterministicStatus reads the durable artifact).
    if (Object.hasOwn(output, 'adversarialResult')) {
      if (!isEvaluatorOutputV2(output)) {
        throw new PDRuntimeError('output_invalid', 'Malformed adversarialResult cannot be persisted');
      }
      const { adversarialResult: _stripped, ...authoritativeOutput } = output;
      output = authoritativeOutput;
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

    // Legacy executable RuleCode admission is retired. RulePolicyV2 artifacts
    // continue through the deterministic policy path; historical or malformed
    // code-bearing artifacts fail closed with a structured permanent error
    // instead of entering a JavaScript sandbox.
    let finalOutput: EvaluatorOutputV1 = output;
    const artificerRecordForPolicy = context.artificerArtifact ? parseArtificerArtifactRecord(context.artificerArtifact) : null;
    const policyArtifact = artificerRecordForPolicy === null ? null : validateRulePolicyArtifactContent(artificerRecordForPolicy);
    const policyArtifactOk = policyArtifact?.ok === true;
    if (policyArtifactOk) finalOutput = withoutAdversarialResult(finalOutput);

    const diagnosticReplayEvidence: { ran: true; passed: boolean; failedCaseCount: number } | undefined = undefined;
    const ownerStampRecoveryRequired = false;

    const artificerParsedForRetirement = context.artificerArtifact ? this.parseArtificerArtifact(context.artificerArtifact) : null;
    const legacyCodeBearing = artificerParsedForRetirement !== null
      && typeof artificerParsedForRetirement.implementationCode === 'string'
      && artificerParsedForRetirement.implementationCode.trim().length > 0;
    const outputWantsLegacyGate = !policyArtifactOk && isEvaluatorOutputV2(output);
    if (!policyArtifactOk && (legacyCodeBearing || outputWantsLegacyGate)) {
      const taskChannel = hydratePITaskRecord(task)?.channel;
      if (taskChannel === 'prompt') {
        finalOutput = withoutAdversarialResult(finalOutput);
        await this.stateManager.updateRunOutput(runId, JSON.stringify(finalOutput));
        this.emitEvent('prompt_code_artifact_ignored', taskId, {
          runId,
          sourceArtificerArtifactId: context.sourceArtificerArtifactId,
          reason: 'legacy_rulecode_not_executable',
          nextAction: 'prompt channel output remains a prompt artifact; executable RuleCode is retired',
        });
      } else {
        return this.retryOrFail({
          taskId,
          task,
          errorCategory: 'input_invalid',
          failureReason: `legacy_rulecode_not_executable: Artificer artifact ${context.sourceArtificerArtifactId ?? '(unknown)'} is code-bearing, but executable RuleCode generation and replay are retired. Regenerate the rule as a RulePolicyV2 artifact.`,
        });
      }
    }

    // ── Round-2 R2 (Owner 指令 2026-09-08): 出界处置先于 intent 落库派生 ──
    // deriveGovernanceEffect 只读 durable 事实 (重放已 updateRunOutput 持久化
    // 的 adversarialResult + durable artificer 工件 + durable repair 轮次)，
    // 不依赖任何瞬时变量。派生结果随 intent 持久化 —— fresh 与 resume 由同
    // 一 durable 判据得到同一处置，重启不改变已选定的治理动作 (R2 复现的
    // 治理漂移断点)。
    const governanceEffect = await this.deriveGovernanceEffect(taskId, {
      output: finalOutput,
      formationContextPresent: context.formationContext !== undefined,
    });

    // ── P0 (verdict drift): verdict + completion intent 原子落库 ──
    // 必须先于一切治理 side effect (validate bearer / seed repair / rule
    // assembly):side effect 已发生而 intent 未落 = crash 后重跑会重新问
    // LLM,新 verdict 与已发生副作用形成治理矛盾 (repair drift /
    // validation drift / validated-rule drift)。同 epoch crash/retry 重跑经
    // maybeResumePendingIntent resume,不重问。
    // ── PRI-758: effective transition decision ──
    // An `approved` semantic verdict whose deterministic adversarial replay
    // FAILED must not advance a code_tool_hook chain. The intent records the
    // TRUTHFUL semantic verdict (resume consistency: recoverIntentOutput
    // validates intent.decision against the durable run output); the ADVANCE
    // block lives in the transition layer via
    // TransitionDecisionInput.adversarialReplayFailed (orchestrator derives
    // it from the durable run output). Repair loop on → the finalize routes
    // this case into repair via transitionDecisionOverride. Raw semantic
    // verdict stays preserved on the durable evaluator artifact for audit.
    const approvedReplayFailed = isEvaluatorOutputV2(finalOutput)
      && finalOutput.evaluation.decision === 'approved'
      && finalOutput.adversarialResult?.passed === false
      && this.isRepairLoopEnabled();
    const approvedOwnerStampRecovery = ownerStampRecoveryRequired
      && finalOutput.evaluation.decision === 'approved';

    await this.recordCompletionOrThrow(taskId, runId, {
      decision: finalOutput.evaluation.decision,
      governanceEffect,
      ...(approvedOwnerStampRecovery
        ? { transitionOverrideReason: 'owner_golden_trace_provenance_missing' as const }
        : {}),
    });

    const ruleAssemblyInput = {
      artificerArtifact: context.artificerArtifact ?? null,
      sourceArtificerArtifactId: context.sourceArtificerArtifactId ?? null,
    };
    const sourceArtificerArtifactId = context.sourceArtificerArtifactId
      ?? finalOutput.sourceArtificerArtifactId
      ?? null;
    const effectResult = await this.applyEvaluatorDecisionEffects({
      taskId, runId, finalOutput, task, artifactId, contextHash, sourceArtificerArtifactId, ruleAssemblyInput,
      // 执行时权威事实：仅本次 succeedTask 真正运行了诊断重放才存在
      diagnosticReplayEvidence,
      // PRI-843: mismatch 处置在效果层先于一切 decision 分支执行
      ...(governanceEffect !== undefined ? { governanceEffect } : {}),
      ...(approvedReplayFailed || approvedOwnerStampRecovery
        ? { transitionDecisionOverride: 'needs_revision' as const }
        : {}),
    });
    if (effectResult.kind === 'human_review') {
      return effectResult.result;
    }

    // ── P0 invariant 5: intent APPLIED 后才允许 terminal ──
    await this.markCompletionIntentAppliedOrThrow(taskId);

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
      evaluationDecision: finalOutput.evaluation.decision,
      evaluationScore: finalOutput.evaluation.score,
      ruleArtifactId: effectResult.ruleArtifactId,
    });

    return {
      status: 'succeeded',
      taskId,
      runId,
      artifactId,
      resultRef,
      contextHash,
      output: finalOutput,
      attemptCount: task.attemptCount,
    };
  }

  /**
   * P0 (verdict drift): 执行 decision 的治理效果 (fresh 与 resume 共用,
   * 幂等): approved → validate principle bearer;needs_revision (repair loop
   * on) → deterministic repair seed / max-iterations needs_human_review;
   * rejected → 无效果。
   *
   * 返回非 null = terminal 结果 (needs_human_review 族,caller 直接返回,
   * 不得 markTaskSucceeded);null = effects 完成,caller 标 intent applied
   * 后 markSucceeded。
   */
  private async applyEvaluatorDecisionEffects(args: {
    taskId: string;
    runId: string;
    finalOutput: EvaluatorOutputV1;
    task: TaskRecord;
    artifactId: string;
    contextHash: string;
    sourceArtificerArtifactId: string | null;
    ruleAssemblyInput: RuleAssemblyInput;
    /**
     * PRI-629 Owner verdict override (accept_current→approved /
     * reject_current→rejected)。提供时以 override 为效果分派依据 — 机器
     * verdict (finalOutput.evaluation.decision) 保持不变 (INV-03)。
     */
    decisionOverride?: 'approved' | 'rejected';
    /**
     * PRI-634 R4 (P1 provenance): 本次 succeedTask 执行中由
     * executeDeterministicReplay 真正产生的诊断重放 evidence。来自执行控制流
     * 的权威事实,绝不从 LLM 可伪造的 finalOutput.adversarialResult 反推。
     * resume / owner-override 路径无 live replay → undefined (fail-closed)。
     */
    diagnosticReplayEvidence?: { ran: true; passed: boolean; failedCaseCount: number } | undefined;
    /**
     * PRI-758: effective transition decision — an approved semantic verdict
     * whose deterministic replay failed is routed to the repair loop as
     * needs_revision, so the durable transition decision blocks ADVANCE
     * instead of silently advancing without the mandatory rule artifact.
     * The raw semantic verdict stays preserved on the durable artifact.
     */
    transitionDecisionOverride?: 'needs_revision';
    /**
     * PRI-843: the governance effect derived from durable facts (fresh path
     * only — resume reads it back from the persisted completion intent).
     * Consumed for principle_pain_mismatch routing, which must preempt EVERY
     * decision effect: approved validation/assembly and repair seeding are
     * both wrong exits for a Principle-level finding.
     */
    governanceEffect?: { selectedEffect?: 'needs_human_review'; effectReasonCode?: string };
  }): Promise<
    | { kind: 'human_review'; result: PeerRunnerResult<EvaluatorOutputV1> }
    | { kind: 'completed'; ruleArtifactId: string | null }
  > {
    const { taskId, runId, finalOutput, task, artifactId, contextHash, sourceArtificerArtifactId, diagnosticReplayEvidence } = args;
    const assemblyArtificerRecord = args.ruleAssemblyInput.artificerArtifact
      ? parseArtificerArtifactRecord(args.ruleAssemblyInput.artificerArtifact)
      : null;
    const policyArtifactOk = assemblyArtificerRecord !== null
      && validateRulePolicyArtifactContent(assemblyArtificerRecord).ok;

    // ── PRI-843: Principle↔Pain mismatch preempts all decision effects ──
    // Both exits below are wrong for a Principle-level finding: `approved`
    // would validate the bearer and assemble a rule for a chain whose
    // principle misses the source pain, and `needs_revision` would seed a
    // rule repair that can never satisfy a principle-level demand (the SPEC's
    // death loop). The Owner is the only meaningful exit — the PRI-703
    // evaluator_test_out_of_scope precedent applied BEFORE the decision
    // branches. Owner verdict override (decisionOverride path) never passes a
    // governanceEffect, so an Owner accept/reject after review still works.
    if (args.governanceEffect?.selectedEffect === 'needs_human_review'
      && args.governanceEffect.effectReasonCode === HUMAN_REVIEW_REASON.principlePainMismatch) {
      const resultRef = `${this.config.resultRefPrefix}://${runId}`;
      // Fail loud (rc-9): NHR is this completion's materialize operation —
      // same contract as the repair-loop NHR paths below.
      await this.markNeedsHumanReviewOrThrow(taskId, {
        runId,
        reasonCode: HUMAN_REVIEW_REASON.principlePainMismatch,
        sourceArtifactId: artifactId,
      });
      this.emitEvent('task_needs_human_review', taskId, {
        attemptCount: task.attemptCount,
        resultRef,
        evaluationDecision: finalOutput.evaluation.decision,
        evaluationScore: finalOutput.evaluation.score,
        ruleArtifactId: null,
        reason: HUMAN_REVIEW_REASON.principlePainMismatch,
      });
      return {
        kind: 'human_review',
        result: {
          status: 'succeeded',
          taskId,
          runId,
          artifactId,
          resultRef,
          contextHash,
          output: finalOutput,
          attemptCount: task.attemptCount,
        },
      };
    }

    // PRI-758: transitionDecisionOverride routes approved+replay-failed into
    // the needs_revision repair branch (see the caller). Owner override
    // (decisionOverride) still takes precedence over both.
    const decision = args.decisionOverride ?? args.transitionDecisionOverride ?? finalOutput.evaluation.decision;

    // ── Evaluator-specific: validate principle-bearing Scribe artifact ──
    // This is the critical business logic: approved evaluator must validate
    // the Scribe principle artifact, NOT the Artificer plan artifact.
    // Idempotent: repeated updateValidationStatus('validated') is safe —
    // crash-resume re-applies without contradiction.
    if (decision === 'approved') {
      const principleArtifactId = await this.resolvePrincipleBearerArtifact(finalOutput, taskId);
      if (principleArtifactId) {
        try {
          const updated = await this.artifactStore.updateValidationStatus(
            principleArtifactId,
            'validated',
          );
          if (!updated) {
            // updateValidationStatus returned false — deterministic store
            // inconsistency (bearer 不在 store);结构化降级 (telemetry +
            // rollout 侧 resolveActivationCandidate 兜底 needs_human_review)。
            this.emitEvent('source_validation_update_not_found', taskId, {
              runId,
              sourceArtifactId: principleArtifactId,
              reason: 'principle_artifact_not_found_in_store',
              nextAction: 'verify_artifact_lineage_and_store_consistency',
            });
          }
        } catch (updateErr) {
          this.emitEvent('source_validation_update_failed', taskId, {
            runId,
            sourceArtifactId: principleArtifactId,
            errorMessage: updateErr instanceof Error ? updateErr.message : String(updateErr),
            nextAction: 'task_will_retry; repeated validated write is idempotent',
          });
          // P0 (INV-2): bearer validated 是 approved 的 required effect —
          // 存储写失败必须重试 (resume 幂等重放),不得吞掉后标 intent applied。
          throw updateErr;
        }
      }

      // ── P0-B (verdict drift 完整性): rule assembly 是治理 side effect ──
      // validated rule 会被 RuleHostWriter.canActivate 消费,必须在 durable
      // completion intent 之后执行 (原顺序: assembly 在 intent 前 → crash 后
      // 新 verdict 可与已 validated rule 冲突)。fresh 与 resume 共用本路径;
      // resume 的 assembly 输入由 durable lineage 重建 (store 按
      // sourceArtificerArtifactId 取 contentJson),deterministic
      // pi-rule-<taskId>-<runId> 保证重放不重复。
      // ── PRI-758: transitionDecisionOverride 已把 approved+replay-failed
      // 路由为 needs_revision (上方分支处理 repair/NHR)。能到达本分支的
      // approved 必然 replay PASSED —— 强制 rule 工件组装,绝不静默跳过。
      if ((isEvaluatorOutputV2(finalOutput) && finalOutput.adversarialResult?.passed === true) || (policyArtifactOk && finalOutput.evaluation.decision === 'approved')) {
        let lineageIds: readonly string[] = [];
        try {
          lineageIds = (await this.resolveLineageArtifactIds(taskId)).ids;
        } catch (lineageErr) {
          this.emitEvent('lineage_resolve_failed', taskId, {
            runId,
            errorMessage: lineageErr instanceof Error ? lineageErr.message : String(lineageErr),
          });
        }
        const ruleArtifactId = await this.assembleRuleArtifact(
          finalOutput, taskId, runId, args.ruleAssemblyInput, lineageIds,
        );
        return { kind: 'completed', ruleArtifactId };
      }
      return { kind: 'completed', ruleArtifactId: null };
    }

    // ── PRI-509: Evaluator→Artificer Repair Loop ──
    // needs_revision 且 repair loop 开启: seed 确定性 ID 的 repair 任务
    // (幂等,crash-resume 不重复);max iterations (2) → needs_human_review。
    if (decision === 'needs_revision' && this.isRepairLoopEnabled()) {
      const repairOutcome = await this.maybeSeedArtificerRepair(
        taskId,
        { runId, output: finalOutput, sourceArtificerArtifactId, diagnosticReplayEvidence },
      );
      if (repairOutcome.kind === 'max_iterations_reached') {
        // PRI-629: budget 耗尽(decision-capable)与 seed 失败(recovery)拆分原因码。
        // PRI-703 Phase 2: test_out_of_scope 是 FAILED_TEST 归因 — v2-context
        // case 对 v1 规则的通道设计限制,decision-capable(Owner 裁决是唯一出口)。
        const reasonCode = repairOutcome.detail === 'budget_exhausted'
          ? HUMAN_REVIEW_REASON.evaluatorRepairBudgetExhausted
          : repairOutcome.detail === 'test_out_of_scope'
            ? HUMAN_REVIEW_REASON.evaluatorTestOutOfScope
            : HUMAN_REVIEW_REASON.evaluatorRepairSeedFailed;
        // Fail loud (rc-9, EP-03, ERR-002): mark the task needs_human_review
        // so it does NOT stay in 'leased' state (which would cause the lease
        // to expire and the evaluator to re-run the same verdict infinitely).
        // P0 (INV-2): needs_human_review 是本 completion 的 materialize 操作 —
        // fail-closed: 写失败 throw → retry_wait → 入口门 resume 同一效果,
        // 不问 LLM;禁止吞错后继续 (intent applied ⇔ effect 已 durable)。
        const resultRef = `${this.config.resultRefPrefix}://${runId}`;
        await this.markNeedsHumanReviewOrThrow(taskId, { runId, reasonCode, sourceArtifactId: artifactId });
        this.emitEvent('task_needs_human_review', taskId, {
          attemptCount: task.attemptCount,
          resultRef,
          evaluationDecision: finalOutput.evaluation.decision,
          evaluationScore: finalOutput.evaluation.score,
          ruleArtifactId: null,
          reason: `repair_loop_${reasonCode}`,
        });
        return {
          kind: 'human_review',
          result: {
            status: 'succeeded',
            taskId,
            runId,
            artifactId,
            resultRef,
            contextHash,
            output: finalOutput,
            attemptCount: task.attemptCount,
          },
        };
      }
      // repairOutcome.kind === 'repair_seeded' → fall through (completed)
    }
    // rejected / needs_revision (repair loop off): 无治理效果 — commit 门的
    // transition decision 依据 durable runnerDecision fail-closed。
    return { kind: 'completed', ruleArtifactId: null };
  }

  /**
   * PRI-509: Resolve the prior repair iteration by reading the dependency
   * artificer task's repairPayload (rc-7: written at task creation, never
   * inferred at read). Returns 0 when the dependency artificer has no
   * repairPayload (Round-1 evaluator → first repair).
   *
   * Loop state freshness (EP-05, ERR-015/018/019): each evaluator round reads
   * the CURRENT dependency artificer's repairPayload — never a cached value.
   *
   * PRI-718: the dep-derived value alone is NOT the durable truth — the dep
   * chain can be stale (e.g. an older repair's recovered transition re-pointed
   * the evaluator at a superseded artifact). The iteration budget must reflect
   * every durable repair round for THIS evaluator, so the result is the max of
   * the dep-derived value and the highest existing deterministic repair id
   * (probe is bounded: the budget gate stops at 2; the cap only guards against
   * pathological id growth).
   */
  private async resolveEvaluatorArtificerDependency(taskId: string): Promise<
    | { readonly kind: 'none' }
    | { readonly kind: 'resolved'; readonly task: TaskRecord; readonly piTask: PITaskRecord }
    | { readonly kind: 'invalid'; readonly reason: string }
  > {
    const task = await this.stateManager.getTask(taskId);
    if (!task) return { kind: 'none' };
    const resolution = await resolveEvaluatorArtificerDependencyIdentity({
      evaluatorTask: task,
      store: this.stateManager,
    });
    if (resolution.kind === 'invalid') {
      return { kind: 'invalid', reason: resolution.reason };
    }
    if (resolution.kind === 'none') return { kind: 'none' };
    return { kind: 'resolved', task: resolution.task, piTask: resolution.piTask };
  }

  private async resolvePriorRepairIteration(taskId: string, piArtificerTask?: PITaskRecord): Promise<
    | { readonly kind: 'ok'; readonly iteration: number }
    | { readonly kind: 'invalid'; readonly reason: string }
  > {
    const repairPayload = piArtificerTask?.repairPayload;
    const depPrior = repairPayload && typeof repairPayload.repairIteration === 'number'
      ? repairPayload.repairIteration
      : 0;
    let durableMax = 0;
    for (let iteration = 1; iteration <= 5; iteration++) {
      const existing = await this.stateManager.getTask(artificerRepairTaskId(taskId, iteration));
      if (!existing) continue;
      const identity = await verifyRepairTaskIdentity(existing, taskId, iteration, this.stateManager);
      if (!identity.ok) {
        return { kind: 'invalid', reason: identity.reason };
      }
      durableMax = iteration;
    }
    return { kind: 'ok', iteration: Math.max(depPrior, durableMax) };
  }

  // ── P0 (verdict drift): completion intent — record / applied / resume ──

  /**
   * P0 (INV-2): needs_human_review 是 completion effect 的 materialize 操作 —
   * fail-closed + read-back。写失败 throw → retry_wait → 入口门 resume 同一
   * effect,不问 LLM;禁止吞错后让 caller 标 intent applied
   * (intent applied ⇔ 其 durable effect 已 materialize)。
   */
  private async markNeedsHumanReviewOrThrow(
    taskId: string,
    review: { runId: string; reasonCode: string; sourceArtifactId: string },
  ): Promise<void> {
    const { runId, reasonCode, sourceArtifactId } = review;
    try {
      // PRI-629: status + humanReviewContext 同一次 task-row mutation 原子落库
      // (SPEC §4 — context 缺失的 NHR 只允许 recovery)。
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask) throw new Error(`task ${taskId} not hydratable`);
      let sourceArtifactHash: string | undefined;
      try {
        const artifact = await this.artifactStore.getArtifactById(sourceArtifactId);
        if (artifact) sourceArtifactHash = computeArtifactContentHash(artifact.contentJson);
      } catch {
        sourceArtifactHash = undefined; // hash 可选 — capability 侧要求 artifact 存在,届时重算
      }
      const context: HumanReviewContext = {
        reasonCode,
        sourceRunId: runId,
        sourceArtifactId,
        ...(sourceArtifactHash !== undefined ? { sourceArtifactHash } : {}),
        revisionEpoch: piTask.revisionCount ?? 0,
        createdAt: new Date().toISOString(),
      };
      const merged: PITaskMetadata = mergePITaskMetadata(piTask, { humanReviewContext: context });
      await this.stateManager.updateTask(taskId, {
        status: 'needs_human_review',
        diagnosticJson: createPITaskDiagnosticJson(merged),
      });
      // read-back invariant (INV-2): 只有 effect durable 才允许 caller 标 applied
      const current = await this.stateManager.getTask(taskId);
      if (!current || current.status !== 'needs_human_review') {
        throw new PDRuntimeError(
          'storage_unavailable',
          `needs_human_review effect not durable for task ${taskId} (read-back status: ${current?.status ?? 'task_missing'})`,
        );
      }
    } catch (err) {
      this.emitEvent('repair_loop_mark_review_failed', taskId, {
        runId,
        reason: reasonCode,
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'task_will_retry_then_resume_completion_intent_without_llm',
      });
      throw err;
    }
  }

  /**
   * verdict + completion intent 原子落库 (单次 metadata 写)。intent 的存在
   * 证明 output 已 durable (updateRunOutput 在 succeedTask 最前)。
   * 同 epoch crash/retry 重跑经 maybeResumePendingIntent resume,不重问 LLM。
   */
  private async recordCompletionOrThrow(
    taskId: string,
    runId: string,
    decisionAndEffect: {
      readonly decision: string;
      /** Round-2 R2: deriveGovernanceEffect 的结论；record 只持久化不判断。 */
      readonly governanceEffect?: { selectedEffect?: 'needs_human_review'; effectReasonCode?: string };
      readonly transitionOverrideReason?: 'owner_golden_trace_provenance_missing';
    },
  ): Promise<void> {
    const { decision, governanceEffect, transitionOverrideReason } = decisionAndEffect;
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask) throw new Error(`task ${taskId} not hydratable`);
      const merged: PITaskMetadata = mergePITaskMetadata(piTask, {
        runnerDecision: decision === 'approved' || decision === 'needs_revision' || decision === 'rejected'
          ? decision
          : piTask.runnerDecision,
        completionIntent: {
          decision: decision as RunnerDecision,
          sourceRunId: runId,
          revisionEpoch: piTask.revisionCount ?? 0,
          status: 'pending',
          ...(governanceEffect?.selectedEffect !== undefined
            ? { selectedEffect: governanceEffect.selectedEffect }
            : {}),
          ...(governanceEffect?.effectReasonCode !== undefined
            ? { effectReasonCode: governanceEffect.effectReasonCode }
            : {}),
          ...(transitionOverrideReason !== undefined ? { transitionOverrideReason } : {}),
        },
      });
      await this.stateManager.updateTaskDiagnosticJson(taskId, createPITaskDiagnosticJson(merged));
    } catch (err) {
      // P0-3 (外部复核): 吞掉写失败 = succeeded 任务无 durable verdict,
      // commit 门退化为不可判定 — fail loud,由重试机制重写 (verdict 仍在 runs)。
      this.emitEvent('completion_record_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        decision,
        nextAction: 'task_will_retry; record is idempotent overwrite',
      });
      throw err;
    }
  }

  /** intent APPLIED 后才允许 terminal (P0 invariant 5)。写失败 fail loud。 */
  private async markCompletionIntentAppliedOrThrow(taskId: string): Promise<void> {
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) throw new Error(`task ${taskId} not found`);
      const piTask = hydratePITaskRecord(raw);
      if (!piTask?.completionIntent) return;
      const merged: PITaskMetadata = mergePITaskMetadata(piTask, {
        completionIntent: { ...piTask.completionIntent, status: 'applied' },
      });
      await this.stateManager.updateTaskDiagnosticJson(taskId, createPITaskDiagnosticJson(merged));
    } catch (err) {
      this.emitEvent('completion_mark_applied_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'task_will_retry; effects are idempotent on resume',
      });
      throw err;
    }
  }

  /**
   * 入口恢复门 (BasePeerRunner hook): pending completion intent (同 epoch)
   * 是 recovery authority。返回非 null = 本次 run 以 resume 完成 (LLM 未被
   * 调用);返回 null = 走正常 LLM 管线。真正的 revision reopen 已清空
   * intent (新 epoch 允许新 verdict);epoch 不匹配的残留视为 stale。
   */
  protected override async maybeResumePendingIntent(
    taskId: string,
    leasedTask: TaskRecord,
  ): Promise<PeerRunnerResult<EvaluatorOutputV1> | null> {
    const piTask = hydratePITaskRecord(leasedTask);

    // ── PRI-629: pending Owner Resolution 优先于一切 (SPEC §10) ──
    // Owner accept_current / reject_current 已 durable 记录且任务被翻回
    // pending — 本次 run 应用 override,绝不重新调用 LLM。applied 但未
    // terminal 的 crash 窗口同样由此收敛 (SPEC §30)。
    const ownerOverride = piTask ? planOwnerVerdictOverrideResume(piTask) : null;
    if (ownerOverride) {
      if (!await this.ownerResolutionMatchesCurrentInput(taskId, ownerOverride.resolution, leasedTask)) {
        this.emitEvent('owner_resolution_stale_input', taskId, {
          resolutionId: ownerOverride.resolution.resolutionId,
          sourceRunId: ownerOverride.resolution.sourceRunId,
          nextAction: 'supersede_stale_resolution_and_evaluate_current_input',
        });
        await this.supersedeStaleOwnerResolution(taskId, leasedTask, ownerOverride.resolution.resolutionId);
        return null;
      }
      return await this.applyOwnerVerdictOverrideAndFinalize(taskId, leasedTask, ownerOverride);
    }

    const intent = piTask?.completionIntent;
    if (!piTask || !intent || intent.status !== 'pending') {
      // P0 (INV-1/INV-5): applied 但任务未 terminal (标 applied 后、
      // markTaskSucceeded 写失败/crash 的窗口) — effects 已 materialize,
      // 不重问 LLM,直接补 terminal。
      if (piTask && intent && intent.status === 'applied'
        && intent.revisionEpoch === (piTask.revisionCount ?? 0)
        && leasedTask.status !== 'needs_human_review') {
        if (!await this.completionIntentMatchesCurrentInput(taskId, intent)) {
          this.emitEvent('completion_intent_stale_input', taskId, {
            sourceRunId: intent.sourceRunId,
            nextAction: 'discard_incomplete_intent_and_evaluate_current_input',
          });
          return null;
        }
        return await this.finalizeAppliedIntentTerminal({ taskId, decision: intent.decision, sourceRunId: intent.sourceRunId, leasedTask });
      }
      return null;
    }
    if (intent.revisionEpoch !== (piTask.revisionCount ?? 0)) {
      this.emitEvent('completion_intent_stale_epoch', taskId, {
        intentEpoch: intent.revisionEpoch,
        currentEpoch: piTask.revisionCount ?? 0,
        nextAction: 'reopen should have cleared intent; verify reopenTaskForRevision path',
      });
      return null;
    }
    if (!await this.completionIntentMatchesCurrentInput(taskId, intent)) {
      this.emitEvent('completion_intent_stale_input', taskId, {
        sourceRunId: intent.sourceRunId,
        nextAction: 'discard_incomplete_intent_and_evaluate_current_input',
      });
      return null;
    }
    this.emitEvent('completion_intent_resumed', taskId, {
      decision: intent.decision,
      sourceRunId: intent.sourceRunId,
    });

    // ── Round-2 R2 (Owner 指令 2026-09-08): 选定 NHR 效果的恢复直通 ──
    // fresh 路径在 intent 落库前已把 deriveGovernanceEffect 的结论
    // (selectedEffect='needs_human_review' + effectReasonCode) 持久化;恢复
    // 执行读同一 durable intent,直接重放 NHR 效果 — 禁止重问 LLM、禁止
    // 再 seed repair、禁止重新判责 (R2 复现的治理漂移断点)。照抄
    // rollout-reviewer-runner 的 intent.effect resume 模板,零新状态源。
    if ((intent.selectedEffect ?? intent.effect) === 'needs_human_review') {
      const output2 = await this.recoverIntentOutput(taskId, intent.sourceRunId, intent.decision);
      const artifactId2 = `pi-art-${taskId}-${intent.sourceRunId}`;
      const reasonCode = intent.effectReasonCode ?? HUMAN_REVIEW_REASON.evaluatorRepairSeedFailed;
      if (reasonCode === 'evaluator_test_out_of_scope') {
        this.emitEvent('repair_loop_test_out_of_scope', taskId, {
          runId: intent.sourceRunId,
          attribution: attributionFromLayer('test'),
          source: 'resume_from_persisted_intent',
          nextAction: 'owner_decision_required_channel_upgrade_or_principle_revision',
        });
      }
      await this.markNeedsHumanReviewOrThrow(taskId, {
        runId: intent.sourceRunId,
        reasonCode,
        sourceArtifactId: artifactId2,
      });
      await this.markCompletionIntentAppliedOrThrow(taskId);
      this.emitEvent('task_needs_human_review', taskId, {
        attemptCount: leasedTask.attemptCount,
        resultRef: `${this.config.resultRefPrefix}://${intent.sourceRunId}`,
        evaluationDecision: output2.evaluation?.decision,
        evaluationScore: output2.evaluation?.score,
        ruleArtifactId: null,
        reason: `repair_loop_${reasonCode}`,
      });
      return {
        status: 'succeeded',
        taskId,
        runId: intent.sourceRunId,
        artifactId: artifactId2,
        resultRef: `${this.config.resultRefPrefix}://${intent.sourceRunId}`,
        contextHash: `resume-${intent.sourceRunId}`,
        output: output2,
        attemptCount: leasedTask.attemptCount,
      };
    }

    const output = await this.recoverIntentOutput(taskId, intent.sourceRunId, intent.decision);
    const artifactId = `pi-art-${taskId}-${intent.sourceRunId}`;
    const contextHash = `resume-${intent.sourceRunId}`;
    // P0-B: rule assembly 输入由 durable lineage 重建 (fresh 路径来自内存
    // context;resume 不得依赖瞬时内存) — store 按 output 的
    // sourceArtificerArtifactId 取 artificer contentJson。
    const assemblySourceId = output.sourceArtificerArtifactId ?? null;
    let artificerContent: string | null = null;
    if (assemblySourceId) {
      try {
        const rec = await this.artifactStore.getArtifactById(assemblySourceId);
        artificerContent = rec?.contentJson ?? null;
      } catch {
        artificerContent = null; // assembly 将结构化降级 (rule_assembly_failed)
      }
    }
    const effectResult = await this.applyEvaluatorDecisionEffects({
      taskId,
      runId: intent.sourceRunId,
      finalOutput: output,
      task: leasedTask,
      artifactId,
      contextHash,
      sourceArtificerArtifactId: assemblySourceId,
      ruleAssemblyInput: { artificerArtifact: artificerContent, sourceArtificerArtifactId: assemblySourceId },
      ...(intent.transitionOverrideReason === 'owner_golden_trace_provenance_missing'
        ? { transitionDecisionOverride: 'needs_revision' as const }
        : {}),
    });
    if (effectResult.kind === 'human_review') {
      return effectResult.result;
    }
    await this.markCompletionIntentAppliedOrThrow(taskId);
    const resultRef = `${this.config.resultRefPrefix}://${intent.sourceRunId}`;
    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId: intent.sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitEvent('task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
      ruleArtifactId: effectResult.ruleArtifactId,
      resumedFromCompletionIntent: true,
    });
    return {
      status: 'succeeded',
      taskId,
      runId: intent.sourceRunId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: leasedTask.attemptCount,
    };
  }

  /**
   * P0 (INV-1/INV-5): applied intent 的补 terminal — effects 已 materialize
   * (applied ⇒ INV-2 保证),仅 markTaskSucceeded 缺失。不调用 LLM。
   */
  private async finalizeAppliedIntentTerminal(args: {
    taskId: string;
    decision: RunnerDecision;
    sourceRunId: string;
    leasedTask: TaskRecord;
  }): Promise<PeerRunnerResult<EvaluatorOutputV1>> {
    const { taskId, decision, sourceRunId, leasedTask } = args;
    this.emitEvent('completion_intent_finalize_terminal', taskId, {
      sourceRunId,
      taskStatus: leasedTask.status,
    });
    const output = await this.recoverIntentOutput(taskId, sourceRunId, decision);
    const resultRef = `${this.config.resultRefPrefix}://${sourceRunId}`;
    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId: sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitEvent('task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
      ruleArtifactId: null,
      finalizedFromAppliedIntent: true,
    });
    return {
      status: 'succeeded',
      taskId,
      runId: sourceRunId,
      artifactId: `pi-art-${taskId}-${sourceRunId}`,
      resultRef,
      contextHash: `resume-${sourceRunId}`,
      output,
      attemptCount: leasedTask.attemptCount,
    };
  }

  /**
   * PRI-629: 应用 Owner verdict override 并收敛 terminal。
   *
   * 顺序 (SPEC §10/§30): 恢复 durable output → 幂等效果 (override decision)
   * → completion intent 标 applied → resolution 标 applied → markTaskSucceeded。
   * 任何 crash 窗口重放同一 resolution,不重新调用 LLM。机器 verdict
   * (runnerDecision) 永不改写。
   */
  private async applyOwnerVerdictOverrideAndFinalize(
    taskId: string,
    leasedTask: TaskRecord,
    plan: OwnerOverrideResumePlan,
  ): Promise<PeerRunnerResult<EvaluatorOutputV1>> {
    const { resolution, overrideDecision } = plan;
    this.emitEvent('owner_resolution_applying', taskId, {
      resolutionId: resolution.resolutionId,
      action: resolution.action,
      machineDecision: resolution.machineDecision,
      effectiveDecision: overrideDecision,
      sourceRunId: resolution.sourceRunId,
    });

    // 恢复裁决时的 durable output — decision 必须与 resolution 记录的机器判定一致
    const output = await this.recoverIntentOutput(taskId, resolution.sourceRunId, resolution.machineDecision);
    const currentInput = await this.resolveCurrentArtificerInput(leasedTask);
    if (output.sourceArtificerArtifactId !== currentInput.artifactId) {
      this.emitEvent('owner_resolution_stale_input', taskId, {
        resolutionId: resolution.resolutionId,
        sourceRunId: resolution.sourceRunId,
        resolutionArtifactId: output.sourceArtificerArtifactId,
        currentArtifactId: currentInput.artifactId,
        nextAction: 'formal_upstream_revision_required_before_owner_resolution',
      });
      throw new PDRuntimeError('execution_failed', 'owner_resolution_input_stale');
    }

    // SPEC §20 纵深防御: 确定性对抗门失败不允许 approved override (capability
    // 层已挡一道;此处防事实漂移窗口)。
    if (overrideDecision === 'approved'
      && isEvaluatorOutputV2(output)
      && output.adversarialResult
      && output.adversarialResult.passed === false) {
      this.emitEvent('owner_resolution_rejected_by_policy', taskId, {
        resolutionId: resolution.resolutionId,
        reason: 'deterministic_hard_gate_failed',
        nextAction: 'owner_may_choose_revise_once_or_reject_current',
      });
      throw new PDRuntimeError(
        'input_invalid',
        `Owner accept_current refused for task ${taskId}: deterministic adversarial gate failed (owner cannot override hard safety)`,
      );
    }

    const artifactId = resolution.sourceArtifactId;
    const contextHash = `owner-override-${resolution.resolutionId}`;
    // rule assembly 输入由 durable lineage 重建 (与 intent resume 相同)
    const assemblySourceId = output.sourceArtificerArtifactId ?? null;
    let artificerContent: string | null = null;
    if (assemblySourceId) {
      try {
        const rec = await this.artifactStore.getArtifactById(assemblySourceId);
        artificerContent = rec?.contentJson ?? null;
      } catch {
        artificerContent = null;
      }
    }
    const effectResult = await this.applyEvaluatorDecisionEffects({
      taskId,
      runId: resolution.sourceRunId,
      finalOutput: output,
      task: leasedTask,
      artifactId,
      contextHash,
      sourceArtificerArtifactId: assemblySourceId,
      ruleAssemblyInput: { artificerArtifact: artificerContent, sourceArtificerArtifactId: assemblySourceId },
      decisionOverride: overrideDecision === 'approved' ? 'approved' : 'rejected',
    });
    if (effectResult.kind === 'human_review') {
      // P0 评审修复: 与 rollout 对称——override 驱动的 effects 落入 recovery
      // NHR 时,Owner 裁决已被执行,resolution 标 applied (否则 pending 残留
      // + Recover guard 拒绝 = 死胡同)。applied 后 Recover 放行,resume 门
      // 确定性重放。
      await markOwnerResolutionApplied({
        updateDiagnosticJson: (tid: string, json: string) => this.stateManager.updateTaskDiagnosticJson(tid, json),
        getTask: (tid: string) => this.stateManager.getTask(tid),
        taskId,
        resolutionId: resolution.resolutionId,
        appliedAt: new Date().toISOString(),
      });
      return effectResult.result;
    }
    await this.markCompletionIntentAppliedOrThrow(taskId);
    await markOwnerResolutionApplied({
      updateDiagnosticJson: (tid: string, json: string) => this.stateManager.updateTaskDiagnosticJson(tid, json),
      getTask: (tid: string) => this.stateManager.getTask(tid),
      taskId,
      resolutionId: resolution.resolutionId,
      appliedAt: new Date().toISOString(),
    });
    const resultRef = `${this.config.resultRefPrefix}://${resolution.sourceRunId}`;
    try {
      await this.markSucceededFenced(taskId, resultRef);
    } catch (stateErr) {
      this.emitEvent('mark_succeeded_failed', taskId, {
        taskId,
        runId: resolution.sourceRunId,
        errorMessage: stateErr instanceof Error ? stateErr.message : String(stateErr),
      });
      throw stateErr;
    }
    this.emitEvent('task_succeeded', taskId, {
      attemptCount: leasedTask.attemptCount,
      resultRef,
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
      ruleArtifactId: effectResult.ruleArtifactId,
      ownerResolutionApplied: resolution.resolutionId,
      effectiveDecision: overrideDecision,
    });
    return {
      status: 'succeeded',
      taskId,
      runId: resolution.sourceRunId,
      artifactId,
      resultRef,
      contextHash,
      output,
      attemptCount: leasedTask.attemptCount,
    };
  }

  /**
   * 从 runs 表恢复 intent 落库前已持久化的 validated output,并交叉核对
   * decision 与 intent 一致 (authority 记录一致性)。intent 的存在保证
   * updateRunOutput 曾成功;缺失/损坏/漂移 = 存储腐坏 → fail loud。
   */
  private async recoverIntentOutput(
    taskId: string,
    sourceRunId: string,
    expectedDecision: RunnerDecision,
  ): Promise<EvaluatorOutputV1> {
    const runs = await this.stateManager.getRunsByTask(taskId);
    const run = runs.find((r) => r.runId === sourceRunId);
    const raw = run?.outputPayload;
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} has no outputPayload`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} has unparseable outputPayload`);
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} payload is not an object`);
    }
    if (Object.hasOwn(parsed, 'adversarialResult') && !isEvaluatorOutputV2(parsed)) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} has malformed adversarial replay evidence`);
    }
    // runtime-contract-exempt: ERR-001 field access on object-guarded unknown; the decision value is typeof-checked immediately below and must equal the durable intent's decision
    const {evaluation} = (parsed as Record<string, unknown>);
    const decision = typeof evaluation === 'object' && evaluation !== null
      // runtime-contract-exempt: ERR-001 same object-guarded field access pattern as above; value compared against the expected decision, never trusted
      ? (evaluation as Record<string, unknown>).decision
      : undefined;
    if (decision !== expectedDecision) {
      throw new PDRuntimeError('storage_unavailable', `completion intent output unrecoverable: run ${sourceRunId} of task ${taskId} decision '${String(decision)}' does not match intent '${expectedDecision}'`);
    }
    // runtime-contract-exempt: ERR-001 output passed the full validate pipeline before persistence (run() trust boundary); this cast only narrows stored-not-fresh data whose decision was cross-checked above
    return parsed as EvaluatorOutputV1;
  }

  /**
   * PRI-509: Seed an artificer repair task or mark the evaluator task
   * needs_human_review when max iterations (2) are reached.
   *
   * Returns:
   *   - { kind: 'repair_seeded', taskId } — a new artificer repair task was created.
   *   - { kind: 'max_iterations_reached' } — task marked needs_human_review (fail loud).
   *
   * Trust boundary (rc-1, rc-2): evaluator output is already validated by
   * validateOutput before succeedTask is called. requiredChanges / concerns
   * are typed as readonly string[] on EvaluatorEvaluation, so element-level
   * re-validation is not required here (rc-4 N/A — not unknown at this point).
   */
  /**
   * Round-2 R2 (Owner 指令 2026-09-08): 从 durable 证据派生本 verdict 的治理
   * 效果。fresh 与 resume 调用同一派生 —— 输入全部是 durable 事实:
   *   - output: intent 落库前已由 executeDeterministicReplay 持久化的
   *     adversarialResult（resume 时 recoverIntentOutput 从 run.outputPayload
   *     恢复同一对象）;
   *   - sourceArtificerArtifactId → durable 工件的 requiresContextVersion;
   *   - priorRepairIteration → durable dependency repairPayload。
   * record 只持久化本函数的结论，不做判断 (指令要求: 禁止把复杂判断逻辑
   * 塞进 recordCompletionOrThrow)。返回 undefined = governance_transition
   * (正常效果由 applyEvaluatorDecisionEffects 执行,无需特判)。
   *
   * fresh 路径的 diagnosticReplayEvidence 仅用于验证"重放确实执行过"这一
   * 控制流事实 (P1 provenance); resume 路径不传时, 以 durable adversarialResult
   * 的形态 (passed === false 且 failedCases 非空) 为等价判据 —— intent 存在
   * 本身即证明 fresh 侧重放已执行并持久化。
   */
  /**
   * Round-2 R2: 读取当前 durable completion intent (pending 或 applied 均可读 —
   * applied 意味着效果已 materialize, 读侧只用于一致性核对, 不会改变路由)。
   * 解析失败/缺 intent 返回 null — 出界判定回退到 fresh 快路径判定
   * (fail-closed, 绝不因读不到 intent 而静默 seed)。
   */
  private async readPendingOrAppliedCompletionIntent(
    taskId: string,
  ): Promise<PITaskMetadata['completionIntent'] | null> {
    try {
      const raw = await this.stateManager.getTask(taskId);
      if (!raw) return null;
      const piTask = hydratePITaskRecord(raw);
      return piTask?.completionIntent ?? null;
    } catch (err) {
      this.emitEvent('completion_intent_read_failed', taskId, {
        errorMessage: err instanceof Error ? err.message : String(err),
        nextAction: 'out_of_scope_disposition_falls_back_to_fresh_path_derivation',
      });
      return null;
    }
  }

  private async deriveGovernanceEffect(
    evaluatorTaskId: string,
    ctx: {
      output: EvaluatorOutputV1;
      /** PRI-843: whether formation evidence was actually injected into the prompt. */
      formationContextPresent: boolean;
    },
  ): Promise<{ selectedEffect?: 'needs_human_review'; effectReasonCode?: string } | undefined> {
    // ── PRI-843: Principle↔Pain mismatch → Owner review ──
    if (ctx.formationContextPresent && hasPrinciplePainMismatchFinding(ctx.output)) {
      this.emitEvent('governance_effect_principle_pain_mismatch_selected', evaluatorTaskId, {
        nextAction: 'owner_decision_required_principle_pain_mismatch',
      });
      return {
        selectedEffect: 'needs_human_review',
        effectReasonCode: HUMAN_REVIEW_REASON.principlePainMismatch,
      };
    }
    return undefined;
  }

  private async invokeRepairTaskSeeder(
    evaluatorTaskId: string,
    evaluatorRunId: string,
    params: SeedArtificerRepairParams,
  ): Promise<string | null> {
    if (!this.repairTaskSeeder) {
      // Seeder not injected despite flag enabled — configuration error.
      // Surface via telemetry (rc-9: no silent fallback).
      this.emitEvent('repair_loop_seeder_missing', evaluatorTaskId, {
        runId: evaluatorRunId,
        reason: 'seed_artificer_repair_task_not_injected',
      });
      return null;
    }
    try {
      return await this.repairTaskSeeder(params);
    } catch (seedErr) {
      // Surface failure — do not silently swallow (rc-9).
      this.emitEvent('repair_task_seed_failed', evaluatorTaskId, {
        runId: evaluatorRunId,
        errorMessage: seedErr instanceof Error ? seedErr.message : String(seedErr),
      });
      return null;
    }
  }

  private async maybeSeedArtificerRepair(
    evaluatorTaskId: string,
    ctx: {
      runId: string;
      output: EvaluatorOutputV1;
      sourceArtificerArtifactId: string | null;
      /**
       * PRI-634 R4 (P1 provenance): 本次 succeedTask 执行中由
       * executeDeterministicReplay 真正产生的诊断重放 evidence。来自执行
       * 控制流的权威事实,绝不从 LLM 可伪造的 output.adversarialResult 反推。
       * 缺失 = 确定性重放未执行或未成功（skip/error/无 live 执行路径），
       * repairPayload 不应包含 diagnosticReplay 字段（fail-closed）。
       */
      diagnosticReplayEvidence?: { ran: true; passed: boolean; failedCaseCount: number } | undefined;
    },
  ): Promise<{ kind: 'repair_seeded'; taskId: string } | { kind: 'max_iterations_reached'; detail: 'budget_exhausted' | 'seed_failed' | 'test_out_of_scope' }> {
    const { runId: evaluatorRunId, output } = ctx;
    const artificerDependency = await this.resolveEvaluatorArtificerDependency(evaluatorTaskId);
    if (artificerDependency.kind === 'invalid') {
      this.emitEvent('repair_loop_seeding_refused', evaluatorTaskId, {
        runId: evaluatorRunId,
        reason: artificerDependency.reason,
        nextAction: 'inspect_evaluator_artificer_dependency_metadata',
      });
      return { kind: 'max_iterations_reached', detail: 'seed_failed' };
    }
    const inheritedArtificerPi = artificerDependency.kind === 'resolved' ? artificerDependency.piTask : undefined;
    const priorRepairResolution = await this.resolvePriorRepairIteration(evaluatorTaskId, inheritedArtificerPi);
    if (priorRepairResolution.kind === 'invalid') {
      this.emitEvent('repair_loop_seeding_refused', evaluatorTaskId, {
        runId: evaluatorRunId,
        reason: priorRepairResolution.reason,
        nextAction: 'inspect_deterministic_repair_task_identity',
      });
      return { kind: 'max_iterations_reached', detail: 'seed_failed' };
    }
    const priorRepairIteration = priorRepairResolution.iteration;
    const inheritedDeps = inheritedArtificerPi ? [...inheritedArtificerPi.dependencyTaskIds] : [];
    const inheritedChannel: InternalizationChannel = inheritedArtificerPi?.channel ?? 'prompt';
    const inheritedPipelineMode = inheritedArtificerPi?.pipelineMode;
    const inheritedTimeoutMs = inheritedArtificerPi?.timeoutMs ?? 300_000;
    const inheritedInputArtifactRefs = inheritedArtificerPi ? [...inheritedArtificerPi.inputArtifactRefs] : [];
    const ownerEvidenceSelection = inheritedArtificerPi?.ownerEvidenceSelection;

    const completionIntent = await this.readPendingOrAppliedCompletionIntent(evaluatorTaskId);
    {
      const intent = completionIntent;
      // Round-3: hydrate 将 selectedEffect 归一化为 effect —— 读侧必须两键
      // 同读，否则 fresh 分支永不命中、静默回退瞬时 evidence (ERR-024 键不对称)。
      if ((intent?.selectedEffect ?? intent?.effect) === 'needs_human_review'
        && intent?.effectReasonCode === 'evaluator_test_out_of_scope') {
        this.emitEvent('repair_loop_test_out_of_scope', evaluatorTaskId, {
          runId: evaluatorRunId,
          attribution: attributionFromLayer('test'),
          source: 'persisted_completion_intent',
          nextAction: 'owner_decision_required_channel_upgrade_or_principle_revision',
        });
        return { kind: 'max_iterations_reached', detail: 'test_out_of_scope' };
      }
    }

    // ── PRI-758: crash-resume idempotency (rc-7) ──
    // A resume of the SAME evaluator run (crash between repair creation and
    // intent-applied) re-enters this seeder. If a repair task for this
    // chain was already seeded FROM THIS evaluator runId, reuse it instead
    // of incrementing the iteration (which would double-seed).
    for (let iteration = 1; iteration <= priorRepairIteration; iteration++) {
      const existing = await this.stateManager.getTask(artificerRepairTaskId(evaluatorTaskId, iteration));
      if (!existing) continue;
      const piExisting = hydratePITaskRecord(existing);
      if (!piExisting) continue;
      const existingPayload = piExisting.repairPayload;
      if (existingPayload && existingPayload.sourceEvaluatorRunId === evaluatorRunId) {
        const payloadIdentityMatches = existingPayload.sourceEvaluatorTaskId === evaluatorTaskId
          && existingPayload.repairIteration === iteration
          && artificerRepairTaskId(existingPayload.sourceEvaluatorTaskId, existingPayload.repairIteration) === existing.taskId;
        if (!payloadIdentityMatches) {
          this.emitEvent('repair_loop_seeding_refused', evaluatorTaskId, {
            runId: evaluatorRunId,
            reason: 'repair_payload_identity_mismatch',
            nextAction: 'inspect_deterministic_repair_task_payload',
          });
          return { kind: 'max_iterations_reached', detail: 'seed_failed' };
        }
        // Same-run reuse is still an adoption decision: route it through the
        // same injected Repair Creation Authority instead of trusting the row
        // from runId alone. Terminal/malformed/channel-conflicting rows fail
        // closed here exactly as a seeder replay would.
        const repairTaskId = await this.invokeRepairTaskSeeder(evaluatorTaskId, evaluatorRunId, {
          repairPayload: existingPayload,
          inheritedDependencyTaskIds: inheritedDeps,
          inheritedChannel,
          inheritedPipelineMode,
          inheritedTimeoutMs,
          inheritedInputArtifactRefs,
          ownerEvidenceSelection,
        });
        if (repairTaskId === null) {
          return { kind: 'max_iterations_reached', detail: 'seed_failed' };
        }
        this.emitEvent('repair_loop_idempotent_reuse', evaluatorTaskId, {
          runId: evaluatorRunId,
          repairTaskId,
          repairIteration: iteration,
        });
        return { kind: 'repair_seeded', taskId: repairTaskId };
      }
    }

    // ── Slice 5: max iterations (2) reached → fail loud ──
    if (priorRepairIteration >= 2) {
      // Task state update (→ needs_human_review) is handled by the caller
      // uniformly for all max_iterations_reached paths (rc-9: no silent
      // fallback; task must not be left in 'leased' state).
      this.emitEvent('repair_loop_max_iterations', evaluatorTaskId, {
        reason: 'max_repair_iterations_exceeded',
        nextAction: 'owner_manual_review_required',
        priorRepairIteration,
      });
      return { kind: 'max_iterations_reached', detail: 'budget_exhausted' };
    }

    // ── Slice 4: seed artificer repair task ──
    // sourceArtificerArtifactId 由 caller 解析 (fresh: context ?? output;
    // resume: output — intent 落库前 output 已 durable)。
    const sourceArtificerArtifactId = ctx.sourceArtificerArtifactId ?? output.sourceArtificerArtifactId;
    if (!sourceArtificerArtifactId) {
      // Lineage missing — cannot construct repairPayload. Fail loud (rc-3).
      this.emitEvent('repair_loop_lineage_missing', evaluatorTaskId, {
        runId: evaluatorRunId,
        reason: 'source_artificer_artifact_id_unresolved',
      });
      return { kind: 'max_iterations_reached', detail: 'seed_failed' };
    }

    // Construct the new repairPayload (repairIteration = prior + 1).
    // The 6 fields are sourced from the current evaluator output (rc-7:
    // fresh per-round data, never cached from a prior evaluator run).
    // PRI-634 R4 (P1 provenance): 使用执行时权威事实 diag-replay evidence
    //（来自 succeedTask 的 executeDeterministicReplay 调用），绝不从 LLM
    // 可伪造的 output.adversarialResult 反推。缺失 = 本次未执行确定性重放
    //（skip/error/无 live 路径），repairPayload 不包含 diagnosticReplay。
    //
    // PRI-705 / PRI-703 Phase 2: 混合场景 (非纯 out-of-scope) 下,归因与
    // out-of-scope case 清单随载荷流动 — 修复 LLM 明确知道哪些失败属于
    // 通道设计限制(不得尝试满足),哪些是真实 Rule 缺陷(必须修复)。
    const systemReplayChanges = ctx.diagnosticReplayEvidence?.passed === false
      && output.evaluation.requiredChanges.length === 0 && isEvaluatorOutputV2(output)
      ? [`[system deterministic replay] Repair the RuleCode against the executed failure evidence without inventing Owner facts: ${(output.adversarialResult?.failedCases ?? []).slice(0, 8).map((failure) =>
        `${failure.caseId}: expected=${failure.expectedDecision}, actual=${failure.actualDecision ?? 'no decision'}, error=${failure.errorType ?? 'unknown'}; ${(failure.message ?? failure.rationale).slice(0, 160)}`).join(' | ') || 'deterministic replay failed; inspect the referenced evaluator artifact for the execution failure and restore the supported contract.'}`]
      : [];
    const repairPayload: RepairPayload = {
      requiredChanges: completionIntent?.transitionOverrideReason === 'owner_golden_trace_provenance_missing'
        ? [
            ...output.evaluation.requiredChanges,
            'Regenerate this RuleCode from the current validated Owner BehaviorExamplePack so the persisted artifact carries the system-owned ownerGoldenTraceCases; preserve the approved principle semantics.',
          ]
        : [...output.evaluation.requiredChanges, ...systemReplayChanges],
      concerns: [...output.evaluation.concerns],
      previousScore: output.evaluation.score,
      repairIteration: priorRepairIteration + 1,
      sourceArtificerArtifactId,
      sourceEvaluatorTaskId: evaluatorTaskId,
      sourceEvaluatorRunId: evaluatorRunId,
      ...(ctx.diagnosticReplayEvidence ? { diagnosticReplay: ctx.diagnosticReplayEvidence } : {}),
    };

    // Delegate to the injected seeder — core peer runners do NOT call
    // task-creation directly (architecture-regression.test.ts enforces
    // this boundary; the plugin layer wires the actual store mutation).
    const repairTaskId = await this.invokeRepairTaskSeeder(evaluatorTaskId, evaluatorRunId, {
      repairPayload,
      inheritedDependencyTaskIds: inheritedDeps,
      inheritedChannel,
      inheritedPipelineMode,
      inheritedTimeoutMs,
      inheritedInputArtifactRefs,
      ownerEvidenceSelection,
    });
    if (repairTaskId === null) {
      return { kind: 'max_iterations_reached', detail: 'seed_failed' };
    }
    this.emitEvent('repair_task_seeded', evaluatorTaskId, {
      repairTaskId,
      repairIteration: repairPayload.repairIteration,
      sourceArtificerArtifactId,
    });
    return { kind: 'repair_seeded', taskId: repairTaskId };
  }

  // ── Optional hooks ──────────────────────────────────────────────────────────

  /**
   * Re-inject taskId if stripped by stripLineageFields (PRI-272 / ERR-008).
   * Only fill when absent via Object.hasOwn — present-but-falsy values
   * must reach validation and fail loud (Runtime Contract Rule 3).
   *
   * generatedAt override is handled by the base class — subclasses must call
   * super.postFetchTransform() to inherit it.
   */
  protected override postFetchTransform(taskId: string, untrustedOutput: unknown, _context: EvaluatorContext): void {
    super.postFetchTransform(taskId, untrustedOutput, _context);
    // Shared lineage echo gate (PRI-541). sourceArtificerArtifactId is
    // nullable (rule-plan candidates with no artificer predecessor): when
    // null there is no authoritative value, so only taskId is enforced.
    // This runs BEFORE checkLineageIntegrity, so a reconciled echo no longer
    // triggers the lineage_integrity_violation telemetry.
    const topFields = [{ field: 'taskId', authoritativeValue: taskId }];
    const traceFields = [] as { field: string; authoritativeValue: string }[];
    if (_context.sourceArtificerArtifactId !== null) {
      topFields.push({ field: 'sourceArtificerArtifactId', authoritativeValue: _context.sourceArtificerArtifactId });
      traceFields.push({ field: 'artificerArtifactId', authoritativeValue: _context.sourceArtificerArtifactId });
    }
    const correctedFields = reconcileLineageEcho(untrustedOutput, {
      topFields,
      ...(traceFields.length > 0 ? { trace: { traceField: 'sourceTrace', fields: traceFields } } : {}),
    });
    if (correctedFields.length > 0) {
      this.emitEvent('lineage_echo_corrected', taskId, { correctedFields });
    }
  }

  protected override emitSuccessTelemetry(taskId: string, output: EvaluatorOutputV1): void {
    this.emitEvent('decision_recorded', taskId, {
      evaluationDecision: output.evaluation.decision,
      evaluationScore: output.evaluation.score,
    });
  }

  /**
   * Check lineage strip contract after validation passes.
   * Validates sourceTrace.scribeArtifactId consistency (ERR-004, ERR-008).
   */
  protected override checkLineageIntegrity(taskId: string, output: EvaluatorOutputV1, _context: EvaluatorContext): void {
    // sourceTrace.artificerArtifactId must match sourceArtificerArtifactId
    if (output.sourceTrace.artificerArtifactId !== output.sourceArtificerArtifactId) {
      this.emitEvent('lineage_integrity_violation', taskId, {
        sourceArtificerArtifactId: output.sourceArtificerArtifactId,
        traceArtificerArtifactId: output.sourceTrace.artificerArtifactId,
        reason: 'sourceArtificerArtifactId_and_sourceTrace_artificerArtifactId_mismatch',
      });
    }
  }

  // ── PRI-426: adversarial sandbox replay ─────────────────────────────────────

  /**
   * Parse the Artificer artifact contentJson defensively (Runtime Contract
   * Rule 1/2/5). Returns null on any structural issue — the caller degrades.
   */
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private parseArtificerArtifact(
    contentJson: string,
  ): {
    readonly implementationCode: unknown;
    readonly goldenTraceCases: unknown;
    readonly ownerGoldenTraceCases: unknown;
    readonly affectedTools: unknown;
    readonly requiresContextVersion: unknown;
    readonly evidenceRefs: unknown;
  } | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(contentJson);
    } catch {
      return null;
    }
    if (!EvaluatorRunner.isRecord(parsed)) return null;
    return {
      implementationCode: parsed.implementationCode,
      goldenTraceCases: parsed.goldenTraceCases,
      ownerGoldenTraceCases: parsed.ownerGoldenTraceCases,
      affectedTools: parsed.affectedTools,
      requiresContextVersion: parsed.requiresContextVersion,
      evidenceRefs: parsed.evidenceRefs,
    };
  }

  /**
   * PRI-911A — WRITER IDENTITY BOUNDARY (I1+I3): the principle id this runner
   * may carry onto a rule artifact is the bearer artifact's
   * `sourcePrincipleId` COLUMN, and only when it is a canonical ledger UUID
   * (shape-gated by the single authority `canonicalLedgerPrincipleId`, plus a
   * ledger membership check when the host injected one).
   *
   * The lenient chain this replaces (column → content.principleId →
   * content.sourcePrincipleId → principleDraft.title) is exactly how the
   * philosopher's natural-language title became a durable identity in
   * `pi_artifacts.source_principle_id` (22 text-valued rows in the Phase 1
   * audit). A title is display data: it still lives in contentJson, where the
   * display surfaces' own lenient resolver reads it — dropping the fallback
   * here removes a WRITE path, not a read capability.
   *
   * Never re-add a content fallback (SPEC §6.2; writer inventory and the
   * before/after flow live in
   * `docs/audit/identity-writer-hardening.md`).
   */
  private resolveRuleSourcePrincipleId(
    record: { sourcePrincipleId?: string },
  ): { readonly ok: true; readonly principleId: string }
    | { readonly ok: false; readonly reason: IdentityStampFailureReason } {
    const raw = record.sourcePrincipleId;
    if (typeof raw !== 'string' || raw.trim() === '') {
      return { ok: false, reason: 'missing_identity' };
    }
    const principleId = canonicalLedgerPrincipleId(raw);
    if (principleId === null) {
      return { ok: false, reason: 'non_canonical_identity' };
    }
    if (this.ledgerIdentity) {
      // PRI-915: an unreadable ledger collapses hasPrinciple to `false`; that
      // answer is "cannot read", not drift. Availability is decided FIRST so a
      // transient outage surfaces as identity_source_unavailable.
      if (!this.ledgerIdentity.isAvailable()) {
        return { ok: false, reason: 'identity_source_unavailable' };
      }
      if (!this.ledgerIdentity.hasPrinciple(principleId)) {
        return { ok: false, reason: 'invalid_identity' };
      }
    }
    return { ok: true, principleId };
  }

  // ── RulePolicyV2 rule artifact assembly ─────────────────────────────────

  /**
   * Assemble and persist the declarative rule artifact. Executable RuleCode
   * assembly is retired: only a valid RulePolicyV2 Artificer artifact may
   * become a rule artifact.
   */
  // eslint-disable-next-line @typescript-eslint/max-params
  private async assembleRuleArtifact(
    output: EvaluatorOutputV2,
    taskId: string,
    runId: string,
    assemblyInput: RuleAssemblyInput,
    lineageArtifactIds: readonly string[],
  ): Promise<string | null> {
    if (!assemblyInput.artificerArtifact) {
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: 'no_artificer_artifact_in_context',
        nextAction: 'verify_buildContext_resolves_artificer_artifact',
      });
      return null;
    }

    const artificerRecord = parseArtificerArtifactRecord(assemblyInput.artificerArtifact);
    const policyArtifactForAssembly = artificerRecord === null ? { ok: false as const, errors: ['artificer record unavailable'] } : validateRulePolicyArtifactContent(artificerRecord);
    const writePolicyRuleArtifact = async (forwarded?: {
      readonly identityReceipt?: CandidateIdentityReceipt;
      readonly scribeArtifactId?: string;
      readonly dreamerArtifactId?: string;
      readonly sourcePrincipleId?: string;
    }): Promise<string | null> => {
      if (!policyArtifactForAssembly.ok) return null;
      const ruleArtifactId = `pi-rule-${taskId}-${runId}`;
      const nowIso = new Date().toISOString();
      const flattenedLineage = new Set(lineageArtifactIds);
      const pendingLineage = [...lineageArtifactIds];
      for (let depth = 0; depth < 8 && pendingLineage.length > 0; depth += 1) {
        const current = pendingLineage.splice(0, pendingLineage.length);
        for (const artifactId of current) {
          const lineageArtifact = await this.artifactStore.getArtifactById(artifactId);
          for (const upstreamId of lineageArtifact?.lineageArtifactIds ?? []) {
            if (!flattenedLineage.has(upstreamId)) {
              flattenedLineage.add(upstreamId);
              pendingLineage.push(upstreamId);
            }
          }
        }
      }
      if (forwarded?.scribeArtifactId) flattenedLineage.add(forwarded.scribeArtifactId);
      if (forwarded?.dreamerArtifactId) flattenedLineage.add(forwarded.dreamerArtifactId);
      const assembledContent = {
        ...policyArtifactForAssembly.content,
        ...(forwarded?.identityReceipt ? { identityResolution: forwarded.identityReceipt } : {}),
        ...(forwarded?.scribeArtifactId ? { sourceTrace: {
          scribeArtifactId: forwarded.scribeArtifactId,
          ...(forwarded.dreamerArtifactId ? { dreamerArtifactId: forwarded.dreamerArtifactId } : {}),
        } } : {}),
      };
      const validatedAssembly = validateRulePolicyArtifactContent(assembledContent);
      if (!validatedAssembly.ok) {
        this.emitEvent('rule_assembly_failed', taskId, {
          runId,
          reason: `policy_rule_artifact_identity_envelope_invalid: ${validatedAssembly.errors.join('; ')}`,
          nextAction: 'repair the policy artifact identity envelope before approval or activation',
        });
        return null;
      }
      try {
        await this.artifactStore.upsertArtifact({
          artifactId: ruleArtifactId,
          artifactKind: 'rule',
          sourceTaskId: taskId,
          sourcePrincipleId: forwarded?.sourcePrincipleId ?? validatedAssembly.content.rulePolicy.principleId,
          sourceRuleId: validatedAssembly.content.ruleId,
          lineageArtifactIds: [...flattenedLineage],
          validationStatus: 'validated',
          contentJson: JSON.stringify(validatedAssembly.content),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        return ruleArtifactId;
      } catch (error: unknown) {
        this.emitEvent('rule_assembly_failed', taskId, {
          runId,
          reason: `policy_rule_artifact_write_failed: ${error instanceof Error ? error.message : String(error)}`,
          nextAction: 'verify the artifact store write path; the policy was revalidated before assembly',
        });
        return null;
      }
    };
    if (policyArtifactForAssembly.ok && !this.ledgerIdentity?.resolveForCandidate) {
      return writePolicyRuleArtifact();
    }


    // P1 #7 (cross-package acceptance test discovery): resolve the scribe
    // principle artifact and carry forward its principle ID as
    // sourcePrincipleId on the rule artifact. Without this,
    // resolveActivationPrincipleId() in the activation boundary returns null for
    // rule artifacts, causing activateArtifact() to fail with
    // 'invalid_artifact'/'no_principle_id'. The rule artifact must carry lineage
    // to the principle it enforces.
    //
    // PRI-911A (I1+I3 writer boundary): carrying it forward is now a STAMP with
    // a verification obligation, not a text copy. An identity that cannot be
    // canonicalized is written as NULL and reported through
    // `identity_stamp_failed` (SPEC §6.4) — never guessed from display text.
    //
    // PRI-703 Phase 1: the same resolution deterministically forwards the
    // principle's intent contract onto the rule artifact (single author of the
    // rule's intent anchor = the scribe principle; the rule echoes it, it
    // never re-derives it — no second source of truth). Resolved BEFORE the
    // ruleContent build so the contract rides in the same contentJson write.
    let resolvedSourcePrincipleId: string | undefined;
    let identityStampReason: IdentityStampFailureReason | null = null;
    let forwardedIdentityReceipt: CandidateIdentityReceipt | undefined;
    let forwardedDreamerArtifactId: string | undefined;
    let forwardedScribeArtifactId: string | undefined;
    try {
      const principleBearerId = await this.resolvePrincipleBearerArtifact(output, taskId);
      if (principleBearerId) {
        const principleArtifact = await this.artifactStore.getArtifactById(principleBearerId);
        if (principleArtifact) {
          forwardedDreamerArtifactId = readDreamerArtifactIdFromScribeArtifact(principleArtifact.contentJson) ?? undefined;
          forwardedScribeArtifactId = principleArtifact.artifactId;
          if (this.ledgerIdentity?.resolveForCandidate) {
            const identity = await verifyArtifactCandidateIdentity(principleArtifact, {
              ledger: { resolveForCandidate: this.ledgerIdentity.resolveForCandidate },
              getArtifactById: id => this.artifactStore.getArtifactById(id),
              getTaskDiagnosticJson: async id => (await this.stateManager.getTask(id))?.diagnosticJson ?? null,
            });
            forwardedIdentityReceipt = {
              candidateId: identity.candidateId, basis: identity.basis, principleId: identity.principleId,
              ...(identity.bindingRevision !== undefined ? { bindingRevision: identity.bindingRevision } : {}),
              ...(identity.decisionId !== undefined ? { decisionId: identity.decisionId } : {}),
            };
          }
          const stamp = this.resolveRuleSourcePrincipleId(principleArtifact);
          if (stamp.ok) {
            resolvedSourcePrincipleId = stamp.principleId;
            this.emitEvent('identity_stamp_success', taskId, {
              runId,
              principleId: stamp.principleId,
              bearerArtifactId: principleBearerId,
            });
          } else {
            identityStampReason = stamp.reason;
          }
          let parsedPrincipleContent: unknown;
          try {
            parsedPrincipleContent = JSON.parse(principleArtifact.contentJson);
          } catch {
            parsedPrincipleContent = principleArtifact.contentJson;
          }
          const contract = extractIntentContract(parsedPrincipleContent);
          if (contract === null) {
            this.emitEvent('intent_contract_absent_on_principle', taskId, {
              principleArtifactId: principleBearerId,
              nextAction: 'pre_contract_scribe_artifact_backward_compatible',
            });
          }
        }
      }
    } catch (resolveErr) {
      // Fail this optional rule path explicitly below while preserving the
      // already-written principle artifact and prompt-channel fallback.
      this.emitEvent('rule_principle_id_resolve_failed', taskId, {
        runId,
        reason: resolveErr instanceof Error ? resolveErr.message : String(resolveErr),
        nextAction: 'verify_scribe_artifact_lineage',
      });
    }

    if (this.ledgerIdentity?.resolveForCandidate && !forwardedIdentityReceipt) {
      this.emitEvent('rule_assembly_failed', taskId, { runId, reason: 'candidate_identity_unavailable', nextAction: 'review_current_binding_and_revise_scribe' });
      return null;
    }
    if (identityStampReason !== null) {
      // I3 (SPEC §6.4): the bearer is there, but the identity it carries is not
      // a canonical ledger UUID. The writer refuses to GUESS — it writes the
      // rule with `source_principle_id` left NULL (the same design-legal state
      // as the 894 pre-existing NULL rows) and reports why.
      //
      // This deliberately does NOT abort rule assembly: PR #1856 established
      // that identity gaps are enforced at the PUBLICATION boundary (rule
      // preserved, no approval subject, no activation — see
      // `identity_binding_unverified`). Silently converting a wrong identity
      // into a lost candidate would widen this PR past the writer boundary.
      this.emitEvent('identity_stamp_failed', taskId, {
        runId,
        reason: identityStampReason,
        nextAction: 'verify_scribe_identity_stamp',
      });
    } else if (!resolvedSourcePrincipleId) {
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: 'sourcePrincipleId_unresolved',
        nextAction: 'verify_scribe_artifact_lineage_before_enqueuing_rule_approval',
      });
      return null;
    }

    if (policyArtifactForAssembly.ok) {
      return writePolicyRuleArtifact({
        ...(forwardedIdentityReceipt ? { identityReceipt: forwardedIdentityReceipt } : {}),
        ...(forwardedScribeArtifactId ? { scribeArtifactId: forwardedScribeArtifactId } : {}),
        ...(forwardedDreamerArtifactId ? { dreamerArtifactId: forwardedDreamerArtifactId } : {}),
        ...(resolvedSourcePrincipleId ? { sourcePrincipleId: resolvedSourcePrincipleId } : {}),
      });
    }

    this.emitEvent('rule_assembly_failed', taskId, {
      runId,
      reason: 'legacy_rulecode_not_executable',
      nextAction: 'regenerate the rule as a RulePolicyV2 artifact; historical implementationCode is read-only',
    });
    return null;
  }

  /**
   * Resolve the principle-bearing artifact that the evaluator should validate.
   *
   * Strategy 1: Use scribeArtifactId from sourceTrace (the Scribe artifact
   * carries principleDraft).
   * Strategy 2: Search lineage for principle-kind artifacts with principleDraft.
   * Strategy 3: No principle-bearing artifact found → telemetry, return null.
   *
   * Ambiguous candidates (more than 1) → fail loud with telemetry, return null.
   * Never silently pick the first candidate (ERR-018, ERR-019).
   */
  private async resolvePrincipleBearerArtifact(
    output: EvaluatorOutputV1,
    taskId: string,
  ): Promise<string | null> {
    // Strategy 1: Use scribeArtifactId from sourceTrace
    const scribeArtifactId = output.sourceTrace?.scribeArtifactId;
    if (typeof scribeArtifactId === 'string' && scribeArtifactId.trim() !== '') {
      const scribeArtifact = await this.artifactStore.getArtifactById(scribeArtifactId);
      if (scribeArtifact && scribeArtifact.artifactKind === 'principle') {
        return scribeArtifactId;
      }
      // Scribe artifact not found or wrong kind — fall through to lineage search
      this.emitEvent('scribe_artifact_not_principle', taskId, {
        scribeArtifactId,
        actualKind: scribeArtifact?.artifactKind ?? 'not_found',
      });
    }

    // Strategy 2: Search lineage for all principle-kind artifacts with principleDraft content
    const { ids: lineageArtifactIds } = await this.resolveLineageArtifactIds(taskId);
    const candidates: string[] = [];
    for (const lineageId of lineageArtifactIds) {
      const artifact = await this.artifactStore.getArtifactById(lineageId);
      if (!artifact) continue;
      if (artifact.artifactKind !== 'principle') continue;
      if (this.hasPrincipleDraftContent(artifact.contentJson)) {
        candidates.push(lineageId);
      }
    }

    // Strategy 2b: Transitive lineage search. The evaluator's direct dependency
    // is the artificer task; the scribe task (which carries the principleDraft)
    // is a transitive dependency (evaluator → artificer → scribe). When direct
    // lineage has no principle-bearing artifact, traverse one level deeper by
    // resolving each direct-lineage artifact's source task and searching ITS
    // dependencies. This is bounded to depth 2 to prevent unbounded traversal.
    if (candidates.length === 0 && lineageArtifactIds.length > 0) {
      const transitiveCandidates = await this.resolveTransitivePrincipleCandidates(taskId, lineageArtifactIds);
      candidates.push(...transitiveCandidates);
    }

    if (candidates.length === 1) {
      const [only] = candidates;
      return only ?? null;
    }

    if (candidates.length > 1) {
      // Ambiguous — fail loud, do NOT silently pick first (ERR-018)
      this.emitEvent('principle_bearer_ambiguous', taskId, {
        candidateArtifactIds: candidates,
        reason: 'multiple_principle_bearing_artifacts_in_lineage',
        nextAction: 'disambiguate_principle_source_or_fix_lineage',
      });
      return null;
    }

    // Strategy 3: No principle-bearing artifact found
    this.emitEvent('no_principle_bearer_found', taskId, {
      runId: output.taskId,
      scribeArtifactId: scribeArtifactId ?? 'not_provided',
      lineageCount: lineageArtifactIds.length,
      reason: 'no_principle_bearing_artifact_in_lineage',
      nextAction: 'verify_scribe_artifact_exists_and_has_principle_draft',
    });
    return null;
  }

  /**
   * Check if an artifact's contentJson contains principle-bearing content.
   * Uses Object.hasOwn (ERR-013) and runtime type checks (ERR-001, ERR-005).
   */
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private hasPrincipleDraftContent(contentJson: string): boolean {
    try {
      const parsed: unknown = JSON.parse(contentJson);
      if (!EvaluatorRunner.isRecord(parsed)) return false;
      // Check for principleDraft.title + principleDraft.statement
      if (Object.hasOwn(parsed, 'principleDraft')) {
        const draft = parsed.principleDraft;
        if (EvaluatorRunner.isRecord(draft)
          && Object.hasOwn(draft, 'title') && typeof draft.title === 'string' && draft.title.trim() !== ''
          && Object.hasOwn(draft, 'statement') && typeof draft.statement === 'string' && draft.statement.trim() !== '') {
          return true;
        }
      }
      // Check for principleId + text (alternative principle format)
      if (Object.hasOwn(parsed, 'principleId') && typeof parsed.principleId === 'string' && parsed.principleId.trim() !== ''
        && Object.hasOwn(parsed, 'text') && typeof parsed.text === 'string' && parsed.text.trim() !== '') {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private static isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  /**
   * Resolve principle-bearing artifacts from transitive lineage (depth 2).
   *
   * For each direct-lineage artifact, resolve its source task's dependencies
   * and search those artifacts for principle-kind artifacts with principleDraft
   * content. This handles the common case where the evaluator's direct
   * dependency is the artificer, and the scribe (principle-bearer) is a
   * transitive dependency (evaluator → artificer → scribe).
   *
   * Bounded to depth 2 to prevent unbounded traversal. Cycle-safe via the
   * visited set.
   */
  private async resolveTransitivePrincipleCandidates(
    evaluatorTaskId: string,
    directLineageArtifactIds: string[],
  ): Promise<string[]> {
    const candidates: string[] = [];
    const visited = new Set<string>([evaluatorTaskId]);

    for (const artifactId of directLineageArtifactIds) {
      if (visited.has(artifactId)) continue;
      visited.add(artifactId);

      const artifact = await this.artifactStore.getArtifactById(artifactId);
      if (!artifact) continue;

      // Resolve the source task's dependencies (one level deeper)
      const { ids: deeperLineageIds } = await this.resolveLineageArtifactIds(artifact.sourceTaskId);
      for (const deeperId of deeperLineageIds) {
        if (visited.has(deeperId)) continue;
        visited.add(deeperId);

        const deeperArtifact = await this.artifactStore.getArtifactById(deeperId);
        if (!deeperArtifact) continue;
        if (deeperArtifact.artifactKind !== 'principle') continue;
        if (this.hasPrincipleDraftContent(deeperArtifact.contentJson)) {
          candidates.push(deeperId);
        }
      }
    }

    return candidates;
  }
}
