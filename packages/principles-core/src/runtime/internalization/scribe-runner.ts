import { CORE_DISPLAY } from '../core-principles/core-display-policy.js';
/**
 * ScribeRunner — Third peer runner for the Internalization Engine (PRI-109).
 *
 * Migrated to extend BasePeerRunner (PRI-302). The shared lease → buildContext →
 * invoke → poll → fetch → validate → succeed/fail pipeline is now in the base
 * class. This file only contains Scribe-specific logic.
 *
 * Key constraints (ADR-0003):
 *   - Uses PDRuntimeAdapter for all LLM execution (no direct SDK calls)
 *   - Does NOT directly invoke Artificer (host layer enqueues next task)
 *   - No plugin-layer imports (core is infrastructure-agnostic)
 *   - No timer-based scheduling (sleep via setTimeout is polling-only)
 *   - Uses RuntimeStateManager for all state operations
 *
 * Pipeline:
 *   1. acquireLease — isolated try/catch, lease_conflict is non-mutating
 *   2. resolve Philosopher dependency from dependencyTaskIds
 *   3. fetch Philosopher artifact via PIArtifactStore
 *   4. startRun with outputSchemaRef: 'scribe-output'
 *   5. pollUntilTerminal
 *   6. fetchOutput → validate as unknown → cast to ScribeOutputV1
 *   7. atomically commit validated output, PIArtifact and task/run success with scribe:// resultRef
 *
 * @see docs/adr/0003-peer-agent-state-machine-orchestration.md
 * @see BasePeerRunner in runner/base-peer-runner.ts
 */
import type { CandidatePrincipleIdentityResolution } from '../adapter/principle-tree-ledger-adapter.js';
import type { CandidateIdentityPort } from './candidate-identity.js';
import type { RunHandle } from '../runtime-protocol.js';
import { RUNTIME_CONTRACT_SCHEMA_VERSION } from '../schema-version.js';
import type { ScribeOutputV1, ScribeValidator } from './scribe-output.js';
import { normalizeStringEncodedIntentContract } from './scribe-output.js';
import type { TaskRecord } from '../task-status.js';
import { PDRuntimeError, type PDErrorCategory } from '../error-categories.js';
import type { EffectivePdConfig } from '../config/pd-config-types.js';
import { assembleIntentContractV2 } from './intent-contract.js';
import { hydratePITaskRecord, isFreshForNextAttempt, parseLastValidatorErrors, parseSeedSourcePainId, type LastValidatorErrors } from './pitask-metadata.js';
import { ScribePromptBuilder } from './scribe-prompt-builder.js';
import {
  FORMATION_DIAGNOSIS_TASK_KINDS,
  resolveFormationContext,
} from './formation-context.js';
import type { FormationContext, FormationTaskView } from './formation-context.js';
import type { PIArtifactRecord } from './pi-artifact.js';
import { collectUpstreamNormalisedText } from './artificer-intent-preflight.js';
import { normalizePeerValidationResult, reconcileLineageEcho } from './peer-runner-contracts.js';
import { BasePeerRunner } from '../runner/base-peer-runner.js';
import {
  candidateIdFromDreamerSeed,
} from '../activation/ledger-identity.js';
import type {
  PeerRunnerOptions,
  PeerRunnerDeps,
  PeerRunnerResult,
  PeerRunnerValidationResult,
} from '../runner/peer-runner-types.js';
import type { OutputLanguage } from '../language-directive.js';
import { validateCandidateIdentityReceipt } from '../principle-tree/rule-candidate-binding.js';
import {
  denyAllSourceMaterialAuthorization,
  type SourceMaterialAuthorizationPort,
} from '../source-material-authorization.js';
import {
  assertArtifactEvidenceAuthorized,
  collectArtifactEvidenceSourceRefs,
} from './source-authorization-boundary.js';

import { recordSourceRuleAssociationFact, type SourceRuleAssociationFact } from '../store/candidate/sqlite-source-rule-association.js';
import { finishSourceRulePrivateDraft, sourceRulePrivateDraftAlreadyDispatched, startSourceRulePrivateDraft, type SourceRuleDraftQuality } from '../store/candidate/sqlite-source-rule-private-draft.js';

class SourceRuleDraftDeferred extends Error {}

/** No human binding requested; this is not an approval or successful stage. */
function privateDraftWait(task: TaskRecord): PeerRunnerResult<ScribeOutputV1, 'waiting'> {
  return { status: 'waiting', taskId: task.taskId, attemptCount: task.attemptCount };
}

// ── Scribe-specific context ──────────────────────────────────────────────────

/** Context built by ScribeRunner.buildContext() and consumed by invokeRuntime(). */
interface ScribeContext {
  readonly identityAtStart?: CandidatePrincipleIdentityResolution;
  readonly sourceRuleDraftFact?: SourceRuleAssociationFact;
  readonly sourceRuleDraftQuality?: SourceRuleDraftQuality;
  readonly sourceRuleWait?: boolean;

  readonly contextHash: string;
  readonly philosopherArtifact: string;
  readonly sourcePhilosopherArtifactId: string;
  /**
   * PRI-816 (R-01): authoritative dreamer artifact id extracted from the
   * philosopher artifact's `sourceDreamerArtifactId`. Optional — absent on
   * pre-PRI-508 philosopher artifacts, where the scribe keeps emitting no
   * `sourceTrace.dreamerArtifactId` (backward compatible).
   */
  readonly sourceDreamerArtifactId?: string;
  /**
   * PRI-838: bounded projection of the formation evidence this formation was
   * built from — the dreamer's full (bounded) proposal set, the source
   * diagnosis, and provenance. Optional: undefined when the dreamer artifact
   * could not be resolved, in which case the prompt keeps its pre-PRI-838
   * shape exactly (legacy / degraded compatibility).
   */
  readonly formationContext?: FormationContext;
  /**
   * PRI-1047 修复 A: 上一次 attempt 的 validator 拒绝全文（读取侧已做信任
   * 边界验证 + 限界）。仅在新鲜度判定通过（sourceAttemptCount === 当前
   * attempt-1，isFreshForNextAttempt）时由 buildContext 携带——修复 attempt
   * 的 prompt 不再与首轮零差异重试。Ephemeral，不回写。
   */
  readonly priorValidatorErrors?: LastValidatorErrors;
  /** SPEC-PRI-1047: 已解析的 philosopher 依赖任务 id（validateOutput 复用 preflight 同口径上游材料走查）。 */
  readonly philosopherTaskId?: string;
  /** SPEC-PRI-1047: 任务的权威通道（intake bridge 写入；validateOutput 只对 code_tool_hook 施加锚定）。 */
  readonly channel?: string | null;
  /**
   * SIA v1.2 (SPEC §8.2 / §12): strategic anchoring is enabled for Scribe runs,
   * so the success boundary assembles and validates a complete IntentContract
   * V2 (the server owns the strategic fields).
   */
  readonly strategicAnchoring: boolean;
  /**
   * Step 3 (Exp-2): full unbounded set of upstream evidence sourceRefs for
   * model-boundary authorization re-verification before calling the LLM.
   * EMPTY when `evidenceAuthorizationUnverifiable` is set — the run must not
   * proceed on a narrowed ref list.
   */
  readonly evidenceSourceRefs: readonly string[];
  /**
   * P1-2: a stage the task topology requires could not be verified (missing,
   * purged, corrupt, or the chain cannot be walked). invokeRuntime fails
   * closed instead of running on a truncated / narrowed source set.
   */
  readonly evidenceAuthorizationUnverifiable?: ScribeEvidenceAuthorizationUnverifiable;
}

/**
 * P1-2: why the Scribe's upstream evidence could not be verified. Ids and
 * causes only — never evidence text (it may be logged / surfaced).
 */
interface ScribeEvidenceAuthorizationUnverifiable {
  readonly stage:
    | 'philosopher_artifact'
    | 'dreamer_artifact'
    | 'dreamer_task'
    | 'dependency_row'
    | 'diagnostic_stage'
    | 'diagnosis_artifact'
    | 'formation_context';
  /** The artifact or task the cause refers to (`<taskKind>:<taskId>` for a stage). */
  readonly refId: string;
  readonly cause: string;
  readonly nextAction: string;
}

interface ScribeUpstreamEvidence {
  readonly evidenceSourceRefs: string[];
  readonly evidenceAuthorizationUnverifiable?: ScribeEvidenceAuthorizationUnverifiable;
}

const SCRIBE_UPSTREAM_REPAIR_NEXT_ACTION =
  'Repair or re-run the named upstream stage, then retry the Scribe task; no model input was produced from unverified evidence.';

/** rc-1/rc-2: an artifact body counts as read only when it is a non-null, non-array JSON object. */
function readUntrustedArtifactObject(contentJson: string): object | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return undefined;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
}

