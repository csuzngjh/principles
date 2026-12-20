/**
 * `pd candidate internalize` CLI handler extracted from `candidate.ts` (PRI-1359 P2-4).
 */
import * as path from 'path';
import {
  RuntimeStateManager,
  decideInternalizationRoute,
  buildDreamerSeedFromCandidate,
  findExistingDreamerTask,
  PrincipleTreeLedgerAdapter,
  evaluateDreamerSeedSuppression,
  pendingOwnerDecision,
  validateRecommendationKind,
} from '@principles/core/runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { resolvePromptFullPipelineSeedMode } from '../services/pd-config-loader.js';
import { checkAdmissionGate } from './admission-gate.js';
import { enforceFullAdmissionForWrite } from '../services/admission-write-gate.js';
import { createConsentLedgerSourceMaterialAuthorization } from '@principles/host-runtime';
import { resolveCandidateRecommendation, resolveSourcePainIdFromDiagnostician } from './candidate-shared.js';

// ── Internalize (PRI-89) ──────────────────────────────────────────────────────

export interface CandidateInternalizeOptions {
  candidateId: string;
  workspace?: string;
  json?: boolean;
  dryRun?: boolean;
}

/**
 * PRI-1268: bounded, single-line, control-char-free store error detail — the
 * raw store error never reaches operator output verbatim (rc-8-safe-
 * serialization). Shared by every structured `write_failed` result in this
 * command so the reason codes stay uniform.
 */
function boundedStoreErrorDetail(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^A-Za-z0-9 _.:@\\/-]/g, '')
    .slice(0, 160);
}

export interface CandidateInternalizeResult {
  candidateId: string;
  route: string;
  taskId?: string;
  channel?: string;
  status: 'created' | 'existing' | 'dry_run' | 'no_task_created' | 'refused' | 'write_failed';
  reason?: string;
  /** Required for degraded/refused/failed statuses — tells the operator what to do next. */
  nextAction?: string;
  /** PRI-1267: present when the admission write gate refused the internalize. */
  admissionDecision?: string;
}

