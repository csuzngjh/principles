/**
 * pain-recover-evidence.ts — `pd pain recover-evidence`
 * SPEC-PD-PAIN-EVIDENCE-RECOVERY-001 / AUTORECOVERY-001 (D2).
 *
 * Thin wrapper over the single recovery authority
 * (`runPainEvidenceRecovery` in host-runtime) — shared with the worker
 * patrol, zero behavior divergence. This command adds only the operator
 * surface: dry-run preview by default (cli-4), --confirm executes (cli-5),
 * human/JSON output. The primary user of this command is the HOST AGENT,
 * not the human Owner — the automatic worker patrol is the product path.
 */
import type { Command } from 'commander';
import { runPainEvidenceRecovery } from '@principles/host-runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';

interface RecoverOpts {
  painId: string;
  workspace?: string;
  dryRun?: boolean;
  confirm?: boolean;
  json?: boolean;
}

function emit(opts: RecoverOpts, result: Record<string, unknown>, exitCode: number): void {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    console.log(`\n  Status:   ${String(result.status)}`);
    console.log(`  Reason:   ${String(result.reason ?? '-')}`);
    console.log(`  ${String(result.message ?? '')}`);
    if (typeof result.nextAction === 'string') console.log(`\n  Next Action:\n  ${result.nextAction}`);
  }
  if (exitCode !== 0) process.exit(exitCode);
}

export async function runPainRecoverEvidence(opts: RecoverOpts): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const mode = opts.confirm ? 'execute' : 'preview';
  const outcome = await runPainEvidenceRecovery({ workspaceDir, painId: opts.painId, mode });

  if (outcome.status === 'refused') {
    emit(opts, { status: 'refused', painId: opts.painId, reason: outcome.reason, message: outcome.message, nextAction: outcome.nextAction }, 2);
    return;
  }
  if (outcome.status === 'preview') {
    emit(opts, {
      status: 'dry_run',
      painId: opts.painId,
      sessionId: outcome.sessionId,
      transcriptDb: outcome.transcriptDb,
      recoverableUserTurns: outcome.recoverableUserTurns,
      recoverableAssistantTurns: outcome.recoverableAssistantTurns,
      skippedRows: outcome.skippedRows,
      truncated: outcome.truncated,
      painSessionReanchor: outcome.painSessionReanchor,
      message: `Preview only — nothing was mutated. Up to ${outcome.recoverableUserTurns} skeleton user turns would be completed and up to ${outcome.recoverableAssistantTurns} assistant turns inserted; binding would be written into the pain payload; a terminal diagnosis family would be re-opened.${outcome.painSessionReanchor.status === 'reanchorable' ? ` ${outcome.painSessionReanchor.sentinelRows} sentinel pain row(s) would be re-anchored to the verified session.` : ''}${outcome.painSessionReanchor.status === 'conflict_real_session' ? ` WARNING: pain rows carry a REAL session (${outcome.painSessionReanchor.currentSessionId}) that differs from the correlation — provenance conflict, re-anchor refused.` : ''}`,
      nextAction: `Re-run with --confirm to execute: pd pain recover-evidence --pain-id ${opts.painId} --confirm`,
    }, 0);
    return;
  }
  if (outcome.status === 'deferred') {
    emit(opts, {
      status: 'deferred',
      painId: opts.painId,
      reason: outcome.reason,
      leased: outcome.leased,
      message: outcome.message,
      nextAction: outcome.nextAction,
    }, 1);
    return;
  }
  if (outcome.status === 'partial_lease_conflict') {
    emit(opts, {
      status: 'partial',
      painId: opts.painId,
      reason: 'recovery_lease_conflict',
      reopenPending: outcome.reopenPending,
      message: outcome.reopenPending
        ? `Evidence was recovered, but a diagnosis leased the family before the hand-off — live lease on: ${outcome.leased.join(', ')}.`
        : `Nothing new was recovered; the family was leased before the payload could be updated — live lease on: ${outcome.leased.join(', ')}.`,
      nextAction: outcome.reopenPending
        ? 'A durable reopen request is recorded: the worker patrol re-opens the family by itself once the running diagnosis finishes. Re-running this command after it finishes is harmless (idempotent).'
        : 'No re-open is owed. The running diagnosis proceeds on its own.',
    }, 1);
    return;
  }

  // Honest surfacing (EP-03/ERR-204): a re-anchor IS a provenance mutation —
  // the operator message must never call a run that performed one a no-op,
  // even when the turn evidence itself was already complete.
  const reanchorNote = outcome.painSessionReanchor.status === 'reanchored' && outcome.painSessionReanchor.rowsUpdated > 0
    ? ` Re-anchored ${outcome.painSessionReanchor.rowsUpdated} sentinel pain row(s) to the verified session.`
    : outcome.painSessionReanchor.status === 'conflict_real_session'
      ? ` WARNING: pain rows carry a REAL divergent session (${outcome.painSessionReanchor.currentSessionId}) — provenance conflict, re-anchor refused.`
      : outcome.painSessionReanchor.status === 'write_failed'
        ? ` WARNING: session re-anchor write failed: ${outcome.painSessionReanchor.reason}.`
        : '';
  emit(opts, {
    status: 'recovered',
    painId: opts.painId,
    sessionId: outcome.sessionId,
    mutations: {
      userTurnsFilled: outcome.userTurnsFilled,
      userTurnsInserted: outcome.userTurnsInserted,
      assistantTurnsInserted: outcome.assistantTurnsInserted,
      auditEntries: outcome.auditEntries,
    },
    reopened: outcome.reopened,
    alreadyRecovered: outcome.alreadyRecovered,
    painSessionReanchor: outcome.painSessionReanchor,
    message: outcome.alreadyRecovered
      ? `Turn evidence already complete — no turns recovered.${reanchorNote.length > 0 ? reanchorNote : ' (idempotent no-op)'}`
      : `Recovered ${outcome.userTurnsFilled} skeleton user turn(s) + ${outcome.userTurnsInserted} previously uncaptured user turn(s) + ${outcome.assistantTurnsInserted} assistant turn(s) into the evidence store; binding written; ${outcome.reopened ? 'diagnosis family re-opened' : 'payload patched (family not terminal)'}.${reanchorNote}`,
    nextAction: outcome.reopened
      ? 'Run the diagnosis with the recovered evidence: pd diagnose run --task-id diagnosis_' + opts.painId + ' -w <workspace> (the re-opened family is pending, not retryable)'
      : 'Run the diagnosis: pd diagnose run --task-id diagnosis_' + opts.painId + ' -w <workspace>',
  }, 0);
}

export function registerPainRecoverEvidenceCommand(
  painCmd: Command,
  handler: (opts: RecoverOpts) => Promise<void> = runPainRecoverEvidence,
): Command {
  return painCmd
    .command('recover-evidence')
    .description('Recover censored contemporaneous evidence for a pain from the authorized host transcript (dry-run preview by default; --confirm executes). Primary path is the automatic worker patrol — this is the operator/host-agent fallback.')
    .requiredOption('-p, --pain-id <painId>', 'Pain ID to recover evidence for')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--dry-run', 'Zero-mutation preview (default when --confirm is absent)')
    .option('--confirm', 'Execute the recovery mutations')
    .option('--json', 'Emit one machine-parseable JSON result')
    .action(async (opts: RecoverOpts) => {
      await handler(opts);
    });
}
