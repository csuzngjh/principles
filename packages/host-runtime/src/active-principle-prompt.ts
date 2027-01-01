import {
  SqliteActivationStateStore,
  SqliteConnection,
  SqlitePIArtifactStore,
  computeFeatureFlagsFromConfig,
  filterPromptActivations,
  renderPrinciplesToDirectives,
  // PRI-1137 final review P1-2: exact additive measurement of the shared
  // directive render — the packer decides by arithmetic, renders once.
  measureSharedDirectiveBlockChars,
  sharedDirectiveBaseChars,
  resolvePrincipleFromArtifact,
  resolvePromptBudget,
  selectPromptDirectivesByTier,
  type ActivatedPrinciple,
  type GovernanceHostKind,
  type PromptBudgetResolution,
  type PromptSelectionPolicy,
  type TieredSelectionMode,
  type TieredWithheldEntry,
} from '@principles/core/runtime';
import fs from 'node:fs';
import { escapeXml } from '@principles/core/prompt-builder';
import { loadPdConfigForPlugin } from './pd-config.js';
import { readPromptActivationAuthorities, readPromptActivationAuthority } from './prompt-activation-authority.js';
import { ADAPTIVE_DECISION_MAX_CANDIDATE_CHARS } from './adaptive-decision-protocol.js';
import { revalidateAdaptivePrinciple } from './adaptive-principle-revalidation.js';
import {
  computePrincipleCorpusFingerprint,
  isShortContinuation,
  type SessionPrincipleSelectionCoordinator,
} from './session-async-principle-selection.js';
import {
  DEFAULT_LEXICAL_SCORING_CONFIG,
  getDefaultLexicalContinuationTracker,
  scorePrinciplesLexically,
} from './local-lexical-principle-scorer.js';
import { buildActiveIntentPrompt } from './intent-doc-reader.js';
import {
  loadSymbolicScorerFormula,
  readPrincipleAuditStatsFromTrajectory,
  readSessionSpiralRiskFromTrajectory,
  scorePrinciplesSymbolically,
} from './symbolic-principle-scorer.js';
import type { AdaptiveSelectionModel } from './adaptive-selection.js';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';

/** PRI-904 SPEC §10: bounded diagnostic id lists (mirrors the core selector's cap of 16). */
export const MAX_SHARED_DIAGNOSTIC_IDS = 16;

/** PRI-1150: bounded per-assembly presence-expectation entries (design v2 §2.1). */
export const MAX_SHARED_PRESENCE_EXPECTATIONS = 64;

/**
 * PR #3108 review: session ids that mean "the host bound no real session". `openclaw:session-
 * unavailable` is the OpenClaw adapter's sentinel and `unknown` its evidence-commit fallback;
 * as a session-selection cache key either one would make every unbound conversation of a
 * workspace share a single score set.
 */
const PLACEHOLDER_SESSION_IDS: ReadonlySet<string> = new Set(['', 'unknown', 'openclaw:session-unavailable']);

/** PRI-1150: one frozen per-principle expectation for prompt presence forensics. */
export interface SharedInjectedExpectation {
  activationId: string;
  /**
   * The EXACT escaped `<directive>` slice this assembly embedded (renderer
   * contract — already escaped once; consumers must not re-escape).
   */
  bodyText: string;
  bodyChars: number;
  /** False when the assembly truncated this directive (never yields a full_hit). */
  bodyComplete: boolean;
}

export interface ActivePrinciplePromptResult {
  additionalContext: string;
  principleIds: string[];
  activationIds: string[];
  artifactIds: string[];
  warnings: string[];
  budget: number;
  truncated: boolean;
  /** PRI-904: budget-packing policy that produced this selection. */
  selectionPolicy?: PromptSelectionPolicy;
  /** PRI-904: candidates that reached the budget selector. */
  eligibleCount?: number;
  /**
   * PRI-904: circular scan start; present only under fair_rotation_v1 AND only when that
   * rotation pack is what this result delivers (a session-tiered pack is not a rotation).
   */
  rotationStartIndex?: number;
  /**
   * PRI-1137: the trusted round key this fair rotation actually advanced on.
   * Present only under fair_rotation_v1 — the injection event mirrors it as
   * `selectionRoundOrdinal`, so the recorded round can never disagree with
   * the selection that produced the payload. Absent for a session-tiered pack,
   * for the same reason as `rotationStartIndex`.
   */
  selectionRoundOrdinal?: number;
  /** PRI-904 (bounded, max 16): activation ids dropped for insufficient remaining budget. */
  droppedActivationIds?: string[];
  /** PRI-904 (bounded, max 16): activation ids that cannot fit even in an empty payload. */
  oversizedActivationIds?: string[];
  /**
   * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001: provenance of the `budget` this
   * selection ran under (capacity source/status + the resolved context
   * window). Present on every result; `legacy_fallback` + `unknown` means
   * no model capacity could be confirmed and the fixed budget was used.
   */
  budgetCapacitySource?: PromptBudgetResolution['capacitySource'];
  budgetCapacityStatus?: PromptBudgetResolution['capacityStatus'];
  budgetContextWindowTokens?: number | null;
  budgetPolicyVersion?: PromptBudgetResolution['policyVersion'];
  /** SPEC §7 v0.2: bounded fallback reason code; present only on legacy_fallback. */
  budgetFallbackReason?: PromptBudgetResolution['fallbackReason'];
  /** Non-sensitive log context (provider/model ids); never emitted to events. */
  budgetFallbackDetail?: string;
  /** Assembly-only status; it does not assert that the host delivered the prompt. */
  adaptivePacking?: AdaptivePackingReport;
  /**
   * PRI-1150: per-principle frozen expectation set, rendered SAME-SOURCE with
   * `additionalContext` (one render pass, no second read). Revision is not
   * available at this layer and is deliberately absent — consumers record
   * unknown rather than inventing one. Memory-only forensics; PD-internal
   * contract, never sent to the OpenClaw host.
   */
  injectedExpectations?: SharedInjectedExpectation[];
  /** PRI-1150: injected directives dropped by the frozen-set cap (visibility fact). */
  injectedExpectationsOverflow?: number;
  /**
   * Phase 3: bounded Owner-facing receipt when session-level tiered selection
   * ran for this turn (mode, cache provenance, Always-On coverage, withheld reasons).
   * Present ONLY when the delivered `additionalContext` is that tiered pack; an
   * adaptive fallback that re-packed through the ordinary rotation/FIFO packer
   * carries no receipt, because the receipt would describe a pack not delivered.
   */
  tieredSelection?: TieredSelectionReceipt;
}

export interface TieredSelectionReceipt {
  readonly mode: TieredSelectionMode;
  readonly cacheLookup: 'hit_ok' | 'hit_partial' | 'cold_start' | 'corpus_changed' | 'expired' | 'transient_input';
  readonly refreshScheduled: boolean;
  readonly refreshReason: string;
  readonly scorerBackend?: 'decisions' | 'local_llm' | 'local_lexical' | 'local_symbolic';
  readonly inheritedContinuation?: boolean;
  readonly alwaysOnIncludedIds: readonly string[];
  readonly alwaysOnOverflowIds: readonly string[];
  readonly withheld: readonly TieredWithheldEntry[];
}

export interface SessionSelectionOptions {
  readonly backend?: 'decisions' | 'local_llm' | 'local_lexical' | 'local_symbolic';
  readonly coordinator?: SessionPrincipleSelectionCoordinator;
  readonly sessionId: string;
  readonly hostKind?: string;
  readonly turnId?: string;
  /** Keep Always-On and Native tiers, but never reuse/write a session score without a bound instruction. */
  readonly transientInput?: true;
  readonly currentInstruction?: string;
  readonly recentToolNames?: readonly string[];
  readonly recentToolNamesProvider?: () => readonly string[] | undefined;
  /** True when `local_symbolic` was activated implicitly without explicit config. */
  readonly isImplicitDefault?: boolean;
  readonly model?: AdaptiveSelectionModel;
  readonly alwaysOnPrincipleIds?: ReadonlySet<string>;
  readonly relevanceThreshold?: number;
  readonly passthroughMaxItems?: number;
  readonly maxDynamicItems?: number;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** A synchronous host may end this wave sooner than the configured background budget. */
  readonly outerDeadlineAt?: number;
}

