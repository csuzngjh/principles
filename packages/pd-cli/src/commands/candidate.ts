/**
 * pd candidate commands — Principle candidate inspection, intake, audit, repair, reuse review.
 *
 * Usage:
 *   pd candidate list --task-id <taskId> --workspace <path> [--json]
 *   pd candidate show <candidateId> --workspace <path> [--json]
 *   pd candidate intake --candidate-id <id> [--workspace <path>] [--json] [--dry-run]
 *   pd candidate review --candidate-id <id> [--workspace <path>] [--json]
 *   pd candidate review --candidate-id <id> --decide reuse --principle-id <id> --reason "..." [--json]
 *   pd candidate review --candidate-id <id> --decide create --reason "..." [--json]
 *   pd candidate audit --workspace <path> [--json]
 *   pd candidate repair --candidate-id <id> --workspace <path> [--json]
 *   pd candidate resume-post-processing --candidate-id <id> --reason "..." --confirm [--json]
 *   pd candidate route --candidate-id <id> --workspace <path> [--json]
 */
import { randomUUID } from 'crypto';
import * as path from 'path';
import {
  RuntimeStateManager,
  CandidateIntakeService,
  finishOwnerCreateTail,
  type SourceMaterialAuthorizationPort,
  CandidateIntakeError,
  INTAKE_ERROR_CODES,
  decideInternalizationRoute,
  buildDreamerSeedFromCandidate,
  findExistingDreamerTask,
  PrincipleTreeLedgerAdapter,
  buildReuseProposal,
  buildReuseShortlist,
  extractIntakeRecommendation,
  isPrincipleLedgerEligibleKind,
  resolveOwnerIdentity,
  defaultOwnerIdentityHomeDir,
  evaluateDreamerSeedSuppression,
  type DreamerSeedSuppression,
  type OwnerDecisionRecord,
  type LedgerPrincipleEntry,
} from '@principles/core/runtime';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { createWorkspaceTelemetryEmitter } from '../services/workspace-telemetry.js';
import { resolvePromptFullPipelineSeedMode } from '../services/pd-config-loader.js';
import { createReuseGatedIntakeService } from '../services/reuse-gated-intake.js';
import { recordOwnerDecisionIntent, completeOwnerDecisionExecution } from '../services/reuse-park-release.js';
import { createRemediationResult, remediationAction, type RemediationResult } from './remediation-output.js';
import { checkAdmissionGate } from './admission-gate.js';
import { enforceFullAdmissionForWrite } from '../services/admission-write-gate.js';
import { createConsentLedgerSourceMaterialAuthorization } from '@principles/host-runtime';
import {
  type CandidateIntakeOptions,
  type CandidateRepairOptions,
  updateCandidateStatus,
  ensureConsumedAt,
  resolveCandidateRecommendation,
  markCandidateConsumed,
  reportReuseResolution,
  emitReuseGateParkedTelemetry,
  reportReusePark,
  printAdmissionRefusal,
  resolveSourcePainIdFromDiagnostician,
} from './candidate-shared.js';
import {
  evaluateReuseProposal,
  dreamerReport,
  printDreamerReport,
} from './candidate-review-helpers.js';

// Verbatim facade re-exports preserving the full candidate.ts public surface (PRI-1359 P2-4).
export { resolveSourcePainIdFromDiagnostician } from './candidate-shared.js';
export {
  handleCandidateList,
  handleCandidateShow,
  handleCandidateAudit,
  handleCandidatePostProcessingRecovery,
  handleCandidateRoute,
} from './candidate-inspect.js';
export { handleCandidateInternalize } from './candidate-internalize.js';


/**
 * Decision mode of {@link handleCandidateReview}: validate the CLI contract
 * (rc-3), resolve the Owner identity (fail-closed), then run the RECOVERABLE
 * three-phase decision lifecycle (Phase 7.2 P1-01):
 *
 *   Phase A — persist the typed decision INTENT (admission ownerDecisions,
 *   executionStatus pending). The park is NOT cleared.
 *   Phase B — execute the verdict through the intake service's
 *   ownerDecision channel (persisted-decision authorization, coordination
 *   lock, idempotent replays by decisionId).
 *   Phase C — one transactional write: decision applied + release audit
 *   (when a park was lifted) + processing complete.
 *
 * Every crash window resumes: a re-run with the same verdict detects the
 * pending (or applied) record and continues / reports without re-asking.
 */
