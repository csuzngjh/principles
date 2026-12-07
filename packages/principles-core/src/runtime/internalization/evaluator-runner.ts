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
  EvaluatorAdversarialResult,
  AdversarialFailedCase,
  AdversarialCase,
} from './evaluator-output.js';
import { isEvaluatorOutputV2, MAX_FAILED_CASE_INPUT_LENGTH } from './evaluator-output.js';
// PRI-911A: the identity shape gate is the SAME authority the activation
// boundary uses (PR #1856) — never re-implement a UUID parser here.
import { canonicalLedgerPrincipleId } from '../activation/low-risk-writers.js';
// PRI-634 A2 (authority migration): gate necessity derives from the durable
// Artificer artifact, not from optional LLM output shape.
import { assessArtificerCodeBearing } from './artificer-code-bearing.js';
import type { TaskRecord } from '../task-status.js';
import { PDRuntimeError, type PDErrorCategory, isPDErrorCategory } from '../error-categories.js';
import { hydratePITaskRecord, createPITaskDiagnosticJson, mergePITaskMetadata, artificerRepairTaskId, parseLastValidatorErrors, isFreshForNextAttempt, type RepairPayload, type PITaskMetadata, type RunnerDecision, type RunnerCompletionIntent, type HumanReviewContext, type LastValidatorErrors } from './pitask-metadata.js';
import { resolveEvaluatorArtificerDependencyIdentity, verifyRepairTaskIdentity } from './repair-task-identity.js';
import {
  HUMAN_REVIEW_REASON,
  planOwnerVerdictOverrideResume,
  markOwnerResolutionApplied,
  computeArtifactContentHash,
  type OwnerOverrideResumePlan,
} from './owner-review.js';
import { EvaluatorPromptBuilder, deriveRequirementLedger, type PreviousEvaluationContext, type HostToolCatalogFacts } from './evaluator-prompt-builder.js';
import { resolveFormationContext } from './formation-context.js';
import type { FormationContext, FormationTaskView } from './formation-context.js';
import type { OwnerEvidenceSelection } from './evidence-readiness.js';
import type { ArtificerHostSemanticContext } from './artificer-prompt-builder.js';
import { reconcileLineageEcho, type InternalizationChannel, type PipelineTopologyMode, type ArtifactRef, type PITaskRecord } from './peer-runner-contracts.js';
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
import { extractExecutionConditions, extractIntentContract, type IntentContractV1 } from './intent-contract.js';
// PRI-426: single-round adversarial sandbox replay in succeedTask.
import { evaluateRefinerRuleHostGate, type RefinerRuleHostGateDeps } from './refiner-rulehost-gate.js';
import { attributionFromLayer, partitionV2OutOfScopeFailures, resolveRequiresContextVersionFromArtifact } from './rule-reliability-validation.js';
import { adversarialCasesToGoldenTrace, systemAdversarialCasesToGoldenTrace } from './adversarial-case.js';
import type { SystemAdversarialCase } from './adversarial-case.js';
import { buildGoldenTraceFromArtificer } from '../golden-trace.js';
import type { GoldenTrace, GoldenTraceCase } from '../golden-trace.js';
// PRI-485 Phase 6: auto-generate 5 v2 adversarial cases (unavailable/truncation/
// alias/path/combination) to defend against false-positive blocks.
import { generateV2ContextAdversarialCases, generateTargetEvidenceAdversarialMatrix, type TargetEvidenceMatrixSkippedDimension } from './v2-adversarial-cases.js';
import { deriveRuleCodeVerification } from './rulecode-verification-obligations.js';
import { SYNTHETIC_TRUSTED_PD_BINARY } from '../activation/recovery-control-surfaces.js';
import { extractFileHeaderPatchTargets } from './rule-host-input-builder.js';
import { canonicalizeToolKind, validateRuleContextV2 } from './rule-context-v2.js';
import { validateRulePolicyArtifactContent } from './rule-policy/policy-artifact.js';
import type { ToolSemanticMappingV1 } from './tool-semantic-registry.js';

/** PRI-741: length of the shared case-insensitive prefix of two tool names. */
function commonPrefixLength(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i += 1;
  return i;
}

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
 * PRI-634: resolve a golden-trace case's target path across the host tool
 * schemas actually observed on real chains.
 *
 * Golden-trace params are echoed verbatim from the host trajectory
 * (behavior-example-pack-assembler `params: parsedParams`), so the field name
 * follows whatever the host tool used — the dominant write-tool schema spells
 * it `file_path` (OpenClaw / Claude Code), while PRI-485's v2 generator only
 * read `path`. Reading a single spelling made v2 auto-generation structurally
 * unreachable: the merged adversarial set stayed empty, the deterministic gate
 * never ran, and an LLM-declared `adversarialResult.passed = true` silently
 * stood in for a real replay (chain 48371236).
 *
 * Returns null when neither spelling yields a non-empty string.
 */
function resolveCasePathParam(params: unknown): string | null {
  if (!isRecordValue(params)) return null;
  for (const key of ['path', 'file_path']) {
    const raw = params[key];
    if (typeof raw === 'string' && raw.trim() !== '') return raw;
  }
  return null;
}

/**
 * Resolve the ONE target usable for system evidence-probe construction. Direct
 * path params win because they are the action schema's structured target. A
 * host-declared native file-header patch may supply its single lexical target
 * through the same core projection the Codex production design-gate context
 * uses; the format is never guessed from the tool name or payload text, and a
 * multi-file or malformed patch has no single probe target and returns null.
 */
function resolveCaseTemplateTargetParam(params: unknown, fileHeaderPatchDeclared: boolean): string | null {
  const direct = resolveCasePathParam(params);
  if (direct !== null || !isRecordValue(params) || !fileHeaderPatchDeclared) return direct;
  const patchTargets = extractFileHeaderPatchTargets(params);
  return patchTargets?.length === 1 ? patchTargets[0] ?? null : null;
}

/**
 * PRI-634 PR-A (SPEC §16): first duplicated real trace case ID in the merged
 * replay set, or null. System sentinels (`__*__`) are not real trace identity
 * — callers pass only merged golden-trace cases, which by construction carry
 * no sentinels — so no sentinel exclusion is applied here.
 */
function findDuplicateRealCaseId(cases: readonly { readonly caseId: string }[]): string | null {
  const seen = new Set<string>();
  for (const traceCase of cases) {
    if (seen.has(traceCase.caseId)) return traceCase.caseId;
    seen.add(traceCase.caseId);
  }
  return null;
}

/**
 * PRI-634 PR-A (review P1 2026-09-02): the `__*__` namespace is RESERVED for
 * sandbox system sentinels (__compile__ / __return_shape__ / …). The
 * GoldenTrace schema only requires a non-empty string, so an
 * Artificer/LLM-supplied real case could legally collide with a sentinel and
 * be mis-partitioned as a system failure by every downstream reader. Real
 * cases must not enter the reserved namespace — enforced pre-sandbox.
 */
const RESERVED_SYSTEM_CASE_ID = /^__.*__$/;