export interface AdaptivePackingReport {
  source?: 'native_gap';
  status: 'target_present' | 'prioritized' | 'unavailable';
  reason?: string;
  targetActivationId: string;
  targetArtifactId?: string;
  hookInvocationId?: string;
  displacedActivationIds: string[];
  /** Internal return-boundary checks; these snapshots are not delivery evidence. */
  targetSnapshot?: ActivatedPrinciple;
  displacedSnapshot?: ActivatedPrinciple;
  replacementPermission?: 'listed' | 'fair_rotation';
  targetBody?: string;
  nativeBaseline?: ActivePrinciplePromptResult;
  deadlineAt?: number;
}

export interface PromptActivationCandidates {
  /** Positive batch evidence only. A failed bulk lookup never grants automatic swaps. */
  lowRiskArtifactIds?: ReadonlySet<string>;
  principles: ActivatedPrinciple[];
  warnings: string[];
  /** true = prompt flag off or state.db missing — candidates are necessarily empty */
  aborted: boolean;
  selfReportEnabled: boolean;
  /**
   * PRI-1137: the `abstraction_layer_v1` route context is retired — every host
   * now reads the same candidate set. Field removed rather than pinned false,
   * so no consumer can branch on a dead route marker.
   */
}

/**
 * PR #1844 follow-up: the activation READ half of buildActivePrinciplePromptContext,
 * exported so the console budget projection can share the exact same input
 * selection (FIFO activations → artifact resolve) without duplicating logic.
 */
