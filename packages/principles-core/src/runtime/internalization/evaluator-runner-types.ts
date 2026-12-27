import type { VerdictAuthority } from '../store/lifecycle/verdict-authority.js';
/**
 * Types, options, dependencies, and pure artifact/identity helpers for
 * EvaluatorRunner (PRI-1359 P2-2 decomposition of evaluator-runner.ts).
 *
 * Leaf module: zero runtime I/O, zero dependency on EvaluatorRunner.
 */
import type { CandidateIdentityPort } from './candidate-identity.js';
import type {
  EvaluatorOutputV1,
  EvaluatorValidator,
} from './evaluator-output.js';
import { isEvaluatorOutputV2 } from './evaluator-output.js';
import { canonicalLedgerPrincipleId } from '../activation/low-risk-writers.js';
import type { PDErrorCategory } from '../error-categories.js';
import type { RepairPayload, LastValidatorErrors } from './pitask-metadata.js';
import type { PreviousEvaluationContext, HostToolCatalogFacts } from './evaluator-prompt-builder.js';
import type { FormationContext } from './formation-context.js';
import type { OwnerEvidenceSelection } from './evidence-readiness.js';
import type { ArtificerHostSemanticContext } from './artificer-context.js';
import type { InternalizationChannel, PipelineTopologyMode, ArtifactRef } from './peer-runner-contracts.js';
import type { PeerRunnerOptions, PeerRunnerDeps } from '../runner/peer-runner-types.js';
import type { EffectivePdConfig } from '../config/pd-config-types.js';
import type { OutputLanguage } from '../language-directive.js';

/** Drop any model-shaped replay claim when this run did not execute the gate. */
export function withoutAdversarialResult(output: EvaluatorOutputV1): EvaluatorOutputV1 {
  if (!isEvaluatorOutputV2(output)) return output;
  const { adversarialResult, ...sanitized } = output;
  void adversarialResult;
  return sanitized;
}

// ── Evaluator-specific context ────────────────────────────────────────────────

/** Context built by EvaluatorRunner.buildContext() and consumed by invokeRuntime(). */
export interface EvaluatorContext {
  readonly contextHash: string;
  readonly artificerArtifact: string | null;
  readonly sourceArtificerArtifactId: string | null;
  readonly artificerLineageArtifactIds?: readonly string[];
  readonly scribeArtifact: string | null;
  readonly sourceScribeArtifactId: string | null;
  readonly dependencyRepairPayload?: RepairPayload;
  readonly previousEvaluation?: PreviousEvaluationContext;
  readonly formationContext?: FormationContext;
  readonly priorValidatorErrors?: LastValidatorErrors;
}

export interface RuleAssemblyInput {
  readonly artificerArtifact: string | null;
  readonly sourceArtificerArtifactId: string | null;
  readonly lineageArtifactIds: readonly string[];
}

export function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * PRI-843: read the AUTHORITATIVE dreamer artifact id from the scribe principle
 * artifact's `sourceTrace.dreamerArtifactId`.
 */