/**
 * P1-2 second round (PR #2872 review F3): a REQUIRED artifact that parses as a
 * JSON object but does not satisfy its stage's output contract is corrupt for
 * verification purposes — `collectArtifactEvidenceSourceRefs` would silently
 * shrink to a narrowed ref set. Minimal contract checks only (lawful EMPTY
 * arrays stay valid); deep schema validation remains the stage validators' job.
 */
function dreamerArtifactShapeMatchesContract(parsed: object): boolean {
  const candidates = Reflect.get(parsed, 'candidates');
  const contextRefs = Reflect.get(parsed, 'contextRefs');
  return Array.isArray(candidates) && Array.isArray(contextRefs);
}

function diagnosisArtifactShapeMatchesContract(stageKind: string, parsed: object): boolean {
  if (stageKind === 'diag_distiller') {
    // Lawful distiller output has no evidence block; its principle abstraction is the required carrier.
    const abstractedPrinciple = Reflect.get(parsed, 'abstractedPrinciple');
    return typeof abstractedPrinciple === 'string' && abstractedPrinciple.trim() !== '';
  }
  // diag_router / diag_rootcause: the evidence block must exist as an array (lawfully possibly empty).
  return Array.isArray(Reflect.get(parsed, 'evidence'));
}

/**
 * PRI-816 (R-01): extract the authoritative dreamer artifact id from the
 * philosopher artifact content (rc-1: content is untrusted). Access uses
 * `Reflect.get` + a runtime type guard — no `as` cast, per the rc-2 contract
 * this PR claims. Returns undefined when absent or malformed; the scribe
 * then simply omits `sourceTrace.dreamerArtifactId` (pre-PRI-508 compatible).
 */