export async function handleCandidateInternalize(opts: CandidateInternalizeOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  // PRI-1283 R2: latest-consent gate for admission re-verification.
  const sourceMaterialAuthorization = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });
  // PRI-720: resolve the full-chain override once per invocation (seed-time
  // application; affects only chains this command seeds).
  const seedPipelineMode = resolvePromptFullPipelineSeedMode(workspaceDir);

  try {
    await stateManager.initialize();

    const candidate = await stateManager.getCandidate(opts.candidateId);
    if (!candidate) {
      const result: CandidateInternalizeResult = {
        candidateId: opts.candidateId,
        route: 'unknown',
        status: 'no_task_created',
        reason: `Candidate not found: ${opts.candidateId}`,
        nextAction: 'Verify candidate ID and run pd candidate show <id> to check existence',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Candidate not found: ${opts.candidateId}`);
      }
      process.exit(1);
      return;
    }

    // PRI-1267: `internalize` is a candidate WRITE entry (it enqueues a Dreamer
    // task) and must not bypass the admission write gate — every other write
    // entry (intake / repair / backfill / review --decide create / pain retry /
    // diagnose --intake) already refuses non-admitted candidates. Without this
    // check a `pending / needs_evidence` candidate (e.g. confidence 0.45 < 0.5)
    // gets a Dreamer task created (exit 0) that is doomed to be refused later.
    // cli-5-failure-no-mutation: refusal happens before route decision, seed
    // building, dedup and createTask — zero tasks, zero executions.
    // cli-6-output-next-action: the refusal carries the ACTUAL admission
    // reason/nextAction (evidence supplement or manual review), never a
    // suggestion to run a command the same gate would refuse again.
    // PRI-1268 review round: the gate itself WRITES (revalidation persist), so
    // an environmental store failure inside the gate is a structured
    // `write_failed` result too — never a bare stack with empty --json stdout.
    // PRI-1267 review round: `--dry-run` previews must not mutate the persisted
    // admission document, so the preview path re-evaluates WITHOUT persisting
    // (same verdict, zero writes — cli-4).
    const coordinationLedgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
    let fullGate: Awaited<ReturnType<typeof enforceFullAdmissionForWrite>>;
    try {
      fullGate = await enforceFullAdmissionForWrite(stateManager, opts.candidateId, { persistReevaluation: opts.dryRun !== true, sourceMaterialAuthorization, coordination: coordinationLedgerAdapter });
    } catch (err: unknown) {
      const result: CandidateInternalizeResult = {
        candidateId: opts.candidateId,
        route: 'unknown',
        status: 'write_failed',
        reason: `internalize_admission_gate_write_failed:${boundedStoreErrorDetail(err)}`,
        nextAction: 'The admission gate could not persist its re-evaluation (readonly/locked state store) and NO task was created. Fix the underlying state store failure (unlock .pd/state.db / check disk permissions), then re-run pd candidate internalize (idempotent).',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Candidate Internalize FAILED for ${opts.candidateId}: admission gate write failed.`);
        console.error(`  Reason:      ${result.reason}`);
        console.error(`  Next Action: ${result.nextAction}`);
      }
      process.exit(1);
      return;
    }
    if (fullGate !== null) {
      const result: CandidateInternalizeResult = {
        candidateId: opts.candidateId,
        route: 'unknown',
        status: 'refused',
        admissionDecision: fullGate.decision,
        reason: fullGate.reason,
        nextAction: fullGate.nextAction,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Admission gate refused candidate ${opts.candidateId}: ${fullGate.decision}`);
        console.error(`  Reason:      ${fullGate.reason}`);
        console.error(`  Next Action: ${fullGate.nextAction}`);
      }
      process.exit(1);
      return;
    }
    const admissionBlock = checkAdmissionGate(candidate);
    if (admissionBlock) {
      const result: CandidateInternalizeResult = {
        candidateId: opts.candidateId,
        route: 'unknown',
        status: 'refused',
        admissionDecision: admissionBlock.decision,
        reason: admissionBlock.reason,
        nextAction: admissionBlock.nextAction,
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Admission gate refused candidate ${opts.candidateId}: ${admissionBlock.decision}`);
        console.error(`  Reason:      ${admissionBlock.reason}`);
        console.error(`  Next Action: ${admissionBlock.nextAction}`);
      }
      process.exit(1);
      return;
    }

    const recommendation = resolveCandidateRecommendation(candidate, stateManager, opts.candidateId);

    const decision = decideInternalizationRoute(recommendation);

    // PRI-435: Resolve sourcePainId from the canonical diagnostician task chain.
    // The CandidateRecord does not carry sourcePainId — it must be looked up
    // from the diagnostician task's diagnosticJson via candidate.taskId.
    // Missing/malformed sourcePainId must fail loud with no side effects.
    const sourcePainId = await resolveSourcePainIdFromDiagnostician(stateManager, candidate);
    if (sourcePainId === null) {
      const result: CandidateInternalizeResult = {
        candidateId: opts.candidateId,
        route: decision.route,
        status: 'no_task_created',
        reason: `Cannot resolve sourcePainId from diagnostician task chain for candidate ${opts.candidateId}`,
        nextAction: 'Verify the diagnostician task diagnosticJson contains a valid top-level sourcePainId; re-run diagnosis if the pain signal is missing',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error(`Cannot resolve sourcePainId for candidate ${opts.candidateId}`);
        console.error(`Next: ${result.nextAction}`);
      }
      process.exit(1);
      return;
    }

    const seed = buildDreamerSeedFromCandidate(candidate, { route: decision.route, ready: decision.ready, sourcePainId, pipelineMode: seedPipelineMode });
    // eslint-disable-next-line no-restricted-syntax -- 'in' required for discriminated union narrowing (BridgeTaskSeed | BridgeDecision)
    if ('decision' in seed) {
      const decisionResult = seed as { decision: string; reason?: string; taskId?: string };
      const reason = decisionResult.decision === 'already_exists'
        ? `Task ${decisionResult.taskId} already exists`
        : decisionResult.reason ?? 'Seed not created';
      const result: CandidateInternalizeResult = {
        candidateId: opts.candidateId,
        route: decision.route,
        status: 'no_task_created',
        reason,
        nextAction: reason.startsWith('Candidate ')
          ? 'Check candidate lineage fields (taskId, artifactId, sourceRunId)'
          : 'Verify internalization route configuration and candidate readiness',
      };
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`\nCandidate Internalize: ${opts.candidateId}\n`);
        console.log(`  Route:   ${decision.route}`);
        console.log(`  Ready:   ${decision.ready}`);
        console.log(`  Reason:  ${reason}`);
        console.log(`  Next:    ${result.nextAction}`);
        console.log('');
      }
      return;
    }

    const { channel } = seed;

    // SPEC-PD-PIPELINE-SPINE-001 D4 (v0.4 order) + review round 2 (P1-3):
    // the read-decide-write sequence below — existing-task dedup → ledger
    // identity → admission document → Owner decision → seed suppression →
    // createTask — runs under ONE per-candidate coordination lock: the same
    // cross-process primitive the Owner reuse path holds around its decision
    // sections (reuse-park-release.ts). Serialized, an Owner reuse completion
    // can no longer land between the identity read and the admission read and
    // leave a stale `derived_candidate` identity beside a cleared park — the
    // torn state that let an independent Dreamer task be created for a
    // candidate the Owner had just resolved onto an existing principle.
    // Lock discipline (adapter contract): candidate lock → ledger lock, never
    // the reverse; bounded SQLite/file I/O only — no LLM, no network. Every
    // outcome is RETURNED and reported after the lock is released: nothing
    // inside the critical section prints or exits.
    type CriticalOutcome =
      | { kind: 'existing' | 'dry_run' | 'created'; result: CandidateInternalizeResult }
      | { kind: 'refused' | 'write_failed'; result: CandidateInternalizeResult; headline: string; reasonLine?: string };

    let outcome: CriticalOutcome;
    try {
      outcome = await coordinationLedgerAdapter.withCandidateCoordination(opts.candidateId, async (): Promise<CriticalOutcome> => {
        // (1) The RAW persisted kind is re-read INSIDE the lock — it drives
        // the identity decision below (candidate-store contract: the
        // normalized `recommendationKind` folds invalid values to 'principle';
        // never use it for a write-boundary decision).
        const current = await stateManager.getCandidate(opts.candidateId);
        if (!current) {
          return {
            kind: 'refused',
            headline: `Candidate not found: ${opts.candidateId}`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: 'candidate_unreadable',
              nextAction: 'Verify candidate ID and run pd candidate show <id> to check existence',
            },
          };
        }
        // the route decision and the seed above were derived from the row read
        // before the lock: a kind that changed in between invalidates them
        if (JSON.stringify(current) !== JSON.stringify(candidate)) {
          return {
            kind: 'refused',
            headline: `Candidate ${opts.candidateId} changed while it was being internalized`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: 'candidate_changed_during_internalize',
              nextAction: 'The candidate row was modified by another writer; re-run pd candidate internalize to decide on the current row',
            },
          };
        }
        const rawKind = validateRecommendationKind(current.rawRecommendationKind);
        if (rawKind !== null && (rawKind !== current.recommendationKind || rawKind !== recommendation.kind)) {
          return {
            kind: 'refused',
            headline: `Refusing to internalize candidate ${opts.candidateId}: persisted RAW kind does not match the normalized route kind.`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: 'candidate_kind_mismatch',
              nextAction: 'Repair the persisted recommendation_kind so the RAW and normalized candidate kinds agree, then re-run internalize; no Dreamer task was created.',
            },
          };
        }

        // (2) existing-task dedup runs BEFORE the identity gate — a candidate
        // whose ledger identity changed after its Dreamer task was created
        // must report the EXISTING task, not a retrospective refusal.
        // PRI-720 C6: candidate-level dedup (demotion may change the derived
        // channel suffix vs a pre-existing chain).
        const existingTask = await findExistingDreamerTask((id) => stateManager.getTask(id), opts.candidateId);
        if (existingTask) {
          return {
            kind: 'existing',
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              taskId: existingTask.taskId,
              channel: seed.channel,
              status: 'existing',
              reason: 'Task already exists for this candidate (any channel variant)',
            },
          };
        }
        if (rawKind === null) {
          // An invalid or missing RAW kind is a type violation of the identity
          // authority (`candidate_kind_invalid`): nothing may be seeded, and
          // no command is suggested that would be refused for the same reason.
          return {
            kind: 'refused',
            headline: `Refusing to internalize candidate ${opts.candidateId}: candidate_kind_invalid`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: 'candidate_kind_invalid',
              nextAction: 'The persisted recommendation_kind is not a valid kind; no task was created. Re-run the diagnosis or repair the candidate row before internalizing.',
            },
          };
        }

        // (3) Authority identity + seed suppression — single-snapshot reuse
        // of the SAME mechanisms the automatic entries (PainSignalBridge /
        // diagnose seed loop) use; never a second identity authority.
        const identity = coordinationLedgerAdapter.resolveCandidatePrincipleIdentity(opts.candidateId, current.rawRecommendationKind);
        const gateAdmissionDoc = await stateManager.getAdmissionDocument(opts.candidateId);
        if (!gateAdmissionDoc.ok) {
          // candidate-store contract: { ok: false } is a damaged/unreadable
          // document — NEVER folded into "no document". Fail closed.
          return {
            kind: 'refused',
            headline: `Admission document unreadable for candidate ${opts.candidateId}; refusing to internalize.`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: 'admission_document_unreadable',
              nextAction: 'Inspect principle_candidates.admission_json for this candidate; repair the document or re-run the diagnosis',
            },
          };
        }
        const processing = gateAdmissionDoc.document?.processing;
        if (processing?.state === 'awaiting_owner'
          && typeof processing.blockedReason === 'string'
          && processing.blockedReason.startsWith('candidate_kind_invalid')) {
          return {
            kind: 'refused',
            headline: `Dreamer seed blocked for candidate ${opts.candidateId}: invalid-kind recovery has not been authorized.`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: 'candidate_kind_recovery_required',
              nextAction: `After repairing the persisted RAW kind, run pd candidate resume-post-processing --candidate-id ${opts.candidateId} --workspace "${workspaceDir}" --reason "<why this repair is safe>" --confirm. Do not use internalize to bypass the saved park.`,
            },
          };
        }
        const currentEvaluation = gateAdmissionDoc.document?.evaluations.find(
          (evaluation) => evaluation.evaluationId === gateAdmissionDoc.document?.currentEvaluationId,
        );
        if ((currentEvaluation === undefined && opts.dryRun !== true) || (currentEvaluation !== undefined && currentEvaluation.decision !== 'admitted')) {
          return {
            kind: 'refused',
            headline: `Admission changed while candidate ${opts.candidateId} was being internalized.`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: currentEvaluation?.reason ?? 'admission_evaluation_missing',
              nextAction: 'Re-run the full admission check and inspect the latest persisted admission evaluation; no Dreamer task was created.',
            },
          };
        }
        const gatePending = pendingOwnerDecision(gateAdmissionDoc.document ?? null);
        const suppression = evaluateDreamerSeedSuppression({
          identity,
          processing: gateAdmissionDoc.document?.processing,
          ...(gatePending !== null ? { pendingOwnerDecision: { decision: gatePending.decision } } : {}),
        });
        if (suppression.suppress) {
          const suppressionReason = suppression.reason === 'reuse_resolved_to_existing_principle'
            ? `dreamer_seed_suppressed: candidate is durably resolved onto existing principle ${suppression.principleId} (reuseEvidence)`
            : `dreamer_seed_suppressed: ${suppression.reason}`;
          const pendingDecision = gatePending;
          const pendingPrincipleArg = pendingDecision?.decision === 'reuse' && pendingDecision.selectedPrincipleId
            ? ` --principle-id ${pendingDecision.selectedPrincipleId}`
            : '';
          const suppressionNextAction = suppression.reason === 'owner_decision_pending'
            ? `pd candidate review --candidate-id ${opts.candidateId} --workspace "${workspaceDir}" --decide ${pendingDecision?.decision ?? 'reuse'}${pendingPrincipleArg} --reason "..." (re-run the SAME verdict if it was interrupted)`
            : suppression.reason === 'reuse_resolved_to_existing_principle'
              ? 'No independent Dreamer chain by design; the candidate is durably resolved onto the existing principle.'
              : `pd candidate review --candidate-id ${opts.candidateId} --decide reuse|create --reason "..."`;
          return {
            kind: 'refused',
            headline: `Dreamer seed suppressed for candidate ${opts.candidateId}: ${suppressionReason}`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              status: 'refused',
              reason: suppressionReason,
              nextAction: suppressionNextAction,
            },
          };
        }
        if (identity.status !== 'resolved') {
          // Only a PRINCIPLE candidate needs a ledger identity before a
          // Dreamer seed: it is the one kind `pd candidate intake` writes
          // into the ledger. For a rule or prompt candidate an ABSENT
          // identity is normal before the automatic rule source check at
          // Scribe preflight, the SAME window PainSignalBridge and the
          // diagnose seed loop allow, and prompt candidates never enter
          // the ledger. Refusing them with `pd candidate intake` as the way
          // out recommended a command that answers `non_principle_kind`
          // (review round 2, P2-1). Every OTHER unresolved reason —
          // unreadable / corrupt / ambiguous ledger, revoked binding,
          // ineligible target — still fails closed for every kind.
          const identityOptional = identity.reason === 'missing' && rawKind !== 'principle';
          if (!identityOptional) {
            const identityReason = identity.reason === 'missing'
              ? 'candidate_not_in_ledger'
              : `ledger_identity_${identity.reason}`;
            const identityNextAction = identity.reason === 'missing'
              ? `pd candidate intake --candidate-id ${opts.candidateId} --workspace "${workspaceDir}"`
              : identity.reason === 'ledger_unavailable' || identity.reason === 'ledger_corrupt'
                ? 'PD could not read the workspace principle records. Check file access and inspect the ledger diagnostics; restore a verified backup if the records are damaged before retrying.'
                : rawKind === 'rule' && identity.reason !== 'binding_revoked'
                  ? 'No rule is ready for approval. PD requires verifiable source evidence; no manual linkage is needed.'
                  : identity.nextAction;
            return {
              kind: 'refused',
              headline: `Refusing to internalize candidate ${opts.candidateId}: ${identityReason}`,
              result: {
                candidateId: opts.candidateId,
                route: decision.route,
                status: 'refused',
                reason: identityReason,
                nextAction: identityNextAction,
              },
            };
          }
        }

        if (opts.dryRun) {
          return {
            kind: 'dry_run',
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              channel: seed.channel,
              status: 'dry_run',
              reason: 'Dry-run mode — no task created',
            },
          };
        }

        // PRI-1268: the Dreamer-task enqueue is a store write that can fail for
        // environmental reasons (readonly state.db, locked store, disk). A bare
        // SqliteError stack on stderr with EMPTY --json stdout is not an operator
        // result. cli-1-strict-json / cli-6-output-next-action: --json emits ONE
        // structured object with a stable reason code + nextAction and the process
        // exits non-zero; the candidate status and task count are unchanged
        // (cli-5-failure-no-mutation — createTask itself is atomic per row).
        try {
          const task = await stateManager.createTask({
            taskId: seed.taskId,
            taskKind: seed.taskKind,
            status: seed.status,
            attemptCount: seed.attemptCount,
            maxAttempts: seed.maxAttempts,
            diagnosticJson: seed.diagnosticJson,
          });
          return {
            kind: 'created',
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              taskId: task.taskId,
              channel: seed.channel,
              status: 'created',
            },
          };
        } catch (err: unknown) {
          // rc-8-safe-serialization: bounded, single-line, control chars stripped —
          // the raw store error never reaches logs verbatim.
          const detail = boundedStoreErrorDetail(err);
          return {
            kind: 'write_failed',
            headline: `Candidate Internalize FAILED for ${opts.candidateId}: task enqueue write failed.`,
            reasonLine: `Reason:      internalize_task_write_failed:${detail}`,
            result: {
              candidateId: opts.candidateId,
              route: decision.route,
              channel: seed.channel,
              status: 'write_failed',
              reason: `internalize_task_write_failed:${detail}`,
              nextAction: `The Dreamer task was NOT created and the candidate is unchanged. Fix the underlying state store failure (unlock .pd/state.db / check disk permissions), verify with "pd task show ${seed.taskId} --workspace <workspace>", then re-run pd candidate internalize (idempotent).`,
            },
          };
        }
      });
    } catch (err: unknown) {
      // The coordination lock fails LOUD after its bounded retry budget
      // (adapter contract: a contender never bypasses it) — another process
      // is still operating on this candidate. A structured refusal, never a
      // bare stack with an empty --json stdout (cli-1-strict-json /
      // cli-6-output-next-action).
      if (err instanceof Error && err.name === 'LockAcquisitionError') {
        outcome = {
          kind: 'refused',
          headline: `Candidate ${opts.candidateId} is busy; refusing to internalize.`,
          result: {
            candidateId: opts.candidateId,
            route: decision.route,
            status: 'refused',
            reason: 'candidate_coordination_lock_timeout',
            nextAction: `Another pd command is still operating on candidate ${opts.candidateId}; wait for it to finish, then re-run pd candidate internalize (idempotent).`,
          },
        };
      } else {
        throw err;
      }
    }

    // ── report AFTER the lock is released (the critical section never prints
    //    and never exits, so a refusal cannot leave the lock held) ──
    if (opts.json) {
      console.log(JSON.stringify(outcome.result, null, 2));
    } else if (outcome.kind === 'refused' || outcome.kind === 'write_failed') {
      console.error(outcome.headline);
      if (outcome.reasonLine !== undefined) {
        console.error(`  ${outcome.reasonLine}`);
      }
      console.error(`  Next Action: ${outcome.result.nextAction}`);
    } else if (outcome.kind === 'created' || outcome.kind === 'existing') {
      console.log(`\nCandidate Internalize: ${opts.candidateId}\n`);
      console.log(`  Route:    ${decision.route}`);
      console.log(`  Channel:  ${channel}`);
      console.log(`  Task:     ${outcome.result.taskId} (${outcome.kind === 'created' ? 'created' : 'existing'})`);
      console.log('');
    } else {
      console.log(`\nCandidate Internalize (dry-run): ${opts.candidateId}\n`);
      console.log(`  Route:    ${decision.route}`);
      console.log(`  Channel:  ${channel}`);
      console.log(`  Would create: dreamer PI task`);
      console.log('');
    }
    if (outcome.kind === 'refused' || outcome.kind === 'write_failed') {
      process.exit(1);
    }
  } finally {
    await stateManager.close();
  }
}