async function executeOwnerDecision(deps: {
  opts: CandidateReviewOptions & { decide: 'reuse' | 'create' };
  stateManager: RuntimeStateManager;
  ledgerAdapter: PrincipleTreeLedgerAdapter;
  stateDir: string;
  workspaceDir: string;
  sourceMaterialAuthorization: SourceMaterialAuthorizationPort;
}): Promise<void> {
  const { opts, stateManager, ledgerAdapter, stateDir, workspaceDir } = deps;
  const failCli = (message: string, nextAction: string): never => {
    if (opts.json) {
      console.log(JSON.stringify({ candidateId: opts.candidateId, status: 'refused', decision: opts.decide, error: message, nextAction }, null, 2));
    } else {
      console.error(`ERROR: ${message}`);
      console.error(`  Next Action: ${nextAction}`);
    }
    process.exit(1);
  };

  if (typeof opts.reason !== 'string' || opts.reason.trim() === '') {
    failCli('--reason is required with --decide (the decision record must state why the Owner resolved this candidate)', 'Re-run with --reason "..." (non-empty).');
    return;
  }
  let reusePrincipleId: string | undefined;
  if (opts.decide === 'reuse') {
    if (typeof opts.principleId !== 'string' || opts.principleId.trim() === '') {
      failCli('--principle-id is required with --decide reuse', 'Re-run with --principle-id <id from the review proposal>.');
      return;
    }
    // Binding the guarded selection gives the Phase A call a directly
    // narrowed `string` (the service's discriminated args union requires a
    // non-optional selection for a reuse decision).
    reusePrincipleId = opts.principleId;
  }

  // Owner identity: env > ~/.pd/owner.json > none (ADR-0022 resolver).
  const identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
  if ((identity.source !== 'env' && identity.source !== 'file') || !identity.ownerId) {
    failCli(
      `Owner identity is required to record a ${opts.decide} decision (identity source: ${identity.source})${identity.error ? `: ${identity.error}` : ''}`,
      'Register the Owner identity file (~/.pd/owner.json) or set PD_OWNER_ID and PD_OWNER_CREDENTIAL_ID together, then retry.',
    );
    return;
  }

  const decisionCandidate = await stateManager.getCandidate(opts.candidateId);
  // INV-R08: a new or pending reuse must still be in the current proposal.
  // Phase A checks the exact historical receipt before asking this validator.
  const validateReuseSelection = async () => {
    const candidate = decisionCandidate;
    const artifact = candidate ? await stateManager.getArtifact(candidate.artifactId) : null;
    const extracted = candidate ? extractIntakeRecommendation(candidate, artifact) : null;
    if (!candidate || !extracted || !extracted.ok) {
      return { reason: 'Cannot build the reuse proposal for this candidate', nextAction: 'Run `pd candidate review --candidate-id <id>` first.' };
    }
    const proposal = buildReuseProposal(opts.candidateId, buildReuseShortlist({
      text: extracted.recommendation.text || candidate.description || '',
      triggerPattern: extracted.recommendation.triggerPattern ?? '',
      action: extracted.recommendation.action ?? '',
    }, stateDir, { recommendationKind: candidate.rawRecommendationKind }));
    if (!proposal.candidates.some((c) => c.principleId === opts.principleId)) {
      return { reason: `Principle ${opts.principleId} is not in the current reuse proposal`, nextAction: 'Re-run `pd candidate review` to see the current proposal.' };
    }
    return null;
  };

  // ── Phase A — record the decision INTENT (park NOT cleared) ──
  const rawKind = typeof decisionCandidate?.rawRecommendationKind === 'string' ? decisionCandidate.rawRecommendationKind : null;
  const intentArgs = {
    stateManager,
    executionProbe: ledgerAdapter,
    // P1-1: Phase A serializes on the SAME candidate coordination lock as
    // Phase B — the read → probe → supersede/record sequence must never
    // interleave with another process's verify → write.
    coordination: ledgerAdapter,
    candidateId: opts.candidateId,
    reason: opts.reason,
    ownerId: identity.ownerId,
    identitySource: identity.source,
    rawRecommendationKind: rawKind,
  };
  // The service's discriminated args union makes the INV-R08 validator
  // un-omittable for reuse at the type level: a reuse call cannot compile
  // without it (and the service refuses one stripped out at runtime).
  const phaseA = reusePrincipleId !== undefined
    ? await recordOwnerDecisionIntent({ ...intentArgs, decide: 'reuse', selectedPrincipleId: reusePrincipleId, validateReuseSelection })
    : await recordOwnerDecisionIntent({ ...intentArgs, decide: 'create' });
  if (phaseA.status === 'invalid_selection') {
    failCli(phaseA.reason, phaseA.nextAction);
    return;
  }
  if (phaseA.status === 'failed') {
    failCli(`Cannot record the ${opts.decide} decision: ${phaseA.reason}`, phaseA.nextAction);
    return;
  }
  const finishCreate = (decisionId: string, retryExhaustedAsOwner?: string) => finishOwnerCreateTail({
    stateManager, ledgerAdapter, candidateId: opts.candidateId, decisionId, retryExhaustedAsOwner,
    sourceMaterialAuthorization: deps.sourceMaterialAuthorization,
    pipelineMode: resolvePromptFullPipelineSeedMode(workspaceDir),
  });
  if (phaseA.status === 'already_applied') {
    // Crash window AFTER Phase C with the response lost — the decision is
    // durable and complete; report it without re-executing anything.
    const recovered = opts.decide === 'create' ? await finishCreate(phaseA.decision.decisionId, identity.ownerId) : null;
    const info = {
      candidateId: opts.candidateId,
      decision: opts.decide,
      decisionId: phaseA.decision.decisionId,
      status: 'already_applied' as const,
      resultingPrincipleId: phaseA.decision.resultingPrincipleId,
      ...(recovered ? dreamerReport(recovered.dreamer) : {}),
      message: recovered ? 'The approved create was not repeated; unfinished processing was resumed.' : `This ${opts.decide} decision already completed (applied ${phaseA.decision.executedAt ?? 'earlier'}); nothing was re-executed.`,
    };
    if (opts.json) {
      console.log(JSON.stringify(info, null, 2));
    } else {
      console.log(`\nPrinciple Candidate Decision: ${opts.candidateId} (already applied)\n`);
      console.log(`  Decision:     ${opts.decide} (${phaseA.decision.decisionId})`);
      console.log(`  Principle:    ${phaseA.decision.resultingPrincipleId ?? '(n/a)'}\n`);
    }
    return;
  }
  const decision: OwnerDecisionRecord = phaseA.decision;

  // ── Phase B — execute the verdict through the persisted-decision channel ──
  const service = new CandidateIntakeService({
    stateManager,
    ledgerAdapter,
    // The verdict comes from the PERSISTED decision record the service
    // re-verifies under the coordination lock — no callback channel (P1-03:
    // an injected callback is not Owner authorization).
    reuseStateDir: stateDir,
  });

  let intakeResult;
  try {
    intakeResult = await service.intake(opts.candidateId, { ownerDecision: { decisionId: decision.decisionId } });
  } catch (err: unknown) {
    // Structured execution refusals (P1-01) fail the CLI gracefully with a
    // resume nextAction instead of an unhandled error (cli-6). The intent
    // stays pending/applied exactly as the service left it.
    if (err instanceof CandidateIntakeError) {
      const reason = typeof err.context?.reason === 'string' ? err.context.reason : '';
      failCli(
        `The ${opts.decide} decision was NOT executed: ${err.message}`,
        reason === 'owner_decision_conflicts_applied'
          ? 'A different verdict already governs this candidate — inspect `pd candidate show` and the admission document before deciding again.'
          : 'Re-run the SAME verdict to resume, or inspect the candidate admission document.',
      );
      return;
    }
    throw err;
  }

  if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_selected') {
    // ── Phase C for a reuse execution ──
    const resultingPrincipleId = intakeResult.selectedPrincipleId ?? decision.selectedPrincipleId;
    if (resultingPrincipleId === undefined) {
      failCli(
        `The reuse execution reported no selected principle for candidate ${opts.candidateId} (contract violation); the decision stays pending`,
        'Re-run the SAME reuse verdict to resume; if it persists, inspect the candidate admission document.',
      );
      return;
    }
    const phaseC = await completeOwnerDecisionExecution({
      stateManager,
      coordination: ledgerAdapter,
      candidateId: opts.candidateId,
      decision,
      resultingPrincipleId,
      ownerId: identity.ownerId,
      identitySource: identity.source,
      rawRecommendationKind: rawKind,
    });
    if (phaseC.status === 'failed') {
      failCli(`The reuse decision executed but could not be completed: ${phaseC.reason}`, phaseC.nextAction);
      return;
    }
    await reportReuseResolution({ stateManager, candidateId: opts.candidateId, result: intakeResult, json: opts.json === true });
    return;
  }
  if (intakeResult.outcome === 'refused') {
    // A non-principle kind or unknown kind cannot carry an Owner decision.
    // The intent stays pending — the candidate must be repaired first.
    throw new CandidateIntakeError(
      INTAKE_ERROR_CODES.INPUT_INVALID,
      `Principle Ledger write refused: ${intakeResult.message}`,
      { candidateId: opts.candidateId, reason: intakeResult.reason },
    );
  }

  // P1-2 belt-and-braces: a REUSE decision can never legitimately take the
  // ledger_entry shape (reuse leaves evidence on the selected principle, not
  // an own entry). The service now refuses that combination fail-closed; this
  // CLI-side type check keeps the create-shaped Phase C unreachable even if a
  // future adapter regression reintroduces the generic replay.
  if (decision.decision === 'reuse') {
    failCli(
      `The reuse decision was NOT executed: the intake returned a ledger entry (${intakeResult.entry.id}) for this candidate — a reuse verdict must resolve onto the SELECTED principle via reuseEvidence instead (contract violation)`,
      "Inspect the candidate's ledger lineage (a derived principle of its own conflicts with a reuse verdict); repair the candidate state, then re-run the SAME reuse verdict.",
    );
    return;
  }

  // ── Phase C for a create execution (B1 dedup may redirect the entry) ──
  const { entry } = intakeResult;
  const phaseC = await completeOwnerDecisionExecution({
    stateManager,
    coordination: ledgerAdapter,
    candidateId: opts.candidateId,
    decision,
    resultingPrincipleId: entry.id,
    ownerId: identity.ownerId,
    identitySource: identity.source,
    rawRecommendationKind: rawKind,
  });
  if (phaseC.status === 'failed') {
    failCli(`The create decision executed but could not be completed: ${phaseC.reason}`, phaseC.nextAction);
    return;
  }
  const tail = await finishCreate(decision.decisionId);
  if (!tail) {
    // Another worker can finish this same receipt after Phase C releases the lock.
    const doc = await stateManager.getAdmissionDocument(opts.candidateId);
    if (!doc.ok || doc.document?.processing?.state !== 'complete') {
      failCli('The create is applied but its remaining work is not complete.', 'Inspect the candidate processing status.');
      return;
    }
    if (opts.json) console.log(JSON.stringify({ candidateId: opts.candidateId, decisionId: decision.decisionId, resultingPrincipleId: entry.id, status: 'already_applied' }));
    else console.log('Create decision ' + decision.decisionId + ' already completed.');
    return;
  }
  const { consumedState, dreamer } = tail;

  if (consumedState === 'already_consumed') {
    // Consumed before this call — the ledger entry is identical by intake
    // idempotency; report it like `pd candidate intake` does.
    const infoMessage = `Candidate ${opts.candidateId} was already consumed. Ledger entry: ${entry.id}`;
    if (opts.json) {
      console.log(JSON.stringify({
        candidateId: opts.candidateId,
        ledgerEntryId: entry.id,
        status: 'already_consumed',
        message: infoMessage,
        ...dreamerReport(dreamer),
      }, null, 2));
    } else {
      console.log(infoMessage);
      printDreamerReport(dreamer);
    }
    return;
  }
  const result = {
    candidateId: opts.candidateId,
    decision: opts.decide,
    decisionId: decision.decisionId,
    ledgerEntryId: entry.id,
    status: 'consumed' as const,
    ...dreamerReport(dreamer),
  };
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`\nPrinciple Candidate Decision: ${opts.candidateId}\n`);
  console.log(`  Decision:     ${opts.decide}`);
  console.log(`  Candidate:    ${opts.candidateId}`);
  console.log(`  Ledger Entry: ${entry.id}`);
  console.log(`  Status:       consumed\n`);
  printDreamerReport(dreamer);
  console.log('Decision complete.\n');
}