function extractSourceDreamerArtifactId(philosopherContentJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(philosopherContentJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  if (!Object.hasOwn(parsed, 'sourceDreamerArtifactId')) return undefined;
  const value = Reflect.get(parsed, 'sourceDreamerArtifactId');
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value;
}

// ── Result Types (backward-compatible exports) ───────────────────────────────

export type ScribeRunnerResultStatus = 'succeeded' | 'failed' | 'retried' | 'waiting';

export interface ScribeRunnerResult {
  readonly status: ScribeRunnerResultStatus;
  readonly taskId: string;
  readonly runId?: string;
  readonly artifactId?: string;
  readonly resultRef?: string;
  readonly contextHash?: string;
  readonly output?: ScribeOutputV1;
  readonly errorCategory?: PDErrorCategory;
  readonly failureReason?: string;
  readonly attemptCount: number;
}

// ── Constructor Options (backward-compatible exports) ────────────────────────

/**
 * SIA v1.2: the Scribe owns the V2 assembly boundary; `effectiveConfig`
 * carries runner configuration such as degradation flags (ADR-0019).
 */
export type ScribeRunnerOptions = PeerRunnerOptions & {
  readonly effectiveConfig?: EffectivePdConfig;
};

export interface ResolvedScribeRunnerOptions {
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly defaultMaxAttempts: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId: string;
  /** Owner's preferred language for principle generation (PRI-336). Undefined = no directive. */
  readonly outputLanguage?: OutputLanguage;
  /** Whether to inject CORE_PRINCIPLES into the scribe prompt (default: true). */
  readonly coreGrounding: boolean;
}

export const DEFAULT_SCRIBE_RUNNER_OPTIONS: Readonly<Omit<ResolvedScribeRunnerOptions, 'owner' | 'runtimeKind'>> = {
  pollIntervalMs: 5_000,
  timeoutMs: 300_000,
  defaultMaxAttempts: 3,
  agentId: 'scribe',
  coreGrounding: CORE_DISPLAY.late,
} as const;

export function resolveScribeRunnerOptions(options: ScribeRunnerOptions): ResolvedScribeRunnerOptions {
  return {
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_SCRIBE_RUNNER_OPTIONS.pollIntervalMs,
    timeoutMs: options.timeoutMs ?? DEFAULT_SCRIBE_RUNNER_OPTIONS.timeoutMs,
    defaultMaxAttempts: options.defaultMaxAttempts ?? DEFAULT_SCRIBE_RUNNER_OPTIONS.defaultMaxAttempts,
    owner: options.owner,
    runtimeKind: options.runtimeKind,
    agentId: options.agentId ?? DEFAULT_SCRIBE_RUNNER_OPTIONS.agentId,
    outputLanguage: options.outputLanguage,
    coreGrounding: options.coreGrounding ?? DEFAULT_SCRIBE_RUNNER_OPTIONS.coreGrounding,
  };
}

// ── Dependencies (backward-compatible; extends PeerRunnerDeps) ───────────────

export interface ScribeRunnerDeps extends PeerRunnerDeps {
  readonly validator: ScribeValidator;
  /**
   * I2 — CHAIN STAMPING (Phase 3 Option A′, §6 of
   * docs/architecture/principle-identity-reconciliation.md; Owner review of
   * PR #1856 P1: the activation gate must not cut the live chain).
   *
   * When provided, ScribeRunner stamps the ledger principle identity onto the
   * artifact it writes: scribe context carries the dreamer artifact id, whose
   * task seed carries the candidateId, which the ledger maps back to the
   * principle minted at intake. Stamping is fail-soft — an unresolvable chain
   * writes the artifact unstamped and emits an observable event; the
   * activation boundary then either resolves the identity from lineage or
   * refuses. Ambiguity (0 or >1 ledger matches) is never guessed.
   *
   * PRI-915: `isAvailable` separates an unreadable ledger (transient outage,
   * surfaced in the skip event reason) from a genuinely unresolved chain.
   */
  readonly ledgerIdentity?: Partial<CandidateIdentityPort> & {
    readonly isAvailable: () => boolean;
    readonly readPrincipleVersion?: (principleId: string) => number | undefined;
    readonly listForCandidate: (candidateId: string) => readonly { readonly id: string }[];
  };
  /**
   * Step 3 (Exp-2): model-boundary authorization re-verification port
   * (PRI-1283 R2). Absent defaults to fail-closed `denyAllSourceMaterialAuthorization`
   * for consent-governed sourceRefs.
   */
  readonly sourceMaterialAuthorization?: SourceMaterialAuthorizationPort;
  /** Internal workspace composition checks the existing Code Rule capability. */
  readonly isSourceRuleDraftCapabilityEnabled?: () => boolean;
  readonly sourceRuleDraftQuality?: (fact:SourceRuleAssociationFact)=>SourceRuleDraftQuality|null;

}

// ── ScribeRunner ─────────────────────────────────────────────────────────────

export class ScribeRunner extends BasePeerRunner<ScribeContext, ScribeOutputV1, 'waiting'> {
  private readonly validator: ScribeValidator;
  private readonly ledgerIdentity?: ScribeRunnerDeps['ledgerIdentity'];
  private readonly sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
  private readonly isSourceRuleDraftCapabilityEnabled?: () => boolean;
  private readonly sourceRuleDraftQuality?: (fact:SourceRuleAssociationFact)=>SourceRuleDraftQuality|null;
  private selectedSourceRuleDraft: SourceRuleAssociationFact | undefined;
  private selectedSourceRuleQuality: SourceRuleDraftQuality | undefined;

  private draftQuality(fact: SourceRuleAssociationFact): SourceRuleDraftQuality|null {
    return this.sourceRuleDraftQuality === undefined ? 'independent' : this.sourceRuleDraftQuality(fact);
  }


  constructor(deps: ScribeRunnerDeps, options: ScribeRunnerOptions) {
    super(deps, options, {
      runnerName: 'scribe',
      expectedTaskKind: 'scribe',
      defaultAgentId: 'scribe',
      resultRefPrefix: 'scribe',
      effectiveConfig: options.effectiveConfig,
    });
    this.validator = deps.validator;
    this.ledgerIdentity = deps.ledgerIdentity;
    this.sourceMaterialAuthorization = deps.sourceMaterialAuthorization ?? denyAllSourceMaterialAuthorization;
    this.isSourceRuleDraftCapabilityEnabled = deps.isSourceRuleDraftCapabilityEnabled;
    this.sourceRuleDraftQuality = deps.sourceRuleDraftQuality;
  }

  /** Identity absence awaits Owner action and consumes no model attempt. */
  override async run(taskId: string): Promise<PeerRunnerResult<ScribeOutputV1, 'waiting'>> {
    this.selectedSourceRuleDraft = undefined;
    this.selectedSourceRuleQuality = undefined;
    if (this.ledgerIdentity?.resolveForCandidate) {
      const task = await this.stateManager.getTask(taskId);
      if (task && (task.status === 'pending' || task.status === 'retry_wait') && hydratePITaskRecord(task)?.channel === 'code_tool_hook') {
        let identity: CandidatePrincipleIdentityResolution | undefined;
        let context: ScribeContext;
        try {
          // buildContext already resolves identityAtStart for this port;
          // reusing it avoids a second artifact/task/ledger resolution pass.
          context = await this.buildContext(taskId);
          identity = context.identityAtStart;
        } catch {
          // Context problems belong to the base runner's state machine, which
          // owns lease acquisition and failure/retry transitions.
          return super.run(taskId);
        }
        if (context.sourceRuleWait || context.sourceRuleDraftFact !== undefined) {
          const dispatched = sourceRulePrivateDraftAlreadyDispatched(this.stateManager.connection, task.taskId);
          if (context.sourceRuleDraftFact === undefined || !this.isSourceRuleDraftCapabilityEnabled?.()
            || context.evidenceAuthorizationUnverifiable !== undefined || dispatched) {
            const diagnostic = ScribeRunner.privateDraftDiagnostic(task, dispatched
              ? 'source_rule_dispatch_unconfirmed' : 'source_rule_waiting_for_evidence', dispatched ? 1 : 0);
            await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(taskId, task.diagnosticJson ?? null, {
              status: 'needs_human_review', diagnosticJson: diagnostic,
            }, { expectedStatus: task.status, expectedLeaseOwner: null, expectedLeaseExpiresAt: null, transitionAuthority: 'owner_attention_park' });
            return privateDraftWait(task);
          }
          this.selectedSourceRuleDraft = context.sourceRuleDraftFact;
          this.selectedSourceRuleQuality = context.sourceRuleDraftQuality;
          return super.run(taskId);
        }
        if (identity && identity.status !== 'resolved') {
          // Keep the historical machine-readable park code for recovery.
          // It never instructs the Owner to link a principle. Chain/data
          // failures retain their own code and no model has been used.
          const ownerBindable = identity.reason === 'missing'
            || identity.reason === 'ambiguous'
            || identity.reason === 'conflicting_authorities'
            || identity.reason === 'target_missing'
            || identity.reason === 'target_ineligible'
            || identity.reason === 'binding_revoked';
          const reason = identity.reason === 'ledger_unavailable'
            ? 'identity_source_unavailable'
            : ownerBindable ? 'awaiting_owner_binding' : 'identity_chain_broken';
          const diagnostic: unknown = task.diagnosticJson ? JSON.parse(task.diagnosticJson) : {};
          const metadata = diagnostic !== null && typeof diagnostic === 'object' && !Array.isArray(diagnostic) ? diagnostic : {};
          await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(taskId, task.diagnosticJson ?? null, {
            status: 'needs_human_review',
            diagnosticJson: JSON.stringify({
              ...metadata,
              identityPreflight: {
                reason,
                detail: identity.reason,
                stage: 'preflight_before_generation',
                generated: false,
                modelRequests: 0,
                nextAction: ownerBindable
                  ? 'No draft is ready for approval. PD requires verifiable source evidence; no manual linkage is needed.'
                  : identity.nextAction,
              },
            }),
          }, { expectedStatus: task.status, expectedLeaseOwner: null, expectedLeaseExpiresAt: null, transitionAuthority: 'owner_attention_park' });
          this.emitEvent('identity_preflight_blocked', taskId, { reason, detail: identity.reason, stage: 'preflight_before_generation', modelRequests: 0 });
          return { status: 'failed', taskId, errorCategory: 'input_invalid', failureReason: `${reason}:${identity.reason}`, attemptCount: task.attemptCount };
        }
      }
    }
    return super.run(taskId);
  }

  private static privateDraftDiagnostic(task: TaskRecord, reason: string, modelRequests: number): string {
    const metadata: unknown = JSON.parse(task.diagnosticJson ?? '{}');
    const past = metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    return JSON.stringify({ ...past, identityPreflight: {
      reason, detail: reason, stage: 'preflight_before_generation', generated: false, modelRequests,
    } });
  }

  protected override async deferInvocation(input: { taskId: string; task: TaskRecord; error: unknown }): Promise<PeerRunnerResult<ScribeOutputV1, 'waiting'> | null> {
    if (!(input.error instanceof SourceRuleDraftDeferred) && this.selectedSourceRuleDraft === undefined) return null;
    const dispatched = sourceRulePrivateDraftAlreadyDispatched(this.stateManager.connection, input.taskId);
    if (!dispatched && !(input.error instanceof SourceRuleDraftDeferred)) return null;
    const loadedTask = await this.stateManager.getTask(input.taskId);
    // An interrupted task in a new lease is never closed by the earlier worker.
    if (!loadedTask || loadedTask.status !== 'leased' || loadedTask.leaseGeneration !== this.requireLeaseFence().leaseGeneration) return null;
    const current = loadedTask;
    const reason = dispatched ? 'source_rule_dispatch_unconfirmed' : 'source_rule_waiting_for_evidence';
    await this.stateManager.markTaskNeedsHumanReview({
      taskId: input.taskId, fence: this.requireLeaseFence(), runId: this.requireExecutionRunId(), failureReason: reason,
      diagnosticJson: ScribeRunner.privateDraftDiagnostic(current, reason, dispatched ? 1 : 0),
    });
    return privateDraftWait(current);
  }

  protected override retainRejectedOutput(): boolean {
    return this.selectedSourceRuleDraft === undefined;
  }

  /** Stamp/bind only from the persisted Dreamer seed, not from its ID spelling. */
  private async resolveSeedCandidateId(context: ScribeContext): Promise<string | null> {
    if (!context.sourceDreamerArtifactId) return null;
    const dreamer = await this.artifactStore.getArtifactById(context.sourceDreamerArtifactId);
    if (!dreamer?.sourceTaskId) return null;
    const task = await this.stateManager.getTask(dreamer.sourceTaskId);
    return task?.taskKind === 'dreamer' ? candidateIdFromDreamerSeed(task.diagnosticJson) : null;
  }

  private async resolveCurrentIdentity(context: ScribeContext): Promise<CandidatePrincipleIdentityResolution> {
    const candidateId = await this.resolveSeedCandidateId(context);
    if (!candidateId || !this.ledgerIdentity?.resolveForCandidate) return { status: 'unresolved', reason: 'candidate_missing', nextAction: 'Inspect the persisted dreamer lineage.' };
    return this.ledgerIdentity.resolveForCandidate(candidateId);
  }

  // ── Abstract implementations ───────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/class-methods-use-this
  get permanentErrorCategories(): ReadonlySet<PDErrorCategory> {
    return new Set(['storage_unavailable', 'workspace_invalid', 'capability_missing', 'cancelled', 'input_invalid']);
  }

  async buildContext(taskId: string): Promise<ScribeContext> {
    const task = await this.stateManager.getTask(taskId);
    if (!task) {
      throw new PDRuntimeError('input_invalid', `Task ${taskId} not found`);
    }

    const piTask = hydratePITaskRecord(task);
    const deps = piTask?.dependencyTaskIds ?? [];

    if (deps.length === 0) {
      throw new PDRuntimeError('input_invalid', 'Philosopher dependency artifact not found');
    }

    for (const depId of deps) {
      const depTask = await this.stateManager.getTask(depId);
      if (!depTask) continue;
      if (depTask.taskKind !== 'philosopher') continue;
      if (depTask.status !== 'succeeded') {
        this.emitEvent('dependency_not_succeeded', taskId, {
          depTaskId: depId,
          depStatus: depTask.status,
        });
        continue;
      }

      const depPiTask = hydratePITaskRecord(depTask);
      const artifacts = await this.artifactStore.listBySourceTaskId(depId);
      if (artifacts.length > 0) {
        const [firstArtifact] = artifacts;
        if (!firstArtifact) continue;
        const artifactRef = depPiTask?.outputArtifactRefs?.[0]?.ref ?? `pi-artifact://${depId}`;
        // PRI-816 (R-01): authoritative dreamer lineage, extracted from the
        // philosopher artifact's own `sourceDreamerArtifactId` (a required
        // field of philosopher-output-v1). The scribe prompt copies this
        // into `sourceTrace.dreamerArtifactId` instead of scraping artifact
        // content with a mismatched field name.
        const sourceDreamerArtifactId = extractSourceDreamerArtifactId(firstArtifact.contentJson);

        // PRI-838 (DC-1): resolve the formation evidence the id above points
        // at. Before this, the scribe held the identifier and never dereferenced
        // it — the source pain, the diagnosis and the dreamer's alternatives
        // were structurally dropped. Best-effort and never blocking: an
        // unresolvable formation yields `undefined` and the prompt keeps its
        // pre-PRI-838 shape. rc-9: every degradation emits an observable event.
        const resolvedFormationContext = await resolveFormationContext({
          sourceDreamerArtifactId,
          artifactStore: this.artifactStore,
          lookupTask: (id) => this.lookupFormationTask(id),
          emitEvent: (eventName, eventTaskId, payload) => this.emitEvent(eventName, eventTaskId, payload),
          taskId,
        });
        const formationContext = resolvedFormationContext;

        // The context hash now covers the evidence the prompt actually carries,
        // matching what dreamer-runner already does for its own predecessors.
        const contextRefs = [
          artifactRef,
          ...(formationContext !== undefined
            ? [
                formationContext.provenance.sourceDreamerArtifactId,
                ...(formationContext.provenance.sourceDiagnosisArtifactId !== null
                  ? [formationContext.provenance.sourceDiagnosisArtifactId]
                  : []),
              ]
            : []),
        ];

        // Step 3 (Exp-2) / P1-2: the upstream-evidence expectation is derived
        // from the task topology — never from what the formation resolver
        // happened to project — and every RAW upstream artifact is re-read so
        // the authorization gate sees the complete, untruncated sourceRef set.
        const upstreamEvidence = await this.collectVerifiedUpstreamEvidence({
          philosopherArtifactId: firstArtifact.artifactId,
          sourceDreamerArtifactId,
          formationContext: resolvedFormationContext,
        });

        // PRI-1047 修复 A: 携带新鲜的上一轮 validator 拒绝（镜像
        // ArtificerRunner 的 priorValidatorErrors 消费模式）。
        const priorValidatorErrors = this.readFreshPriorValidatorErrors(taskId, task);
        const context: ScribeContext = {
          contextHash: BasePeerRunner.hashContextRefs(contextRefs),
          philosopherArtifact: firstArtifact.contentJson,
          sourcePhilosopherArtifactId: firstArtifact.artifactId,
          sourceDreamerArtifactId,
          ...(formationContext !== undefined ? { formationContext } : {}),
          philosopherTaskId: depId,
          channel: piTask?.channel ?? null,
          strategicAnchoring: true,
          evidenceSourceRefs: upstreamEvidence.evidenceSourceRefs,
          ...(upstreamEvidence.evidenceAuthorizationUnverifiable !== undefined
            ? { evidenceAuthorizationUnverifiable: upstreamEvidence.evidenceAuthorizationUnverifiable }
            : {}),
          ...(priorValidatorErrors !== undefined ? { priorValidatorErrors } : {}),
        };
        if (!this.ledgerIdentity?.resolveForCandidate) return context;
        const identityAtStart = await this.resolveCurrentIdentity(context);
        if (context.channel !== 'code_tool_hook' || !this.isSourceRuleDraftCapabilityEnabled || identityAtStart.status === 'resolved') {
          return { ...context, identityAtStart };
        }
        const candidateId = await this.resolveSeedCandidateId(context);
        if (!candidateId) return { ...context, identityAtStart };
        if (sourceRulePrivateDraftAlreadyDispatched(this.stateManager.connection, taskId)) {
          return { ...context, identityAtStart, sourceRuleWait: true };
        }
        if (identityAtStart.reason !== 'missing') return { ...context, identityAtStart };
        const persisted = recordSourceRuleAssociationFact({
          connection: this.stateManager.connection, candidateId, sourceMaterialAuthorization: this.sourceMaterialAuthorization,
        });
        if (persisted.status !== 'waiting') {
          const quality = this.draftQuality(persisted.fact);
          return quality !== null
            ? { ...context, identityAtStart, sourceRuleDraftFact:persisted.fact, sourceRuleDraftQuality: quality }
            : { ...context, identityAtStart, sourceRuleWait: true };
        }
        // No faithful v2 receipt means this is not a new machine-source candidate.
        // An incomplete or ambiguous modern source waits without assigning IDs to the Owner.
        const sourceRuleWait = !['source_rule_missing', 'source_round_missing', 'source_router_receipt_unavailable',
          'existing_owner_binding_history'].includes(persisted.reason);
        return { ...context, identityAtStart, ...(sourceRuleWait ? { sourceRuleWait: true } : {}) };
      }
    }

    throw new PDRuntimeError('input_invalid', 'Philosopher dependency artifact not found');
  }

  /**
   * P1-2 (PR #2865 remediation): establish the upstream-evidence expectation
   * of the Scribe model boundary and collect the COMPLETE evidence sourceRef
   * set of the RAW upstream artifacts.
   *
   * The lawful formation chain is `diagnosis? → dreamer → philosopher →
   * scribe`: the dreamer the philosopher names always exists (a required,
   * validated philosopher-output field), while a diagnostic stage is optional
   * and can only appear in the dreamer task's dependency set. Hence:
   *
   *   A. no diagnostic stage among the dreamer's dependencies → the diagnosis
   *      is legitimately absent; the run degrades exactly as before;
   *   B. a stage the topology requires cannot be read (missing, purged,
   *      corrupt), or the chain cannot be walked at all → the context is
   *      marked unverifiable and invokeRuntime fails closed. B is never
   *      converted into A.
   *
   * Nothing here decides authorization — `assertArtifactEvidenceAuthorized`
   * remains the one gate, fed with every sourceRef BEFORE any budget cap can
   * drop entries. The returned reasons carry ids and causes only, never
   * evidence text.
   */
  private async collectVerifiedUpstreamEvidence(params: {
    readonly philosopherArtifactId: string;
    readonly sourceDreamerArtifactId: string | undefined;
    readonly formationContext: FormationContext | undefined;
  }): Promise<ScribeUpstreamEvidence> {
    const { formationContext } = params;
    const unverifiable = (
      detail: Omit<ScribeEvidenceAuthorizationUnverifiable, 'nextAction'>,
    ): ScribeUpstreamEvidence => ({
      evidenceSourceRefs: [],
      evidenceAuthorizationUnverifiable: { ...detail, nextAction: SCRIBE_UPSTREAM_REPAIR_NEXT_ACTION },
    });

    // 1. The dreamer the philosopher names — the only way the Scribe locates
    //    the formation evidence. A succeeded philosopher always carries it.
    if (params.sourceDreamerArtifactId === undefined) {
      return unverifiable({
        stage: 'philosopher_artifact',
        refId: params.philosopherArtifactId,
        cause: 'carries no sourceDreamerArtifactId, so the dreamer evidence cannot be located',
      });
    }
    const { sourceDreamerArtifactId } = params;
    let dreamerArtifact: PIArtifactRecord | null | undefined;
    try {
      dreamerArtifact = await this.artifactStore.getArtifactById(sourceDreamerArtifactId);
    } catch (error) {
      return unverifiable({
        stage: 'dreamer_artifact',
        refId: sourceDreamerArtifactId,
        cause: `could not be read (${error instanceof Error ? error.message : String(error)})`,
      });
    }
    if (!dreamerArtifact) {
      return unverifiable({ stage: 'dreamer_artifact', refId: sourceDreamerArtifactId, cause: 'is missing or purged' });
    }
    const parsedRawDreamer = readUntrustedArtifactObject(dreamerArtifact.contentJson);
    if (parsedRawDreamer === undefined) {
      return unverifiable({ stage: 'dreamer_artifact', refId: sourceDreamerArtifactId, cause: 'is not a readable JSON object' });
    }
    if (!dreamerArtifactShapeMatchesContract(parsedRawDreamer)) {
      return unverifiable({
        stage: 'dreamer_artifact',
        refId: sourceDreamerArtifactId,
        cause: 'violates the dreamer output contract (candidates/contextRefs arrays missing or mistyped)',
      });
    }

    // 2. The diagnosis expectation comes from the dreamer TASK's dependency
    //    set — the only place a diagnostic stage may lawfully appear.
    //
    //    PR #2872 review F4/F5: an unreadable dreamer row / unreadable dreamer
    //    metadata / unreadable dependency row must NOT silently take the
    //    "legitimately absent" branch. For an unreadable DEPENDENCY row the
    //    attribution looks at what the dependency actually PRODUCED: a
    //    diagnostic-shaped artifact makes it a required diagnosis source
    //    (gated like any other); NO artifact at all proves a zero contribution
    //    and the dependency is skipped.
    const dreamerProbe = await this.resolveFormationTaskStrict(dreamerArtifact.sourceTaskId);
    if (dreamerProbe.status !== 'readable') {
      return unverifiable({
        stage: 'dreamer_task',
        refId: dreamerArtifact.sourceTaskId,
        cause: dreamerProbe.status === 'row_missing'
          ? 'is not resolvable, so whether a diagnostic stage belongs to this chain cannot be established'
          : 'metadata is unreadable, so its dependency list cannot be trusted',
      });
    }
    const dreamerTask = dreamerProbe.view;
    const dependencyProbes = await Promise.all(
      dreamerTask.dependencyTaskIds.map(async (id) => ({ id, probe: await this.resolveFormationTaskStrict(id) })),
    );
    const diagnosticDependencies: { readonly id: string; readonly view: FormationTaskView }[] = dependencyProbes
      .filter((entry): entry is { id: string; probe: { status: 'readable'; view: FormationTaskView } } =>
        entry.probe.status === 'readable' && (FORMATION_DIAGNOSIS_TASK_KINDS as readonly string[]).includes(entry.probe.view.taskKind))
      .map((entry) => ({ id: entry.id, view: entry.probe.view }));
    const succeededDiagnostics = diagnosticDependencies.filter((entry) => entry.view.status === 'succeeded');
    const unsucceededDiagnostic = succeededDiagnostics.length === 0 ? diagnosticDependencies[0] : undefined;
    if (unsucceededDiagnostic !== undefined) {
      // The stage IS part of this chain but never produced a verified
      // result: the evidence the dreamer consumed cannot be verified.
      return unverifiable({
        stage: 'diagnostic_stage',
        refId: `${unsucceededDiagnostic.view.taskKind}:${unsucceededDiagnostic.id}`,
        cause: `is ${unsucceededDiagnostic.view.status}, so its evidence cannot be verified`,
      });
    }

    // Every unreadable-row dependency is attributed through ALL of its
    // artifacts (PR #2872 round-3 multi-dependency hardening): do not stop at
    // the first diagnostic artifact, and never ignore attributed artifacts
    // merely because a readable diagnostic dependency also succeeded.
    const attributedDiagnosticArtifacts: { readonly taskId: string; readonly parsed: object }[] = [];
    for (const entry of dependencyProbes) {
      if (entry.probe.status === 'readable') continue;
      const artifacts = await this.artifactStore.listBySourceTaskId(entry.id);
      if (artifacts.length === 0) continue;
      for (const artifact of artifacts) {
        const parsedDependency = readUntrustedArtifactObject(artifact.contentJson);
        if (parsedDependency === undefined) {
          return unverifiable({
            stage: 'diagnosis_artifact',
            refId: artifact.artifactId,
            cause: '(unreadable dependency row) is not a readable JSON object',
          });
        }
        const distillerShape = typeof Reflect.get(parsedDependency, 'abstractedPrinciple') === 'string';
        if (!distillerShape && !Array.isArray(Reflect.get(parsedDependency, 'evidence'))) {
          return unverifiable({
            stage: 'diagnosis_artifact',
            refId: artifact.artifactId,
            cause: '(unreadable dependency row) matches no diagnostic stage output contract, so its evidence cannot be attributed',
          });
        }
        attributedDiagnosticArtifacts.push({ taskId: entry.id, parsed: parsedDependency });
      }
    }

    if (succeededDiagnostics.length === 0 && attributedDiagnosticArtifacts.length === 0) {
      if (formationContext === undefined) {
        return unverifiable({
          stage: 'formation_context',
          refId: sourceDreamerArtifactId,
          cause: 'could not be resolved although the dreamer artifact is readable',
        });
      }
      // A: legitimately absent — degrade exactly as before.
      return {
        evidenceSourceRefs: collectArtifactEvidenceSourceRefs({
          dreamerContent: parsedRawDreamer,
          extraRefs: [...formationContext.dreamerContextRefs],
        }),
      };
    }

    // 3. Validate EVERY readable diagnostic dependency artifact AND collect
    //    evidence refs from ALL readable + attributed diagnostic artifacts so
    //    no corrupt or revoked upstream dependency can hide behind a clean one.
    const verifiedDiagnosisContents: object[] = [];
    for (const dep of succeededDiagnostics) {
      const depArtifacts = await this.artifactStore.listBySourceTaskId(dep.id);
      if (depArtifacts.length === 0) {
        return unverifiable({
          stage: 'diagnosis_artifact',
          refId: `${dep.view.taskKind}:${dep.id}`,
          cause: 'is missing or purged',
        });
      }
      for (const diagnosisArtifact of depArtifacts) {
        const parsedRawDiagnosis = readUntrustedArtifactObject(diagnosisArtifact.contentJson);
        if (parsedRawDiagnosis === undefined) {
          return unverifiable({
            stage: 'diagnosis_artifact',
            refId: diagnosisArtifact.artifactId,
            cause: `(${dep.view.taskKind}) is not a readable JSON object`,
          });
        }
        if (!diagnosisArtifactShapeMatchesContract(dep.view.taskKind, parsedRawDiagnosis)) {
          return unverifiable({
            stage: 'diagnosis_artifact',
            refId: diagnosisArtifact.artifactId,
            cause: `(${dep.view.taskKind}) violates its stage output contract (required fields missing or mistyped)`,
          });
        }
        verifiedDiagnosisContents.push(parsedRawDiagnosis);
      }
    }
    for (const attributed of attributedDiagnosticArtifacts) {
      verifiedDiagnosisContents.push(attributed.parsed);
    }

    if (formationContext === undefined) {
      return unverifiable({
        stage: 'formation_context',
        refId: sourceDreamerArtifactId,
        cause: 'could not be resolved although the dreamer and diagnosis artifacts are readable',
      });
    }
    const aggregatedDiagnosisRefs = verifiedDiagnosisContents.flatMap((diagnosisContent) =>
      collectArtifactEvidenceSourceRefs({ diagnosisContent }),
    );
    return {
      evidenceSourceRefs: collectArtifactEvidenceSourceRefs({
        dreamerContent: parsedRawDreamer,
        extraRefs: [
          ...aggregatedDiagnosisRefs,
          ...formationContext.sourceDiagnosis?.evidence.map((entry) => entry.sourceRef) ?? [],
          ...formationContext.dreamerContextRefs,
        ],
      }),
    };
  }

  /**
   * P1-2 second round (PR #2872 review F3/F4/F5): strict formation-task probe.
   * Unlike {@link lookupFormationTask} — which degrades unreadable PI metadata
   * to an EMPTY dependency list and thereby lets a corrupt dreamer row pass as
   * "legitimately no diagnostic stage" — this probe separates the three
   * trust-relevant states: readable, row missing, metadata unreadable.
   */
  private async resolveFormationTaskStrict(taskId: string): Promise<
    { readonly status: 'readable'; readonly view: FormationTaskView }
    | { readonly status: 'row_missing' }
    | { readonly status: 'metadata_unreadable' }
  > {
    const task = await this.stateManager.getTask(taskId);
    if (!task) return { status: 'row_missing' };
    const pi = hydratePITaskRecord(task);
    if (pi === null) return { status: 'metadata_unreadable' };
    return {
      status: 'readable',
      view: { taskKind: pi.taskKind, status: pi.status, dependencyTaskIds: pi.dependencyTaskIds },
    };
  }

  /**
   * PRI-838: narrow task view for formation-context resolution.
   *
   * Phase identity exists ONLY on the task row — every PI artifact is written
   * with `artifact_kind = 'principle'`, so the diagnostic predecessor cannot be
   * identified from artifact records alone (see formation-context.ts).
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
   * PRI-1047 修复 A: 读取上一 attempt 的 lastValidatorErrors 并做新鲜度
   * 判定（isFreshForNextAttempt，sourceAttemptCount === 当前 leased attempt-1）。
   * 陈旧/缺 lease 时不回喂，仅发一个 suppression 事件（rc-9）——跨 epoch
   * （reopen 后 attemptCount 归零）旧错误永不混入新轮（rc-7）。
   */
  private readFreshPriorValidatorErrors(taskId: string, task: TaskRecord): LastValidatorErrors | undefined {
    const record = parseLastValidatorErrors(task.diagnosticJson);
    if (record === null) return undefined;
    if (!isFreshForNextAttempt(record, this.currentLeasedAttempt)) {
      this.emitEvent('prior_validator_errors_suppressed', taskId, {
        recordedAt: record.recordedAt,
        errorCount: record.errors.length,
        sourceAttemptCount: record.sourceAttemptCount,
        currentAttempt: this.currentLeasedAttempt,
        reason: this.currentLeasedAttempt === undefined
          ? 'no_lease_context'
          : 'stale_for_current_attempt',
      });
      return undefined;
    }
    return record;
  }

  /**
   * SPEC-PRI-1047 修复 A: 与 artificer intent preflight 完全同口径的上游
   * 材料解析（collectUpstreamNormalisedText：philosopher 意图字段 + PRI-1018
   * formation 诊断 evidence notes，含 philosopher↔scribe dreamer 血缘与
   * pain lineage 校验）。读取失败/不可解析 → 返回 undefined 并发事件
   * （rc-9），锚定检查降级由 preflight 既有停点兜底。
   */
  private async resolveUpstreamAnchorMaterial(taskId: string, context: ScribeContext, candidateOutput: unknown): Promise<{ normalisedText: string } | null | undefined> {
    if (context.philosopherTaskId === undefined) return undefined;
    let material: { normalisedText: string } | null;
    try {
      material = await collectUpstreamNormalisedText(
        async (depId: string) => this.stateManager.getTask(depId),
        (sourceTaskId: string) => this.artifactStore.listBySourceTaskId(sourceTaskId),
        {
          scribeDependencyTaskIds: [context.philosopherTaskId],
          formationSource: {
            scribeContentJson: JSON.stringify(candidateOutput),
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
    } catch (error: unknown) {
      this.emitEvent('anchor_material_unavailable', taskId, {
        reason: 'upstream_material_read_failed',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    // rc-9（SPEC §3.2）：collectUpstreamNormalisedText 返回 null 的每一种
    // 不可解析形态（philosopher 工件损坏 / dreamer 血缘错配 / pain 血缘
    // 错配 / 空材料池）同样发事件——锚定降级必须可观测，不能只在抛错时可见。
    if (material === null) {
      this.emitEvent('anchor_material_unavailable', taskId, {
        reason: 'upstream_material_unresolvable',
      });
    }
    return material;
  }

  async invokeRuntime(taskId: string, context: ScribeContext): Promise<RunHandle> {
    const unverifiable = context.evidenceAuthorizationUnverifiable;
    if (unverifiable !== undefined) {
      // P1-2: fail closed. A stage the topology requires could not be
      // verified, so the sourceRef set is incomplete and the authorization
      // gate below could only pass by not seeing the missing material.
      throw new PDRuntimeError(
        'input_invalid',
        `source_authorization_unverifiable: ${unverifiable.stage} '${unverifiable.refId}' ${unverifiable.cause}; Scribe model input for task ${taskId} is blocked. nextAction: ${unverifiable.nextAction}`,
        {
          code: 'source_authorization_unverifiable',
          stage: unverifiable.stage,
          refId: unverifiable.refId,
          cause: unverifiable.cause,
          nextAction: unverifiable.nextAction,
        },
      );
    }

    const {coreGrounding} = this.resolvedOptions;

    let parsedPhilosopherArtifact: unknown;
    try {
      parsedPhilosopherArtifact = JSON.parse(context.philosopherArtifact);
    } catch {
      parsedPhilosopherArtifact = context.philosopherArtifact;
    }

    const builder = new ScribePromptBuilder({ coreGrounding, outputLanguage: this.resolvedOptions.outputLanguage });
    const { message, systemPrompt } = builder.buildPrompt({
      taskId,
      contextHash: context.contextHash,
      philosopherArtifact: parsedPhilosopherArtifact,
      sourcePhilosopherArtifactId: context.sourcePhilosopherArtifactId,
      ...(context.sourceDreamerArtifactId !== undefined
        ? { sourceDreamerArtifactId: context.sourceDreamerArtifactId }
        : {}),
      // PRI-838: formation evidence (dreamer proposals + source diagnosis +
      // provenance) rides in the payload; the addendum that assigns it priority
      // is appended to the system prompt by the builder.
      ...(context.formationContext !== undefined ? { formationContext: context.formationContext } : {}),
      strategicAnchoring: context.strategicAnchoring,
      outputLanguage: this.resolvedOptions.outputLanguage,
      coreGrounding,
    });

    // Rollout needs_revision 修订轮反馈 (P0-E): 任务元数据带 revisionFeedback 时
    // 注入 prompt,让 scribe 针对性修订而非盲目重写。缺失 = 首轮,行为不变。
    const revisionFeedback = await this.resolveRevisionFeedback(taskId);
    // PRI-1047 修复 A: 新鲜的上一轮 validator 拒绝全文回喂（字段级锚定/
    // 结构错误），修复 attempt 不再与首轮零差异重试（EP-05）。
    const priorErrorsBlock = context.priorValidatorErrors !== undefined
      ? `\n\n<previous_validation_errors>\nYour previous attempt was REJECTED by the deterministic validator with these exact errors (fix every one of them; the same material is re-checked):\n${context.priorValidatorErrors.errors.map((error) => `- ${error}`).join('\n')}\n</previous_validation_errors>`
      : '';
    const finalMessage = revisionFeedback
      ? `${message}\n\n<revision_feedback>\n${revisionFeedback}\n</revision_feedback>${priorErrorsBlock}`
      : `${message}${priorErrorsBlock}`;

    // Step 3 (Exp-2): run the authorization re-verification AFTER the last
    // await (resolveRevisionFeedback) and immediately before startRun so no
    // revocation landing during feedback lookup can slip into the LLM request.
    try {
      assertArtifactEvidenceAuthorized({
        stage: 'scribe', taskId, evidenceSourceRefs: context.evidenceSourceRefs, port: this.sourceMaterialAuthorization,
      });
    } catch (error) {
      if (this.selectedSourceRuleDraft !== undefined) throw new SourceRuleDraftDeferred();
      throw error;
    }

    if (this.selectedSourceRuleDraft !== undefined || context.sourceRuleDraftFact !== undefined || context.sourceRuleWait) {
      const fact = context.sourceRuleDraftFact;
      if (fact === undefined || this.selectedSourceRuleDraft?.sourceDigest !== fact.sourceDigest || !this.isSourceRuleDraftCapabilityEnabled?.()
        || this.selectedSourceRuleQuality === undefined || context.sourceRuleDraftQuality !== this.selectedSourceRuleQuality
        || this.draftQuality(fact) !== this.selectedSourceRuleQuality) {
        throw new SourceRuleDraftDeferred();
      }
      const dispatched = startSourceRulePrivateDraft({
        connection: this.stateManager.connection, sourceMaterialAuthorization: this.sourceMaterialAuthorization,
        fact, evidenceSourceRefs: context.evidenceSourceRefs, fence: this.requireLeaseFence(), runId: this.requireExecutionRunId(),
      });
      if (dispatched !== 'started') throw new SourceRuleDraftDeferred();
    }

    return this.runtimeAdapter.startRun({
      agentSpec: { agentId: this.resolvedOptions.agentId, schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      taskRef: { taskId },
      inputPayload: finalMessage,
      contextItems: [],
      outputSchemaRef: 'scribe-output',
      timeoutMs: this.resolvedOptions.timeoutMs,
      systemPrompt,
    });
  }

  /** 修订轮反馈 (P0-E): 读取任务元数据 revisionFeedback, 缺失返回 null */
  private async resolveRevisionFeedback(taskId: string): Promise<string | null> {
    try {
      const task = await this.stateManager.getTask(taskId);
      if (!task) return null;
      const piTask = hydratePITaskRecord(task);
      const feedback = piTask?.revisionFeedback;
      return typeof feedback === 'string' && feedback.trim() !== '' ? feedback : null;
    } catch {
      return null; // 反馈读取失败不阻断首轮语义 (rc-9: 修订路由已有事件记录)
    }
  }

  async validateOutput(output: unknown, taskId: string, context: ScribeContext): Promise<PeerRunnerValidationResult> {
    // SPEC-PRI-1047 修复 A: code_tool_hook 渠道在成功边界前用与 preflight
    // 同口径的上游材料执行锚定检查——错误引用不能先被标成功。上游材料
    // 不可解析时降级跳过（事件可观测），preflight 既有停点兜底。
    //
    // SIA v1.2: the same object also carries the strategic-mode flag so the
    // model-authored V2 surface is checked on every channel. The object is only
    // created when one of the two reasons applies, so a legacy flag-off
    // non-code run keeps passing `undefined` exactly as before.
    const strategicAnchoring = context.strategicAnchoring === true;
    let anchoring: { upstreamAnchorMaterial?: { normalisedText: string } | null; strategicAnchoring?: boolean } | undefined;
    if (context.channel === 'code_tool_hook' || strategicAnchoring) {
      const upstream = context.channel === 'code_tool_hook'
        ? await this.resolveUpstreamAnchorMaterial(taskId, context, output)
        : undefined;
      anchoring = {
        strategicAnchoring,
        ...(context.channel === 'code_tool_hook' ? { upstreamAnchorMaterial: upstream ?? null } : {}),
      };
    }
    const result = await this.validator.validate(output, taskId, context.sourcePhilosopherArtifactId, anchoring);

    return normalizePeerValidationResult(result);
  }

  /**
   * PRI-1047 修复 A: 成功后的清理——任务成功时定点删除 diagnosticJson 顶层
   * lastValidatorErrors 键（不再把上一轮拒绝留在已成功任务上；新鲜度判定
   * 本已屏蔽，这是显式清理要求）。CAS 失败仅发事件、不阻断成功（rc-9；
   * 读取侧 sourceAttemptCount 新鲜度仍是正确性兜底）。
   */
  private async clearLastValidatorErrorsOnSuccess(taskId: string, task: TaskRecord): Promise<void> {
    if (task.diagnosticJson === null || task.diagnosticJson === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(task.diagnosticJson);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    if (!Object.hasOwn(parsed, 'lastValidatorErrors')) return;
    Reflect.deleteProperty(parsed, 'lastValidatorErrors');
    const updated = await this.stateManager.updateTaskIfDiagnosticJsonUnchanged(
      taskId,
      task.diagnosticJson,
      { diagnosticJson: JSON.stringify(parsed) },
      { expectedStatus: 'succeeded', expectedLeaseGeneration: this.requireLeaseFence().leaseGeneration },
    );
    if (!updated) {
      this.emitEvent('last_validator_errors_cleanup_conflict', taskId, {
        reason: 'cas_lost_to_concurrent_writer',
      }, true);
    }
  }

  // eslint-disable-next-line @typescript-eslint/max-params
  async succeedTask(
    taskId: string,
    runId: string,
    output: ScribeOutputV1,
    task: TaskRecord,
    contextHash: string,
    context: ScribeContext,
  ): Promise<PeerRunnerResult<ScribeOutputV1, 'waiting'>> {
    // Lineage consistency: sourcePhilosopherArtifactId must match buildContext result (ERR-004).
    if (output.sourcePhilosopherArtifactId !== context.sourcePhilosopherArtifactId) {
      throw new PDRuntimeError(
        'output_invalid',
        `sourcePhilosopherArtifactId mismatch: expected ${context.sourcePhilosopherArtifactId}, got ${output.sourcePhilosopherArtifactId}`,
      );
    }

    if (this.selectedSourceRuleDraft !== undefined) {
      const draft = context.strategicAnchoring ? this.assembleStrategicContract(taskId, output, context) : output;
      const final = context.sourceRuleDraftFact === undefined || this.selectedSourceRuleQuality === undefined || !this.isSourceRuleDraftCapabilityEnabled?.() ? 'not_started' : finishSourceRulePrivateDraft({
        connection: this.stateManager.connection, sourceMaterialAuthorization: this.sourceMaterialAuthorization,
        fact: context.sourceRuleDraftFact, qualityKind: this.selectedSourceRuleQuality, evidenceSourceRefs: context.evidenceSourceRefs, fence: this.requireLeaseFence(), runId,
      }, JSON.stringify(draft));
      if (final !== 'awaiting_quality') {
        const current = await this.stateManager.getTask(taskId) ?? task;
        const reason = 'source_rule_dispatch_unconfirmed';
        await this.stateManager.markTaskNeedsHumanReview({
          taskId, fence: this.requireLeaseFence(), runId, failureReason: reason, diagnosticJson: ScribeRunner.privateDraftDiagnostic(current, reason, 1),
        });
      }
      return privateDraftWait(task);
    }

    // SIA v1.2 (SPEC §8.2 / §8.3): with intent anchoring enabled the server
    // assembles the authoritative V2 contract from Stage A's artifact. An
    // incomplete V2 is a HARD failure here — never a silent downgrade to V1.
    const finalOutput = context.strategicAnchoring
      ? this.assembleStrategicContract(taskId, output, context)
      : output;

    const fence = this.requireLeaseFence();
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

    // I2 — CHAIN STAMPING (fail-soft): resolve the ledger principle id from
    // the scribe → dreamer artifact → dreamer task seed (candidateId) → ledger
    // chain and stamp it onto the artifact. Unresolvable/ambiguous chains
    // write the artifact unstamped with an observable event — the activation
    // boundary then refuses or resolves from lineage; never a guess.
    let stampedPrincipleId: string | null = null;
    const identity = this.ledgerIdentity?.resolveForCandidate ? await this.resolveCurrentIdentity(context) : null;
    // These terminal identity refusals bypass the base runner's mark-failed
    // path, so the attempt lease must be released here: a lingering lease
    // would keep the Owner's bounded binding revision (reviseRuleBindingOnce)
    // refused with task_lease_present forever.
    const parkForOwnerIdentityAction = async (reason: string, nextAction: string): Promise<PeerRunnerResult<ScribeOutputV1, 'waiting'>> => {
      await this.stateManager.markTaskNeedsHumanReview({ taskId, fence, runId, failureReason: reason });
      this.emitEvent('identity_preflight_blocked', taskId, { reason, nextAction }, true);
      return { status: 'failed', taskId, errorCategory: 'input_invalid', failureReason: reason, attemptCount: task.attemptCount };
    };
    if (identity?.status === 'resolved' && hydratePITaskRecord(task)?.channel === 'code_tool_hook'
      && !validateCandidateIdentityReceipt(context.identityAtStart, identity)) {
      return parkForOwnerIdentityAction('identity_changed_during_generation', 'review_binding_and_preserve_the_current_revision_budget');
    }
    if (identity && identity.status !== 'resolved' && hydratePITaskRecord(task)?.channel === 'code_tool_hook') {
      return parkForOwnerIdentityAction(identity.reason, identity.nextAction);
    }
    const receipt = identity?.status === 'resolved' ? {
      candidateId: identity.candidateId, basis: identity.basis, principleId: identity.principleId,
      ...(identity.bindingRevision !== undefined ? { bindingRevision: identity.bindingRevision } : {}),
      ...(identity.decisionId !== undefined ? { decisionId: identity.decisionId } : {}),
    } : undefined;
    if (this.ledgerIdentity) {
      try {
        stampedPrincipleId = identity?.status === 'resolved' ? identity.principleId : await this.resolveLedgerStampPrincipleId(context);
      } catch (stampErr) {
        this.emitEvent('identity_stamp_failed', taskId, {
          runId,
          errorMessage: stampErr instanceof Error ? stampErr.message : String(stampErr),
        });
      }
      if (stampedPrincipleId === null) {
        // PRI-915: an unreadable ledger collapses listForCandidate to `[]`;
        // that skip is a transient outage, not an unresolvable chain — say so
        // instead of reporting the generic skip reason.
        const ledgerUnavailable = !this.ledgerIdentity.isAvailable();
        this.emitEvent('identity_stamp_skipped', taskId, {
          runId,
          reason: ledgerUnavailable
            ? 'ledger_unavailable: the principle ledger exists but cannot be read; stamping is not decidable right now'
            : 'ledger principle id unresolved from scribe chain (missing dreamer lineage, unreadable seed, or 0/>1 ledger matches)',
        });
      }
    }

    // Freeze the ledger version with the artifact. Model output has no version authority.
    const version = stampedPrincipleId === null ? undefined
      : this.ledgerIdentity?.readPrincipleVersion?.(stampedPrincipleId);
    const principleVersion = version !== undefined && Number.isSafeInteger(version) && version >= 0
      ? version : undefined;

    // Publish the artifact and task/run success in the existing fenced SQLite
    // unit. A superseded writer must never overwrite the winning artifact.
    const artifactId = `pi-art-${taskId}-${runId}`;
    const now = new Date().toISOString();
    const resultRef = `${this.config.resultRefPrefix}://${runId}`;
    try {
      await this.stateManager.commitPIArtifactAndFinalize({
        fence,
        runId,
        resultRef,
        outputPayload: JSON.stringify(finalOutput),
        artifact: {
          artifactId,
          artifactKind: 'principle',
          sourceTaskId: taskId,
          lineageArtifactIds,
          validationStatus: 'pending',
          ...(stampedPrincipleId !== null ? { sourcePrincipleId: stampedPrincipleId } : {}),
          contentJson: JSON.stringify({
            ...finalOutput,
            principleVersion,
            ...(stampedPrincipleId !== null && principleVersion !== undefined ? { principleDigest: `${stampedPrincipleId}@${principleVersion}` } : {}),
            ...(receipt ? { identityResolution: receipt } : {}),
          }),
          createdAt: now,
          updatedAt: now,
        },
      });
    } catch (artifactErr) {
      if (artifactErr instanceof PDRuntimeError && artifactErr.category === 'lease_conflict') {
        return this.stalePublicationResult(task, runId, 'artifact commit');
      }
      this.emitEvent('artifact_write_failed', taskId, {
        runId,
        errorMessage: artifactErr instanceof Error ? artifactErr.message : String(artifactErr),
      });
      return this.retryOrFail({
        taskId,
        task,
        errorCategory: 'artifact_commit_failed',
        failureReason: `PIArtifact atomic commit failed: ${artifactErr instanceof Error ? artifactErr.message : String(artifactErr)}`,
      });
    }

    try {
      await this.clearLastValidatorErrorsOnSuccess(taskId, task);
    } catch (error) {
      this.emitEvent('last_validator_errors_cleanup_conflict', taskId, {
        reason: 'post_commit_cleanup_failed',
        errorMessage: error instanceof Error ? error.message : String(error),
      }, true);
    }

    this.emitEvent('task_succeeded', taskId, {
      attemptCount: task.attemptCount,
      resultRef,
      principleTitle: finalOutput.principleDraft.title,
      ...(stampedPrincipleId !== null ? { sourcePrincipleId: stampedPrincipleId } : {}),
    }, true);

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

  private stalePublicationResult(task: TaskRecord, runId: string, phase: string): PeerRunnerResult<ScribeOutputV1, 'waiting'> {
    this.emitStaleCommitRejected(task.taskId, phase);
    return {
      status: 'failed',
      taskId: task.taskId,
      runId,
      errorCategory: 'lease_conflict',
      failureReason: `Lease lost during Scribe ${phase}; stale writes were rejected`,
      attemptCount: task.attemptCount,
    };
  }

  /**
   * SIA v1.2 (SPEC §7.1 / §8.3 producer table): assemble the complete
   * IntentContractV2 on the server.
   *
   * The model may only contribute `conflicts[]` and `corePrincipleRefs`. The
   * strategic reference, relevance, rationale and conflict status are derived
   * from the fixed Stage A artifact — the Scribe never re-judges relevance and
   * never authors the content hash.
   */
  private assembleStrategicContract(taskId: string, output: ScribeOutputV1, context: ScribeContext): ScribeOutputV1 {
    const base = output.intentContract;
    if (base === undefined) {
      throw new PDRuntimeError(
        'output_invalid',
        'intentContract is missing while intent anchoring is enabled — a complete IntentContractV2 cannot be assembled.',
      );
    }
    const diagnosis = context.formationContext?.sourceDiagnosis;
    const provenance = context.formationContext?.provenance;
    const tension = diagnosis?.intentTension;
    // REVIEW FIX (PR #2652 comment 10): the budget ladder may drop the whole
    // `sourceDiagnosis` block, but the strategic IDENTITY survives in
    // `provenance.strategicIntent` by design (SPEC §9.2). Reading only the
    // diagnosis block lost the fixed reference exactly when the context was
    // tight, producing a V2 contract that claimed no strategic basis.
    const strategicIntentIdentity = diagnosis?.intentSnapshot ?? provenance?.strategicIntent;
    const assembly = assembleIntentContractV2({
      base,
      // Stage A availability is an identity fact, not a content fact.
      diagnosisAvailable: provenance?.sourceDiagnosisArtifactId !== null && provenance?.sourceDiagnosisArtifactId !== undefined,
      ...(strategicIntentIdentity !== undefined
        ? {
            strategicIntentRef: {
              contentHash: strategicIntentIdentity.contentHash,
              capturedAt: strategicIntentIdentity.capturedAt,
            },
          }
        : {}),
      ...(tension !== undefined
        ? { intentTension: { relatedIntentFields: tension.relatedIntentFields, explanation: tension.explanation } }
        : {}),
      // P1-3: locatable evidence pool used to verify a model-authored
      // `confirmed` conflict. When the diagnosis block was dropped this is
      // absent, so unverifiable confirmations are stored as potential.
      ...(diagnosis !== undefined
        ? { diagnosisEvidenceRefs: diagnosis.evidence.map((entry) => entry.sourceRef) }
        : {}),
      // SPEC §20.1 / P1-1: ALWAYS pass the server-derived authored set. A
      // formation without a projected snapshot yields an EMPTY set, so a
      // historical / hand-built artifact can never fall back to the permissive
      // "no filter" path and re-acquire authority for model-declared sections.
      authoredSectionKeys: diagnosis?.intentSnapshot?.sections.map((section) => section.key) ?? [],
      modelContract: base,
    });
    if (!assembly.ok) {
      throw new PDRuntimeError('output_invalid', `IntentContract V2 assembly failed: ${assembly.errors.join('; ')}`);
    }
    if (assembly.overrides.length > 0) {
      this.emitEvent('strategic_contract_override', taskId, {
        overriddenFields: assembly.overrides,
        reason: 'server_derived_strategic_fields_are_authoritative',
      });
    }
    this.emitEvent('strategic_contract_assembled', taskId, {
      relevance: assembly.contract.strategicAssessment.relevance,
      conflictStatus: assembly.contract.strategicAssessment.conflictStatus,
      hasStrategicIntent: assembly.contract.strategicIntent !== undefined,
      corePrincipleRefCount: assembly.contract.corePrincipleRefs?.length ?? 0,
    });
    return { ...output, intentContract: assembly.contract };
  }

  /**
   * I2 — resolve the ledger principle id for chain stamping.
   *
   * Chain: scribe context's dreamer artifact id → dreamer artifact record →
   * its source task's persisted diagnostic_json (authoritative candidateId,
   * written by intake-to-internalization-bridge) → ledger principles
   * derived from that candidate. Exactly one match is required — 0 or >1
   * stays unresolved (never guessed).
   */
  private async resolveLedgerStampPrincipleId(context: ScribeContext): Promise<string | null> {
    const ledger = this.ledgerIdentity;
    if (!ledger) return null;

    // PRI-915: an unreadable ledger collapses listForCandidate to `[]`, but
    // the stamp must not rely on that collapse — while unavailable, the
    // resolution is not decidable, full stop. The caller's skip event then
    // reports ledger_unavailable instead of the generic chain reason.
    if (!ledger.isAvailable()) return null;

    const candidateId = await this.resolveSeedCandidateId(context);
    if (!candidateId) return null;

    const matches = ledger.listForCandidate(candidateId);
    if (matches.length !== 1) return null;
    return matches[0]?.id ?? null;
  }

  // ── Optional hooks ─────────────────────────────────────────────────────────

  /**
   * Re-inject taskId if stripped by stripLineageFields (PRI-272 / ERR-008).
   * Only fill when absent via Object.hasOwn — present-but-falsy values
   * must reach validation and fail loud (Runtime Contract Rule 3).
   *
   * The generatedAt override is handled by the base class via
   * super.postFetchTransform().
   */
  protected override postFetchTransform(taskId: string, untrustedOutput: unknown, _context: ScribeContext): void {
    super.postFetchTransform(taskId, untrustedOutput, _context);
    // Shared lineage echo gate (PRI-541): reconciles taskId,
    // sourcePhilosopherArtifactId and sourceTrace.philosopherArtifactId
    // against the authoritative context value before validation — a wrong
    // echo previously dead-ended as output_invalid.
    // PRI-816 (R-01): when the context carries an authoritative
    // sourceDreamerArtifactId, `sourceTrace.dreamerArtifactId` is now echo-
    // corrected the same way (a wrong/absent copy used to strand the dreamer
    // lineage: artificer's resolveDreamerContext silently lost the five
    // dreamer dimensions). A fresh model no longer emits these fields.
    // Without an authoritative dreamer value, omit it instead of trusting an echo.
    const record = untrustedOutput !== null && typeof untrustedOutput === 'object' && !Array.isArray(untrustedOutput)
      ? untrustedOutput as Record<string, unknown> : undefined;
    const hadTrace = record !== undefined && Object.hasOwn(record, 'sourceTrace');
    const dreamerTraceFields =
      _context.sourceDreamerArtifactId !== undefined
        ? [{ field: 'dreamerArtifactId', authoritativeValue: _context.sourceDreamerArtifactId }]
        : [];
    const correctedFields = reconcileLineageEcho(untrustedOutput, {
      topFields: [
        { field: 'taskId', authoritativeValue: taskId },
        { field: 'sourcePhilosopherArtifactId', authoritativeValue: _context.sourcePhilosopherArtifactId },
      ],
      trace: {
        traceField: 'sourceTrace',
        fields: [
          { field: 'philosopherArtifactId', authoritativeValue: _context.sourcePhilosopherArtifactId },
          ...dreamerTraceFields,
        ],
      },
    });
    const trace = record?.sourceTrace;
    if (_context.sourceDreamerArtifactId === undefined && trace !== null && typeof trace === 'object'
      && !Array.isArray(trace) && Object.hasOwn(trace, 'dreamerArtifactId')) {
      Reflect.deleteProperty(trace, 'dreamerArtifactId');
      correctedFields.push('sourceTrace.dreamerArtifactId');
    }
    // A missing trace is now the expected model contract, not an echo error.
    const unexpectedCorrections = correctedFields.filter(field => field !== 'sourceTrace' || hadTrace);
    if (unexpectedCorrections.length > 0) {
      this.emitEvent('lineage_echo_corrected', taskId, { correctedFields: unexpectedCorrections });
    }
    if (normalizeStringEncodedIntentContract(untrustedOutput)) {
      this.emitEvent('intent_contract_string_normalized', taskId, {});
    }
  }

  protected override emitSuccessTelemetry(taskId: string, output: ScribeOutputV1): void {
    this.emitEvent('principle_draft_generated', taskId, {
      principleTitle: output.principleDraft.title,
    });
  }
}
