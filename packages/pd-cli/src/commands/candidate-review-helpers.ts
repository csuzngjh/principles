/**
 * Semantic reuse evaluation display and Dreamer-seed helpers for
 * `pd candidate review` extracted from `candidate.ts` (PRI-1359 P2-4).
 */
import {
  type RuntimeStateManager,
  decideInternalizationRoute,
  buildDreamerSeedFromCandidate,
  findExistingDreamerTask,
  type PrincipleTreeLedgerAdapter,
  evaluateDreamerSeedSuppression,
  pendingOwnerDecision,
  validateRecommendationKind,
  type DreamerSeedSuppression,
  ReuseEvaluationRunner,
  ReuseEvaluationError,
} from '@principles/core/runtime';
import { loadPdConfig, resolvePromptFullPipelineSeedMode } from '../services/pd-config-loader.js';
import { resolveRuntimeAdapterFromConfig } from '../services/runtime-adapter-resolver.js';
import { resolveCandidateRecommendation, resolveSourcePainIdFromDiagnostician } from './candidate-shared.js';


/**
 * PRI-917 v0.3.2 (Phase 3C-4): run the Semantic Reuse Evaluation Capability
 * against the lexical proposal and return a DISPLAY object.
 *
 * Display-only by construction:
 *   - the result is rendered for the Owner; nothing here persists, and the
 *     runner itself has no ledger path (Phase 3C-3);
 *   - the recommendation NEVER flows into an automatic decision — the Owner's
 *     `--decide` verdict is the only thing that reaches intake (T4);
 *   - any failure (capability disabled, profile unconfigured, LLM timeout,
 *     contract violation) degrades OBSERVABLY to `status: 'unavailable'`
 *     with the reason (SPEC §9) — the lexical proposal still shows, and the
 *     Owner can still decide (T5).
 *
 * Returns null when the capability is disabled in config (silent by design —
 * `pd config doctor` is the place that advertises the capability; a disabled
 * advisory stage should not add review noise).
 */
export type ReuseEvaluationDisplay =
  | { status: 'recommended'; recommendation: 'reuse' | 'create' | 'uncertain'; selectedPrincipleId?: string; rationale: string; confidence: number }
  | { status: 'unavailable'; reason: string };