export function readDreamerArtifactIdFromScribeArtifact(contentJson: string | null): string | undefined {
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
 * r6 review fix (P2-1, 2026-10-12): routing via the STRUCTURED
 * `evaluation.mismatchFindings` field.
 */
export function hasPrinciplePainMismatchFinding(output: EvaluatorOutputV1): boolean {
  const findings = output.evaluation?.mismatchFindings;
  return Array.isArray(findings) && findings.length > 0;
}

export function parseArtificerArtifactRecord(contentJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(contentJson);
    return isRecordValue(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractScribeArtifactId(artificerContentJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(artificerContentJson);
  } catch {
    return null;
  }
  if (!isRecordValue(parsed)) return null;

  // RulePolicyV2 generation writes this reference from its actual Scribe
  // context, not the model's proposal. Older Artificer artifacts recorded
  // the same input in the top-level/sourceTrace fields.
  const inputContract = Object.hasOwn(parsed, 'inputContract') ? parsed.inputContract : undefined;
  if (isRecordValue(inputContract)) {
    const bound = inputContract.sourceScribeArtifactId;
    if (typeof bound === 'string' && bound.trim() !== '') return bound;
  }

  const trace = Object.hasOwn(parsed, 'sourceTrace') ? parsed.sourceTrace : undefined;
  if (isRecordValue(trace)) {
    const fromTrace = Object.hasOwn(trace, 'scribeArtifactId') ? trace.scribeArtifactId : undefined;
    if (typeof fromTrace === 'string' && fromTrace.trim() !== '') return fromTrace;
  }
  const direct = Object.hasOwn(parsed, 'sourceScribeArtifactId') ? parsed.sourceScribeArtifactId : undefined;
  if (typeof direct === 'string' && direct.trim() !== '') return direct;

  return null;
}

/**
 * Parse the Artificer artifact contentJson defensively (Runtime Contract
 * Rule 1/2/5). Returns null on any structural issue — the caller degrades.
 */
export function parseArtificerArtifact(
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
  if (!isRecordValue(parsed)) return null;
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
 * Check if an artifact's contentJson contains principle-bearing content.
 * Uses Object.hasOwn (ERR-013) and runtime type checks (ERR-001, ERR-005).
 */
export function hasPrincipleDraftContent(contentJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(contentJson);
    if (!isRecordValue(parsed)) return false;
    if (Object.hasOwn(parsed, 'principleDraft')) {
      const draft = parsed.principleDraft;
      if (isRecordValue(draft)
        && Object.hasOwn(draft, 'title') && typeof draft.title === 'string' && draft.title.trim() !== ''
        && Object.hasOwn(draft, 'statement') && typeof draft.statement === 'string' && draft.statement.trim() !== '') {
        return true;
      }
    }
    if (Object.hasOwn(parsed, 'principleId') && typeof parsed.principleId === 'string' && parsed.principleId.trim() !== ''
      && Object.hasOwn(parsed, 'text') && typeof parsed.text === 'string' && parsed.text.trim() !== '') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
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

export interface EvaluatorRunnerOptions extends PeerRunnerOptions {
  readonly hostToolCatalog?: HostToolCatalogFacts;
  readonly hostSemanticContext?: ArtificerHostSemanticContext;
  readonly effectiveConfig?: EffectivePdConfig;
}

export interface ResolvedEvaluatorRunnerOptions {
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly defaultMaxAttempts: number;
  readonly owner: string;
  readonly runtimeKind: string;
  readonly agentId: string;
  readonly outputLanguage?: OutputLanguage;
}

/** Prompt_Size_Event `nearLimit` threshold: promptChars / effectiveCapChars at or above this (Requirement 5.2). */
export const PROMPT_NEAR_LIMIT_RATIO = 0.8;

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

export interface SeedArtificerRepairParams {
  readonly verdictAuthority?: VerdictAuthority;
  readonly repairPayload: RepairPayload;
  readonly inheritedDependencyTaskIds: readonly string[];
  readonly inheritedChannel: InternalizationChannel;
  readonly inheritedPipelineMode?: PipelineTopologyMode;
  readonly inheritedTimeoutMs: number;
  readonly inheritedInputArtifactRefs: readonly ArtifactRef[];
  readonly ownerEvidenceSelection?: OwnerEvidenceSelection;
}

export interface EvaluatorRunnerDeps extends PeerRunnerDeps {
  readonly validator: EvaluatorValidator;
  readonly isRepairLoopEnabled?: () => boolean;
  readonly seedArtificerRepairTask?: (params: SeedArtificerRepairParams) => Promise<string>;
  readonly ledgerIdentity?: {
    readonly isAvailable: () => boolean;
    readonly hasPrinciple: (principleId: string) => boolean;
    readonly resolveForCandidate?: CandidateIdentityPort['resolveForCandidate'];
  };
}

export type IdentityStampFailureReason =
  | 'missing_identity'
  | 'non_canonical_identity'
  | 'invalid_identity'
  | 'identity_source_unavailable'
  | 'ambiguous_identity';

/**
 * PRI-911A — WRITER IDENTITY BOUNDARY (I1+I3): validate and canonicalize the
 * bearer artifact's `sourcePrincipleId` column against the ledger authority.
 */
export function resolveRuleSourcePrincipleId(
  record: { sourcePrincipleId?: string },
  ledgerIdentity: NonNullable<EvaluatorRunnerDeps['ledgerIdentity']> | null,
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
  if (ledgerIdentity) {
    if (!ledgerIdentity.isAvailable()) {
      return { ok: false, reason: 'identity_source_unavailable' };
    }
    if (!ledgerIdentity.hasPrinciple(principleId)) {
      return { ok: false, reason: 'invalid_identity' };
    }
  }
  return { ok: true, principleId };
}