export async function handleCandidateIntake(opts: CandidateIntakeOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  // PRI-1283 R2: latest-consent gate for admission re-verification.
  const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();

    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
    // R7 gate-bypass fix (adhoc-20261007): construct through the shared gated
    // assembly so the manual intake path runs the Reuse Review Gate exactly
    // like diagnose / pain-retry / the bridge. A bare construction left
    // reuseCheck='not_configured' and let semantic duplicates go straight to
    // CREATE (R7 Wave-2 audit D-1, P0).
    const service = createReuseGatedIntakeService({ stateManager, ledgerAdapter, workspaceDir });

    // Fetch candidate once for admission gate check and downstream paths.
    const candidate = await stateManager.getCandidate(opts.candidateId);
    if (!candidate) {
      console.error(`Candidate not found: ${opts.candidateId}`);
      process.exit(1);
      return;
    }

    // PRI-442 Stage 4: admission gate check — refuse non-admitted candidates
    // to prevent CLI from bypassing the production admission gate.
    // SPEC-CODEX-PAIN-CLOSURE-001 CR-03 (§7.2): the partial record check is a
    // FAST pre-refusal only. The write permission itself comes from the
    // persisted admission disposition; when it is missing (pre-CR-03 records)
    // a full re-evaluation from the persisted materials runs and is saved.
    // SPEC CR-03 §7.2 (review S1): the persisted/full admission gate owns the
    // write permission; the partial record check below stays a fast pre-refusal.
    const fullGate = await enforceFullAdmissionForWrite(stateManager, opts.candidateId, { sourceMaterialAuthorization });
    if (fullGate !== null) {
      printAdmissionRefusal(opts, fullGate);
      process.exit(1);
      return;
    }
    const admissionBlock = checkAdmissionGate(candidate);
    if (admissionBlock) {
      printAdmissionRefusal(opts, admissionBlock);
      process.exit(1);
      return;
    }

    if (opts.dryRun) {
      const artifact = await stateManager.getArtifact(candidate.artifactId);
      if (!artifact) {
        console.error(`Artifact not found for candidate: ${opts.candidateId}`);
        process.exit(1);
      }
      let recommendation: { title?: string; text?: string; triggerPattern?: string; action?: string } = {};
      try {
        const parsed = JSON.parse(artifact.contentJson || '{}');
        recommendation = parsed.recommendation || parsed;
      } catch (err) {
        console.warn(`Warning: could not parse artifact content as JSON — using defaults. ${err instanceof Error ? err.message : String(err)}`);
      }
      const entry: LedgerPrincipleEntry = {
        id: randomUUID(),
        title: recommendation.title || candidate.title,
        text: recommendation.text || candidate.description || '',
        triggerPattern: recommendation.triggerPattern || '',
        action: recommendation.action || '',
        status: 'probation',
        evaluability: 'weak_heuristic',
        sourceRef: `candidate://${opts.candidateId}`,
        artifactRef: `artifact://${candidate.artifactId}`,
        taskRef: candidate.taskId ? `task://${candidate.taskId}` : undefined,
        createdAt: new Date().toISOString(),
      };
      if (opts.json) {
        console.log(JSON.stringify(entry, null, 2));
      } else {
        console.log(`Dry-run: would write entry for candidate ${opts.candidateId}`);
        console.log(JSON.stringify(entry, null, 2));
      }
      return;
    }

    // Normal intake: ledger write first.
    // Phase 1 / PR1: the manual intake command operates on an EXPLICIT
    // candidate id, so a Principle Ledger write boundary refusal is surfaced
    // loudly (never silently swallowed) instead of being treated as success.
    const intakeResult = await service.intake(opts.candidateId);
    if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_selected') {
      // PRI-917 PR3A (surface audit C1/C2): a recorded reuse resolution is a
      // SUCCESS, not a failure — the evidence is already durable on the
      // selected Principle (fresh decision) or was recorded earlier (INV-R07
      // replay via intake step 2b, which is how this branch is reachable from
      // the gate-less intake command). Report the resolution, unify the
      // candidate terminal state with the automatic paths (SPEC §13), exit 0.
      await reportReuseResolution({ stateManager, candidateId: opts.candidateId, result: intakeResult, json: opts.json === true });
      return;
    }
    if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_pending_owner') {
      // R7 gate-bypass fix: the Reuse Review Gate parked this candidate as a
      // suspected duplicate. No ledger entry was written and the candidate
      // stays pending for the Owner — do NOT mark it consumed. cli-5: this
      // CLI path performs no FURTHER state mutation; the park itself is
      // persisted by the intake service on the candidate's admission
      // processing (Phase 7.2 B2), so an automatic re-intake now replays the
      // park instead of re-rolling the evaluation.
      reportReusePark({
        workspaceDir,
        candidateId: opts.candidateId,
        result: intakeResult,
        json: opts.json === true,
        commandLabel: 'Intake',
      });
      return;
    }
    if (intakeResult.outcome === 'refused') {
      throw new CandidateIntakeError(
        INTAKE_ERROR_CODES.INPUT_INVALID,
        `Principle Ledger write refused: ${intakeResult.message}`,
        { candidateId: opts.candidateId, reason: intakeResult.reason },
      );
    }
    const { entry } = intakeResult;
    const consumedState = await markCandidateConsumed(stateManager, opts.candidateId, entry.id);

    if (consumedState === 'already_consumed') {
      const infoMessage = `Candidate ${opts.candidateId} was already consumed. Ledger entry: ${entry.id}`;
      if (opts.json) {
        console.log(JSON.stringify({
          candidateId: opts.candidateId,
          ledgerEntryId: entry.id,
          status: 'already_consumed',
          message: infoMessage,
        }, null, 2));
      } else {
        console.log(infoMessage);
      }
      return;
    }

    const result = {
      candidateId: opts.candidateId,
      ledgerEntryId: entry.id,
      status: 'consumed',
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`\nPrinciple Candidate Intake: ${opts.candidateId}\n`);
      console.log(`  Candidate:    ${opts.candidateId}`);
      console.log(`  Title:        ${entry.title}`);
      console.log(`  Ledger Entry: ${entry.id}`);
      console.log(`  Status:       consumed\n`);
      console.log('Intake complete.\n');
    }
  } catch (err) {
    if (err instanceof CandidateIntakeError || (err as { name?: string }).name === 'CandidateIntakeError') {
      const e = err as { code?: string; message: string };
      console.error(`Intake failed [${e.code ?? 'unknown'}]: ${e.message}`);
    } else {
      console.error(`Intake failed: ${String(err)}`);
    }
    process.exit(1);
  } finally {
    await stateManager.close();
  }
}


// ── Review (PRI-917 PR3A — the Owner reuse decision surface) ──────────────────