export async function evaluateReuseProposal(
  workspaceDir: string,
  claim: { text: string; triggerPattern: string; action: string },
  entries: readonly {
    principleId: string;
    existingPrinciple: { text: string; triggerPattern: string; action: string; status: string };
  }[],
): Promise<ReuseEvaluationDisplay | null> {
  const configLoad = loadPdConfig(workspaceDir);
  const effective = configLoad.ok ? configLoad.effective : configLoad.defaults;
  const capability = effective.config.reuseEvaluation;
  if (!capability?.enabled) {
    return null;
  }
  if (entries.length === 0) {
    // Case A (SPEC §6): nothing credible was found — there is nothing to
    // evaluate, and intake proceeds to create without an Owner decision.
    return null;
  }

  // PRI-917 review (P2): timeout precedence — capability.timeoutMs wins,
  // otherwise the resolved PROFILE's own timeout (its documented default),
  // otherwise the runner's built-in default.
    const capabilityProfile = effective.config.runtimeProfiles[capability.runtimeProfile ?? ''];
  const profileTimeoutMs = capabilityProfile?.type === 'pi-ai' ? capabilityProfile.timeoutMs : undefined;
  try {
    const adapter = resolveRuntimeAdapterFromConfig({
      runtimeKind: 'config',
      workspaceDir,
      runtimeProfileId: capability.runtimeProfile,
    });
    const runner = new ReuseEvaluationRunner(
      { runtimeAdapter: adapter },
      { ...(capability.timeoutMs !== undefined ? { timeoutMs: capability.timeoutMs } : { ...(profileTimeoutMs !== undefined ? { timeoutMs: profileTimeoutMs } : {}) }) },
    );
    const output = await runner.recommend({
      candidate: claim,
      candidates: entries.map((entry) => ({
        principleId: entry.principleId,
        text: entry.existingPrinciple.text,
        triggerPattern: entry.existingPrinciple.triggerPattern,
        action: entry.existingPrinciple.action,
      })),
    });
    // PRI-917 review (P2): the validator deliberately does NOT check id
    // existence (INV-R08 lives one layer up, against the REAL shortlist).
    // This is that layer: a hallucinated/foreign id must not reach the Owner
    // as an executable-looking recommendation.
    if (output.recommendation === 'reuse') {
      const inShortlist = entries.some((entry) => entry.principleId === output.selectedPrincipleId);
      if (!inShortlist) {
        return {
          status: 'unavailable',
          reason: `selected_principle_not_in_shortlist:${output.selectedPrincipleId ?? '(absent)'}`,
        };
      }
    }
    return {
      status: 'recommended',
      recommendation: output.recommendation,
      ...(output.selectedPrincipleId !== undefined ? { selectedPrincipleId: output.selectedPrincipleId } : {}),
      rationale: output.rationale,
      confidence: output.confidence,
    };
  } catch (err: unknown) {
    const reason = err instanceof ReuseEvaluationError
      ? `${err.reason}: ${err.detail ?? err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
    return { status: 'unavailable', reason };
  }
}

export interface DreamerSeedReport {
  readonly status: 'created' | 'existing' | 'not_seeded';
  readonly taskId?: string;
  readonly reason?: string;
  readonly nextAction?: string;
}

/**
 * PRI-1193: seed the dreamer task bound to the just-consumed PRINCIPLE
 * candidate. Mirrors `handleCandidateInternalize` (PRI-435/PRI-720 C6) so the
 * subsequent `run-rulehost --pain-id` can select the correct dreamer.
 */
export async function seedDreamerForConsumedCandidate(deps: {
  stateManager: RuntimeStateManager;
  ledgerAdapter: PrincipleTreeLedgerAdapter;
  workspaceDir: string;
  candidateId: string;
}): Promise<DreamerSeedReport> {
  const candidate = await deps.stateManager.getCandidate(deps.candidateId);
  if (!candidate) {
    return {
      status: 'not_seeded',
      reason: `Cannot seed dreamer: candidate ${deps.candidateId} not found`,
      nextAction: 'Run `pd candidate internalization backfill --include-pending --confirm` after restoring the candidate row.',
    };
  }

  // Phase 7.2 B2.5 — suppress the independent Dreamer chain when the candidate
  // is durably resolved onto an existing principle (ledger reuseEvidence — an
  // Owner reuse decision OR the B1 exact-duplicate guard resolving an Owner
  // create) or still reuse-parked. The Owner create verdict itself is honored
  // (the candidate IS consumed); what is suppressed is the redundant
  // exploration of an already-learned mechanism. Fail-open on an unexpected
  // read failure (same posture as the bridge).
  let suppression: DreamerSeedSuppression;
  let pendingDecision: ReturnType<typeof pendingOwnerDecision> = null;
  try {
    const admissionDoc = await deps.stateManager.getAdmissionDocument(deps.candidateId);
    pendingDecision = pendingOwnerDecision(admissionDoc.ok ? admissionDoc.document ?? null : null);
    suppression = evaluateDreamerSeedSuppression({
      // The suppression verdict reads the candidate's LEDGER LINEAGE, which
      // does not depend on the delivery kind: it is resolved with the
      // NORMALIZED kind, so a candidate whose RAW kind is invalid but which
      // the ledger records as reuse-resolved (or reuse-parked) is still
      // suppressed here. The raw-kind refusal is decided separately below —
      // an invalid kind never re-opens seeding (review round 2).
      identity: deps.ledgerAdapter.resolveCandidatePrincipleIdentity(deps.candidateId, candidate.recommendationKind),
      processing: admissionDoc.ok ? admissionDoc.document?.processing : undefined,
      ...(pendingDecision !== null ? { pendingOwnerDecision: { decision: pendingDecision.decision } } : {}),
    });
  } catch {
    suppression = { suppress: false };
  }
  if (suppression.suppress) {
    if (suppression.reason === 'reuse_resolved_to_existing_principle') {
      return {
        status: 'not_seeded',
        reason: `dreamer_seed_suppressed: candidate is durably resolved onto existing principle ${suppression.principleId} (reuseEvidence)`,
        nextAction: 'No independent Dreamer chain by design; the existing principle already carries the mechanism.',
      };
    }
    if (suppression.reason === 'owner_decision_pending') {
      const pendingPrincipleArg = pendingDecision?.decision === 'reuse' && pendingDecision.selectedPrincipleId
        ? ` --principle-id ${pendingDecision.selectedPrincipleId}`
        : '';
      return {
        status: 'not_seeded',
        reason: `dreamer_seed_suppressed: an Owner ${suppression.decision} decision is recorded but its execution has not completed`,
        nextAction: `pd candidate review --candidate-id ${deps.candidateId} --workspace "${deps.workspaceDir}" --decide ${pendingDecision?.decision ?? suppression.decision}${pendingPrincipleArg} --reason "..." (re-run the SAME verdict to resume the recorded decision)`,
      };
    }
    return {
      status: 'not_seeded',
      reason: 'dreamer_seed_suppressed: reuse park is pending the Owner decision',
      nextAction: `pd candidate review --candidate-id ${deps.candidateId} --decide reuse|create --reason "..."`,
    };
  }

  // SPEC-PD-PIPELINE-SPINE-001 D4: an invalid or missing RAW kind never
  // seeds. Decided AFTER the Owner park / reuse checks above, so those still
  // win — the recorded Owner decision is the stronger fact — but an invalid
  // kind can never re-open the seeding they would otherwise have closed.
  if (validateRecommendationKind(candidate.rawRecommendationKind) === null) {
    return {
      status: 'not_seeded',
      reason: 'candidate_kind_invalid: the persisted recommendation_kind is not a valid kind; no Dreamer task was created',
      nextAction: 'Repair the candidate row or re-run the diagnosis; do not internalize this candidate.',
    };
  }

  const recommendation = resolveCandidateRecommendation(candidate, deps.stateManager, deps.candidateId);
  // The create decision already admitted this principle into the ledger, so
  // its text is ledger-eligible even when the diagnostician used `description`
  // rather than `abstractedPrinciple`. Normalize before the route decision;
  // otherwise the dreamer seed would be refused as "missing abstractedPrinciple"
  // after the ledger write already succeeded.
  const decision = decideInternalizationRoute({
    ...recommendation,
    abstractedPrinciple: recommendation.abstractedPrinciple ?? recommendation.description,
  });
  const sourcePainId = await resolveSourcePainIdFromDiagnostician(deps.stateManager, candidate);
  if (sourcePainId === null) {
    return {
      status: 'not_seeded',
      reason: `Cannot resolve sourcePainId from diagnostician task chain for candidate ${deps.candidateId}`,
      nextAction: 'Verify the diagnostician task diagnosticJson contains a valid top-level sourcePainId; re-run diagnosis if missing.',
    };
  }

  const seed = buildDreamerSeedFromCandidate(candidate, {
    route: decision.route,
    ready: decision.ready,
    sourcePainId,
    pipelineMode: resolvePromptFullPipelineSeedMode(deps.workspaceDir),
  });
  // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (BridgeTaskSeed | BridgeDecision)
  if ('decision' in seed) {
    if (seed.decision === 'already_exists') {
      return { status: 'existing', taskId: seed.taskId };
    }
    if (seed.decision === 'not_internalizable' || seed.decision === 'invalid_candidate') {
      return {
        status: 'not_seeded',
        reason: seed.reason,
        nextAction: 'Verify internalization route configuration and candidate readiness.',
      };
    }
    return {
      status: 'not_seeded',
      reason: 'Seed not created',
      nextAction: 'Verify internalization route configuration and candidate readiness.',
    };
  }

  // PRI-720 C6: candidate-level dedup (any channel variant).
  const existingTask = await findExistingDreamerTask((id) => deps.stateManager.getTask(id), deps.candidateId);
  if (existingTask) {
    return { status: 'existing', taskId: existingTask.taskId };
  }

  const task = await deps.stateManager.createTask({
    taskId: seed.taskId,
    taskKind: seed.taskKind,
    status: seed.status,
    attemptCount: seed.attemptCount,
    maxAttempts: seed.maxAttempts,
    diagnosticJson: seed.diagnosticJson,
  });
  return { status: 'created', taskId: task.taskId };
}

export function dreamerReport(report: DreamerSeedReport): Record<string, unknown> {
  return {
    dreamerStatus: report.status,
    ...(report.taskId ? { dreamerTaskId: report.taskId } : {}),
    ...(report.reason ? { dreamerReason: report.reason } : {}),
    ...(report.nextAction ? { nextAction: report.nextAction } : {}),
  };
}

export function printDreamerReport(report: DreamerSeedReport): void {
  if (report.taskId) {
    console.log(`  Dreamer Task: ${report.taskId} (${report.status})`);
  } else {
    console.log(`  Dreamer Task: not seeded — ${report.reason ?? 'unknown reason'}`);
  }
  if (report.nextAction) {
    console.log(`  Next Action:  ${report.nextAction}`);
  }
}