function findReservedSystemCaseId(cases: readonly { readonly caseId: string }[]): string | null {
  for (const traceCase of cases) {
    if (RESERVED_SYSTEM_CASE_ID.test(traceCase.caseId)) return traceCase.caseId;
  }
  return null;
}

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
  readonly gateDeps?: RefinerRuleHostGateDeps;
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
  private readonly gateDeps: RefinerRuleHostGateDeps | null;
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
    this.gateDeps = options.gateDeps ?? null;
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
    if (context.scribeArtifact !== null) {
      let scribe: unknown;
      try { scribe = JSON.parse(context.scribeArtifact); } catch { throw new PDRuntimeError('input_invalid', 'scribe_artifact_unparseable'); }
      let material = deriveRuleCodeVerification(scribe, [], this.hostSemanticContext?.tools ?? []);
      if (material.required.length > 0 && material.unavailable.length === 0) {
        const ownerCases = context.artificerArtifact === null ? undefined
          : this.parseArtificerArtifact(context.artificerArtifact)?.ownerGoldenTraceCases;
        const ownerBuild = Array.isArray(ownerCases) ? buildGoldenTraceFromArtificer({ cases: ownerCases }) : undefined;
        if (!ownerBuild?.ok) material.unavailable.push('owner_verification_cases_unavailable');
        else if (ownerBuild.trace.cases.some((entry) => entry.ruleContext !== undefined && !validateRuleContextV2(entry.ruleContext).valid)) {
          material.unavailable.push('historical_fact_invalid');
        } else material = deriveRuleCodeVerification(scribe, ownerBuild.trace.cases, this.hostSemanticContext?.tools ?? []);
      }
      if (material.unavailable.length > 0) {
        this.emitEvent('adversarial_replay_skipped', taskId, { reason: 'required_fact_verification_unavailable', required: material.required,
          executed: 0, passed: 0, failed: 0, unavailable: material.unavailable, nextAction: 'restore_supported_valid_fact_contract_before_model_request' });
        throw new PDRuntimeError('input_invalid', `required_fact_verification_unavailable:${material.unavailable.join(',')}`);
      }
    }
    // Single-stage evaluation is the only path — the two-stage
    // progressive_evaluator branch was retired with PRI-819 R-06.
    const { message, systemPrompt } = await this.buildEvaluatorPrompt(taskId, context);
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

    // Trust-boundary: validator is an injected dependency returning `string | undefined`
    // for errorCategory. We must not `as`-cast; validate at runtime (ERR-001, ERR-005).
    const rawCategory = result.errorCategory;
    let errorCategory: PDErrorCategory | undefined;
    if (rawCategory == null) {
      errorCategory = undefined;
    } else if (isPDErrorCategory(rawCategory)) {
      errorCategory = rawCategory;
    } else {
      // Invalid errorCategory from validator — fail loud, do not pass through
      return {
        valid: false,
        errors: [...result.errors, `invalid errorCategory: ${rawCategory}`],
        errorCategory: 'output_invalid',
      };
    }

    return {
      valid: result.valid,
      errors: result.errors,
      errorCategory,
    };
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

    // ── PRI-426: single-round adversarial sandbox replay ──
    // PRI-634 A2 (authority migration): gate necessity is decided by the
    // DURABLE Artificer artifact — assessArtificerCodeBearing() mirrors
    // assembleRuleArtifact()'s static preconditions exactly — never by
    // whether the LLM happened to emit optional V2 fields
    // (isEvaluatorOutputV2). A V2-shaped output over a non-code-bearing
    // Artificer keeps the legacy behavior (attempt replay, degrade with
    // telemetry) so the old path stays observable.
    //
    // PRI-423 contract: adversarialCasesToGoldenTrace yields an all-negative
    // trace. We MUST merge ≥1 positive case from the Artificer golden trace
    // before replaying, otherwise the merged trace fails validateGoldenTrace.
    //
    // The replay itself never throws into the caller — a sandbox/gate failure
    // degrades to adversarialResult.passed=false with a structured reason
    // (ERR-018). The principle artifact is already persisted, so
    // prompt-channel fallback remains available regardless of replay outcome
    // (PRD Decision 11d §h). The ONE deliberate exception is the R2 wiring
    // guard below: a code-bearing artifact without gateDeps fails loud
    // (capability_missing, permanent) instead of succeeding un-gated.
    let finalOutput: EvaluatorOutputV1 = output;
    const artificerRecordForPolicy = context.artificerArtifact ? parseArtificerArtifactRecord(context.artificerArtifact) : null;
    const policyArtifact = artificerRecordForPolicy === null ? null : validateRulePolicyArtifactContent(artificerRecordForPolicy);
    const policyArtifactOk = policyArtifact?.ok === true;
    if (policyArtifactOk) finalOutput = withoutAdversarialResult(finalOutput);

    // PRI-634 R4 (P1 provenance): diagnostic replay evidence is an
    // EXECUTION-TIME authoritative fact — set only when the deterministic
    // replay actually ran in THIS succeedTask invocation (see needs_revision
    // branch below). It is never derived from the LLM-supplied optional
    // `adversarialResult` field on the evaluator output, which a V2-shaped
    // output can carry without any sandbox ever running. Passing the fact
    // explicitly through applyEvaluatorDecisionEffects → maybeSeedArtificerRepair
    // keeps provenance structural rather than inferred.
    let diagnosticReplayEvidence: { ran: true; passed: boolean; failedCaseCount: number } | undefined;
    let ownerStampRecoveryRequired = false;

    const gateAssessment = assessArtificerCodeBearing(context.artificerArtifact);
    const outputWantsGate = !policyArtifactOk && isEvaluatorOutputV2(output);
    const evaluatorDecision = output.evaluation.decision;

    if (evaluatorDecision !== 'approved') {
      // PRI-634 R3: For code-bearing artifacts with needs_revision (not
      // rejected), run the adversarial replay as DIAGNOSTIC evidence only.
      // The replay result is recorded in the artifact but does NOT override
      // the evaluator verdict — semantic review and deterministic replay
      // are complementary evidence sources, not a parent-child authority
      // chain (PRI-629 review 2026-08-31).
      //
      // PRI-634 R4 (review 2026-08-31 P1-1): the diagnostic replay MUST
      // actually run here. executeDeterministicReplay is the verdict-agnostic
      // core — runAdversarialReplay short-circuits on decision !== 'approved'
      // and would silently skip, making this branch a no-op.
      const wantsGate = gateAssessment.codeBearing || outputWantsGate;
      if (evaluatorDecision === 'needs_revision' && wantsGate) {
        if (this.gateDeps) {
          let replaySucceeded = false;
          try {
            const replayOutcome = await this.executeDeterministicReplay(output, taskId, runId, context);
            if (replayOutcome.updatedOutput) {
              finalOutput = replayOutcome.updatedOutput;
              // Execution-time provenance: executeDeterministicReplay wrote
              // this adversarialResult in THIS invocation — record it as the
              // authoritative diagnostic evidence for the repair round.
              // Read from replayOutcome directly (which is EvaluatorOutputV2)
              // rather than finalOutput (which is typed as EvaluatorOutputV1).
              const replayAr = replayOutcome.updatedOutput.adversarialResult;
              if (replayAr) {
                diagnosticReplayEvidence = {
                  ran: true,
                  passed: replayAr.passed === true,
                  failedCaseCount: Array.isArray(replayAr.failedCases) ? replayAr.failedCases.length : 0,
                };
              }
              await this.stateManager.updateRunOutput(runId, JSON.stringify(finalOutput));
              try {
                // Re-persist with the canonical envelope (same as the
                // approved-path re-persist below) — the replay carries the
                // deterministic evidence that downstream consumers read.
                await this.artifactStore.upsertArtifact({
                  artifactId,
                  artifactKind: 'principle',
                  sourceTaskId: taskId,
                  lineageArtifactIds,
                  validationStatus: 'pending',
                  contentJson: JSON.stringify(finalOutput),
                  createdAt: now,
                  updatedAt: new Date().toISOString(),
                });
              } catch { /* best-effort persist */ }
              const v2 = finalOutput as { adversarialResult?: { passed?: boolean } };
              replaySucceeded = v2.adversarialResult?.passed === true;
            }
          } catch (replayError) {
            this.emitEvent('adversarial_replay_error', taskId, {
              runId,
              reason: replayError instanceof Error ? replayError.message : String(replayError),
            });
          }
          if (replaySucceeded) {
            this.emitEvent('adversarial_replay_diagnostic_passed', taskId, {
              runId,
              reason: 'diagnostic_replay_passed_despite_needs_revision',
              nextAction: 'repair_loop_continues_with_replay_evidence',
            });
          } else {
            this.emitEvent('adversarial_replay_diagnostic_failed', taskId, {
              runId,
              reason: 'diagnostic_replay_ran_but_did_not_fully_pass',
              nextAction: 'repair_loop_or_next_review_round',
            });
          }
        } else {
          // needs_revision is not a rule-assembly terminal: missing gateDeps
          // only costs the diagnostic evidence, never the verdict. Keep
          // observable (A3) but do not fail-loud (R2's fail-loud is scoped to
          // the approved binding path where success would otherwise be a lie).
          this.emitEvent('adversarial_replay_skipped', taskId, {
            runId,
            reason: 'gate_deps_not_injected',
            nextAction: 'wire_gateDeps_createProductionGateDeps_into_evaluator_runner_assembly',
          });
        }
      } else if (wantsGate) {
        this.emitEvent('adversarial_replay_skipped', taskId, {
          runId,
          reason: 'evaluation_not_approved',
          nextAction: 'repair_loop_or_next_review_round',
        });
      }
    } else if (!this.gateDeps) {
      const taskChannel = hydratePITaskRecord(task)?.channel;
      const sourceArtificer = context.artificerArtifact
        ? this.parseArtificerArtifact(context.artificerArtifact)
        : null;
      const promptHasUnstampedV2Code = taskChannel === 'prompt'
        && sourceArtificer?.requiresContextVersion === 2
        && !Array.isArray(sourceArtificer.ownerGoldenTraceCases);
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'gate_deps_not_injected',
        nextAction: 'wire_gateDeps_createProductionGateDeps_into_evaluator_runner_assembly',
      });
      if (promptHasUnstampedV2Code) {
        // An accidental prompt-channel V2 artifact is not a RuleCode request.
        // Keep the ordinary prompt verdict, but drop any model-shaped replay
        // claim so it cannot be mistaken for executed gate evidence.
        finalOutput = withoutAdversarialResult(finalOutput);
        await this.stateManager.updateRunOutput(runId, JSON.stringify(finalOutput));
        try {
          await this.artifactStore.upsertArtifact({
            artifactId,
            artifactKind: 'principle',
            sourceTaskId: taskId,
            lineageArtifactIds,
            validationStatus: 'pending',
            contentJson: JSON.stringify(finalOutput),
            createdAt: now,
            updatedAt: new Date().toISOString(),
          });
        } catch (persistErr) {
          this.emitEvent('adversarial_result_persist_failed', taskId, {
            runId,
            errorMessage: persistErr instanceof Error ? persistErr.message : String(persistErr),
          });
        }
        this.emitEvent('prompt_code_artifact_ignored', taskId, {
          runId,
          sourceArtificerArtifactId: context.sourceArtificerArtifactId,
          reason: 'owner_golden_trace_stamp_missing',
          nextAction: 'prompt_channel_does_not_create_rulecode_without_an_explicit_code_tool_hook_request',
        });
      } else if (gateAssessment.codeBearing) {
        // PRI-634 R2 (wiring regression guard): a code-bearing Artificer
        // artifact REQUIRES the deterministic gate. Proceeding would yield
        // succeeded + adversarialResult=null — the exact state that broke
        // chain 48371236. capability_missing is a permanent error: the task
        // fails loud (markTaskFailed) instead of retry-burning LLM budget —
        // a missing gateDeps is an assembly defect, not a transient fault.
        return this.retryOrFail({
          taskId,
          task,
          errorCategory: 'capability_missing',
          failureReason: `PRI-634 R2: Artificer artifact ${context.sourceArtificerArtifactId ?? '(unknown)'} is code-bearing but EvaluatorRunner was assembled without gateDeps — deterministic adversarial replay cannot run. Fix: inject gateDeps: createProductionGateDeps() into the EvaluatorRunner assembly.`,
        });
      }
    } else if (gateAssessment.codeBearing || outputWantsGate) {
      const replayOutcome = await this.runAdversarialReplay(output, taskId, runId, context);
      if (replayOutcome.updatedOutput) {
        finalOutput = replayOutcome.updatedOutput;
        await this.stateManager.updateRunOutput(runId, JSON.stringify(finalOutput));
        // PRI-758: capture execution-time replay provenance on the approved
        // path too — the approved+failed routing below forwards it into the
        // repair payload (same provenance discipline as the needs_revision
        // diagnostic branch at the top of this function).
        const approvedReplayAr = replayOutcome.updatedOutput.adversarialResult;
        if (approvedReplayAr) {
          diagnosticReplayEvidence = {
            ran: true,
            passed: approvedReplayAr.passed === true,
            failedCaseCount: Array.isArray(approvedReplayAr.failedCases) ? approvedReplayAr.failedCases.length : 0,
          };
        }
        // Re-persist the artifact with the populated adversarialResult so
        // downstream readers (Phase 6 assembly, orchestrator retry) see it.
        try {
          await this.artifactStore.upsertArtifact({
            artifactId,
            artifactKind: 'principle',
            sourceTaskId: taskId,
            lineageArtifactIds,
            validationStatus: 'pending',
            contentJson: JSON.stringify(finalOutput),
            createdAt: now,
            updatedAt: new Date().toISOString(),
          });
        } catch (replayPersistErr) {
          // Non-fatal: the principle artifact is already written. Log and
          // continue — adversarialResult is still on finalOutput in memory.
          this.emitEvent('adversarial_result_persist_failed', taskId, {
            runId,
            errorMessage: replayPersistErr instanceof Error ? replayPersistErr.message : String(replayPersistErr),
          });
        }
      } else if (gateAssessment.codeBearing) {
        const missingOwnerStamp = replayOutcome.skipReason === 'owner_golden_trace_stamp_missing_or_invalid';
        const taskChannel = hydratePITaskRecord(task)?.channel;
        if (missingOwnerStamp && taskChannel === 'prompt') {
          // Prompt-channel artifacts are not eligible to create RuleCode.
          // Preserve the ordinary prompt result, but discard any model-shaped
          // replay claim so it cannot masquerade as executed gate evidence.
          finalOutput = withoutAdversarialResult(finalOutput);
          await this.stateManager.updateRunOutput(runId, JSON.stringify(finalOutput));
          try {
            await this.artifactStore.upsertArtifact({
              artifactId,
              artifactKind: 'principle',
              sourceTaskId: taskId,
              lineageArtifactIds,
              validationStatus: 'pending',
              contentJson: JSON.stringify(finalOutput),
              createdAt: now,
              updatedAt: new Date().toISOString(),
            });
          } catch (persistErr) {
            this.emitEvent('adversarial_result_persist_failed', taskId, {
              runId,
              errorMessage: persistErr instanceof Error ? persistErr.message : String(persistErr),
            });
          }
          this.emitEvent('adversarial_replay_skipped', taskId, {
            runId,
            reason: replayOutcome.skipReason,
            channel: 'prompt',
            nextAction: 'prompt_channel_result_kept_without_rulecode_eligibility',
          });
        } else if (missingOwnerStamp && this.isRepairLoopEnabled()) {
          // Missing system-owned provenance is recoverable through the existing
          // bounded Artificer repair loop. Do not fabricate a gate result.
          ownerStampRecoveryRequired = true;
          finalOutput = withoutAdversarialResult(finalOutput);
          await this.stateManager.updateRunOutput(runId, JSON.stringify(finalOutput));
          try {
            await this.artifactStore.upsertArtifact({
              artifactId,
              artifactKind: 'principle',
              sourceTaskId: taskId,
              lineageArtifactIds,
              validationStatus: 'pending',
              contentJson: JSON.stringify(finalOutput),
              createdAt: now,
              updatedAt: new Date().toISOString(),
            });
          } catch (persistErr) {
            this.emitEvent('adversarial_result_persist_failed', taskId, {
              runId,
              errorMessage: persistErr instanceof Error ? persistErr.message : String(persistErr),
            });
          }
          this.emitEvent('artificer_owner_stamp_repair_required', taskId, {
            runId,
            sourceArtificerArtifactId: context.sourceArtificerArtifactId,
            nextAction: 'regenerate_artificer_from_current_validated_owner_behavior_example_pack',
          });
        } else {
        // ── PRI-634 R3 (terminal-state invariant) ──
        // A code-bearing Artificer artifact that reached `approved` MUST leave
        // this block carrying an adversarialResult. Anything else reproduces
        // the chain-48371236 terminal state — approved with the deterministic
        // gate never executed, adversarialResult=null, and therefore no
        // pi-rule-* downstream — regardless of WHICH cause prevented the
        // replay (zero adversarial cases, no positive case, unparseable
        // artifact, conversion drift…). Telemetry is not recovery: a task that
        // ends `succeeded` here is indistinguishable from the original defect.
        //
        // errorCategory is `input_invalid` (already listed in
        // permanentErrorCategories) rather than `capability_missing`: the gate
        // IS wired correctly (R2 owns the wiring case) — the upstream
        // Artificer content simply cannot be turned into gate input. Permanent
        // because retrying the LLM cannot make the Artificer emit the missing
        // affectedTools / positive-case path.
        const recoveryAction = replayOutcome.skipReason?.startsWith('template_derivation_failed:')
          ? 'have the Artificer emit a complete positive write-kind golden-trace case with a string path or file_path; required templates cannot be replaced by LLM adversarialCases.'
          : 'have the Artificer emit affectedTools plus at least one positive golden-trace case carrying a path, or supply LLM adversarialCases.';
        return this.retryOrFail({
          taskId,
          task,
          errorCategory: 'input_invalid',
          failureReason: `PRI-634 R3: Artificer artifact ${context.sourceArtificerArtifactId ?? '(unknown)'} is code-bearing and the evaluator approved it, but the deterministic adversarial replay did not run (reason: ${replayOutcome.skipReason ?? 'unknown'}). Refusing to report succeeded with adversarialResult=null — that is the chain-48371236 terminal state. Fix: ${recoveryAction}`,
        });
        }
      }
    }

    // ── Round-2 R2 (Owner 指令 2026-09-08): 出界处置先于 intent 落库派生 ──
    // deriveGovernanceEffect 只读 durable 事实 (重放已 updateRunOutput 持久化
    // 的 adversarialResult + durable artificer 工件 + durable repair 轮次)，
    // 不依赖任何瞬时变量。派生结果随 intent 持久化 —— fresh 与 resume 由同
    // 一 durable 判据得到同一处置，重启不改变已选定的治理动作 (R2 复现的
    // 治理漂移断点)。
    const sourceArtificerArtifactIdForGovernance = context.sourceArtificerArtifactId
      ?? finalOutput.sourceArtificerArtifactId
      ?? null;
    const governanceEffect = await this.deriveGovernanceEffect(taskId, {
      output: finalOutput,
      sourceArtificerArtifactId: sourceArtificerArtifactIdForGovernance,
      diagnosticReplayEvidence,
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
   * PRI-703 Phase 2: extract failed replay caseIds from the evaluator output.
   * Trust-boundary (rc-1/rc-4): adversarialResult.failedCases is untrusted
   * artifact content — validate each element's caseId shape; malformed entries
   * are skipped (they cannot inform scoping decisions).
   */
  private static extractFailedCases(output: EvaluatorOutputV1): readonly { caseId: string; expectedDecision?: string }[] {
    // rc-1/rc-2 (ERR-001): adversarialResult.failedCases is untrusted
    // artifact content — narrow via the class's isRecord/Array guards, no `as`.
    // Round-2 R1: extract the sandbox-carried expectedDecision per case for
    // the oracle-consistency check in partitionV2OutOfScopeFailures. The
    // stored value is only ever COMPARED against the compile-time template
    // oracle — it is never the classification source of truth.
    if (!EvaluatorRunner.isRecord(output)) return [];
    const {adversarialResult} = output;
    if (!EvaluatorRunner.isRecord(adversarialResult)) return [];
    const {failedCases} = adversarialResult;
    if (!Array.isArray(failedCases)) return [];
    const extracted: { caseId: string; expectedDecision?: string }[] = [];
    for (const entry of failedCases) {
      if (!EvaluatorRunner.isRecord(entry)) continue;
      const {caseId} = entry;
      if (typeof caseId !== 'string' || caseId.trim() === '') continue;
      const {expectedDecision} = entry;
      extracted.push(
        typeof expectedDecision === 'string' && expectedDecision.trim() !== ''
          ? { caseId, expectedDecision }
          : { caseId },
      );
    }
    return extracted;
  }

  /**
   * PRI-703 Phase 2: resolve the rule's requiresContextVersion from the
   * DURABLE artificer artifact (never from the LLM-forgible evaluator copy).
   * Three-way result (see resolveRequiresContextVersionFromArtifact):
   *   2 / undefined → resolved (v2 / v1) — the scope partition MUST run;
   *   null → unresolvable (attribution stays inconclusive — fail-open to the
   *          existing repair path, never blocks the loop on a read error).
   *
   * 评审 P1 修正：key-absent on a PARSED artifact is deterministically v1
   * (artificer schema only ever writes literal 2) and must reach the
   * partition — collapsing it into null made the out-of-scope routing
   * unreachable in production for exactly its target population (v1 rules).
   */
  private async resolveRequiresContextVersion(
    artificerArtifactId: string,
    taskId: string,
  ): Promise<number | undefined | null> {
    try {
      const artifact = await this.artifactStore.getArtifactById(artificerArtifactId);
      if (!artifact) return null;
      return resolveRequiresContextVersionFromArtifact(artifact.contentJson);
    } catch (err) {
      this.emitEvent('attribution_scope_resolve_failed', taskId, {
        artificerArtifactId,
        reason: err instanceof Error ? err.message : String(err),
        nextAction: 'verify_artifact_store_read_for_failure_attribution',
      });
      return null;
    }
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
      sourceArtificerArtifactId: string | null;
      diagnosticReplayEvidence?: { ran: true; passed: boolean; failedCaseCount: number } | undefined;
      /** PRI-843: whether formation evidence was actually injected into the prompt. */
      formationContextPresent: boolean;
    },
  ): Promise<{ selectedEffect?: 'needs_human_review'; effectReasonCode?: string } | undefined> {
    // ── PRI-843: Principle↔Pain mismatch → Owner review ──
    // A mismatch finding is a PRINCIPLE-level question. The only machine exit
    // below is the artificer repair loop, which can only regenerate the RULE —
    // seeding it on a principle-level demand is the structural death loop the
    // SPEC forbids (same shape as PRI-703's evaluator_test_out_of_scope), and
    // `requiredChanges` may not carry it either. Route to Owner review
    // instead, mirroring that precedent. Honored only when formation evidence
    // was actually injected: without it the model has no pain evidence to
    // cite, so a marker would be hallucination, not signal.
    if (ctx.formationContextPresent && hasPrinciplePainMismatchFinding(ctx.output)) {
      this.emitEvent('governance_effect_principle_pain_mismatch_selected', evaluatorTaskId, {
        nextAction: 'owner_decision_required_principle_pain_mismatch',
      });
      return {
        selectedEffect: 'needs_human_review',
        effectReasonCode: HUMAN_REVIEW_REASON.principlePainMismatch,
      };
    }
    if (ctx.output.evaluation?.decision !== 'needs_revision') return undefined;
    if (!this.isRepairLoopEnabled()) return undefined;

    // P1 provenance: fresh 要求 ran:true;resume 无 live 重放时等价判据为
    // durable adversarialResult 形态 (passed:false + failedCases>0)。
    const freshReplayFailed = ctx.diagnosticReplayEvidence?.ran === true && ctx.diagnosticReplayEvidence.passed === false;
    let durableReplayFailed = false;
    if (EvaluatorRunner.isRecord(ctx.output)) {
      const {adversarialResult} = ctx.output;
      if (EvaluatorRunner.isRecord(adversarialResult)) {
        const {passed} = adversarialResult;
        const {failedCases} = adversarialResult;
        durableReplayFailed = passed === false && Array.isArray(failedCases) && failedCases.length > 0;
      }
    }
    if (!freshReplayFailed && !durableReplayFailed) return undefined;

    const failedCases = EvaluatorRunner.extractFailedCases(ctx.output);
    if (failedCases.length === 0) return undefined;
    const requiresContextVersion = ctx.sourceArtificerArtifactId
      ? await this.resolveRequiresContextVersion(ctx.sourceArtificerArtifactId, evaluatorTaskId)
      : null;
    if (requiresContextVersion === null) return undefined;

    const partition = partitionV2OutOfScopeFailures({
      requiresContextVersion: requiresContextVersion === 2 ? 2 : undefined,
      failedCases,
    });
    if (partition.isPureOutOfScope) {
      this.emitEvent('governance_effect_out_of_scope_selected', evaluatorTaskId, {
        outOfScopeCaseIds: [...partition.outOfScope],
        nextAction: 'selected_effect_needs_human_review_evaluator_test_out_of_scope',
      });
      return {
        selectedEffect: 'needs_human_review',
        effectReasonCode: 'evaluator_test_out_of_scope',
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

    // ── PRI-703 Phase 2 (Owner decision 2026-09-07): deterministic failure
    // attribution BEFORE seeding a repair round. "测试失败 → 继续改 Rule" is
    // the wrong default; a needs_revision whose replay failures are ALL
    // v2-context template cases judging a v1 (action-only) rule is a
    // TEST-SCOPE problem (FAILED_TEST attribution): the v1 channel
    // structurally cannot express context semantics, so no rule repair can
    // ever satisfy those cases (Episode 001's 18/18 death-loop). Route to
    // owner review with the channel-limitation signal instead of seeding a
    // doomed repair round.
    // Provenance: adversarialResult on the output here was written by
    // executeDeterministicReplay in THIS invocation (diagnosticReplayEvidence
    // ran:true) or absent — never LLM-forged (the pre-replay LLM copy was
    // replaced before the effects phase).
    //
    // 混合场景 (in-scope ⊕ out-of-scope 并存): 修复任务照常 seed (有真实
    // Rule 缺陷可修),但归因上下文随 RepairPayload 流动,让修复 LLM 知道
    // 哪些 case 是通道限制 (不得尝试满足) — "哪里失败/为什么/改哪里" 三问
    // 在载荷层可回答 (PRI-705)。
    let repairAttribution: RepairPayload['failureAttribution'] | undefined;
    // Round-2 R2: 出界处置以持久化的 completion intent 为权威。fresh 路径在
    // recordCompletionOrThrow 之前已由 deriveGovernanceEffect 写入
    // selectedEffect='needs_human_review' —— 同一 durable 依据 (R1 oracle 校验
    // 的 partition) 派生; resume 路径经 recoverIntentOutput 后重读本 intent,
    // 无需重算也无需任何瞬时变量。瞬时 evidence 门只作 fresh 快路径与
    // 派生时的 provenance 校验, 不再是出界判定的唯一载体 (R2 漂移断点)。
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
    if (ctx.diagnosticReplayEvidence?.ran === true && ctx.diagnosticReplayEvidence.passed === false) {
      const failedCases = EvaluatorRunner.extractFailedCases(output);
      if (failedCases.length > 0) {
        const sourceArtificerArtifactIdForScope = ctx.sourceArtificerArtifactId ?? output.sourceArtificerArtifactId;
        const requiresContextVersion = sourceArtificerArtifactIdForScope
          ? await this.resolveRequiresContextVersion(sourceArtificerArtifactIdForScope, evaluatorTaskId)
          : null;
        if (requiresContextVersion !== null) {
          const partition = partitionV2OutOfScopeFailures({
            requiresContextVersion: requiresContextVersion === 2 ? 2 : undefined,
            failedCases,
          });
          if (partition.isPureOutOfScope) {
            this.emitEvent('repair_loop_test_out_of_scope', evaluatorTaskId, {
              runId: evaluatorRunId,
              attribution: attributionFromLayer('test'),
              outOfScopeCaseIds: [...partition.outOfScope],
              failedCaseCount: ctx.diagnosticReplayEvidence.failedCaseCount,
              reason: 'all_replay_failures_are_v2_context_cases_judging_a_v1_rule',
              nextAction: 'owner_decision_required_channel_upgrade_or_principle_revision',
            });
            return { kind: 'max_iterations_reached', detail: 'test_out_of_scope' };
          }
          if (partition.outOfScope.length > 0) {
            repairAttribution = {
              attribution: attributionFromLayer('rule'),
              outOfScopeCaseIds: [...partition.outOfScope],
              reason: `replay failures mix real rule defects (in-scope cases: ${partition.inScope.join(', ')}) with test-scope v2-context cases (${partition.outOfScope.join(', ')}) that the v1 action-only channel structurally cannot express — do NOT attempt to satisfy the out-of-scope cases`,
            };
          }
        }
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
      ...(repairAttribution !== undefined ? { failureAttribution: repairAttribution } : {}),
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
   * Run a single-round adversarial sandbox replay (PRD Decision 11d).
   * PRI-634 A2/R1: the `output` is accepted in V1 shape too — a code-bearing
   * Artificer artifact requires the gate regardless of whether the evaluator
   * LLM emitted optional V2 fields. Only V2-shaped outputs can contribute
   * LLM-supplied adversarialCases (checked via isEvaluatorOutputV2 below).
   * Pure orchestration of pure functions:
   *   1. Skip if passive review failed (decision !== 'approved' is the LLM's
   *      short-circuit signal — no code to defend). Now observable (R9).
   *   2. Convert adversarialCases → GoldenTrace (all negative, PRI-423).
   *   3. Merge ≥1 positive case from the Artificer golden trace. If the
   *      artificer artifact has no goldenTraceCases (V1 mismatch), degrade:
   *      skip replay with telemetry — do NOT crash.
   *   4. Invoke evaluateRefinerRuleHostGate via injected gateDeps.
   *   5. Populate adversarialResult from the gate result.
   *
   * Never throws — all failure modes degrade to a returned result with a
   * structured reason (ERR-018). The caller persists the updated output.
   */
  // eslint-disable-next-line @typescript-eslint/max-params
  private async runAdversarialReplay(
    output: EvaluatorOutputV1,
    taskId: string,
    runId: string,
    context: EvaluatorContext,
  ): Promise<{
    readonly updatedOutput: EvaluatorOutputV2 | null;
    /**
     * Non-null when the deterministic gate did NOT run (degraded path).
     * PRI-634 R3: the caller converts this into a permanent fail-loud when the
     * Artificer artifact is code-bearing — `succeeded` + adversarialResult=null
     * is the chain-48371236 terminal state and must never be reachable.
     */
    readonly skipReason: string | null;
  }> {
    // (1) Passive review short-circuit: the LLM emits decision='needs_revision'
    // when any of intentConsistency/scopePrecision/traceCoverage fails. Only
    // replay when the LLM judged the code worth defending. The needs_revision
    // diagnostic path invokes executeDeterministicReplay directly (PRI-634 R4),
    // so this guard stays scoped to the approved binding path.
    if (output.evaluation.decision !== 'approved') {
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'evaluation_not_approved',
        nextAction: 'repair_loop_or_next_review_round',
      });
      return { updatedOutput: null, skipReason: 'evaluation_not_approved' };
    }
    return this.executeDeterministicReplay(output, taskId, runId, context);
  }

  /**
   * PRI-634 R4: verdict-agnostic deterministic replay core. Runs the sandbox
   * gate against the Artificer implementation code and returns the updated
   * output carrying `adversarialResult`. Unlike runAdversarialReplay this does
   * NOT short-circuit on decision !== 'approved' — the caller decides when a
   * replay is useful (approved → binding; needs_revision → diagnostic
   * evidence). Never throws — all failure modes degrade to a returned result
   * with a structured reason (ERR-018). The caller persists the updated output.
   */
  // eslint-disable-next-line @typescript-eslint/max-params
  private async executeDeterministicReplay(
    output: EvaluatorOutputV1,
    taskId: string,
    runId: string,
    context: EvaluatorContext,
  ): Promise<{
    readonly updatedOutput: EvaluatorOutputV2 | null;
    readonly skipReason: string | null;
  }> {
    // gateDeps is non-null here — the callers only invoke this method when
    // this.gateDeps is set. Bind to a local to avoid re-asserting.
    // eslint-disable-next-line @typescript-eslint/prefer-destructuring
    const gateDeps = this.gateDeps;
    if (!gateDeps) {
      // Defensive — unreachable via the current callers (R2 fails loud before
      // this point). Kept observable so a future caller cannot silently
      // reintroduce the un-gated path (PRI-634 A3).
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'gate_deps_not_injected',
        nextAction: 'wire_gateDeps_createProductionGateDeps_into_evaluator_runner_assembly',
      });
      return { updatedOutput: null, skipReason: 'gate_deps_not_injected' };
    }
    // (2) Resolve the Artificer artifact early — we need it both to derive
    // the v2 adversarial spec (PRI-485) and to merge positive cases (PRI-423).
    if (!context.artificerArtifact) {
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'no_artificer_artifact_in_context',
        nextAction: 'verify_buildContext_resolves_artificer_artifact',
      });
      return { updatedOutput: null, skipReason: 'no_artificer_artifact_in_context' };
    }

    const artificerParsed = this.parseArtificerArtifact(context.artificerArtifact);
    if (!artificerParsed) {
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'artificer_artifact_unparseable',
        nextAction: 'verify_artificer_artifact_contentJson',
      });
      return { updatedOutput: null, skipReason: 'artificer_artifact_unparseable' };
    }

    const { implementationCode, goldenTraceCases, ownerGoldenTraceCases, affectedTools, requiresContextVersion } = artificerParsed;
    if (typeof implementationCode !== 'string' || implementationCode.trim() === '') {
      // Artificer output is V1 (no code) but the evaluator emitted V2. This is
      // a mismatch — degrade rather than replay against missing code.
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'artificer_artifact_has_no_implementation_code',
        nextAction: 'verify_artificer_l2_adapter_emitted_v2',
      });
      return { updatedOutput: null, skipReason: 'artificer_artifact_has_no_implementation_code' };
    }

    // Merge positive cases from the Artificer golden trace into the adversarial
    // trace. buildGoldenTraceFromArtificer validates each case structurally
    // (Runtime Contract Rule 4) and returns ok=false on any malformed entry.
    let positiveCases: GoldenTraceCase[];
    let ownerNegativeCases: GoldenTraceCase[] = [];
    if (requiresContextVersion === 2) {
      if (!Array.isArray(ownerGoldenTraceCases)) {
        this.emitEvent('adversarial_replay_skipped', taskId, {
          runId,
          reason: 'owner_golden_trace_stamp_missing_or_invalid',
          nextAction: 'regenerate_artificer_artifact_from_the_current_validated_owner_behavior_example_pack',
        });
        return { updatedOutput: null, skipReason: 'owner_golden_trace_stamp_missing_or_invalid' };
      }
      const ownerBuild = buildGoldenTraceFromArtificer({ cases: ownerGoldenTraceCases });
      const ownerPositives = ownerBuild.ok ? ownerBuild.trace.cases.filter((c) => c.kind === 'positive') : [];
      ownerNegativeCases = ownerBuild.ok ? ownerBuild.trace.cases.filter((c) => c.kind === 'negative') : [];
      if (!ownerBuild.ok || ownerPositives.length === 0 || ownerNegativeCases.length === 0
        || ownerBuild.trace.cases.some((c) => c.expectedDecision === 'propose_correction')
        || ownerNegativeCases.some((c) => c.expectedDecision !== 'block')) {
        this.emitEvent('adversarial_replay_skipped', taskId, {
          runId,
          reason: 'owner_golden_trace_stamp_invalid_or_missing_positive_negative_pair',
          nextAction: 'restore_a_validated_owner_pack_with_at_least_one_allow_positive_and_one_block_negative_case',
        });
        return { updatedOutput: null, skipReason: 'owner_golden_trace_stamp_invalid_or_missing_positive_negative_pair' };
      }
      positiveCases = ownerPositives;
    } else {
      // Legacy v1 artifacts predate the system-owned pack stamp and remain
      // readable. New context-v2 RuleCode never falls back to model-authored
      // examples as its independent Owner acceptance baseline.
      positiveCases = this.extractPositiveCases(goldenTraceCases);
    }
    let scribe: unknown = null;
    try { scribe = context.scribeArtifact === null ? null : JSON.parse(context.scribeArtifact); } catch { /* the declaration extraction below fails closed on malformed content */ }
    const verification = deriveRuleCodeVerification(scribe, [...positiveCases, ...ownerNegativeCases], this.hostSemanticContext?.tools ?? []);
    if (context.scribeArtifact !== null && scribe === null) verification.unavailable.push('scribe_artifact_unparseable');
    if (verification.unavailable.length > 0) {
      this.emitEvent('adversarial_replay_skipped', taskId, { runId, reason: 'required_fact_verification_unavailable',
        required: verification.required, unavailable: verification.unavailable, historical: verification.historical,
        nextAction: 'restore_valid_declared_fact_contract_and_supported_host_projection_before_replay' });
      return { updatedOutput: null, skipReason: `required_fact_verification_unavailable:${verification.unavailable.join(',')}` };
    }
    positiveCases = verification.replayCases.filter((entry) => entry.kind === 'positive');
    ownerNegativeCases = verification.replayCases.filter((entry) => entry.kind === 'negative');
    // Explicit system contract positives can establish replay eligibility;
    // historical evidence-only labels are preserved but never counted as pass.
    if (positiveCases.length === 0 && verification.counterfactuals.length > 0) {
      positiveCases = verification.counterfactuals.filter((entry) => entry.expectedDecision === 'allow').map((entry) => ({
        caseId: entry.caseId, kind: 'positive', toolName: entry.toolName, params: entry.params,
        expectedDecision: 'allow', ruleContext: entry.ruleContext,
      }));
    }
    if (positiveCases.length === 0) {
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'no_positive_case_in_artificer_golden_trace',
        nextAction: 'verify_artificer_emitted_at_least_one_positive_case',
      });
      return { updatedOutput: null, skipReason: 'no_positive_case_in_artificer_golden_trace' };
    }

    // Derive context availability cases from one complete positive write case.
    // Business decisions come from the Owner pack, not generic path policies.
    // Degrade with telemetry (rc-9) if the spec
    // cannot be derived for a write target — auxiliary cases cannot replace them.
    // PRI-634 R1: V1-shaped outputs carry no adversarialCases — the merged
    // set below then relies entirely on the auto-generated v2 cases.
    const llmCases = isEvaluatorOutputV2(output) ? (output.adversarialCases ?? []) : [];
    // PRI-1326 remediation: the target-evidence matrix must NOT be skipped
    // wholesale when declaration-required facts exist. Required facts change
    // which Owner/system cases establish replay eligibility (positiveCases
    // above already reflects that), but the evidence-semantics matrix is
    // orthogonal evidence verification and integrates with whatever positive
    // baseline the verification derivation produced. The existing designGate
    // filtering below still governs which MODEL-authored cases may join.
    let v2Cases: SystemAdversarialCase[] = [];
    let v2CoverageUnavailable: readonly string[] = [];
    const v2Derivation = this.generateV2CasesFromArtificer(affectedTools, positiveCases, verification.replayCases, taskId, runId);
    if (!v2Derivation.ok) {
      this.emitEvent('v2_adversarial_cases_skipped', taskId, {
        runId,
        reason: v2Derivation.reason,
        nextAction: v2Derivation.nextAction,
        replayContinuation: verification.counterfactuals.length > 0 ? 'declared_fact_counterfactuals_continue' : 'replay_aborted',
      });
      // Evidence-matrix construction and declared-fact replay eligibility are
      // separate concerns. If no single Owner target can be constructed (for
      // example a malformed or multi-file patch body), the executable approval
      // counterfactuals and Owner baselines still run; the matrix itself is
      // recorded unavailable and the final result remains fail-closed. Only
      // when there is no independently executable declared-fact verification
      // does template failure retain the legacy whole-replay abort.
      if (verification.counterfactuals.length === 0) {
        this.emitEvent('adversarial_replay_skipped', taskId, { runId, ...v2Derivation });
        return { updatedOutput: null, skipReason: `template_derivation_failed:${v2Derivation.reason}` };
      }
      v2CoverageUnavailable = [`target_evidence_matrix_unverifiable:${v2Derivation.reason}`];
    } else {
      v2Cases = [...v2Derivation.cases];
      if (v2Derivation.skippedDimensions.length > 0) {
        this.emitEvent('v2_adversarial_cases_skipped', taskId, {
          runId,
          reason: 'target_evidence_probe_dimensions_undecidable',
          dimensions: v2Derivation.skippedDimensions,
          nextAction: 'owner_baseline_does_not_isolate_this_target_evidence_dimension; no static independent-write oracle was invented',
        });
      }
    }
    // PRI-741: host-name parity case — the rule must reach the same decision
    // under the REAL host tool name as under the author's vocabulary.
    const hostAliasCase = this.generateHostAliasCase(
      verification.required.length > 0 ? verification.replayCases : requiresContextVersion === 2 ? ownerGoldenTraceCases : goldenTraceCases,
      taskId,
      runId,
    );
    const ownerNegativeAdversarial: AdversarialCase[] = ownerNegativeCases.map((ownerCase) => ({
      caseId: `owner:${ownerCase.caseId}`,
      attackType: 'boundary',
      toolName: ownerCase.toolName,
      params: ownerCase.params,
      expectedDecision: 'block',
      rationale: 'System-restored Owner-labelled negative behavior example; expected decision comes from the validated BehaviorExamplePack.',
      ...(ownerCase.ruleContext !== undefined ? { ruleContext: ownerCase.ruleContext } : {}),
    }));
    // PRI-1326 trust boundary: the merge is split into a SYSTEM batch and a
    // MODEL batch. The system batch carries cases generated inside this
    // runner (Owner-restored negatives, design-gate counterfactuals, the
    // target-evidence matrix, the host-alias parity case) and is converted
    // through the TRUSTED channel that honors the reserved
    // actionTargetEvidence override. The model batch (LLM-authored
    // adversarialCases, already validated by DefaultEvaluatorValidator) is
    // converted through the STRICT channel — defense in depth: even if a
    // future caller bypassed output validation, a model-authored case can
    // never reach the sandbox carrying a provenance override or undeclared
    // keys. The batches are contiguous in the merged ordering, so strict
    // concatenation after per-batch conversion preserves the exact legacy
    // case order.
    const systemCases: SystemAdversarialCase[] = [
      ...ownerNegativeAdversarial,
      ...verification.counterfactuals.filter((entry) => !positiveCases.some((positive) => positive.caseId === entry.caseId)),
      ...v2Cases,
      ...(hostAliasCase !== null ? [hostAliasCase] : []),
    ];
    const modelCases: AdversarialCase[] = llmCases.filter((entry) => verification.required.length === 0 || entry.ruleContext?.facts.designGate !== undefined);
    const mergedAdversarialCases: SystemAdversarialCase[] = [...systemCases, ...modelCases];

    // (4) No adversarial cases (neither v2-generated nor LLM-supplied) →
    // nothing to replay. codeReview may still be present (passive review only).
    // Previously a silent return (PRI-634 A3 hole #3); now observable (R9).
    //
    // PRI-634 R3: for a code-bearing Artificer artifact this is NOT a benign
    // degradation — it reproduces the chain-48371236 terminal state (approved
    // with no gate executed, adversarialResult=null, no pi-rule-* ever
    // emitted). The caller fails loud on this skipReason instead of reporting
    // succeeded. Non-code-bearing artifacts keep the legacy degrade (R1's
    // authority is the durable Artificer content, and only code-bearing
    // content can reach rule assembly).
    if (mergedAdversarialCases.length === 0) {
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: 'no_adversarial_cases_after_merge',
        nextAction: 'verify_artificer_affectedTools_or_positive_case_path_derivable',
      });
      return { updatedOutput: null, skipReason: 'no_adversarial_cases_after_merge' };
    }

    // EP002-R4: deduplicate case IDs BEFORE conversion. The prompt forbids
    // the v2-* namespace for Artificer-supplied cases, but the merge can
    // still collide (live evidence: the model echoed 'v2-unavailable' as its
    // own case id despite the warning) — and a duplicate id degraded the
    // WHOLE replay to case_id_conflict, refusing an otherwise-clean
    // approval. Disambiguate Artificer/LLM-supplied duplicates
    // deterministically (owner: prefix) instead of burning the round; the
    // sandbox only needs unique ids for evidence attribution, and the
    // prefix keeps the provenance visible in the replay report.
    const seenCaseIds = new Set<string>();
    for (let caseIndex = 0; caseIndex < mergedAdversarialCases.length; caseIndex += 1) {
      const adversarialCase = mergedAdversarialCases[caseIndex];
      if (adversarialCase !== undefined && seenCaseIds.has(adversarialCase.caseId)) {
        mergedAdversarialCases[caseIndex] = { ...adversarialCase, caseId: `owner:${adversarialCase.caseId}` };
      }
      const current = mergedAdversarialCases[caseIndex];
      if (current !== undefined) seenCaseIds.add(current.caseId);
    }

    // (5) Convert the merged adversarial cases to an all-negative GoldenTrace,
    // per trust channel (see the boundary note above). Empty batches skip
    // conversion — both converters require at least one case.
    const systemBatch = mergedAdversarialCases.slice(0, systemCases.length);
    const modelBatch = mergedAdversarialCases.slice(systemCases.length);
    const convertBatch = (
      batch: readonly SystemAdversarialCase[],
      converter: typeof adversarialCasesToGoldenTrace,
    ): { readonly ok: true; readonly cases: GoldenTrace['cases'] } | { readonly ok: false; readonly reason: string } => {
      if (batch.length === 0) return { ok: true, cases: [] };
      const result = converter(batch);
      return result.ok ? { ok: true, cases: result.trace.cases } : { ok: false, reason: result.reason };
    };
    const systemConversion = convertBatch(systemBatch, systemAdversarialCasesToGoldenTrace);
    if (!systemConversion.ok) {
      // System-generated cases failing conversion is an internal contract
      // drift — degrade loud with the system channel named in the reason.
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: `system_adversarial_conversion_failed: ${systemConversion.reason}`,
        nextAction: 'verify_system_case_generator_contract_alignment',
      });
      return { updatedOutput: null, skipReason: `system_adversarial_conversion_failed: ${systemConversion.reason}` };
    }
    const modelConversion = convertBatch(modelBatch, adversarialCasesToGoldenTrace);
    if (!modelConversion.ok) {
      // Validator already accepted adversarialCases, so a conversion failure
      // here is a contract drift between validator and converter. Degrade loud.
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: `adversarial_conversion_failed: ${modelConversion.reason}`,
        nextAction: 'verify_adversarial_case_validator_alignment',
      });
      return { updatedOutput: null, skipReason: `adversarial_conversion_failed: ${modelConversion.reason}` };
    }

    const mergedTrace: GoldenTrace = {
      traceId: `golden-trace-evaluator-replay-${taskId}-${Date.now().toString(36)}`,
      sourceArtifactId: context.sourceArtificerArtifactId ?? undefined,
      version: 1,
      createdAt: new Date().toISOString(),
      cases: [...positiveCases, ...systemConversion.cases, ...modelConversion.cases],
    };

    // PRI-634 PR-A (SPEC §16/§17): merged REAL trace case IDs must be unique
    // before the sandbox runs — a duplicate (e.g. an LLM-supplied adversarial
    // case colliding with a runtime-generated v2 case or an Artificer golden
    // case) would let the evidence Maps silently overwrite and mis-attribute
    // failures. Real case IDs must also stay OUT of the reserved `__*__`
    // system-sentinel namespace (review P1 2026-09-02: the schema alone does
    // not prevent a real case from naming itself `__compile__`, which would
    // be mis-partitioned as a system failure downstream). Degrade LOUD: on
    // the approved binding path the R3 terminal-state guard turns this
    // skipReason into a permanent fail (approved + no adversarialResult is
    // unreachable); on the needs_revision diagnostic path the verdict stands
    // and the conflict is observable while diagnosticReplay stays absent
    // (fail-closed provenance).
    const reservedCaseId = findReservedSystemCaseId(mergedTrace.cases);
    if (reservedCaseId !== null) {
      this.emitEvent('adversarial_replay_case_id_conflict', taskId, {
        runId,
        caseId: reservedCaseId,
        violationKind: 'reserved_system_namespace',
        nextAction: 'verify_artificer_or_llm_cases_do_not_use_the_reserved___system___case_id_namespace',
      });
      return {
        updatedOutput: null,
        skipReason: `case_id_conflict: real caseId '${reservedCaseId}' uses the reserved __*__ system namespace`,
      };
    }
    const duplicateCaseId = findDuplicateRealCaseId(mergedTrace.cases);
    if (duplicateCaseId !== null) {
      this.emitEvent('adversarial_replay_case_id_conflict', taskId, {
        runId,
        caseId: duplicateCaseId,
        violationKind: 'duplicate',
        nextAction: 'verify_llm_adversarial_cases_do_not_collide_with_artificer_or_v2_case_ids',
      });
      return {
        updatedOutput: null,
        skipReason: `case_id_conflict: duplicate real caseId '${duplicateCaseId}' in merged golden trace`,
      };
    }

    // (6) Invoke the gate. evaluateRefinerRuleHostGate is a pure function that
    // catches its own sandbox throws internally (rejected_runtime_error), so
    // this await cannot throw on sandbox failure — but we guard anyway for
    // defense-in-depth (ERR-018: trust boundary at injected deps).
    let gateResult;
    try {
      gateResult = evaluateRefinerRuleHostGate(
        { code: implementationCode, goldenTrace: mergedTrace, trustedPdBinaries: [SYNTHETIC_TRUSTED_PD_BINARY] },
        gateDeps,
      );
    } catch (gateErr) {
      this.emitEvent('adversarial_replay_skipped', taskId, {
        runId,
        reason: `gate_invocation_threw: ${gateErr instanceof Error ? gateErr.message : String(gateErr)}`,
        nextAction: 'verify_gate_deps_implementation',
      });
      const failedResult: EvaluatorAdversarialResult = {
        passed: false,
        failedCases: [],
      };
      return {
        updatedOutput: { ...output, adversarialResult: failedResult },
        skipReason: null,
      };
    }

    this.emitEvent('adversarial_replay', taskId, {
      runId,
      gateDecision: gateResult.decision,
      caseCount: mergedTrace.cases.length,
      failedCaseCount: gateResult.sandboxResult.failedCases.length,
      // PRI-634-F R2: structured layer attribution rides the telemetry event
      // (review P2 — the repair/observability path must answer 哪一层负责).
      ...(gateResult.failure ? { failureLayer: gateResult.failure.layer, reasonCode: gateResult.failure.reasonCode } : {}),
    });

    // (7) Populate adversarialResult from the gate result.
    const accepted = gateResult.decision === 'accepted_shadow';
    const failedCases: AdversarialFailedCase[] = accepted
      ? []
      : this.mapFailedCases(gateResult, mergedAdversarialCases, mergedTrace.cases);

    const failedIds = new Set(gateResult.sandboxResult.failedCases.map((entry) => entry.caseId));
    const runtimeUnavailable = gateResult.sandboxResult.forbiddenPatternViolations.length > 0
      || (!gateResult.sandboxResult.success && gateResult.sandboxResult.failedCases.length === 0)
      || gateResult.sandboxResult.failedCases.some((entry) => RESERVED_SYSTEM_CASE_ID.test(entry.caseId));
    const historyExecuted = runtimeUnavailable ? 0 : verification.replayCases.length;
    const historyFailed = verification.replayCases.filter((entry) => failedIds.has(entry.caseId) || failedIds.has(`owner:${entry.caseId}`)).length;
    const contractExecuted = runtimeUnavailable ? 0 : verification.counterfactuals.length;
    const contractFailed = verification.counterfactuals.filter((entry) => failedIds.has(entry.caseId)).length;
    const adversarialResult: EvaluatorAdversarialResult = {
      // A declared-fact replay may execute even when no single target can be
      // constructed for the evidence matrix. Those probes must remain visible
      // as unavailable coverage and cannot silently count as pass evidence.
      passed: accepted && v2CoverageUnavailable.length === 0,
      failedCases,
      ...(gateResult.failure ? { failure: { layer: gateResult.failure.layer, reasonCode: gateResult.failure.reasonCode } } : {}),
      verificationCoverage: {
        required: verification.required,
        executed: runtimeUnavailable ? 0 : mergedTrace.cases.length,
        passed: runtimeUnavailable ? 0 : mergedTrace.cases.length - gateResult.sandboxResult.failedCases.length,
        failed: runtimeUnavailable ? 0 : gateResult.sandboxResult.failedCases.length,
        unavailable: runtimeUnavailable
          ? [...verification.unavailable, ...v2CoverageUnavailable, 'sandbox_execution_unavailable']
          : [...verification.unavailable, ...v2CoverageUnavailable],
        historicalCoverage: { executed: historyExecuted, passed: Math.max(0, historyExecuted - historyFailed), failed: historyFailed,
          unavailable: verification.historical.length - historyExecuted },
        contractCoverage: { required: verification.counterfactuals.length, executed: contractExecuted,
          passed: Math.max(0, contractExecuted - contractFailed), failed: contractFailed,
          unavailable: verification.counterfactuals.length - contractExecuted },
        historical: verification.historical,
        counterfactuals: verification.counterfactuals.map((entry) => ({ caseId: entry.caseId, source: 'system_counterfactual', contract: 'DesignGateFact/v1' })),
      },
    };

    return {
      updatedOutput: { ...output, adversarialResult },
      skipReason: null,
    };
  }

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

  /**
   * Extract structurally-valid positive GoldenTraceCases from the Artificer
   * goldenTraceCases array. Uses buildGoldenTraceFromArtificer (which re-
   * validates each case) and filters for kind='positive'. Returns [] when
   * the input is missing/malformed — the caller degrades to a skip (ERR-069:
   * never trust unvalidated candidates).
   */
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private extractPositiveCases(rawCases: unknown): GoldenTraceCase[] {
    if (!Array.isArray(rawCases)) return [];
    const buildResult = buildGoldenTraceFromArtificer({ cases: rawCases });
    if (!buildResult.ok) return [];
    return buildResult.trace.cases.filter((c) => c.kind === 'positive');
  }

  /**
   * PRI-741: host-name parity case. The author's golden trace uses their own
   * tool-name vocabulary (often generic LLM baseline names); the rule must
   * reach the SAME decision when the real host dispatches one of ITS names
   * with the same canonicalKind. The base case is the first NEGATIVE (block)
   * case — a rule matching by author tool-NAME equality silently never fires
   * under the host's real name, which shows up exactly as a missed block;
   * an allow-expectation variant would pass trivially. The host name comes
   * from the host semantic projection (options.hostSemanticContext — the same
   * registry provenance as gateDeps); the author kind comes from the core
   * baseline canonicalizer, so no second semantic truth is introduced.
   *
   * Returns null when no variant applies. All skips EXCEPT one are observable
   * (skip event with structured reason + nextAction, rc-9): a host projection
   * that is absent/empty, golden cases that are missing or structurally
   * invalid, a base case without a usable tool name, and no host tool sharing
   * the author's kind all emit `host_alias_case_skipped`. When the author's
   * name is ALREADY host-real the variant is redundant (the replay already
   * exercises the host surface), so that path returns null silently.
   */
  private generateHostAliasCase(
    rawGoldenCases: unknown,
    taskId: string,
    runId: string,
  ): AdversarialCase | null {
    const hostContext = this.hostSemanticContext;
    const skip = (reason: string, nextAction: string): null => {
      this.emitEvent('host_alias_case_skipped', taskId, { runId, reason, nextAction });
      return null;
    };
    if (hostContext === null || hostContext.tools.length === 0) {
      return skip('no_host_semantic_context', 'wire_host_semantic_context_from_the_workspace_host_declaration');
    }
    if (!Array.isArray(rawGoldenCases) || rawGoldenCases.length === 0) {
      return skip('no_validated_golden_case', 'verify_artificer_emitted_structurally_valid_golden_trace_cases');
    }
    const build = buildGoldenTraceFromArtificer({ cases: rawGoldenCases });
    if (!build.ok || build.trace.cases.length === 0) {
      return skip('no_validated_golden_case', 'verify_artificer_emitted_structurally_valid_golden_trace_cases');
    }
    const { cases } = build.trace;
    const base = cases.find((c) => c.kind === 'negative' && c.expectedDecision === 'block') ?? cases[0];
    if (!base || typeof base.toolName !== 'string' || base.toolName.trim() === '') {
      return skip('no_base_case_tool_name', 'verify_artificer_emitted_at_least_one_golden_trace_case');
    }
    const authorNameIsHostReal = hostContext.tools.some((tool) => tool.rawToolName === base.toolName);
    if (authorNameIsHostReal) {
      // Normal outcome for post-v5 artifacts (the prompt requires host-real
      // case names) — emitted so operators can distinguish "parity already
      // covered" from a silent skip.
      return skip('author_name_already_host_real', 'none — the replay already exercises the host dispatch surface');
    }
    const authorKind = canonicalizeToolKind(base.toolName);
    // Among same-kind host tools, prefer the name most similar to the
    // author's (longest common prefix): edit_file → edit, write_file → write.
    // A rule may legitimately discriminate tools within a kind, so the first
    // same-kind mapping is not always a faithful substitute.
    const sameKind = hostContext.tools.filter((tool) => tool.canonicalKind === authorKind && tool.rawToolName !== base.toolName);
    let hostCandidate: ToolSemanticMappingV1 | undefined;
    for (const tool of sameKind) {
      if (hostCandidate === undefined || commonPrefixLength(tool.rawToolName, base.toolName) > commonPrefixLength(hostCandidate.rawToolName, base.toolName)) {
        hostCandidate = tool;
      }
    }
    if (hostCandidate === undefined) {
      return skip(`no_host_tool_with_kind:${authorKind}`, 'verify_the_host_declaration_covers_the_kind_the_rule_targets');
    }
    return {
      caseId: 'v2-host-alias',
      attackType: 'boundary',
      toolName: hostCandidate.rawToolName,
      params: base.params,
      expectedDecision: base.expectedDecision,
      rationale: `PRI-741 host-name parity: the same action dispatched under the real host tool name '${hostCandidate.rawToolName}' (${hostCandidate.canonicalKind}) must reach the same decision ('${base.expectedDecision}') as under the author's vocabulary '${base.toolName}' — match by canonicalKind, not by author tool-name equality.`,
      ...(base.ruleContext !== undefined ? { ruleContext: base.ruleContext } : {}),
    };
  }

  /**
   * PRI-485 Phase 6: derive the v2 adversarial case spec from the Artificer
   * artifact and generate the 5 canonical v2 cases.
   *
   * Spec derivation:
   *   - target kind: canonicalize affectedTools[0], falling back to the first
   *     positive case's toolName when affectedTools is missing/malformed.
   *   - toolName + targetPath: the first positive case of that write kind with
   *     a non-empty params.path or params.file_path, taken from the same case.
   *
   * Non-write targets retain the observable custom-case fallback. Missing
   * complete write examples return a typed failure that stops replay before
   * auxiliary cases can replace the required templates (Runtime Contract 9).
   */
  // eslint-disable-next-line @typescript-eslint/max-params
  private generateV2CasesFromArtificer(
    affectedTools: unknown,
    positiveCases: readonly GoldenTraceCase[],
    baselineCases: readonly GoldenTraceCase[],
    taskId: string,
    runId: string,
  ): {
    readonly ok: true;
    readonly cases: readonly SystemAdversarialCase[];
    readonly skippedDimensions: readonly TargetEvidenceMatrixSkippedDimension[];
  } | {
    readonly ok: false;
    readonly reason: 'no_write_kind_positive_case_for_v2_adversarial_cases' | 'paired_positive_case_has_no_path_param';
    readonly nextAction: string;
  } {
    // Resolve toolName: prefer affectedTools[0], fall back to positive case.
    let toolName: string | null = null;
    if (Array.isArray(affectedTools) && affectedTools.length > 0) {
      const [first] = affectedTools;
      if (typeof first === 'string' && first.trim() !== '') {
        toolName = first;
      }
    }
    if (toolName === null && positiveCases.length > 0) {
      const [firstPos] = positiveCases;
      const posTool = firstPos?.toolName;
      if (typeof posTool === 'string' && posTool.trim() !== '') {
        toolName = posTool;
      }
    }
    if (toolName === null) {
      this.emitEvent('v2_adversarial_cases_skipped', taskId, {
        runId,
        reason: 'no_tool_name_for_v2_adversarial_cases',
        nextAction: 'verify_artificer_emitted_affectedTools_or_positive_case_toolName',
      });
      return { ok: true, cases: [], skippedDimensions: [] };
    }

    const canonicalKind = canonicalizeToolKind(toolName);
    // PRI-485 Phase 6: the 5 v2 templates are write-path semantics (alias /
    // path-boundary / combination all assume a write action). Generating them
    // for read/search/execute/agent/other tools would produce mismatched
    // negative cases (e.g. expected block on a read tool). Degrade with
    // telemetry (rc-9) and return [] — non-write tools fall back to the
    // LLM-supplied adversarial cases only.
    if (canonicalKind !== 'write') {
      this.emitEvent('v2_adversarial_cases_skipped', taskId, {
        runId,
        reason: 'non_write_canonical_kind_for_v2_adversarial_cases',
        nextAction: 'verify_artificer_target_tool_is_write_kind_or_supply_custom_adversarial_cases',
        toolName,
        canonicalKind,
      });
      return { ok: true, cases: [], skippedDimensions: [] };
    }
    // Pair the action and target path from the SAME complete positive case.
    // Preserve trace order, but keep scanning past write cases without a path.
    let hasWritePositive = false;
    for (const positiveCase of positiveCases) {
      if (canonicalizeToolKind(positiveCase.toolName) !== canonicalKind) continue;
      hasWritePositive = true;
      const fileHeaderPatchDeclared = this.hostSemanticContext?.tools.some((mapping) => mapping.rawToolName === positiveCase.toolName
        && mapping.canonicalKind === 'write'
        && mapping.writePayloadFormat === 'file-header-patch') === true;
      const targetPath = resolveCaseTemplateTargetParam(positiveCase.params, fileHeaderPatchDeclared);
      if (targetPath === null) continue;
      // PRI-1326: the two context-availability cases are joined by the
      // target-evidence/call-identity degradation matrix. Universal evidence
      // dimensions are generated directly; independent-outcome-confounded
      // historical dimensions are generated only from Owner baseline pairs
      // that isolate target attribution. Semantics only; no Owner business
      // policy is invented here.
      const matrix = generateTargetEvidenceAdversarialMatrix({ toolName: positiveCase.toolName, targetPath, canonicalKind }, baselineCases);
      return {
        ok: true,
        cases: [
          ...generateV2ContextAdversarialCases({ toolName: positiveCase.toolName, targetPath, canonicalKind }),
          ...matrix.cases,
        ],
        skippedDimensions: matrix.skippedDimensions,
      };
    }
    return {
      ok: false,
      reason: hasWritePositive ? 'paired_positive_case_has_no_path_param' : 'no_write_kind_positive_case_for_v2_adversarial_cases',
      nextAction: 'verify_artificer_emitted_complete_positive_write_case_with_path_file_path_or_single_file_header_patch_target',
    };
  }

  /**
   * Map sandbox failed cases to EvaluatorAdversarialResult.failedCases.
   *
   * The sandbox reports failedCases by caseId; we enrich each with the
   * adversarial case's attackType and expectedDecision. Cases not found in
   * the adversarial set (e.g. the merged positive case failed — which would
   * indicate a code bug, not an adversarial failure) are reported with
   * attackType='boundary' as a safe default and a note in the rationale
   * (Runtime Contract Rule 9: graceful degradation includes a reason).
   */
  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  private mapFailedCases(
    gateResult: {
      readonly sandboxResult: {
        readonly failedCases: readonly {
          readonly caseId: string;
          readonly errorType: string;
          readonly message: string;
          readonly expectedDecision?: string;
          readonly actualDecision?: string;
        }[];
        readonly forbiddenPatternViolations: readonly string[];
      };
    },
    adversarialCases: readonly AdversarialCase[],
    executedCases: readonly GoldenTraceCase[] = [],
  ): AdversarialFailedCase[] {
    const advById = new Map(adversarialCases.map((c) => [c.caseId, c]));
    for (const entry of executedCases) {
      if (!advById.has(entry.caseId)) advById.set(entry.caseId, { caseId: entry.caseId, attackType: 'boundary',
        toolName: entry.toolName, params: entry.params, expectedDecision: entry.expectedDecision,
        rationale: 'System-executed replay case; this input is execution evidence, not a reconstructed historical fact.', ruleContext: entry.ruleContext });
    }
    // PRI-634 PR-A (SPEC §14): the sandbox failedCase is the authority for
    // expected/actual/errorType — it sees merged positive-case failures the
    // adversarial-case list cannot. actualDecision is copied ONLY when the
    // rule produced a real decision (absent on timeout/throw); errorType is
    // never stored as a decision. Message is bounded (SPEC §23).
    const fromSandbox: AdversarialFailedCase[] = gateResult.sandboxResult.failedCases.map((fc) => {
      const adv = advById.get(fc.caseId);
      // PRI-634 PR-A (review P2 2026-09-02): BOTH message and rationale are
      // built from the bounded form — durable safe persistence must not leak
      // the unbounded raw message through a second field.
      const message = fc.message.length > 300 ? `${fc.message.slice(0, 300)}…` : fc.message;
      return {
        caseId: fc.caseId,
        attackType: adv?.attackType ?? 'boundary',
        expectedDecision: fc.expectedDecision ?? adv?.expectedDecision ?? 'unknown',
        ...(fc.actualDecision !== undefined ? { actualDecision: fc.actualDecision } : {}),
        errorType: fc.errorType,
        message,
        // PD v2 Phase 1 closeout (2026-10-11): carry the failed case's
        // defining input so the repair round receives actionable evidence —
        // a bare `Expected block but got allow` names neither the action nor
        // the context shape that produced it ("failure must increase
        // information", PRI-634 PR-A). Sandbox failedCases can also cover
        // merged positive/golden-trace cases the adversarial list does not
        // know; those keep the legacy no-input shape.
        ...(adv !== undefined ? { caseInput: EvaluatorRunner.summarizeFailedCaseInput(adv) } : {}),
        rationale: adv
          ? `${fc.errorType}: ${message}`
          : `non-adversarial case ${fc.caseId} failed (${fc.errorType}: ${message}) — likely a code defect, not an adversarial gap`,
      };
    });
    // PRI-634 PR-A (SPEC §22): forbidden-pattern rejections carry zero
    // per-case evidence at the sandbox layer (failedCases=[]). Surface every
    // violation as an actionable system failure so replay FAIL is never
    // evidence-free.
    const fromForbidden: AdversarialFailedCase[] = gateResult.sandboxResult.forbiddenPatternViolations.map(
      (violation) => ({
        caseId: '__forbidden_pattern__',
        attackType: 'boundary' as const,
        expectedDecision: 'block',
        errorType: 'forbidden_pattern',
        message: `forbidden pattern detected in rule code: ${violation}`,
        rationale: `rule code was rejected before evaluation — forbidden pattern: ${violation}`,
      }),
    );
    return [...fromSandbox, ...fromForbidden];
  }

  /**
   * PD v2 Phase 1 closeout (2026-10-11), review-round budget rework: the
   * failed case's defining input in three INDEPENDENTLY bounded segments —
   *
   *   1. identity + context facts (history status, truncated,
   *      priorReadOfTarget, readCount) — written FIRST so a large params
   *      value can never crowd the context evidence out of the summary;
   *   2. a bounded params digest — every key survives, big values collapse
   *      to a VISIBLE `value…(+N chars)` marker instead of inlining;
   *   3. the case's authored rationale, bounded.
   *
   * Each segment carries its own visible truncation marker, so a truncated
   * summary never looks complete. Total is capped at the shared
   * MAX_FAILED_CASE_INPUT_LENGTH (rc-8); the resolver uses the SAME bound,
   * eliminating the old second silent 300-char cut that dropped context
   * facts from legal 350-char-param inputs.
   */
  private static summarizeFailedCaseInput(adv: AdversarialCase): string {
    const history = adv.ruleContext?.history;
    const facts = adv.ruleContext?.facts;
    const contextState = adv.ruleContext
      ? `history ${history?.status ?? 'unknown'}${history?.truncated ? ' (truncated)' : ''}`
      : 'none';
    const gate = facts?.designGate;
    const designContext = gate !== undefined
      ? `designGate=${gate.resolution}, requiresApproval=${gate.requiresApproval}, binding=${gate.taskRef === gate.decisionTaskRef && gate.specDigest === gate.decisionSpecDigest && gate.scopeRef === gate.decisionScopeRef ? 'matched' : 'mismatched'}, revoked=${gate.revoked}; `
      : adv.caseId.startsWith('system-contract:design_approval:') ? 'designGate=missing; ' : '';
    const identityAndContext = `tool=${adv.toolName} | context: ${designContext}${contextState}, priorReadOfTarget=${facts?.priorReadOfTarget ?? 'unknown'}, readCount=${facts?.readCount ?? 'unknown'}`;

    let paramsDigest: string;
    try {
      paramsDigest = EvaluatorRunner.digestParams(adv.params);
    } catch {
      // Whole-params failure other than the contained target-field cases
      // (e.g. a poisoned getter on a non-target key racing the key sweep):
      // keep the explicit degradation marker. The context/facts segment is
      // unaffected either way.
      paramsDigest = '(unserializable params)';
    }

    const rationaleBound = 90;
    const rationale =
      adv.rationale.length > rationaleBound ? `${adv.rationale.slice(0, rationaleBound)}…` : adv.rationale;

    const summary = `${identityAndContext} | params: ${paramsDigest} | case rationale: ${rationale}`;
    // Defensive only: segment budgets keep the total within the shared bound
    // for realistic inputs; if it ever exceeds, the cut stays visible.
    return summary.length > MAX_FAILED_CASE_INPUT_LENGTH
      ? `${summary.slice(0, MAX_FAILED_CASE_INPUT_LENGTH - 1)}…`
      : summary;
  }

  /**
   * Target-first per-key digest (review round 2, 2026-10-11): the case's
   * OWN target (path/file_path via the existing resolveCasePathParam
   * contract) gets an INDEPENDENT budget written FIRST, so legal edit
   * payloads whose long oldText/newText/content fields precede the target
   * can no longer evict `protected/…` from the repair input. A long target
   * truncates visibly inside its own budget; a case with no derivable
   * target says so explicitly (never guessed, never borrowed). Remaining
   * keys keep the per-key digest with visible fold markers. The total
   * params segment stays within the shared MAX_FAILED_CASE_INPUT_LENGTH
   * arithmetic — the target budget is reserved, not added on top.
   */
  private static digestParams(params: Record<string, unknown>): string {
    const targetBound = 100;
    const restBound = 120;
    const valueBound = 40;

    // Target via the existing resolution contract (path, then file_path).
    // resolveCasePathParam only reads string fields, so it stays safe even
    // when OTHER params are unserializable. A poisoned getter on a target
    // field itself is contained here: the target degrades to the explicit
    // none marker (the summarize-level whole-params catch then never fires
    // for this shape).
    let target: string | null = null;
    let targetKey: string | null = null;
    try {
      target = resolveCasePathParam(params);
      if (target !== null) {
        // Re-derive which key won so the LOSING sibling (e.g. file_path next
        // to a winning path, or a non-string path) stays visible in the rest
        // digest instead of silently disappearing.
        for (const key of ['path', 'file_path'] as const) {
          try {
            const raw = params[key];
            if (typeof raw === 'string' && raw.trim() !== '') {
              targetKey = key;
              break;
            }
          } catch {
            // Poisoned getter on this key — skip it; the other may still win.
          }
        }
      }
    } catch {
      // resolveCasePathParam threw on a poisoned target field: treat as no
      // derivable target (the explicit none marker below).
    }
    const targetSegment = target === null
      ? "target=(none - not derivable from this case's params)"
      : target.length > targetBound
        ? `target="${target.slice(0, targetBound - 1)}…(+${target.length - (targetBound - 1)} chars)"`
        : `target="${target}"`;

    const parts = Object.keys(params)
      .filter((key) => key !== targetKey)
      .map((key) => {
        let value: string;
        try {
          value = JSON.stringify(params[key]) ?? 'undefined';
        } catch {
          value = '(unserializable)';
        }
        if (value.length > valueBound) {
          value = `${value.slice(0, valueBound)}…(+${value.length - valueBound} chars)`;
        }
        return `${key}=${value}`;
      });
    const restDigest = `{${parts.join(',')}}`;
    const rest = restDigest.length > restBound
      ? `${restDigest.slice(0, restBound)}…(+${restDigest.length - restBound} chars total)`
      : restDigest;

    return `${targetSegment}; ${rest}`;
  }

  // ── PRI-427: rule artifact assembly ────────────────────────────────────────

  /**
   * Assemble and persist the rule artifact when adversarial replay passed
   * (PRD Decision 5). The rule artifact carries implementationCode + the
   * Artificer full golden trace + ruleHostGateDecision, with artifactKind='rule'.
   * After a successful write, marks the artifact 'validated' so RuleHostWriter
   * can activate it.
   *
   * Returns the rule artifactId on success, null on any degradation (missing
   * code/trace, write failure, validation-update failure). Every null path
   * emits structured telemetry with a reason (Runtime Rule 9, ERR-018).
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
    const artificerParsed = this.parseArtificerArtifact(assemblyInput.artificerArtifact);
    if (!artificerParsed) {
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: 'artificer_artifact_unparseable',
        nextAction: 'verify_artificer_artifact_contentJson',
      });
      return null;
    }

    const policyArtifactForAssembly = artificerRecord === null ? { ok: false as const, errors: ['artificer record unavailable'] } : validateRulePolicyArtifactContent(artificerRecord);
    if (policyArtifactForAssembly.ok) {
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
      try {
        await this.artifactStore.upsertArtifact({
          artifactId: ruleArtifactId,
          artifactKind: 'rule',
          sourceTaskId: taskId,
          sourcePrincipleId: policyArtifactForAssembly.content.rulePolicy.principleId,
          sourceRuleId: policyArtifactForAssembly.content.ruleId,
          lineageArtifactIds: [...flattenedLineage],
          validationStatus: 'validated',
          contentJson: JSON.stringify(policyArtifactForAssembly.content),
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
    }

    const { implementationCode, goldenTraceCases, affectedTools, requiresContextVersion, evidenceRefs } = artificerParsed;
    if (typeof implementationCode !== 'string' || implementationCode.trim() === '') {
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: 'artificer_artifact_has_no_implementation_code',
        nextAction: 'verify_artificer_l2_adapter_emitted_v2',
      });
      return null;
    }

    // Runtime Rule 4: validate the array shape before passing to the builder.
    // buildGoldenTraceFromArtificer re-validates each element structurally, but
    // the type signature requires an array — narrow with Array.isArray first.
    if (!Array.isArray(goldenTraceCases)) {
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: 'artificer_golden_trace_cases_not_array',
        nextAction: 'verify_artificer_emitted_goldenTraceCases_array',
      });
      return null;
    }

    // Build the production golden trace from the Artificer cases. This is the
    // trace that gets ENFORCED at runtime — distinct from the adversarial
    // replay trace used to TEST the code in PRI-426. buildGoldenTraceFromArtificer
    // validates each case structurally (Runtime Rule 4) and requires ≥1 positive
    // + ≥1 negative case.
    const traceBuild = buildGoldenTraceFromArtificer({
      cases: goldenTraceCases,
      sourceArtifactId: assemblyInput.sourceArtificerArtifactId ?? undefined,
    });
    if (!traceBuild.ok) {
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: `golden_trace_build_failed: ${traceBuild.reason}`,
        nextAction: 'verify_artificer_emitted_valid_positive_plus_negative_cases',
      });
      return null;
    }

    // affectedTools: optional array. Validate element types (Runtime Rule 4) —
    // do not trust the upstream shape. Default to [] when absent/malformed.
    const validatedAffectedTools = Array.isArray(affectedTools)
      ? affectedTools.filter((t): t is string => typeof t === 'string')
      : [];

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
    let forwardedIntentContract: IntentContractV1 | undefined;
    let bearerPrincipleContentJson: string | undefined;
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
          bearerPrincipleContentJson = principleArtifact.contentJson;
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
          if (contract !== null) {
            forwardedIntentContract = contract;
          } else {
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

    // PRI-861 (CIL-003 option B): echo the bounded pain-source summary onto the
    // rule artifact so the RuleHostWriter approval card can show WHY this rule
    // exists. Connection, not creation: the value is the SAME
    // resolveFormationContext().sourceDiagnosis.summary projection the PRI-843
    // prompt path uses (clamp included) — the diagnosis artifact remains the
    // single source of truth (P4); this layer never re-summarizes and never
    // fabricates. Resolution is durable (bearer contentJson captured above,
    // store-backed walk), so fresh/resume/override assemblies are identical.
    // The resolver's NEVER-throws contract (PRI-838: store failures become
    // observable events + undefined) is trusted exactly like the prompt-path
    // caller — a defensive try here would be unreachable dead code. Absence is
    // design-legal (PRI-530 receipt contract): readers keep their tested
    // fallback — but it must be observable (rc-9).
    let painReasonSummary: string | undefined;
    const dreamerRef = readDreamerArtifactIdFromScribeArtifact(bearerPrincipleContentJson ?? null);
    const formationContext = await resolveFormationContext({
      sourceDreamerArtifactId: dreamerRef,
      artifactStore: this.artifactStore,
      lookupTask: (id) => this.lookupFormationTask(id),
      emitEvent: (eventName, eventTaskId, payload) => this.emitEvent(eventName, eventTaskId, payload),
      taskId,
    });
    const projected = formationContext?.sourceDiagnosis?.summary;
    if (typeof projected === 'string' && projected.trim() !== '') {
      painReasonSummary = projected.trim();
    } else {
      this.emitEvent('pain_reason_summary_skipped', taskId, {
        runId,
        reason: dreamerRef === undefined ? 'no_dreamer_lineage_on_scribe' : 'diagnosis_summary_unavailable',
        nextAction: 'approval_card_keeps_generic_trigger_reason',
      });
    }

    const hostContext = this.hostSemanticContext;
    const hostKinds = hostContext?.hostKinds;
    const hasHostInputContract = requiresContextVersion === 2
      && hostContext !== null
      && Array.isArray(hostKinds)
      && hostKinds.length > 0
      && hostKinds.every((kind) => typeof kind === 'string' && kind.trim() !== '')
      && Array.isArray(hostContext.tools)
      && hostContext.tools.length > 0
      && hostContext.tools.every((tool) => typeof tool.rawToolName === 'string' && tool.rawToolName.trim() !== ''
        && typeof tool.canonicalKind === 'string' && tool.canonicalKind.trim() !== '');
    let requiredFactKinds: string[] | undefined;
    let executableTrace = traceBuild.trace;
    if (typeof bearerPrincipleContentJson === 'string') {
      let scribeArtifact: unknown;
      try {
        scribeArtifact = JSON.parse(bearerPrincipleContentJson);
      } catch {
        this.emitEvent('rule_assembly_failed', taskId, {
          runId,
          reason: 'scribe_principle_artifact_unparseable',
          nextAction: 'verify_the_source_scribe_artifact_before_assembling_a_rule',
        });
        return null;
      }
      const executionConditions = extractExecutionConditions(scribeArtifact);
      if (executionConditions.corrupted) {
        this.emitEvent('rule_assembly_failed', taskId, {
          runId,
          reason: 'scribe_execution_conditions_corrupted',
          nextAction: 'repair_or_regenerate_the_source_scribe_artifact_before_assembling_a_rule',
        });
        return null;
      }
      if (executionConditions.conditions !== null) {
        requiredFactKinds = [...new Set(executionConditions.conditions.requiredFacts.filter((fact) => fact.required).map((fact) => fact.factKind))];
        if (requiredFactKinds.some((kind) => kind !== 'design_approval')) {
          this.emitEvent('rule_assembly_failed', taskId, { runId, reason: 'required_fact_contract_unsupported', requiredFactKinds,
            nextAction: 'provide_a_supported_runtime_fact_contract_before_assembly' });
          return null;
        }
        if (requiredFactKinds.length > 0) {
          const ownerBuild = Array.isArray(artificerParsed.ownerGoldenTraceCases)
            ? buildGoldenTraceFromArtificer({ cases: artificerParsed.ownerGoldenTraceCases })
            : null;
          if (ownerBuild === null || !ownerBuild.ok) {
            this.emitEvent('rule_assembly_failed', taskId, { runId, reason: 'owner_verification_cases_unavailable',
              nextAction: 'restore_the_system_owned_owner_cases_before_assembly' });
            return null;
          }
          const material = deriveRuleCodeVerification(scribeArtifact, ownerBuild.trace.cases, hostContext?.tools ?? []);
          if (material.unavailable.length > 0) {
            this.emitEvent('rule_assembly_failed', taskId, { runId, reason: 'required_fact_verification_unavailable', unavailable: material.unavailable,
              nextAction: 'restore_valid_supported_fact_material_before_assembly' });
            return null;
          }
          // The activation consumer replays this trace. Evidence-only Owner
          // labels remain verbatim alongside it, never synthetic history.
          executableTrace = { ...traceBuild.trace, cases: [...material.replayCases, ...material.counterfactuals.map((entry): GoldenTraceCase => ({
            caseId: entry.caseId, kind: entry.expectedDecision === 'allow' ? 'positive' : 'negative', toolName: entry.toolName,
            params: entry.params, expectedDecision: entry.expectedDecision, ruleContext: entry.ruleContext,
          }))] };
        }
      }
    }
    if (requiresContextVersion === 2 && !hasHostInputContract) {
      this.emitEvent('rule_host_input_contract_skipped', taskId, {
        runId,
        reason: hostContext === null ? 'host_semantic_context_missing' : 'host_semantic_context_invalid_or_empty',
        nextAction: 'provide_the_nonempty_host_semantic_projection_used_by_the_deterministic_gate',
      });
    }

    const ruleContent = {
      ...(forwardedIdentityReceipt ? { identityResolution: forwardedIdentityReceipt } : {}),
      ...(forwardedScribeArtifactId ? { sourceTrace: {
        scribeArtifactId: forwardedScribeArtifactId,
        ...(forwardedDreamerArtifactId ? { dreamerArtifactId: forwardedDreamerArtifactId } : {}),
      } } : {}),
      implementationCode,
      goldenTrace: executableTrace,
      goldenTraceCases,
      ...(artificerParsed.ownerGoldenTraceCases !== undefined ? { ownerGoldenTraceCases: artificerParsed.ownerGoldenTraceCases } : {}),
      affectedTools: validatedAffectedTools,
      // adversarialResult.passed === true is the precondition for this method;
      // the gate decision is therefore accepted_shadow.
      ruleHostGateDecision: 'accepted_shadow',
      sourceArtificerArtifactId: assemblyInput.sourceArtificerArtifactId ?? output.sourceArtificerArtifactId,
      adversarialResult: output.adversarialResult,
      ...(requiresContextVersion === 2 ? { requiresContextVersion } : {}),
      ...(hasHostInputContract ? {
        ruleHostInputContract: {
          // Input v2 adds host-owned recovery-control semantics. Old Codex /
          // WorkBuddy gates strictly reject this version rather than running
          // a new rule with an older action builder that omits the marker.
          version: 2,
          contextVersion: 2,
          hostKinds: [...hostKinds],
          ...(requiredFactKinds !== undefined ? { requiredFactKinds } : {}),
        },
      } : {}),
      // PRI-490: preserve evidenceRefs from Artificer artifact into rule artifact.
      // Only include when the array is valid (non-empty strings) — v1 rules may omit.
      ...(requiresContextVersion === 2 && Array.isArray(evidenceRefs) && evidenceRefs.every((e: unknown) => typeof e === 'string' && e.trim() !== '')
        ? { evidenceRefs: evidenceRefs as string[] }
        : {}),
      // PRI-703 Phase 1: forward the principle's intent contract verbatim —
      // the rule artifact self-carries the intent anchor it was validated
      // against (echo of the scribe single source, never a re-derivation).
      ...(forwardedIntentContract !== undefined ? { intentContract: forwardedIntentContract } : {}),
      // PRI-861: bounded echo of the formation diagnosis summary (presentation
      // evidence only — no governance authority reads it). Absent when the
      // chain carries no resolvable diagnosis; readers then keep their
      // tested fallback wording.
      ...(painReasonSummary !== undefined ? { painReasonSummary } : {}),
    };

    const ruleArtifactId = `pi-rule-${taskId}-${runId}`;
    const ruleId = `rule-${taskId}`;
    const nowIso = new Date().toISOString();
    try {
      await this.artifactStore.upsertArtifact({
        artifactId: ruleArtifactId,
        artifactKind: 'rule',
        sourceTaskId: taskId,
        sourcePrincipleId: resolvedSourcePrincipleId,
        sourceRuleId: ruleId,
        lineageArtifactIds: [...new Set([...lineageArtifactIds,
          ...(forwardedScribeArtifactId ? [forwardedScribeArtifactId] : []),
          ...(forwardedDreamerArtifactId ? [forwardedDreamerArtifactId] : []),
        ])],
        validationStatus: 'pending',
        contentJson: JSON.stringify(ruleContent),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    } catch (writeErr) {
      // PRD Decision 5 degradation: assembly write failure → principle artifact
      // already written, prompt channel usable. Do NOT crash the runner.
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: `artifact_write_failed: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
        nextAction: 'prompt_channel_fallback_available',
      });
      return null;
    }

    // Mark the fully traceable rule validated so RuleHostWriter can activate it.
    try {
      const updated = await this.artifactStore.updateValidationStatus(ruleArtifactId, 'validated');
      if (!updated) {
        this.emitEvent('rule_assembly_failed', taskId, {
          runId,
          reason: 'updateValidationStatus_returned_false',
          ruleArtifactId,
          nextAction: 'verify_artifact_store_consistency',
        });
        return null;
      }
    } catch (updateErr) {
      this.emitEvent('rule_assembly_failed', taskId, {
        runId,
        reason: `updateValidationStatus_threw: ${updateErr instanceof Error ? updateErr.message : String(updateErr)}`,
        ruleArtifactId,
        nextAction: 'verify_artifact_store_consistency',
      });
      return null;
    }

    this.emitEvent('rule_assembled', taskId, {
      runId,
      artifactId: ruleArtifactId,
      affectedTools: validatedAffectedTools,
      traceCaseCount: traceBuild.trace.cases.length,
    });
    return ruleArtifactId;
  }

  // ── Evaluator-specific: principle bearer resolution ─────────────────────────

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
