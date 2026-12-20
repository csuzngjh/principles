/**
 * Read-only candidate inspection, audit, post-processing recovery, and routing
 * CLI handlers extracted from `candidate.ts` (PRI-1359 P2-4).
 */
import * as path from 'path';
import {
  RuntimeStateManager,
  candidateList,
  candidateShow,
  decideInternalizationRoute,
  PrincipleTreeLedgerAdapter,
  resolveOwnerIdentity,
  defaultOwnerIdentityHomeDir,
  auditCandidateLedgerConsistency,
} from '@principles/core/runtime';
import { getLedgerFilePathPublic } from '@principles/core/principle-tree-ledger';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import {
  type CandidateListOptions,
  type CandidateShowOptions,
  type CandidateAuditOptions,
  type CandidatePostProcessingRecoveryOptions,
  type AuditResult,
  resolveCandidateRecommendation,
} from './candidate-shared.js';

// ── List ───────────────────────────────────────────────────────────────────────

export async function handleCandidateList(opts: CandidateListOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();

    const result = await candidateList({
      taskId: opts.taskId,
      stateManager,
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (result.candidates.length === 0) {
      // An empty result must name the library it queried: with one .pd/state.db per
      // host workspace, "no candidates" and "wrong workspace" are otherwise identical
      // to the Owner (PRI-957). Resolved for display so a relative -w still reads as
      // the absolute directory the query hit.
      console.log(`No candidates found for task: ${opts.taskId} (workspace: ${path.resolve(workspaceDir)})`);
      return;
    }

    console.log(`\nPrinciple Candidates for Task: ${opts.taskId}\n`);
    console.log(`  Total: ${result.candidates.length}\n`);

    for (const candidate of result.candidates) {
      console.log(`  Candidate: ${candidate.candidateId}`);
      console.log(`    Title:       ${candidate.title}`);
      console.log(`    Artifact:    ${candidate.artifactId}`);
      console.log(`    Source Run:  ${candidate.sourceRunId}`);
      console.log(`    Confidence:  ${candidate.confidence ?? 'N/A'}`);
      console.log(`    Status:      ${candidate.status}`);
      console.log(`    Description: ${candidate.description.substring(0, 100)}${candidate.description.length > 100 ? '...' : ''}`);
      console.log('');
    }
  } finally {
    await stateManager.close();
  }
}


// ── Show ───────────────────────────────────────────────────────────────────────

export async function handleCandidateShow(opts: CandidateShowOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();

    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });

    const result = await candidateShow({
      candidateId: opts.candidateId,
      stateManager,
      ledgerAdapter,
    });

    if (!result) {
      console.error(`Candidate not found: ${opts.candidateId}`);
      process.exit(1);
    }

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(`\nPrinciple Candidate: ${result.candidateId}\n`);
    console.log(`  Title:       ${result.title}`);
    console.log(`  Description: ${result.description}`);
    console.log(`  Artifact:    ${result.artifactId}`);
    console.log(`  Task:        ${result.taskId}`);
    console.log(`  Source Run:  ${result.sourceRunId}`);
    console.log(`  Confidence:  ${result.confidence ?? 'N/A'}`);
    console.log(`  Status:      ${result.status}`);
    console.log(`  Created:     ${result.createdAt}`);
    if (result.ledgerEntryId) {
      console.log(`  Ledger Entry: ${result.ledgerEntryId}`);
    }
    // F10-1: surface dangling sourceRunId warning in text mode (rc-9).
    if (result.warning) {
      console.log(`  ⚠ WARNING:   ${result.warning}`);
    }
    if (result.nextAction) {
      console.log(`  Next Action: ${result.nextAction}`);
    }
    console.log('');
  } finally {
    await stateManager.close();
  }
}


// ── Audit ─────────────────────────────────────────────────────────────────────

/**
 * pd candidate audit --workspace <path> [--json]
 *
 * Delegates the judgment to the core auditCandidateLedgerConsistency so every
 * surface (pd candidate audit, pd health, operator health) applies the SAME
 * reuse-aware rules (PRI-917 / R7): reuse resolutions and non-Principle-Ledger
 * kinds are not "missing"; only a consumed principle-kind candidate with no
 * resolution anywhere is true drift.
 * Exits non-zero if any consumed candidate is truly missing from the ledger.
 */