interface CandidateReviewOptions {
  candidateId: string;
  workspace?: string;
  json?: boolean;
  /** Omit for the read-only proposal view; `reuse`/`create` enter decision mode. */
  decide?: 'reuse' | 'create';
  /** Required with `--decide reuse`. */
  principleId?: string;
  /** Required with `--decide` (rc-3): why the Owner resolved this candidate. */
  reason?: string;
}

/**
 * pd candidate review — PRI-917 PR3A Owner decision surface (SPEC §18).
 *
 * Phase 1 (read-only): shows the candidate and the deterministic Top-K reuse
 * proposal (score, reasons/shared terms, and the existing Principle's text /
 * triggerPattern / action / status) so the Owner can decide with the same
 * information the gate will consume.
 *
 * Phase 2 (`--decide`): constructs the SPEC §11 verdict (actor from
 * resolveOwnerIdentity — fail-closed when unresolvable) and injects it into
 * CandidateIntakeService, which runs the EXISTING gate → appendReuseEvidence
 * chain. The CLI is an interaction layer only: it never writes reuseEvidence,
 * decision files, or any other state (SPEC §18 — the only durable authority
 * is `Principle.reuseEvidence[]`).
 */
export async function handleCandidateReview(opts: CandidateReviewOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  // PRI-1283 R2: latest-consent gate for admission re-verification.
  const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();

    const stateDir = path.join(workspaceDir, '.state');
    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
    const candidate = await stateManager.getCandidate(opts.candidateId);
    if (!candidate) {
      console.error(`Candidate not found: ${opts.candidateId}`);
      process.exit(1);
      return;
    }

    if (opts.decide === 'reuse' || opts.decide === 'create') {
      // PRI-442 Stage 4: admission gate check — same as handleCandidateIntake.
      // Prevents CLI from bypassing the production admission gate.
      //
      // PRI-917 v0.3.3 (R5 F4 two-heads-block fix): the pre-check does NOT
      // apply to a `reuse` verdict. Admission confidence protects the LEDGER
      // from low-quality NEW principles; a reuse decision creates nothing — it
      // appends one auditable evidence entry to an EXISTING principle whose
      // recurrence is itself the proof of value. Blocking it here left every
      // low-confidence historical candidate permanently undecidable while the
      // auto path consumed high-confidence ones before any Owner could ask.
      // `create` keeps the pre-check: a low-confidence candidate still cannot
      // become a new Principle via the CLI.
      if (opts.decide === 'create') {
        // SPEC review S1: a CREATE decision is a governance write — it passes
        // the full admission gate (the reuse verdict remains exempt by
        // PRI-917 R5 F4: a reuse decision creates nothing).
        const createFullGate = await enforceFullAdmissionForWrite(stateManager, opts.candidateId, { sourceMaterialAuthorization });
        const admissionBlock = createFullGate ?? checkAdmissionGate(candidate);
        if (admissionBlock) {
          printAdmissionRefusal(opts, admissionBlock);
          process.exit(1);
          return;
        }
      }
      // opts.decide is narrowed here — no cast needed to build the decision-mode shape.
      await executeOwnerDecision({ opts: { ...opts, decide: opts.decide }, stateManager, ledgerAdapter, stateDir, workspaceDir, sourceMaterialAuthorization });
      return;
    }

    // ── Read-only proposal view ──
    const rawKindEligible = isPrincipleLedgerEligibleKind(candidate.rawRecommendationKind);
    if (!rawKindEligible) {
      // Fail closed like the intake boundary: a non-principle candidate never
      // reaches the reuse gate, so reviewing a proposal for it would lie.
      const rawKind = typeof candidate.rawRecommendationKind === 'string' ? candidate.rawRecommendationKind : null;
      const payload = {
        candidateId: opts.candidateId,
        recommendationKindEligible: false,
        rawRecommendationKind: rawKind,
        message: `Candidate ${opts.candidateId} has recommendation_kind '${rawKind ?? 'absent'}' which does not target the Principle Ledger; there is no reuse proposal to review.`,
        nextAction: 'Run `pd candidate route --candidate-id <id>` for this candidate\'s internalization route instead.',
      };
      if (opts.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      console.log(`\nPrinciple Candidate Review: ${opts.candidateId}\n`);
      console.log(`  Kind:         ${rawKind ?? 'absent'} (not Principle-Ledger eligible)`);
      console.log(`  ${payload.message}`);
      console.log(`  Next Action:  ${payload.nextAction}\n`);
      return;
    }

    const artifact = await stateManager.getArtifact(candidate.artifactId);
    if (!artifact) {
      console.error(`Artifact not found for candidate: ${opts.candidateId} (artifact ${candidate.artifactId})`);
      process.exit(1);
      return;
    }
    // C4: the SAME extraction intake uses (4b/4c) — never a second parser.
    const extracted = extractIntakeRecommendation(candidate, artifact);
    if (!extracted.ok) {
      throw extracted.error;
    }
    const { recommendation } = extracted;

    const shortlist = buildReuseShortlist(
      {
        text: recommendation.text || candidate.description || '',
        triggerPattern: recommendation.triggerPattern ?? '',
        action: recommendation.action ?? '',
      },
      stateDir,
      { recommendationKind: candidate.rawRecommendationKind },
    );
    const proposal = buildReuseProposal(opts.candidateId, shortlist);

    // Enrich each entry with the existing Principle's durable content.
    const ledger = loadLedger(stateDir);
    const entries = proposal.candidates.map((entry) => {
      const principle = ledger.tree.principles[entry.principleId];
      return {
        principleId: entry.principleId,
        score: entry.score,
        reasons: entry.reasons,
        existingPrinciple: principle
          ? { text: principle.text, triggerPattern: principle.triggerPattern, action: principle.action, status: principle.status }
          : { text: '', triggerPattern: '', action: '', status: 'missing' },
      };
    });

    // PRI-917 v0.3.2 (Phase 3C-4): run the Semantic Reuse Evaluation
    // Capability as a DISPLAY enhancement on the read-only review path. Its
    // output is a RECOMMENDATION for the Owner — it never decides, never
    // writes, and its failure degrades observably to lexical-only (SPEC §9).
    const evaluation = await evaluateReuseProposal(workspaceDir, {
      text: recommendation.text || candidate.description || '',
      triggerPattern: recommendation.triggerPattern ?? '',
      action: recommendation.action ?? '',
    }, entries);

    // PRI-917 v0.3.2 §11: the events are OBSERVATION ONLY. They record what
    // the capability recommended; they are never decision storage (the
    // Owner's verdict lives exclusively in Principle.reuseEvidence[]) and
    // no intake outcome reads them. Emitted only when the capability
    // actually ran (disabled or nothing-to-evaluate emits nothing).
    // PRI-939 Option A: persist allowlisted events (reuse_evaluation_unavailable)
    // to the workspace sink instead of the unsubscribed singleton.
    const workspaceTelemetry = createWorkspaceTelemetryEmitter(workspaceDir);
    if (evaluation !== null) {
      const timestamp = new Date().toISOString();
      if (evaluation.status === 'recommended') {
        workspaceTelemetry.emitTelemetry({
          eventType: 'reuse_evaluation_recommended',
          traceId: opts.candidateId,
          timestamp,
          sessionId: 'pd-cli-review',
          agentId: 'reuse-evaluation',
          payload: {
            candidateId: opts.candidateId,
            recommendation: evaluation.recommendation,
            ...(evaluation.selectedPrincipleId !== undefined ? { selectedPrincipleId: evaluation.selectedPrincipleId } : {}),
            confidence: evaluation.confidence,
          },
        });
      } else {
        workspaceTelemetry.emitTelemetry({
          eventType: 'reuse_evaluation_unavailable',
          traceId: opts.candidateId,
          timestamp,
          sessionId: 'pd-cli-review',
          agentId: 'reuse-evaluation',
          payload: {
            candidateId: opts.candidateId,
            reason: evaluation.reason.slice(0, 200),
          },
        });
      }
    }

    const nextAction = entries.length > 0
      ? `pd candidate review --candidate-id ${opts.candidateId} --decide reuse --principle-id <id> --reason "..." (or --decide create --reason "...")`
      : `No credible reuse proposal — intake will create a new Principle: pd candidate intake --candidate-id ${opts.candidateId} --workspace "${workspaceDir}"`;

    if (opts.json) {
      console.log(JSON.stringify({
        candidateId: opts.candidateId,
        title: candidate.title,
        description: candidate.description,
        status: candidate.status,
        taskId: candidate.taskId,
        recommendationKindEligible: true,
        claim: { text: recommendation.text || candidate.description || '', triggerPattern: recommendation.triggerPattern ?? '', action: recommendation.action ?? '' },
        proposal: {
          status: proposal.status,
          eligibleCount: proposal.eligibleCount,
          candidates: entries.map((entry) => ({
            ...entry,
            semanticMatch: evaluation?.status === 'recommended'
              && evaluation.recommendation === 'reuse'
              && evaluation.selectedPrincipleId === entry.principleId,
          })),
        },
        ...(evaluation ? { evaluation } : {}),
        nextAction,
      }, null, 2));
      return;
    }

    console.log(`\nPrinciple Candidate Review: ${opts.candidateId}\n`);
    console.log(`  Title:        ${candidate.title}`);
    console.log(`  Description:  ${candidate.description}`);
    console.log(`  Status:       ${candidate.status}`);
    console.log(`  Task:         ${candidate.taskId}`);
    console.log(`  Claim:        ${recommendation.text || candidate.description || ''}`);
    console.log(`  Trigger:      ${recommendation.triggerPattern ?? ''}`);
    console.log(`  Action:       ${recommendation.action ?? ''}`);
    console.log(`\n  Reuse Proposal (${entries.length} of ${proposal.eligibleCount} eligible, Top-3):\n`);
    if (entries.length === 0) {
      console.log('    No credible existing Principle found — the intake gate will create a new one.\n');
    }
    entries.forEach((entry, index) => {
      console.log(`    ${index + 1}. ${entry.principleId}  (score ${entry.score.toFixed(3)})`);
      for (const reason of entry.reasons) {
        console.log(`       reason: ${reason}`);
      }
      console.log(`       text:    ${entry.existingPrinciple.text}`);
      console.log(`       trigger: ${entry.existingPrinciple.triggerPattern}`);
      console.log(`       action:  ${entry.existingPrinciple.action}`);
      console.log(`       status:  ${entry.existingPrinciple.status}`);
    });
    console.log('');
    if (evaluation === null) {
      // Capability disabled (or nothing to evaluate): lexical-only review,
      // exactly the pre-3C-4 output.
    } else if (evaluation.status === 'recommended') {
      console.log('  Semantic evaluation (advisory — the Owner decides):');
      console.log(`    recommendation: ${evaluation.recommendation}`);
      if (evaluation.selectedPrincipleId) {
        console.log(`    principle:      ${evaluation.selectedPrincipleId}`);
      }
      console.log(`    rationale:      ${evaluation.rationale}`);
      console.log(`    confidence:     ${evaluation.confidence}`);
    } else {
      console.log('  Semantic evaluation: UNAVAILABLE (lexical proposal only — not semantically judged)');
      console.log(`    reason: ${evaluation.reason}`);
    }
    console.log(`\n  Next Action:  ${nextAction}\n`);
  } catch (err) {
    if (err instanceof CandidateIntakeError || (err as { name?: string }).name === 'CandidateIntakeError') {
      const e = err as { code?: string; message: string };
      console.error(`Review failed [${e.code ?? 'unknown'}]: ${e.message}`);
    } else {
      console.error(`Review failed: ${String(err)}`);
    }
    process.exit(1);
  } finally {
    await stateManager.close();
  }
}