export async function readPromptActivationCandidates(input: {
  workspaceDir: string;
  /**
   * PRI-1137: annotate each candidate with its authority. The shared runtime is
   * now the ONLY prompt route, so this must stay on for the production read —
   * the retired OpenClaw list route rendered `authority="owner"`/`"system_policy"`
   * per directive, and dropping it would silently weaken the P0-G INV-05
   * guarantee that a low-risk auto-activation is never represented as Owner-approved.
   */
  includeAuthority?: boolean;
  /**
   * Additional adaptive reads must not hold the host behind SQLite's synchronous
   * busy wait. Only the adaptive revalidation read opts in.
   */
  noBusyWait?: boolean;
  /**
   * Opt-in enrichment for local lexical scoring: batch-read
   * `principles.trigger_pattern` on the same read-only connection (fail-open
   * to `applicability` if the table/column is missing or unreadable).
   */
  includeTriggerPatterns?: boolean;
}): Promise<PromptActivationCandidates> {
  const warnings: string[] = [];
  const principles: ActivatedPrinciple[] = [];
  const lowRiskArtifactIds = new Set<string>();
  const config = loadPdConfigForPlugin(input.workspaceDir);
  if (!config.ok) {
    warnings.push(...config.errors.map((error) => `config_invalid: ${error.reason}; nextAction=${error.nextAction}`));
  }
  const { flags } = computeFeatureFlagsFromConfig(config.effective);
  const { prompt: promptFlag } = flags;
  if (!promptFlag?.enabled) {
    warnings.push('prompt_feature_disabled; nextAction=set features.prompt.enabled=true in .pd/config.yaml');
    return { principles, warnings, aborted: true, selfReportEnabled: false };
  }
  // PRI-532: agent self-report instruction rides the directive template unconditionally.
  const selfReportEnabled = true;

  let connection: SqliteConnection | undefined;
  const stateDbPath = resolveStateDbPath(input.workspaceDir);
  if (!fs.existsSync(stateDbPath)) {
    warnings.push('activation_db_not_found; nextAction=initialize_workspace_runtime_state');
    return { principles, warnings, aborted: true, selfReportEnabled };
  }
  try {
    connection = new SqliteConnection({ workspaceDir: input.workspaceDir, readonly: true, bootstrapIfMissing: false,
      // Additional adaptive reads must not hold the host behind SQLite's synchronous busy wait.
      ...(input.noBusyWait === true ? { busyTimeoutMs: 0 } : {}),
    });
    const activations = filterPromptActivations(await new SqliteActivationStateStore(connection).listPromptActivations());
    const artifactStore = new SqlitePIArtifactStore(connection);
    const activationArtifactIds = activations.map((activation) => activation.artifactId);

    // Batch-load artifacts (1 chunked query instead of N queries). If the batch
    // query fails (e.g. a single malformed row), fall back to per-artifact reads
    // so one corrupt row stays isolated as a warning (EP-03).
    let artifactsById: Map<string, Awaited<ReturnType<SqlitePIArtifactStore['getArtifactById']>>> | null = null;
    try {
      artifactsById = await artifactStore.getArtifactsByIds(activationArtifactIds);
    } catch {
      artifactsById = null;
    }

    // Batch-load approval authorities (1 chunked query instead of N queries),
    // with the same per-artifact fallback on query error.
    let authoritiesById: ReturnType<typeof readPromptActivationAuthorities> | null = null;
    let authorityBatchFailed = false;
    if (input.includeAuthority === true && activationArtifactIds.length > 0) {
      try {
        authoritiesById = readPromptActivationAuthorities(connection, activationArtifactIds, 'prompt');
      } catch {
        authoritiesById = null;
        authorityBatchFailed = true;
      }
      if (authorityBatchFailed) {
        // rc-9 / F3 remediation: the fallback still annotates authority, but the
        // rotation-swap grant is positive batch evidence only — say so instead of
        // leaving the swap silently unavailable.
        warnings.push('prompt_activation_authority_batch_unavailable: rotation_swap_evidence_unavailable; nextAction=check_approvals_table');
      }
    }

    for (const activation of activations) {
      let artifact;
      if (artifactsById !== null) {
        artifact = artifactsById.get(activation.artifactId) ?? null;
      } else {
        try {
          artifact = await artifactStore.getArtifactById(activation.artifactId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(`artifact_query_failed: artifactId=${activation.artifactId} reason=${message}; nextAction=check_pi_artifacts_table`);
          continue;
        }
      }
      if (artifact === null) {
        warnings.push(`artifact_not_found: artifactId=${activation.artifactId}; nextAction=check_pi_artifacts_table_or_remove_stale_activation`);
        continue;
      }
      const resolved = resolvePrincipleFromArtifact({
        artifact_id: artifact.artifactId,
        artifact_kind: artifact.artifactKind,
        content_json: artifact.contentJson,
        validation_status: artifact.validationStatus,
        source_principle_id: artifact.sourcePrincipleId,
      }, activation);
      if (!resolved.ok) {
        warnings.push(resolved.warning);
        continue;
      }
      if (input.includeAuthority === true) {
        if (authoritiesById !== null) {
          const authority = authoritiesById.get(artifact.artifactId);
          if (authority?.lowRisk && authority.approvedBy?.trim()) lowRiskArtifactIds.add(artifact.artifactId);
          if (authority?.authority) resolved.principle.authority = authority.authority;
          if (authority?.approvedBy) resolved.principle.approvedBy = authority.approvedBy;
        } else {
          try {
            const authority = readPromptActivationAuthority(connection, artifact.artifactId, 'prompt');
            if (authority.authority) resolved.principle.authority = authority.authority;
            if (authority.approvedBy) resolved.principle.approvedBy = authority.approvedBy;
          } catch {
            // Approval lookup failure is unknown, never inferred as owner or policy.
            warnings.push(`prompt_activation_authority_unavailable: artifactId=${artifact.artifactId}`);
          }
        }
      }
      principles.push(resolved.principle);
    }

    if (input.includeTriggerPatterns === true && principles.length > 0) {
      const uniqueLowerIds = [
        ...new Set(principles.map((p) => p.principleId.trim().toLowerCase()).filter((id) => id.length > 0)),
      ];
      if (uniqueLowerIds.length > 0) {
        try {
          const triggerPatternByLowerId = new Map<string, string>();
          const db = connection.getDb();
          const chunkSize = 500;
          for (let offset = 0; offset < uniqueLowerIds.length; offset += chunkSize) {
            const chunk = uniqueLowerIds.slice(offset, offset + chunkSize);
            const placeholders = chunk.map(() => '?').join(', ');
            const rows: unknown[] = db
              .prepare(`SELECT id, trigger_pattern FROM principles WHERE lower(id) IN (${placeholders})`)
              .all(...chunk);
            for (const row of rows) {
              if (row === null || typeof row !== 'object') continue;
              const rawId: unknown = Object.getOwnPropertyDescriptor(row, 'id')?.value;
              const rawPattern: unknown = Object.getOwnPropertyDescriptor(row, 'trigger_pattern')?.value;
              const id = typeof rawId === 'string' ? rawId.trim().toLowerCase() : '';
              const triggerPattern = typeof rawPattern === 'string' ? rawPattern.trim() : '';
              if (id && triggerPattern.length > 0) {
                triggerPatternByLowerId.set(id, triggerPattern);
              }
            }
          }
          for (const principle of principles) {
            const triggerPattern = triggerPatternByLowerId.get(principle.principleId.trim().toLowerCase());
            if (triggerPattern !== undefined) {
              principle.triggerPattern = triggerPattern;
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(`trigger_pattern_lookup_unavailable: reason=${message}; nextAction=check_principles_table`);
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`activation_db_unreadable: ${message}; nextAction=check_workspace_pd_state_db`);
  } finally {
    connection?.close();
  }
  return { principles, warnings, aborted: false, selfReportEnabled, lowRiskArtifactIds };
}

export interface SharedDirectivePacking {
  included: ActivatedPrinciple[];
  additionalContext: string;
  truncated: boolean;
  dropped: string[];
  oversized: string[];
}

/**
 * PRI-1140: resolve a configured principle identity to the AT MOST ONE
 * currently-authorized prompt activation of that principle, so a delivery
 * mapping survives Owner revisions (the prompt-replacement flow deactivates
 * the pinned activation) without editing plugin config per revision. Read-only
 * over the SAME candidates reader the shared assembly uses — selection never
 * creates authorization, and the downstream guards in
 * `buildActivePrinciplePromptContext` re-verify authority/content before any
 * injection. Errors fail closed to Native: the caller gets a structured
 * reason, never a guess.
 */
export type ResolveCurrentAuthorizedActivationResult =
  | { ok: true; principleId: string; artifactId: string; activationId: string; warnings: string[] }
  | {
    ok: false;
    reason: 'principle_not_currently_authorized' | 'ambiguous_current_activations' | 'candidates_unavailable';
    warnings: string[];
  };

export async function resolveCurrentAuthorizedActivationByPrincipleId(input: {
  workspaceDir: string;
  principleId: string;
}): Promise<ResolveCurrentAuthorizedActivationResult> {
  const principleId = typeof input.principleId === 'string' ? input.principleId.trim() : '';
  if (!principleId) {
    return { ok: false, reason: 'principle_not_currently_authorized', warnings: [] };
  }
  // Mirrors the adaptive authority re-read (noBusyWait): an optional
  // enhancement must not hold the host behind the synchronous busy wait; a
  // read warning means the candidate set itself is not trustworthy, so the
  // resolution fails closed instead of selecting from a degraded list.
  const candidates = await readPromptActivationCandidates({
    workspaceDir: input.workspaceDir,
    includeAuthority: true,
    noBusyWait: true,
  });
  if (candidates.aborted || candidates.warnings.length > 0) {
    return { ok: false, reason: 'candidates_unavailable', warnings: candidates.warnings };
  }
  const matches = candidates.principles.filter((principle) => principle.principleId === principleId);
  if (matches.length === 0) {
    return { ok: false, reason: 'principle_not_currently_authorized', warnings: candidates.warnings };
  }
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous_current_activations', warnings: candidates.warnings };
  }
  const [resolved] = matches;
  if (!resolved) {
    return { ok: false, reason: 'principle_not_currently_authorized', warnings: candidates.warnings };
  }
  return {
    ok: true,
    principleId: resolved.principleId,
    artifactId: resolved.artifactId,
    activationId: resolved.activationId,
    warnings: candidates.warnings,
  };
}

/**
 * PRI-1137 final review P1-5: did the AUTHORIZATION FACTS of the adaptive
 * priority target change between the native snapshot (first read) and the
 * authorized snapshot (second read)? The packed directive is annotated from
 * the facts as of packing time, so a drift in `authority` (e.g. owner →
 * system_policy after an approval-state change) or `approvedBy` means the
 * first snapshot's annotation would be a stale authorization claim — the
 * caller must exclude the target rather than inject it. Content drift
 * (text/sha) is checked separately (`target_changed`).
 */
export function adaptiveTargetAuthorizationChanged(
  native: { authority?: 'owner' | 'system_policy'; approvedBy?: string },
  authorized: { authority?: 'owner' | 'system_policy'; approvedBy?: string },
): boolean {
  return native.authority !== authorized.authority || native.approvedBy !== authorized.approvedBy;
}

/**
 * PRI-1137 final review P1-2: the packing DECISION without the final render —
 * the rotation reachability replay runs this once per round key over the SAME
 * precomputed block costs (via `blockCharsByActivationId`), so N rounds cost
 * O(N²) integer adds instead of O(N³) string work. The decision mirrors the
 * render exactly because both derive from the same additive measurement
 * (`baseChars + Σ blockChars === render(set).length` for any non-empty set).
 * Declared before `packSharedDirectives` (no-use-before-define).
 */
export function planSharedDirectivePacking(input: {
  scanOrder: ActivatedPrinciple[];
  budgetChars: number;
  selfReportEnabled: boolean;
  continueOnNonFit: boolean;
  /**
   * Precomputed exact marginal chars per activationId (P1-2 fast path). When
   * absent each candidate is measured once here — still one render per
   * PRINCIPLE, never per prefix.
   */
  blockCharsByActivationId?: ReadonlyMap<string, number>;
}): Omit<SharedDirectivePacking, 'additionalContext'> {
  const { scanOrder, budgetChars, selfReportEnabled, continueOnNonFit } = input;
  const blockChars = input.blockCharsByActivationId
    ?? new Map(scanOrder.map((principle) => [
      principle.activationId,
      measureSharedDirectiveBlockChars(principle, { escapeFn: escapeXml, selfReportInstruction: selfReportEnabled }),
    ] as const));
  // Chars any non-empty render carries (header + footer + note). An empty
  // included set renders '' (the renderer's own empty contract).
  const baseChars = sharedDirectiveBaseChars({ escapeFn: escapeXml, selfReportInstruction: selfReportEnabled });
  const included: ActivatedPrinciple[] = [];
  let runningChars = baseChars;
  let truncated = false;
  const dropped: string[] = [];
  const oversized: string[] = [];
  for (const principle of scanOrder) {
    const marginal = blockChars.get(principle.activationId);
    if (marginal === undefined) {
      // Unknown cost must never silently pass as zero (rc-3): treat as
      // oversized-for-planning and record it.
      if (oversized.length < MAX_SHARED_DIAGNOSTIC_IDS) oversized.push(principle.activationId);
      if (!continueOnNonFit) break;
      continue;
    }
    if (runningChars + marginal > budgetChars) {
      // Standalone fit = base + own block within budget — the same fact the
      // single-principle render expresses, derived additively.
      if (baseChars + marginal <= budgetChars) {
        truncated = true;
        if (dropped.length < MAX_SHARED_DIAGNOSTIC_IDS) dropped.push(principle.activationId);
      } else if (oversized.length < MAX_SHARED_DIAGNOSTIC_IDS) {
        oversized.push(principle.activationId);
      }
      if (!continueOnNonFit) break;
      continue;
    }
    included.push(principle);
    runningChars += marginal;
  }
  return { included, truncated, dropped, oversized };
}

/**
 * PRI-1137: THE shared directive packer. `buildActivePrinciplePromptContext`
 * selects through it, and the console projection reuses it to answer "which
 * activations this route reaches across rounds". One policy implementation —
 * the retired list-route `trimToBudget` arithmetic must not survive as a
 * second forecast authority.
 *
 * PRI-1137 final review P1-2 (CodeRabbit Major): the previous loop re-rendered
 * the ENTIRE growing prefix per candidate — O(N²) render work per pack, and
 * the rotation reachability replay called it once per round key. The render is
 * strictly additive over per-principle directive blocks (see
 * `measureSharedDirectiveBlockChars`), so inclusion is decided by integer
 * arithmetic over per-block costs measured ONCE, and the string is rendered a
 * single time at the end. Output is byte-identical to the retired loop
 * (locked by characterization tests); only the work profile changed.
 */
export function packSharedDirectives(input: {
  scanOrder: ActivatedPrinciple[];
  budgetChars: number;
  selfReportEnabled: boolean;
  /** Fair rotation continues past a non-fit; legacy FIFO stops at the first one. */
  continueOnNonFit: boolean;
}): SharedDirectivePacking {
  const plan = planSharedDirectivePacking(input);
  const additionalContext = renderPrinciplesToDirectives(
    plan.included,
    new Set(plan.included.map((entry) => entry.principleId)),
    { escapeFn: escapeXml, selfReportInstruction: input.selfReportEnabled },
  );
  return { ...plan, additionalContext };
}


// Preserve the original grant across scoring and delivery. Removing an explicit
// list during a request must not turn a listed swap into an automatic one.
export function adaptiveReplacementPermission(
  config: ReturnType<typeof loadPdConfigForPlugin>,
  selectionPolicy: PromptSelectionPolicy | undefined,
  target: { activationId: string; hostKind: GovernanceHostKind | undefined },
): AdaptivePackingReport['replacementPermission'] {
  if (!config.ok) return undefined;
  const {features, adaptiveActivation} = config.effective.config;
  const {activationId, hostKind} = target;
  if (!adaptiveActivation) return undefined;
  const list = adaptiveActivation.replaceableActivationIds;
  if (list !== undefined) return list.includes(activationId) ? 'listed' : undefined;
  return selectionPolicy === 'fair_rotation_v1' && hostKind !== undefined
    && features[`host.${hostKind}.adaptive_activation`]?.enabled === true
    ? 'fair_rotation' : undefined;
}

export interface AdaptiveGapOptions {
  readonly excludedByBudget: boolean;
  readonly replacementByActivationId: ReadonlyMap<string, ActivatedPrinciple>;
}

export async function buildActivePrinciplePromptContext(input: {
  workspaceDir: string;
  /** Adapter-supplied host authority, never inferred from a model or transcript. */
  hostKind?: GovernanceHostKind;
  /**
   * PRI-904 fair-rotation round key (derive via roundKeyFromRunIdentity from
   * the host run/turn id). Absent → legacy FIFO prefix policy (rollback /
   * characterization baseline).
   */
  roundKey?: number;
  /**
   * SPEC-PD-MODEL-AWARE-PROMPT-BUDGET-001 §6.1: the budget resolution for
   * THIS request, resolved once by the entry point that holds the model
   * facts. Absent → the resolver's no-facts default (legacy fixed 2000,
   * capacityStatus unknown) — the historical behavior, used by callers with
   * no model context (console projections, WorkBuddy without model facts).
   */
  promptBudget?: PromptBudgetResolution;
  /** Optional single already-qualified activation to place first in this pack pass. */
  adaptivePriority?: { artifactId: string; activationId: string };
  /** Select only from omitted principles with a feasible plan in the current budget. */
  selectNativeGap?: (
    candidates: readonly ActivatedPrinciple[],
    options: AdaptiveGapOptions,
  ) => Promise<{
    artifactId: string; activationId: string; signal?: AbortSignal; deadlineAt?: number;
  } | undefined>;
  /**
   * PRI-1140 (Owner supplementary condition): additive-only adaptive packing.
   * Only meaningful together with `adaptivePriority`. When true, the
   * prioritized repack is accepted ONLY if it keeps every activation the
   * native baseline already assembled (a pure superset — the target may be
   * placed first, but nothing native-included may be squeezed out); otherwise
   * the native baseline is kept and the would-be displacement is recorded via
   * `adaptivePacking.reason='would_displace_native_assembly'` +
   * `displacedActivationIds`. The legacy pinned-identity path is unaffected
   * (its budget-driven displacement semantics are preserved verbatim).
   */
  additiveOnly?: boolean;
  /** Principles in the native pack that adaptive packing must preserve. */
  mandatoryPrincipleIds?: string[];
  /** Request cancellation forwarded to the final read-only target revalidation. */
  signal?: AbortSignal;
  deadlineAt?: number;
  hookInvocationId?: string;
  /**
   * Phase 3: optional opt-in session-level async Decisions tiered selection.
   * Ignored — with a `session_selection_skipped` warning in the result — when
   * `sessionId` is a placeholder (no real host session) or not a string.
   */
  sessionSelection?: SessionSelectionOptions;
}): Promise<ActivePrinciplePromptResult> {
  // One resolution per request (SPEC §6.1): the caller's pre-resolved budget
  // or the fixed-fallback default — never a per-line constant read.
  const promptBudget = input.promptBudget ?? resolvePromptBudget();
  const { budgetChars } = promptBudget;
  // PRI-1137 final review P2 (deliberate): this FIRST read keeps the default
  // busy_timeout (≈5s) instead of noBusyWait. It is the source of the WHOLE
  // injection — failing it on a transient SQLite lock would abort every
  // principle (aborted ⇒ empty context), which is a far worse degradation
  // than the bounded wait. Only the adaptive REVALIDATION read opts into
  // noBusyWait (line ~459): that one is an optional enhancement whose
  // fast-fail falls back to the native baseline, so waiting there would risk
  // the hook timeout for no injection benefit.
  const isLocalZeroNetworkBackend =
    input.sessionSelection?.backend === 'local_lexical'
    || input.sessionSelection?.backend === 'local_symbolic';
  const { principles, warnings, aborted, selfReportEnabled, lowRiskArtifactIds } =
    await readPromptActivationCandidates({
      workspaceDir: input.workspaceDir,
      includeAuthority: true,
      ...(isLocalZeroNetworkBackend ? { includeTriggerPatterns: true } : {}),
    });
  if (aborted) {
    return {
      additionalContext: '', principleIds: [], activationIds: [], artifactIds: [], warnings,
      budget: budgetChars, truncated: false,
      selectionPolicy: 'legacy_fifo_prefix_v1', eligibleCount: 0,
      ...(input.adaptivePriority ? { adaptivePacking: {
        status: 'unavailable' as const, reason: 'reader_aborted',
        targetActivationId: input.adaptivePriority.activationId, targetArtifactId: input.adaptivePriority.artifactId,
        displacedActivationIds: [], ...(input.hookInvocationId ? { hookInvocationId: input.hookInvocationId } : {}),
      } } : {}),
      budgetCapacitySource: promptBudget.capacitySource,
      budgetCapacityStatus: promptBudget.capacityStatus,
      budgetContextWindowTokens: promptBudget.contextWindowTokens,
      budgetPolicyVersion: promptBudget.policyVersion,
      ...(promptBudget.fallbackReason !== undefined ? { budgetFallbackReason: promptBudget.fallbackReason } : {}),
      ...(promptBudget.fallbackDetail !== undefined ? { budgetFallbackDetail: promptBudget.fallbackDetail } : {}),
    };
  }

  // PRI-904: same fair-rotation semantics as the plugin route's trimToBudget —
  // deterministic rotating start over the base (ASC) candidate order, circular
  // scan, continue-on-non-fit. Costs are measured with the REAL serializer
  // (renderPrinciplesToDirectives) so budget accounting stays exact here too.
  const { roundKey } = input;
  const selectionPolicy: PromptSelectionPolicy =
    roundKey === undefined || principles.length === 0 ? 'legacy_fifo_prefix_v1' : 'fair_rotation_v1';
  const n = principles.length;
  // Guard on the policy, not just the key: an empty candidate list has n === 0
  // and must not emit a NaN start (core trimToBudget omits the field for empty
  // input — parity requires the same here).
  const rotationStartIndex = selectionPolicy === 'fair_rotation_v1' && roundKey !== undefined
    ? ((roundKey % n) + n) % n
    : undefined;
  const nativeScanOrder: ActivatedPrinciple[] = rotationStartIndex === undefined
    ? principles
    : principles.slice(rotationStartIndex).concat(principles.slice(0, rotationStartIndex));

  const pack = (scanOrder: ActivatedPrinciple[]) =>
    packSharedDirectives({ scanOrder, budgetChars, selfReportEnabled, continueOnNonFit: selectionPolicy === 'fair_rotation_v1' });

  // PR #3108 review: session selection needs a real session identity. A placeholder id would key
  // one cache entry shared by every unbound conversation, so it is skipped — and says so. The
  // warning is deliberately NOT pushed onto `warnings`: that array is the candidates reader's
  // data-integrity record and it gates native-gap selection just below (`warnings.length === 0`).
  const sessionSelectionWarnings: string[] = [];
  const makeResult = (
    packing: ReturnType<typeof pack>,
    eligiblePrinciples: ActivatedPrinciple[],
    /** Annotations of THIS delivered pack — never inherited from a pack built earlier in the call. */
    annotations?: {
      adaptivePacking?: AdaptivePackingReport;
      /**
       * PR #3108 review: supplied ONLY by the call whose pack the tiered selection produced. It
       * used to be read from the enclosing scope, so the adaptive fallbacks that re-pack through
       * `pack()` carried a receipt for a pack that was never delivered.
       */
      receipt?: TieredSelectionReceipt;
    },
  ): ActivePrinciplePromptResult => {
    const adaptivePacking = annotations?.adaptivePacking;
    const receipt = annotations?.receipt;
    const resultWarnings = [...warnings, ...sessionSelectionWarnings];
    if (packing.truncated) {
      resultWarnings.push('prompt_context_truncated: production_prompt_cap; nextAction=reduce_active_prompt_principles');
    }
    // Evidence arrays are positional tuples (principle, activation, artifact).
    // A principle can have multiple activated artifacts, so deduplicate the
    // candidate objects once and derive every identity array from that same
    // first-selected entry; independently deduplicating only principleIds
    // would shift later activation/artifact associations.
    const seenPrincipleIds = new Set<string>();
    const injectedPrinciples = packing.included.filter((principle) => {
      if (seenPrincipleIds.has(principle.principleId)) return false;
      seenPrincipleIds.add(principle.principleId);
      return true;
    });
    // PRI-1150: freeze per-principle presence expectations SAME-SOURCE with the
    // additionalContext above — one render pass over the already-included
    // principles, no second read. Each entry is the exact escaped `<directive>`
    // slice this assembly embedded; `bodyComplete` is containment against the
    // assembly, so a truncated directive can never yield a full_hit downstream.
    // Bounded at MAX_SHARED_PRESENCE_EXPECTATIONS with an overflow fact.
    const injectedExpectations: SharedInjectedExpectation[] = [];
    let injectedExpectationsOverflow = 0;
    for (const principle of injectedPrinciples) {
      if (injectedExpectations.length >= MAX_SHARED_PRESENCE_EXPECTATIONS) {
        injectedExpectationsOverflow += 1;
        continue;
      }
      const rendered = renderPrinciplesToDirectives(
        [principle],
        new Set([principle.principleId]),
        { escapeFn: escapeXml, selfReportInstruction: selfReportEnabled },
      );
      const start = rendered.indexOf('<directive ');
      const end = rendered.indexOf('</directive>');
      if (start === -1 || end === -1) continue;
      const bodyText = rendered.slice(start, end + '</directive>'.length);
      if (!bodyText) continue;
      injectedExpectations.push({
        activationId: principle.activationId,
        bodyText,
        bodyChars: bodyText.length,
        bodyComplete: packing.additionalContext.includes(bodyText),
      });
    }
    return {
      additionalContext: packing.additionalContext,
      principleIds: injectedPrinciples.map((principle) => principle.principleId),
      activationIds: injectedPrinciples.map((principle) => principle.activationId),
      artifactIds: injectedPrinciples.map((principle) => principle.artifactId),
      warnings: resultWarnings,
      budget: budgetChars,
      truncated: packing.truncated,
      selectionPolicy,
      eligibleCount: eligiblePrinciples.length,
      ...(injectedExpectations.length > 0 || injectedExpectationsOverflow > 0
        ? {
            injectedExpectations,
            ...(injectedExpectationsOverflow > 0 ? { injectedExpectationsOverflow } : {}),
          }
        : {}),
      // A session-tiered pack is not a rotation: emitting these would tell the injection event
      // that a round key produced a payload it did not.
      ...(receipt === undefined && rotationStartIndex !== undefined ? { rotationStartIndex } : {}),
      ...(receipt === undefined && selectionPolicy === 'fair_rotation_v1' && roundKey !== undefined
        ? { selectionRoundOrdinal: roundKey }
        : {}),
      ...(packing.dropped.length > 0 ? { droppedActivationIds: packing.dropped } : {}),
      ...(packing.oversized.length > 0 ? { oversizedActivationIds: packing.oversized } : {}),
      budgetCapacitySource: promptBudget.capacitySource,
      budgetCapacityStatus: promptBudget.capacityStatus,
      budgetContextWindowTokens: promptBudget.contextWindowTokens,
      budgetPolicyVersion: promptBudget.policyVersion,
      ...(promptBudget.fallbackReason !== undefined ? { budgetFallbackReason: promptBudget.fallbackReason } : {}),
      ...(promptBudget.fallbackDetail !== undefined ? { budgetFallbackDetail: promptBudget.fallbackDetail } : {}),
      ...(adaptivePacking ? { adaptivePacking } : {}),
      ...(receipt ? { tieredSelection: receipt } : {}),
    };
  };

  let nativePacking: SharedDirectivePacking;
  let nativeResult: ActivePrinciplePromptResult;
  const requestedSessionSelection = input.sessionSelection;
  const ss = requestedSessionSelection !== undefined
    && typeof requestedSessionSelection.sessionId === 'string'
    && !PLACEHOLDER_SESSION_IDS.has(requestedSessionSelection.sessionId.trim())
    ? requestedSessionSelection
    : undefined;
  if (requestedSessionSelection !== undefined && ss === undefined && !requestedSessionSelection.isImplicitDefault) {
    sessionSelectionWarnings.push('session_selection_skipped: session_id_unavailable; nextAction=pass_a_real_session_id');
  }
  const hasAlwaysOnPins = ss?.alwaysOnPrincipleIds !== undefined && ss.alwaysOnPrincipleIds.size > 0;
  const isLocalBackend = ss?.backend === 'local_lexical' || ss?.backend === 'local_symbolic';
  const implicitDefaultThreshold = ss?.passthroughMaxItems ?? 15;
  const deferImplicitDefaultToNative =
    // Small corpora still need relevance admission when the host supplied an
    // instruction. Fall through to Native only when the existing shared
    // input contract has no actionable text; never invent a negative score.
    ss?.isImplicitDefault === true && principles.length <= implicitDefaultThreshold
    && (typeof ss.currentInstruction !== 'string' || ss.currentInstruction.trim().length === 0);
  if (ss && !deferImplicitDefaultToNative && principles.length > 0 && (isLocalBackend || ss.coordinator !== undefined || hasAlwaysOnPins)) {
    const renderOptions = { escapeFn: escapeXml, selfReportInstruction: selfReportEnabled };
    const baseChars = sharedDirectiveBaseChars(renderOptions);
    const blockCharsByActivationId = new Map(
      nativeScanOrder.map((principle) => [
        principle.activationId,
        measureSharedDirectiveBlockChars(principle, renderOptions),
      ] as const),
    );

    let tieredPlan: ReturnType<typeof selectPromptDirectivesByTier>;
    let receipt: TieredSelectionReceipt;

    if (isLocalBackend) {
      const localBackend = ss.backend;
      const protectedIds = new Set([...(ss.alwaysOnPrincipleIds ?? []), ...(input.mandatoryPrincipleIds ?? [])]);
      const relevanceThreshold = ss.relevanceThreshold ?? DEFAULT_LEXICAL_SCORING_CONFIG.relevanceThreshold;
      const passthroughMaxItems = ss.passthroughMaxItems ?? 0;
      const maxDynamicItems = ss.maxDynamicItems ?? DEFAULT_LEXICAL_SCORING_CONFIG.maxDynamicItems;
      const skipLocalScorer = typeof ss.currentInstruction !== 'string'
        || ss.currentInstruction.trim().length === 0;

      if (skipLocalScorer) {
        tieredPlan = selectPromptDirectivesByTier({
          candidates: nativeScanOrder,
          budgetChars,
          baseChars,
          blockCharsByActivationId,
          alwaysOnPrincipleIds: protectedIds,
          relevanceThreshold,
          passthroughMaxItems,
        });
        receipt = {
          mode: tieredPlan.mode,
          cacheLookup: 'transient_input',
          refreshScheduled: false,
          refreshReason: `${localBackend}_skipped`,
          scorerBackend: localBackend,
          alwaysOnIncludedIds: tieredPlan.alwaysOnIncludedIds,
          alwaysOnOverflowIds: tieredPlan.alwaysOnOverflowIds,
          withheld: tieredPlan.withheld,
        };
      } else {
        const tracker = getDefaultLexicalContinuationTracker();
        const previous = ss.transientInput ? undefined : tracker.get({
          workspaceDir: input.workspaceDir, sessionId: ss.sessionId, runId: ss.turnId, hostKind: ss.hostKind,
        });
        let resolvedRecentToolNames = ss.recentToolNames;
        if (resolvedRecentToolNames === undefined && ss.recentToolNamesProvider !== undefined) {
          try { resolvedRecentToolNames = ss.recentToolNamesProvider(); }
          catch { /* Optional host facts never block prompt assembly. */ }
        }
        const scorerInput = {
          currentInstruction: ss.currentInstruction ?? '',
          candidates: nativeScanOrder,
          ...(resolvedRecentToolNames !== undefined ? { recentToolNames: resolvedRecentToolNames } : {}),
          ...(previous !== undefined ? {
            previousDynamicActivationIds: previous.lastDynamicIds,
            consecutiveContinuationDepth: previous.continuationDepth,
          } : {}),
          alwaysOnPrincipleIds: protectedIds,
        };
        let intentFocusText: string | undefined;
        if (localBackend === 'local_symbolic') {
          try {
            intentFocusText = buildActiveIntentPrompt(input.workspaceDir).intentFocusText || undefined;
          } catch (err) {
            console.warn(`[PD:ActivePrompt] intentFocusText unavailable (fail-open): ${String(err).slice(0, 200)}`);
            intentFocusText = undefined;
          }
        }
        const scored = localBackend === 'local_symbolic'
          ? scorePrinciplesSymbolically(
              {
                ...scorerInput,
                candidates: nativeScanOrder.filter((principle) => {
                  const chars = blockCharsByActivationId.get(principle.activationId);
                  return chars !== undefined && baseChars + chars <= budgetChars;
                }),
                auditStatsByPrincipleId: readPrincipleAuditStatsFromTrajectory(input.workspaceDir),
                sessionSpiralRisk: readSessionSpiralRiskFromTrajectory(input.workspaceDir, ss.sessionId),
                ...(intentFocusText !== undefined ? { intentFocusText } : {}),
              },
              {
                relevanceThreshold,
                maxDynamicItems,
                formula: loadSymbolicScorerFormula(input.workspaceDir),
              },
            )
          : scorePrinciplesLexically(scorerInput, { relevanceThreshold, maxDynamicItems });
        // A short unbound request (e.g. "verify") with no admitted match
        // is insufficient evidence of irrelevance. Keep the existing small
        // corpus Native fallback, but do not overwrite continuation history.
        const unboundShortInput = ss.isImplicitDefault === true
          && principles.length <= implicitDefaultThreshold && previous === undefined
          && isShortContinuation(ss.currentInstruction ?? '')
          && ![...scored.scores.values()].some(score => score > 0 && score >= relevanceThreshold);
        tieredPlan = selectPromptDirectivesByTier({
          candidates: nativeScanOrder,
          budgetChars,
          baseChars,
          blockCharsByActivationId,
          alwaysOnPrincipleIds: protectedIds,
          ...(!unboundShortInput ? {relevanceScores: scored.scores, completeScoreSet: true} : {}),
          relevanceThreshold,
          passthroughMaxItems,
        });
        const alwaysOnIds = protectedIds;
        const dynamicActivationIds = tieredPlan.included
          .filter((p) => !alwaysOnIds.has(p.principleId))
          .sort((a, b) => (scored.scores.get(b.activationId) ?? 0) - (scored.scores.get(a.activationId) ?? 0))
          .map((p) => p.activationId);
        if (!ss.transientInput && !unboundShortInput) tracker.record({
          ...(ss.hostKind ? { hostKind: ss.hostKind } : {}),
          workspaceDir: input.workspaceDir,
          sessionId: ss.sessionId,
          ...(ss.turnId !== undefined ? { runId: ss.turnId } : {}),
          dynamicActivationIds,
          nextContinuationDepth: scored.nextContinuationDepth,
        });
        receipt = {
          mode: tieredPlan.mode,
          cacheLookup: ss.transientInput ? 'transient_input' : 'hit_ok',
          refreshScheduled: false,
          refreshReason: unboundShortInput ? `${localBackend}_skipped` : localBackend,
          scorerBackend: localBackend,
          inheritedContinuation: scored.inheritedContinuation,
          alwaysOnIncludedIds: tieredPlan.alwaysOnIncludedIds,
          alwaysOnOverflowIds: tieredPlan.alwaysOnOverflowIds,
          withheld: tieredPlan.withheld,
        };
      }
    } else if (ss.coordinator === undefined) {
      // Always-on pins without a configured scorer backend: pack pinned principles
      // first via selectPromptDirectivesByTier, then fill remaining budget in native scan order.
      tieredPlan = selectPromptDirectivesByTier({
        candidates: nativeScanOrder,
        budgetChars,
        baseChars,
        blockCharsByActivationId,
        ...(ss.alwaysOnPrincipleIds !== undefined ? { alwaysOnPrincipleIds: ss.alwaysOnPrincipleIds } : {}),
      });
      receipt = {
        mode: tieredPlan.mode,
        cacheLookup: 'cold_start',
        refreshScheduled: false,
        refreshReason: 'always_on_only',
        alwaysOnIncludedIds: tieredPlan.alwaysOnIncludedIds,
        alwaysOnOverflowIds: tieredPlan.alwaysOnOverflowIds,
        withheld: tieredPlan.withheld,
      };
    } else {
      const { coordinator } = ss;
      const corpusFingerprint = computePrincipleCorpusFingerprint(principles);
      const lookup = ss.transientInput === true ? { hit: false as const, reason: 'transient_input' as const } : coordinator.getCachedScoresForTurn({
        workspaceDir: input.workspaceDir,
        sessionId: ss.sessionId,
        corpusFingerprint,
      });
      tieredPlan = selectPromptDirectivesByTier({
        candidates: nativeScanOrder,
        budgetChars,
        baseChars,
        blockCharsByActivationId,
        ...(ss.alwaysOnPrincipleIds !== undefined ? { alwaysOnPrincipleIds: ss.alwaysOnPrincipleIds } : {}),
        ...(lookup.hit ? { relevanceScores: lookup.scores } : {}),
        ...(ss.relevanceThreshold !== undefined ? { relevanceThreshold: ss.relevanceThreshold } : {}),
        ...(ss.passthroughMaxItems !== undefined ? { passthroughMaxItems: ss.passthroughMaxItems } : {}),
      });

      const passthroughMaxItems =
        typeof ss.passthroughMaxItems === 'number'
        && Number.isInteger(ss.passthroughMaxItems)
        && ss.passthroughMaxItems >= 0
          ? ss.passthroughMaxItems
          : 15;
      const neverScoredCount = tieredPlan.withheld.filter(
        (entry) => entry.reason === 'oversized' || entry.reason === 'cost_unavailable',
      ).length;
      const fitEligibleCount = Math.max(0, principles.length - neverScoredCount);

      let refreshScheduled = false;
      let refreshReason = 'under_budget_passthrough';
      if (tieredPlan.mode !== 'under_budget_passthrough' || fitEligibleCount > passthroughMaxItems) {
        if (input.adaptivePriority !== undefined) {
          // A separately admitted operator mapping already owns this round.
          // Keep the existing pin/cache baseline, but never start another scorer.
          refreshReason = 'adaptive_priority_claimed';
        } else if (ss.transientInput === true) {
          refreshReason = 'transient_input';
        } else if (ss.model && typeof ss.currentInstruction === 'string' && ss.currentInstruction.trim().length > 0) {
          // Only what a score can change leaves the machine. An Always-On principle is packed by
          // tier and never reads a score; an oversized / unmeasured directive can never be
          // included. Every other directive of a non-passthrough plan IS score-dependent — it is
          // ranked against the budget, held to the relevance threshold, and withheld as
          // `unscored_while_scored_active` while any sibling has a score — so the set cannot be
          // narrowed further. `candidates` stays the whole corpus: it is the cache identity.
          const alwaysOnIds = ss.alwaysOnPrincipleIds;
          const neverScored = new Set(
            tieredPlan.withheld
              .filter((entry) => entry.reason === 'oversized' || entry.reason === 'cost_unavailable')
              .map((entry) => entry.activationId),
          );
          const scoringCandidates = principles.filter((principle) =>
            (alwaysOnIds === undefined || !alwaysOnIds.has(principle.principleId))
            && !neverScored.has(principle.activationId));
          const scheduled = coordinator.scheduleBackgroundRefresh({
            workspaceDir: input.workspaceDir,
            sessionId: ss.sessionId,
            turnId: ss.turnId ?? 'turn-unknown',
            currentInstruction: ss.currentInstruction,
            candidates: principles,
            scoringCandidates,
            model: ss.model,
            ...(ss.requestTimeoutMs !== undefined ? { requestTimeoutMs: ss.requestTimeoutMs } : {}),
            ...(ss.outerDeadlineAt !== undefined ? { outerDeadlineAt: ss.outerDeadlineAt } : {}),
            ...(ss.fetchImpl !== undefined ? { fetchImpl: ss.fetchImpl } : {}),
          });
          refreshScheduled = scheduled.scheduled;
          refreshReason = scheduled.reason;
        } else {
          refreshReason = !ss.model ? 'model_unconfigured' : 'instruction_absent';
        }
      }

      receipt = {
        mode: tieredPlan.mode,
        cacheLookup: lookup.hit ? (lookup.status === 'ok' ? 'hit_ok' : 'hit_partial') : lookup.reason,
        refreshScheduled,
        refreshReason,
        ...(ss.backend !== undefined ? { scorerBackend: ss.backend } : {}),
        alwaysOnIncludedIds: tieredPlan.alwaysOnIncludedIds,
        alwaysOnOverflowIds: tieredPlan.alwaysOnOverflowIds,
        withheld: tieredPlan.withheld,
      };
    }

    const additionalContext = renderPrinciplesToDirectives(
      tieredPlan.included,
      new Set(tieredPlan.included.map((entry) => entry.principleId)),
      renderOptions,
    );
    const dropped = tieredPlan.withheld
      .filter((entry) => entry.reason !== 'oversized' && entry.reason !== 'cost_unavailable')
      .map((entry) => entry.activationId)
      .slice(0, MAX_SHARED_DIAGNOSTIC_IDS);
    const oversized = tieredPlan.withheld
      .filter((entry) => entry.reason === 'oversized' || entry.reason === 'cost_unavailable')
      .map((entry) => entry.activationId)
      .slice(0, MAX_SHARED_DIAGNOSTIC_IDS);

    nativePacking = {
      included: tieredPlan.included,
      additionalContext,
      truncated: tieredPlan.truncated,
      dropped,
      oversized,
    };
    // `selectionPolicy` keeps naming the scan order the tiers walked (rotation / FIFO). A
    // dedicated `session_tiered_v1` policy value is a downstream-wide change of its own.
    nativeResult = makeResult(nativePacking, principles, { receipt });
  } else {
    nativePacking = pack(nativeScanOrder);
    nativeResult = makeResult(nativePacking, principles);
  }
  // An active whole-prompt scorer owns relevance admission, including cold
  // start, abstention and failed requests. Never schedule a second independent
  // gap scorer or reintroduce its withheld items. A pre-admitted operator
  // mapping still uses its existing controlled delivery path (no refresh above).
  if ((!deferImplicitDefaultToNative && isLocalBackend)
    || (ss?.coordinator !== undefined && ss.model !== undefined && input.adaptivePriority === undefined)) {
    return nativeResult;
  }
  // Keep only pins that actually fit in the ordinary baseline. A pin that
  // overflowed originally is not a reason to reject every adaptive plan.
  const baselinePins = nativePacking.included.filter((p) => ss?.alwaysOnPrincipleIds?.has(p.principleId));
  const baselinePinIds = new Set(baselinePins.map((p) => p.activationId));
  let gapPriority: Awaited<ReturnType<NonNullable<typeof input.selectNativeGap>>>;
  const mandatoryIds = input.mandatoryPrincipleIds ?? [];
  let feasible: ActivatedPrinciple[] = [];
  const replacements = new Map<string, ActivatedPrinciple>();
  let replacementPermission: AdaptivePackingReport['replacementPermission'];
  if (input.adaptivePriority === undefined && input.selectNativeGap && warnings.length === 0) {
    const omitted = nativeScanOrder.filter((principle) => !nativeResult.principleIds.includes(principle.principleId));
    const renderOptions = { escapeFn: escapeXml, selfReportInstruction: selfReportEnabled };
    const nativeChars = nativePacking.additionalContext.length || sharedDirectiveBaseChars(renderOptions);
    const remaining = budgetChars - nativeChars;
    const config = loadPdConfigForPlugin(input.workspaceDir);
    const permissionFor = (p: ActivatedPrinciple) => adaptiveReplacementPermission(config, selectionPolicy, {activationId: p.activationId, hostKind: input.hostKind});
    // Prefer the last authorized ordinary Native directive that can cover
    // the shortfall. Each question scores one concrete plan, never a free-form removal.
    const replaceable = nativePacking.included.slice().reverse()
      .filter((p) => {
        const permission = permissionFor(p);
        return !input.additiveOnly && p.authority === 'owner'
          && (permission === 'listed' || (permission === 'fair_rotation' && lowRiskArtifactIds?.has(p.artifactId)))
          && !ss?.alwaysOnPrincipleIds?.has(p.principleId)
          && p.artifactContentSha256 && Array.isArray(mandatoryIds) && !mandatoryIds.includes(p.principleId)
          && principles.filter((candidate) => candidate.principleId === p.principleId).length === 1;
      })
      .map((principle) => ({ principle, chars: measureSharedDirectiveBlockChars(principle, renderOptions) }));
    feasible = omitted.filter((principle) => {
      const shortfall = measureSharedDirectiveBlockChars(principle, renderOptions) - remaining;
      if (shortfall <= 0) return true;
      // Compare complete directives. A truncated excerpt cannot establish
      // that removing a constraint is appropriate for this task.
      if (principle.authority !== 'owner' || !principle.artifactContentSha256
        || principle.text.trim().length > ADAPTIVE_DECISION_MAX_CANDIDATE_CHARS) return false;
      const outgoing = replaceable.find(({ principle: p, chars }) =>
        chars >= shortfall && p.text.trim().length <= ADAPTIVE_DECISION_MAX_CANDIDATE_CHARS);
      if (!outgoing) return false;
      replacements.set(principle.activationId, outgoing.principle);
      return true;
    });
    gapPriority = await input.selectNativeGap(feasible, {
      excludedByBudget: feasible.length < omitted.length,
      replacementByActivationId: replacements,
    });
    const displaced = gapPriority && replacements.get(gapPriority.activationId);
    if (displaced) replacementPermission = permissionFor(displaced);
  }
  const priority = input.adaptivePriority ?? gapPriority;
  if (priority === undefined) return nativeResult;
  const signal = gapPriority?.signal ?? input.signal ?? new AbortController().signal;
  const deadlineAt = gapPriority?.deadlineAt ?? input.deadlineAt;
  const outgoing = gapPriority ? replacements.get(priority.activationId) : undefined;
  const additiveOnly = (gapPriority !== undefined && outgoing === undefined) || input.additiveOnly === true;
  const report = (status: AdaptivePackingReport['status'], reason?: string, displacedActivationIds: string[] = []): AdaptivePackingReport => ({
    status,
    ...(gapPriority ? { source: 'native_gap' as const } : {}),
    ...(reason ? { reason } : {}),
    targetActivationId: typeof priority.activationId === 'string' ? priority.activationId : '',
    targetArtifactId: typeof priority.artifactId === 'string' ? priority.artifactId : '',
    ...(input.hookInvocationId ? { hookInvocationId: input.hookInvocationId } : {}),
    displacedActivationIds,
  });
  if (gapPriority && (signal.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt))) {
    return { ...nativeResult, adaptivePacking: report('unavailable', 'deadline') };
  }
  const nativeTargetMatches = principles.filter((principle) =>
    principle.artifactId === priority.artifactId && principle.activationId === priority.activationId,
  );
  const [nativeTarget] = nativeTargetMatches;
  const baselineHasTarget = nativePacking.included.some((principle) =>
    principle.artifactId === priority.artifactId && principle.activationId === priority.activationId,
  );
  const withoutTarget = (reason: string): ActivePrinciplePromptResult => {
    if (gapPriority || nativeTargetMatches.length !== 1 || !nativeTarget) return { ...nativeResult, adaptivePacking: report('unavailable', reason) };
    const targetPrincipleId = nativeTarget.principleId;
    const safePrinciples = principles.filter((principle) => principle.principleId !== targetPrincipleId);
    const safeScanOrder = nativeScanOrder.filter((principle) => principle.principleId !== targetPrincipleId);
    const safePacking = pack([
      ...baselinePins.filter((principle) => principle.principleId !== targetPrincipleId),
      ...safeScanOrder.filter((principle) => !baselinePinIds.has(principle.activationId)),
    ]);
    return makeResult(
      safePacking,
      safePrinciples,
      { adaptivePacking: report('unavailable', reason, baselineHasTarget ? [nativeTarget.activationId] : []) },
    );
  };

  if (typeof priority.artifactId !== 'string' || !priority.artifactId.trim()
    || typeof priority.activationId !== 'string' || !priority.activationId.trim()) {
    return { ...nativeResult, adaptivePacking: report('unavailable', 'invalid_target') };
  }
  if (nativeTargetMatches.length === 0) return { ...nativeResult, adaptivePacking: report('unavailable', 'target_unavailable') };
  if (nativeTargetMatches.length !== 1) return { ...nativeResult, adaptivePacking: report('unavailable', 'target_ambiguous') };
  if (!nativeTarget) return { ...nativeResult, adaptivePacking: report('unavailable', 'target_unavailable') };
  if (principles.filter((principle) => principle.principleId === nativeTarget.principleId).length !== 1) {
    return { ...nativeResult, adaptivePacking: report('unavailable', 'target_ambiguous') };
  }

  if (gapPriority && !feasible.includes(nativeTarget)) {
    return { ...nativeResult, adaptivePacking: report('unavailable', 'target_not_in_feasible_gap') };
  }

  const authorityRead = await readPromptActivationCandidates({ workspaceDir: input.workspaceDir, includeAuthority: true, noBusyWait: true });
  const authorizedMatches = authorityRead.principles.filter((principle) =>
    principle.artifactId === priority.artifactId && principle.activationId === priority.activationId,
  );
  const [authorizedTarget] = authorizedMatches;
  if (authorityRead.aborted || authorityRead.warnings.length > 0 || authorizedMatches.length !== 1 || !authorizedTarget
    || authorityRead.principles.filter((principle) => principle.principleId === authorizedTarget.principleId).length !== 1) {
    return withoutTarget('authority_unavailable');
  }
  // PRI-1137 final review P1-5: the second read must prove the AUTHORIZATION
  // FACTS unchanged, not merely present. The packed directive carries the
  // first snapshot's authority annotation, so an approval-state change
  // between the two reads (owner → system_policy, or a different approver)
  // must exclude the priority target instead of injecting stale authorization.
  if (adaptiveTargetAuthorizationChanged(nativeTarget, authorizedTarget)) {
    return withoutTarget('target_authority_changed');
  }
  if (!authorizedTarget.authority
    || authorizedTarget.principleId !== nativeTarget.principleId
    || authorizedTarget.text !== nativeTarget.text
    || authorizedTarget.artifactContentSha256 !== nativeTarget.artifactContentSha256) {
    return withoutTarget('target_changed');
  }

  const targetRendered = renderPrinciplesToDirectives([nativeTarget], new Set([nativeTarget.principleId]), { escapeFn: escapeXml });
  const targetBody = targetRendered.slice(targetRendered.indexOf('<directive '), targetRendered.indexOf('</directive>') + '</directive>'.length);
  const prepared = (status: 'target_present' | 'prioritized', displaced: string[] = []): AdaptivePackingReport => ({
    ...report(status, undefined, displaced), targetSnapshot: authorizedTarget, targetBody,
    ...(outgoing ? { displacedSnapshot: outgoing, replacementPermission } : {}),
    nativeBaseline: nativeResult, ...(deadlineAt !== undefined ? { deadlineAt } : {}),
  });
  if (baselineHasTarget) {
    const stillValid = await revalidateAdaptivePrinciple(input.workspaceDir, authorizedTarget, signal);
    if (stillValid !== 'valid') return withoutTarget('target_changed');
    return { ...nativeResult, adaptivePacking: prepared('target_present') };
  }

  // Apply only the scored plan to the exact Native selection.
  const prioritizedPacking = gapPriority
    ? {
        ...pack([...nativePacking.included.filter((p) => p !== outgoing), nativeTarget]),
        truncated: nativePacking.truncated,
        dropped: [
          ...(outgoing ? [outgoing.activationId] : []),
          ...nativePacking.dropped.filter((id) => id !== nativeTarget.activationId),
        ].slice(0, MAX_SHARED_DIAGNOSTIC_IDS),
        oversized: nativePacking.oversized,
      }
    : pack([
        ...baselinePins,
        nativeTarget,
        ...nativeScanOrder.filter((principle) => principle.principleId !== nativeTarget.principleId
          && !baselinePinIds.has(principle.activationId)),
      ]);
  if (!prioritizedPacking.included.some((principle) => principle.principleId === nativeTarget.principleId)) {
    return { ...nativeResult, adaptivePacking: report('unavailable', 'target_does_not_fit') };
  }
  if (!Array.isArray(mandatoryIds) || mandatoryIds.some((id) => typeof id !== 'string')
    || mandatoryIds.some((id) => !prioritizedPacking.included.some((principle) => principle.principleId === id))) {
    return { ...nativeResult, adaptivePacking: report('unavailable', 'mandatory_constraint_displaced') };
  }
  const prioritizedActivationIds = new Set(prioritizedPacking.included.map((principle) => principle.activationId));
  const displacedActivationIds = nativePacking.included
    .filter((principle) => !prioritizedActivationIds.has(principle.activationId))
    .map((principle) => principle.activationId);
  if (outgoing && (displacedActivationIds.length !== 1 || displacedActivationIds[0] !== outgoing.activationId)) {
    return withoutTarget('unexpected_replacement');
  }
  // PRI-1140: an additive-only target may never squeeze out content the
  // native baseline already assembled. Decided BEFORE the revalidation read so
  // a refused placement costs no further I/O; the would-be displacement is the
  // recorded reason (bounded like the other diagnostic id lists).
  if (additiveOnly && displacedActivationIds.length > 0) {
    return {
      ...nativeResult,
      adaptivePacking: report(
        'unavailable',
        'would_displace_native_assembly',
        displacedActivationIds.slice(0, MAX_SHARED_DIAGNOSTIC_IDS),
      ),
    };
  }

  const [stillValid, outgoingOutcome] = await Promise.all([
    revalidateAdaptivePrinciple(input.workspaceDir, authorizedTarget, signal),
    outgoing ? revalidateAdaptivePrinciple(input.workspaceDir, {
      ...outgoing, requireLowRisk: replacementPermission === 'fair_rotation',
    }, signal) : Promise.resolve('valid' as const),
  ]);
  if (gapPriority && (signal.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt))) {
    return { ...nativeResult, adaptivePacking: report('unavailable', 'deadline') };
  }
  if (stillValid !== 'valid') return { ...nativeResult, adaptivePacking: report('unavailable', 'target_changed') };
  // A risk upgrade on the outgoing directive is its own refusal reason, never
  // folded into the content-drift reason (rc-9; F3 remediation).
  if (outgoingOutcome === 'low_risk_unqualified') return withoutTarget('replacement_low_risk_changed');
  if (outgoingOutcome !== 'valid') return withoutTarget('replacement_changed');
  if (outgoing) {
    const config = loadPdConfigForPlugin(input.workspaceDir);
    if (!replacementPermission || adaptiveReplacementPermission(config, selectionPolicy, {activationId: outgoing.activationId, hostKind: input.hostKind}) !== replacementPermission) {
      return withoutTarget('replacement_permission_changed');
    }
    if (signal.aborted || (deadlineAt !== undefined && Date.now() >= deadlineAt)) return withoutTarget('deadline');
  }
  const result = makeResult(prioritizedPacking, principles, { adaptivePacking: prepared('prioritized', displacedActivationIds) });
  // Adaptive assembly is deliberately limited to the existing renderer's Native budget cap.
  return result;
}