export async function handleCandidateAudit(opts: CandidateAuditOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);

  try {
    const dbPath = resolveStateDbPath(workspaceDir);
    const ledgerStateDir = path.join(workspaceDir, '.state');
    const ledgerPath = getLedgerFilePathPublic(ledgerStateDir);

    const audit = await auditCandidateLedgerConsistency(workspaceDir);

    if (audit.status === 'error') {
      console.error(`Audit failed: ${audit.reason ?? 'could not read candidate/ledger state'}`);
      console.error('Next action: open this workspace once with the PD runtime to create/migrate state.db, then retry the audit.');
      process.exit(1);
      return;
    }

    const result: AuditResult = {
      status: audit.status,
      consumedCount: audit.consumedCount,
      missingLedgerEntryIds: audit.missingLedgerEntryIds ?? [],
      reusedResolvedCount: audit.reusedResolvedCount ?? 0,
      nonLedgerKindCount: audit.nonLedgerKindCount ?? 0,
      checkedLedgerPath: ledgerPath,
      checkedDbPath: dbPath,
    };

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`\nCandidate Audit Results\n`);
      console.log(`  consumedCount: ${result.consumedCount}`);
      console.log(`  reusedResolvedCount: ${result.reusedResolvedCount}`);
      console.log(`  nonLedgerKindCount: ${result.nonLedgerKindCount}`);
      console.log(`  checkedLedgerPath: ${result.checkedLedgerPath}`);
      console.log(`  checkedDbPath: ${result.checkedDbPath}`);
      console.log(`  status: ${result.status}`);
      if (result.missingLedgerEntryIds.length > 0) {
        console.log(`\n  MISSING LEDGER ENTRIES (${result.missingLedgerEntryIds.length}):`);
        result.missingLedgerEntryIds.forEach(id => console.log(`    - ${id}`));
      } else {
        console.log(`\n  All consumed candidates have ledger resolutions.`);
      }
      console.log('');
    }

    if (result.status === 'degraded') {
      process.exit(1);
    }
  } catch (err) {
    console.error(`Audit failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}


/**
 * Resume only a candidate whose post-processing was parked by an invalid RAW
 * recommendation kind. The data repair is performed separately; this command
 * is an explicit, ADR-0022-verified Owner authorization that appends an audit
 * record and moves the existing processing state to in_progress. It never
 * creates a Dreamer task directly and never releases a genuine Owner park.
 */
export async function handleCandidatePostProcessingRecovery(opts: CandidatePostProcessingRecoveryOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const reason = opts.reason.trim();
  const output = (value: Record<string, unknown>, failed = false): void => {
    if (opts.json) console.log(JSON.stringify(value, null, 2));
    else {
      const status = String(value.status ?? 'refused');
      console.log(`\nCandidate Post-processing Recovery: ${opts.candidateId}\n`);
      console.log(`  Status: ${status}`);
      if (typeof value.reason === 'string') console.log(`  Reason: ${value.reason}`);
      if (typeof value.recoveryId === 'string') console.log(`  Recovery: ${value.recoveryId}`);
      if (typeof value.ownerId === 'string') console.log(`  Owner: ${value.ownerId} (${String(value.identitySource)})`);
      if (typeof value.nextAction === 'string') console.log(`  Next: ${value.nextAction}`);
      console.log('');
    }
    if (failed) process.exitCode = 1;
  };

  if (!opts.confirm) {
    output({
      candidateId: opts.candidateId,
      status: 'confirmation_required',
      reason: 'explicit_owner_confirmation_required',
      nextAction: `After confirming the raw kind is repaired, run pd candidate resume-post-processing --candidate-id ${opts.candidateId} --workspace "${workspaceDir}" --reason "<why this repair is safe>" --confirm. This operation only authorizes the existing worker backlog; it does not create a Dreamer task.`,
    }, true);
    return;
  }
  const containsControlCharacter = [...reason].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
  if (reason.length === 0 || reason.length > 500 || containsControlCharacter) {
    output({
      candidateId: opts.candidateId,
      status: 'refused',
      reason: 'recovery_reason_invalid',
      nextAction: 'Provide a non-empty --reason of at most 500 characters without control characters.',
    }, true);
    return;
  }

  let identity;
  try {
    identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
  } catch {
    output({
      candidateId: opts.candidateId,
      status: 'refused',
      reason: 'owner_identity_home_unavailable',
      nextAction: 'Repair the configured PD Owner identity home; no recovery was authorized.',
    }, true);
    return;
  }
  const verifiedOwnerId = identity.ownerId;
  if ((identity.source !== 'env' && identity.source !== 'file')
    || typeof verifiedOwnerId !== 'string' || verifiedOwnerId.length === 0
    || !identity.credentialId) {
    output({
      candidateId: opts.candidateId,
      status: 'refused',
      reason: identity.error ?? 'verified_owner_identity_required',
      nextAction: 'Register the Owner identity through the existing PD Owner identity flow, then retry. A CLI-supplied owner name is not accepted.',
    }, true);
    return;
  }

  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });
  try {
    await stateManager.initialize();
    const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir: path.join(workspaceDir, '.state') });
    const recovery = await ledgerAdapter.withCandidateCoordination(opts.candidateId, async () =>
      stateManager.authorizeInvalidKindPostProcessingRecovery(opts.candidateId, {
        ownerId: verifiedOwnerId,
        identitySource: identity.source,
        reason,
        authorizedAt: new Date().toISOString(),
      }),
    );
    if (recovery.status === 'refused') {
      const nextAction = recovery.reason === 'candidate_kind_still_invalid'
        ? 'Repair the persisted principle_candidates.recommendation_kind to a valid seedable kind first; do not bypass the invalid-kind refusal.'
        : recovery.reason === 'owner_decision_pending_recovery_forbidden' || recovery.reason === 'processing_not_blocked_by_invalid_raw_kind'
          ? 'This is not an invalid-kind-only park. Preserve the Owner decision/reuse state and use the existing pd candidate review flow.'
          : recovery.reason === 'candidate_kind_has_no_dreamer_route'
            ? 'The repaired kind has no enabled Dreamer route; do not resume it as an internalization candidate.'
            : 'Inspect the candidate admission processing record; recovery was refused without changing it.';
      output({ candidateId: opts.candidateId, status: 'refused', reason: recovery.reason, nextAction }, true);
      return;
    }
    const recoveryRecord = recovery.recovery;
    output({
      candidateId: opts.candidateId,
      status: recovery.status,
      recoveryId: recoveryRecord.recoveryId,
      ownerId: recoveryRecord.ownerId,
      identitySource: recoveryRecord.identitySource,
      rawRecommendationKind: recoveryRecord.rawRecommendationKind,
      priorBlockedReason: recoveryRecord.priorBlockedReason,
      processingState: recovery.document.processing?.state ?? null,
      nextAction: 'The existing diagnosis post-processing worker will pick up this in_progress candidate on its next cycle. The audit and backlog state survive worker restart. This command does not create a Dreamer task.',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output({
      candidateId: opts.candidateId,
      status: 'refused',
      reason: message.includes('LockAcquisitionError') ? 'candidate_coordination_lock_timeout' : 'candidate_post_processing_recovery_failed',
      nextAction: 'No recovery was authorized. Wait for any candidate operation to finish, inspect the admission document, and retry only after confirming the raw kind is repaired.',
    }, true);
  } finally {
    await stateManager.close();
  }
}


// ── Route (Internalization Inspection) ──────────────────────────────────────

export interface CandidateRouteOptions {
  candidateId: string;
  workspace?: string;
  json?: boolean;
}

/**
 * pd candidate route --candidate-id <id> --workspace <path> [--json]
 *
 * Read-only: shows which internalization pipeline route a candidate will enter,
 * whether it's ready, and what fields are missing.
 */
export async function handleCandidateRoute(opts: CandidateRouteOptions): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });

  try {
    await stateManager.initialize();

    const candidate = await stateManager.getCandidate(opts.candidateId);
    if (!candidate) {
      console.error(`Candidate not found: ${opts.candidateId}`);
      process.exit(1);
      return; // unreachable in production, needed for test mocks
    }

    const recommendation = resolveCandidateRecommendation(candidate, stateManager, opts.candidateId);

    const decision = decideInternalizationRoute(recommendation);

    const result = {
      candidateId: opts.candidateId,
      recommendationKind: recommendation.kind,
      route: decision.route,
      ready: decision.ready,
      missingFields: decision.missingFields,
      reason: decision.reason,
      nextAction: decision.nextAction,
      ...(recommendation.usedFallback && { _meta: { source: 'column_fallback' } }),
    };

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`\nCandidate Route: ${result.candidateId}\n`);
      console.log(`  Kind:           ${result.recommendationKind}`);
      console.log(`  Route:          ${result.route}`);
      console.log(`  Ready:          ${result.ready}`);
      console.log(`  Missing Fields: ${result.missingFields.length > 0 ? result.missingFields.join(', ') : '(none)'}`);
      console.log(`  Reason:         ${result.reason}`);
      console.log(`  Next Action:    ${result.nextAction}`);
      if (recommendation.usedFallback) {
        console.log(`  Source:         column_fallback (source_recommendation_json unavailable)`);
      }
      console.log('');
    }
  } finally {
    await stateManager.close();
  }
}