// ── Repair ─────────────────────────────────────────────────────────────────────

/**
 * pd candidate repair --candidate-id <id> --workspace <path> [--json]
 *
 * Handles consumed but missing ledger entries.
 * Re-calls CandidateIntakeService.intake() to write ledger entry.
 * Does not regenerate candidate; does not update status (already consumed).
 * Fills consumed_at if empty.
 */
export async function handleCandidateRepair(opts: CandidateRepairOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  // PRI-1283 R2: latest-consent gate for admission re-verification.
  const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();

    // Verify candidate exists and is consumed
    const candidate = await stateManager.getCandidate(opts.candidateId);
    if (!candidate) {
      console.error(`Candidate not found: ${opts.candidateId}`);
      process.exit(1);
    }
    if (candidate.status !== 'consumed') {
      console.error(`Candidate ${opts.candidateId} is not consumed (status=${candidate.status}). Repair only handles consumed candidates.`);
      process.exit(1);
    }

    // PRI-442 Stage 4: admission gate check — even for consumed candidates,
    // re-verify admission before re-intaking to prevent bypassing the gate.
    // A consumed candidate that would fail the gate indicates data corruption
    // or a prior bypass; refuse and surface the reason.
    // SPEC review S1: repair re-intake passes the SAME full write gate —
    // a corrupted admission document can never be repaired into the Ledger.
    const repairFullGate = await enforceFullAdmissionForWrite(stateManager, opts.candidateId, { sourceMaterialAuthorization });
    const admissionBlock = repairFullGate ?? checkAdmissionGate(candidate);
    if (admissionBlock) {
      printAdmissionRefusal(opts, admissionBlock);
      process.exit(1);
      return;
    }

    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
    // R7 gate-bypass fix (adhoc-20261007): repair re-intakes through the same
    // gated assembly — otherwise "restore the missing ledger entry" became an
    // unconditional duplicate-CREATE for orphaned cleanup candidates (R7
    // Wave-2 audit D-1 §3.3).
    const service = createReuseGatedIntakeService({ stateManager, ledgerAdapter, workspaceDir });

    // Check if already in ledger
    const existing = ledgerAdapter.existsForCandidate(opts.candidateId);
    if (existing) {
      const consumedAt = await ensureConsumedAt(stateManager, opts.candidateId);
      const result = {
        candidateId: opts.candidateId,
        status: 'already_consistent',
        message: `Candidate ${opts.candidateId} already has ledger entry.`,
        ledgerEntryId: existing.id,
        consumedAt,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`\nCandidate ${opts.candidateId} already has ledger entry: ${existing.id}\n`);
        console.log('No repair needed.\n');
      }
      return;
    }

    // Re-intake to restore ledger entry.
    // Phase 1 / PR1: repair exists solely to restore a missing ledger entry, so
    // a write-boundary refusal means the candidate is not principle-eligible —
    // fail loud rather than reporting a "repaired" entry that does not exist.
    const intakeResult = await service.intake(opts.candidateId);
    if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_pending_owner') {
      // R7 gate-bypass fix: the gate suspects a semantic duplicate — restoring
      // the entry would recreate a near-duplicate Principle. No write happened;
      // the Owner resolves it via the review channel. cli-5: no FURTHER
      // mutation on this path (candidate stays consumed, ledger untouched);
      // the park is persisted on the candidate's admission processing by the
      // intake service (Phase 7.2 B2).
      reportReusePark({
        workspaceDir,
        candidateId: opts.candidateId,
        result: intakeResult,
        json: opts.json === true,
        commandLabel: 'Repair',
      });
      return;
    }
    if (intakeResult.outcome === 'refused') {
      throw new CandidateIntakeError(
        INTAKE_ERROR_CODES.INPUT_INVALID,
        `Ledger repair refused: ${intakeResult.message}`,
        { candidateId: opts.candidateId, reason: intakeResult.reason },
      );
    }
    const { entry } = intakeResult;
    const consumedAt = await ensureConsumedAt(stateManager, opts.candidateId);

    const result = {
      candidateId: opts.candidateId,
      status: 'repaired',
      ledgerEntryId: entry.id,
      consumedAt,
      message: `Ledger entry restored for consumed candidate ${opts.candidateId}.`,
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`\nCandidate Repair: ${opts.candidateId}\n`);
      console.log(`  Status:        repaired`);
      console.log(`  Ledger Entry:   ${entry.id}\n`);
      console.log('Repair complete.\n');
    }
  } catch (err) {
    if (err instanceof CandidateIntakeError || (err as { name?: string }).name === 'CandidateIntakeError') {
      const e = err as { code?: string; message: string };
      console.error(`Repair failed [${e.code ?? 'unknown'}]: ${e.message}`);
    } else {
      console.error(`Repair failed: ${String(err)}`);
    }
    process.exit(1);
  } finally {
    await stateManager.close();
  }
}



// ── Internalization Backfill (consumed candidates missing dreamer tasks) ──────

interface CandidateBackfillOptions {
  workspace?: string;
  json?: boolean;
  dryRun?: boolean;
  confirm?: boolean;
  includePending?: boolean;
}

interface BackfillCandidateResult {
  candidateId: string;
  route: string;
  status: 'would_create' | 'created' | 'existing' | 'deferred' | 'error' | 'would_intake_and_create' | 'intake_failed' | 'intake_succeeded_existing_task';
  taskId?: string;
  channel?: string;
  reason?: string;
  statusBefore?: string;
  statusAfter?: string;
  intakeDecision?: 'would_intake' | 'intake_succeeded' | 'intake_failed' | 'skipped' | 'not_needed';
  seedDecision?: 'would_seed' | 'seeded' | 'existing' | 'skipped' | 'not_needed';
  nextAction?: string;
}

interface BackfillOutput {
  mode: 'dry-run' | 'confirm';
  totalConsumed: number;
  totalPending: number;
  missingDreamerTask: number;
  alreadyHaveTask: number;
  deferred: number;
  created: number;
  intakeSucceeded: number;
  intakeFailed: number;
  errors: number;
  results: BackfillCandidateResult[];
}

function createBackfillRemediationResult(output: BackfillOutput): RemediationResult {
  const actions = output.results
    .filter((result) => result.status === 'would_create' || result.status === 'created' || result.status === 'would_intake_and_create' || result.status === 'intake_failed' || result.status === 'intake_succeeded_existing_task')
    .map((result) => {
      if (result.status === 'would_intake_and_create') {
        return remediationAction({
          action: 'would_intake_and_create_dreamer_task',
          targetId: result.candidateId,
          previousState: 'pending_candidate_without_dreamer',
          nextState: 'dreamer_task_would_be_created',
          reason: result.reason ?? `Backfill would intake pending candidate and create dreamer task${result.taskId ? ` ${result.taskId}` : ''}`,
        });
      }
      if (result.status === 'intake_failed') {
        return remediationAction({
          action: 'intake_failed',
          targetId: result.candidateId,
          previousState: 'pending_candidate',
          nextState: 'pending_candidate_intake_failed',
          reason: result.reason ?? `Backfill intake failed for pending candidate`,
        });
      }
      if (result.status === 'intake_succeeded_existing_task') {
        return remediationAction({
          action: 'intake_succeeded_existing_task',
          targetId: result.candidateId,
          previousState: 'pending_candidate',
          nextState: 'consumed_candidate_with_existing_dreamer',
          reason: result.reason ?? `Backfill intake succeeded but dreamer task already exists`,
        });
      }
      return remediationAction({
        action: result.status === 'created' ? 'create_dreamer_task' : 'would_create_dreamer_task',
        targetId: result.candidateId,
        previousState: 'consumed_candidate_without_dreamer',
        nextState: result.status === 'created' ? 'dreamer_task_created' : 'dreamer_task_would_be_created',
        reason: result.reason ?? `Backfill ${result.status === 'created' ? 'created' : 'would create'} dreamer task${result.taskId ? ` ${result.taskId}` : ''}`,
      });
    });

  return createRemediationResult({
    mode: output.mode === 'confirm' ? 'confirm' : 'dry_run',
    repairedCount: output.created,
    skippedCount: output.alreadyHaveTask + output.deferred + output.errors + output.intakeFailed,
    actions,
    warnings: output.errors > 0 ? [`${output.errors} candidate(s) could not be backfilled.`] : (output.intakeFailed > 0 ? [`${output.intakeFailed} pending candidate(s) intake failed.`] : []),
    status: (output.errors > 0 || output.intakeFailed > 0) && output.created === 0 ? 'error' : undefined,
    safeToConfirm: output.mode === 'dry-run' && (output.missingDreamerTask > 0 || output.totalPending > 0) && output.errors === 0,
  });
}

export async function handleCandidateInternalizationBackfill(opts: CandidateBackfillOptions): Promise<void> {
  if (opts.dryRun && opts.confirm) {
    console.error('Error: --dry-run and --confirm are mutually exclusive');
    process.exit(1);
    return;
  }

  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  // PRI-1283 R2: latest-consent gate for admission re-verification.
  const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const isConfirm = opts.confirm ?? false;
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir, readonly: !isConfirm });
  // PRI-720: resolve the full-chain override once per invocation.
  const seedPipelineMode = resolvePromptFullPipelineSeedMode(workspaceDir);

  try {
    await stateManager.initialize();

    const db = stateManager.connection.getDb();

    const consumedRows = db.prepare(
      "SELECT candidate_id FROM principle_candidates WHERE status = 'consumed'"
    ).all() as { candidate_id: string }[];

    let pendingRows: { candidate_id: string }[] = [];
    if (opts.includePending) {
      pendingRows = db.prepare(
        "SELECT candidate_id FROM principle_candidates WHERE status = 'pending'"
      ).all() as { candidate_id: string }[];
    }

    const output: BackfillOutput = {
      mode: isConfirm ? 'confirm' : 'dry-run',
      totalConsumed: consumedRows.length,
      totalPending: pendingRows.length,
      missingDreamerTask: 0,
      alreadyHaveTask: 0,
      deferred: 0,
      created: 0,
      intakeSucceeded: 0,
      intakeFailed: 0,
      errors: 0,
      results: [],
    };

    // Phase 7.2 B2.5: the seed-suppression guard needs the ledger adapter in
    // the CONSUMED loop too (a second --confirm run re-selects resolved
    // candidates whose first run suppressed the task creation).
    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });

    for (const row of consumedRows) {
      const candidateId = row.candidate_id;

      const candidate = await stateManager.getCandidate(candidateId);
      if (!candidate) {
        output.errors++;
        output.results.push({ candidateId, route: 'unknown', status: 'error', reason: 'Candidate not found in DB', statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'skipped', nextAction: 'Investigate why consumed candidate is missing from DB' });
        continue;
      }

      const recommendation = resolveCandidateRecommendation(candidate, stateManager, candidateId);
      const decision = decideInternalizationRoute(recommendation);

      // PRI-435: Resolve sourcePainId from the canonical diagnostician task chain.
      // Missing/malformed sourcePainId must fail loud per-candidate with no side effects.
      const sourcePainId = await resolveSourcePainIdFromDiagnostician(stateManager, candidate);
      if (sourcePainId === null) {
        output.errors++;
        output.results.push({ candidateId, route: decision.route, status: 'error', reason: `Cannot resolve sourcePainId from diagnostician task chain for candidate ${candidateId}`, statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'skipped', nextAction: 'Verify the diagnostician task diagnosticJson contains a valid top-level sourcePainId; re-run diagnosis if the pain signal is missing' });
        continue;
      }
      const seed = buildDreamerSeedFromCandidate(candidate, { route: decision.route, ready: decision.ready, sourcePainId, pipelineMode: seedPipelineMode });
      // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (BridgeTaskSeed | BridgeDecision)
      if ('decision' in seed) {
        output.deferred++;
        const decisionResult = seed as { decision: string; reason?: string; taskId?: string };
        const reason = decisionResult.decision === 'already_exists'
          ? `Task ${decisionResult.taskId} already exists`
          : decisionResult.reason ?? 'Seed not created';
        output.results.push({ candidateId, route: decision.route, status: 'deferred', reason, statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'skipped', nextAction: reason.startsWith('Candidate ') ? 'Check candidate lineage fields (taskId, artifactId, sourceRunId)' : 'Verify internalization route configuration' });
        continue;
      }

      const { channel } = seed;
      const { taskId } = seed;

      // PRI-720 C6: candidate-level dedup (demotion may change the derived
      // channel suffix vs a pre-existing chain).
      const existingTask = await findExistingDreamerTask((id) => stateManager.getTask(id), candidateId);
      if (existingTask) {
        if (isConfirm && existingTask.diagnosticJson) {
          try {
            const diagObj = JSON.parse(existingTask.diagnosticJson);
            if (!diagObj.candidateId) {
              diagObj.candidateId = candidateId;
              await stateManager.updateTaskDiagnosticJson(taskId, JSON.stringify(diagObj));
            }
          } catch { /* best-effort */ }
        }
        output.alreadyHaveTask++;
        output.results.push({ candidateId, route: decision.route, status: 'existing', taskId: existingTask.taskId, channel, statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'existing' });
        continue;
      }

      // Phase 7.2 B2.5 (CodeRabbit): a re-run of backfill re-selects this
      // consumed candidate; if it is durably resolved onto an existing
      // principle (or still reuse-parked), the FIRST run already suppressed
      // its task — this run must suppress it too, or it would create exactly
      // the chain the first run decided against. Same persistent-facts check
      // as the pending branch; fail-open on an unexpected read failure.
      let consumedSuppression: DreamerSeedSuppression = { suppress: false };
      try {
        const consumedAdmissionDoc = await stateManager.getAdmissionDocument(candidateId);
        consumedSuppression = evaluateDreamerSeedSuppression({
          identity: ledgerAdapter.resolveCandidatePrincipleIdentity(candidateId, 'principle'),
          processing: consumedAdmissionDoc.ok ? consumedAdmissionDoc.document?.processing : undefined,
        });
      } catch {
        consumedSuppression = { suppress: false };
      }
      if (consumedSuppression.suppress) {
        const suppressReason = consumedSuppression.reason === 'reuse_resolved_to_existing_principle'
          ? `dreamer_seed_suppressed: durably resolved onto existing principle ${consumedSuppression.principleId} (reuseEvidence)`
          : 'dreamer_seed_suppressed: reuse park pending Owner decision';
        output.deferred++;
        output.results.push({ candidateId, route: decision.route, status: 'deferred', reason: suppressReason, statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'skipped', nextAction: 'No action required: this candidate is durably resolved; no independent chain by design.' });
        continue;
      }

      output.missingDreamerTask++;

      if (!isConfirm) {
        output.results.push({ candidateId, route: decision.route, status: 'would_create', taskId, channel, statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'would_seed' });
        continue;
      }

      try {
        const task = await stateManager.createTask({
          taskId: seed.taskId,
          taskKind: seed.taskKind,
          status: seed.status,
          attemptCount: seed.attemptCount,
          maxAttempts: seed.maxAttempts,
          diagnosticJson: seed.diagnosticJson,
        });

        output.created++;
        output.results.push({ candidateId, route: decision.route, status: 'created', taskId: task.taskId, channel, statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'seeded' });
      } catch (err) {
        output.errors++;
        output.results.push({ candidateId, route: decision.route, status: 'error', reason: err instanceof Error ? err.message : String(err), statusBefore: 'consumed', statusAfter: 'consumed', intakeDecision: 'not_needed', seedDecision: 'skipped', nextAction: 'Investigate dreamer task creation failure' });
      }
    }

    // R7 gate-bypass fix (adhoc-20261007): --include-pending intakes parked
    // (reuse_review_required) candidates too — the worst bypass, because it
    // consumed the very state the gate created to await the Owner (R7 Wave-2
    // audit D-1 §3.4). Same gated assembly as every other intake path.
    const intakeService = createReuseGatedIntakeService({ stateManager, ledgerAdapter, workspaceDir });

    for (const row of pendingRows) {
      const candidateId = row.candidate_id;

      const candidate = await stateManager.getCandidate(candidateId);
      if (!candidate) {
        output.errors++;
        output.results.push({ candidateId, route: 'unknown', status: 'error', reason: 'Pending candidate not found in DB', statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'skipped', seedDecision: 'skipped', nextAction: 'Investigate why pending candidate is missing from DB' });
        continue;
      }

      // PRI-442 Stage 4: admission gate check — refuse non-admitted pending
      // candidates to prevent backfill from bypassing the admission gate.
      // SPEC review S1: backfill writes pass the full admission gate too.
      const backfillFullGate = await enforceFullAdmissionForWrite(stateManager, candidateId, { sourceMaterialAuthorization });
      const admissionBlock = backfillFullGate ?? checkAdmissionGate(candidate);
      if (admissionBlock) {
        output.intakeFailed++;
        output.results.push({ candidateId, route: 'unknown', status: 'intake_failed', reason: `Admission gate refused: ${admissionBlock.reason}`, statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'skipped', seedDecision: 'skipped', nextAction: admissionBlock.nextAction });
        continue;
      }

      const recommendation = resolveCandidateRecommendation(candidate, stateManager, candidateId);
      const decision = decideInternalizationRoute(recommendation);

      // PRI-435: Resolve sourcePainId from the canonical diagnostician task chain.
      // Missing/malformed sourcePainId must fail loud per-candidate with no side effects.
      const sourcePainId = await resolveSourcePainIdFromDiagnostician(stateManager, candidate);
      if (sourcePainId === null) {
        output.errors++;
        output.results.push({ candidateId, route: decision.route, status: 'error', reason: `Cannot resolve sourcePainId from diagnostician task chain for candidate ${candidateId}`, statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'skipped', seedDecision: 'skipped', nextAction: 'Verify the diagnostician task diagnosticJson contains a valid top-level sourcePainId; re-run diagnosis if the pain signal is missing' });
        continue;
      }
      const seed = buildDreamerSeedFromCandidate(candidate, { route: decision.route, ready: decision.ready, sourcePainId, pipelineMode: seedPipelineMode });
      // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (BridgeTaskSeed | BridgeDecision)
      if ('decision' in seed) {
        output.deferred++;
        const decisionResult = seed as { decision: string; reason?: string; taskId?: string };
        const reason = decisionResult.decision === 'already_exists'
          ? `Task ${decisionResult.taskId} already exists`
          : decisionResult.reason ?? 'Seed not created';
        output.results.push({ candidateId, route: decision.route, status: 'deferred', reason, statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'skipped', seedDecision: 'skipped', nextAction: 'Investigate why bridge decision is not seeded' });
        continue;
      }

      const { channel } = seed;
      const { taskId } = seed;

      if (!isConfirm) {
        output.missingDreamerTask++;
        output.results.push({ candidateId, route: decision.route, status: 'would_intake_and_create', taskId, channel, statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'would_intake', seedDecision: 'would_seed', nextAction: 'Run with --confirm to intake and seed' });
        continue;
      }

      const intakeResult = await intakeService.intake(candidateId).catch((intakeErr: unknown) => {
        output.intakeFailed++;
        const intakeReason = intakeErr instanceof CandidateIntakeError
          ? `Intake failed [${(intakeErr as { code?: string }).code ?? 'unknown'}]: ${intakeErr.message}`
          : `Intake failed: ${intakeErr instanceof Error ? intakeErr.message : String(intakeErr)}`;
        output.results.push({ candidateId, route: decision.route, status: 'intake_failed', reason: intakeReason, statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'intake_failed', seedDecision: 'skipped', nextAction: 'Fix intake issue and re-run backfill' });
        return null;
      });

      if (!intakeResult) {
        continue;
      }

      // Phase 1 / PR1: a Principle Ledger write boundary refusal is NOT a
      // failure — the candidate's kind simply does not target the ledger, so
      // having no ledger entry is the expected state. Report it and continue
      // without mutating candidate status or creating a dreamer task.
      //
      // Statuses are deliberately reused from the existing model (SPEC v2.1 §7
      // "禁止执行者自行创造新状态"): 'deferred' + 'skipped' rather than a new
      // status value.
      //
      // R7 gate-bypass fix: a park (reuse_pending_owner) is a DIFFERENT
      // refusal — the candidate is a suspected duplicate awaiting the Owner.
      // It must NOT be reported as "no action required" and must NOT be
      // counted as an intake failure: the gate worked. The candidate stays
      // pending; only `pd candidate review --decide` resolves it (cli-6).
      if (intakeResult.outcome === 'refused' && intakeResult.reason === 'reuse_pending_owner') {
        const recommended =
          intakeResult.reuseRecommendation?.status === 'recommended' ? intakeResult.reuseRecommendation : undefined;
        emitReuseGateParkedTelemetry(workspaceDir, candidateId, recommended);
        output.deferred++;
        output.results.push({
          candidateId,
          route: decision.route,
          status: 'deferred',
          reason: `reuse_review_required: candidate is a suspected duplicate${recommended?.selectedPrincipleId !== undefined ? ` of Principle ${recommended.selectedPrincipleId}` : ''} — parked for Owner review`,
          statusBefore: 'pending',
          statusAfter: 'pending',
          intakeDecision: 'skipped',
          seedDecision: 'skipped',
          nextAction: `pd candidate review --candidate-id ${candidateId} --decide reuse|create --reason "..."`,
        });
        continue;
      }
      if (intakeResult.outcome === 'refused') {
        output.results.push({ candidateId, route: decision.route, status: 'deferred', reason: intakeResult.message, statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'skipped', seedDecision: 'skipped', nextAction: 'No action required: this candidate kind does not target the Principle Ledger.' });
        continue;
      }

      const intakeEntry = intakeResult.entry;

      try {
        await updateCandidateStatus({ stateManager, candidateId, targetStatus: 'consumed', expectedCurrentStatus: 'pending' });
      } catch (statusErr) {
        const statusMsg = `Ledger write succeeded (entry ${intakeEntry.id}) but DB status update failed: ${statusErr instanceof Error ? statusErr.message : String(statusErr)}`;
        output.intakeFailed++;
        output.results.push({ candidateId, route: decision.route, status: 'intake_failed', reason: statusMsg, statusBefore: 'pending', statusAfter: 'pending', intakeDecision: 'intake_failed', seedDecision: 'skipped', nextAction: 'Candidate may be in inconsistent state — check ledger and DB manually' });
        continue;
      }

      output.intakeSucceeded++;

      // Phase 7.2 B2.5 — seed suppression for resolved/parked candidates. The
      // intake above can succeed AS a resolution (B1 exact-duplicate guard:
      // ledger_entry written:false + deduplicatedAgainst, audited via
      // reuseEvidence). Such a candidate is consumed, but an independent
      // Dreamer chain has no information gain — the mechanism is already in
      // the ledger. Persistent facts only (identity + admission processing).
      // Fail-open on an unexpected read failure (same posture as the bridge).
      let backfillSuppression: DreamerSeedSuppression = { suppress: false };
      try {
        const backfillAdmissionDoc = await stateManager.getAdmissionDocument(candidateId);
        backfillSuppression = evaluateDreamerSeedSuppression({
          identity: ledgerAdapter.resolveCandidatePrincipleIdentity(candidateId, 'principle'),
          processing: backfillAdmissionDoc.ok ? backfillAdmissionDoc.document?.processing : undefined,
        });
      } catch {
        backfillSuppression = { suppress: false };
      }
      if (backfillSuppression.suppress) {
        const suppressReason = backfillSuppression.reason === 'reuse_resolved_to_existing_principle'
          ? `dreamer_seed_suppressed: durably resolved onto existing principle ${backfillSuppression.principleId} (reuseEvidence)`
          : 'dreamer_seed_suppressed: reuse park pending Owner decision';
        output.deferred++;
        output.results.push({ candidateId, route: decision.route, status: 'deferred', reason: suppressReason, statusBefore: 'pending', statusAfter: 'consumed', intakeDecision: 'intake_succeeded', seedDecision: 'skipped', nextAction: 'No action required: the candidate is resolved onto an existing principle; no independent chain by design.' });
        continue;
      }

      const existingTask = await stateManager.getTask(taskId);
      if (existingTask) {
        output.alreadyHaveTask++;
        output.results.push({ candidateId, route: decision.route, status: 'intake_succeeded_existing_task', taskId: existingTask.taskId, channel, statusBefore: 'pending', statusAfter: 'consumed', intakeDecision: 'intake_succeeded', seedDecision: 'existing', reason: `Intake succeeded but dreamer task ${existingTask.taskId} already exists` });
        continue;
      }

      try {
        const task = await stateManager.createTask({
          taskId: seed.taskId,
          taskKind: seed.taskKind,
          status: seed.status,
          attemptCount: seed.attemptCount,
          maxAttempts: seed.maxAttempts,
          diagnosticJson: seed.diagnosticJson,
        });

        output.created++;
        output.results.push({ candidateId, route: decision.route, status: 'created', taskId: task.taskId, channel, statusBefore: 'pending', statusAfter: 'consumed', intakeDecision: 'intake_succeeded', seedDecision: 'seeded' });
      } catch (err) {
        output.errors++;
        output.results.push({ candidateId, route: decision.route, status: 'error', reason: err instanceof Error ? err.message : String(err), statusBefore: 'pending', statusAfter: 'consumed', intakeDecision: 'intake_succeeded', seedDecision: 'skipped', nextAction: 'Intake succeeded but dreamer task creation failed — candidate is consumed, re-run backfill for consumed candidates' });
      }
    }

    if (opts.json) {
      console.log(JSON.stringify({ ...createBackfillRemediationResult(output), details: output }, null, 2));
    } else {
      const remediation = createBackfillRemediationResult(output);
      console.log(`\nCandidate Internalization Backfill (${output.mode})\n`);
      console.log(`  status:              ${remediation.status}`);
      console.log(`  safe_to_confirm:     ${remediation.safeToConfirm}`);
      console.log(`  total_consumed:      ${output.totalConsumed}`);
      if (opts.includePending) {
        console.log(`  total_pending:       ${output.totalPending}`);
      }
      console.log(`  missing_dreamer:     ${output.missingDreamerTask}`);
      console.log(`  already_have_task:   ${output.alreadyHaveTask}`);
      console.log(`  deferred:            ${output.deferred}`);
      if (isConfirm) {
        console.log(`  created:             ${output.created}`);
        console.log(`  errors:              ${output.errors}`);
        if (opts.includePending) {
          console.log(`  intake_succeeded:    ${output.intakeSucceeded}`);
          console.log(`  intake_failed:       ${output.intakeFailed}`);
        }
      }
      for (const r of output.results) {
        const prefix = r.statusBefore === 'pending' ? '[pending]' : '[consumed]';
        console.log(`  ${prefix} ${r.candidateId}: ${r.status} (${r.route})${r.taskId ? ` → ${r.taskId}` : ''}${r.reason ? ` — ${r.reason}` : ''}`);
      }
      if (!isConfirm && (output.missingDreamerTask > 0 || output.totalPending > 0)) {
        console.log(`\n  (use --confirm to create missing dreamer tasks${opts.includePending ? ' and intake pending candidates' : ''})`);
      }
      console.log('');
    }

    if ((output.missingDreamerTask > 0 || output.totalPending > 0) && !isConfirm) {
      process.exitCode = 1;
    }
  } finally {
    await stateManager.close();
  }
}

