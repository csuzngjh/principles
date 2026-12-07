/**
 * pain-recover-evidence.ts — `pd pain recover-evidence`
 * SPEC-PD-PAIN-EVIDENCE-RECOVERY-001.
 *
 * Recovers contemporaneous evidence for a pain whose capture was censored at
 * write time (absent consent / disabled identity binding), using two legal
 * first-party/authorized sources:
 *
 *  1. binding identity from PD's OWN tool_calls rows (not consent-gated);
 *  2. conversation content from the host's transcript store — read-only,
 *     single-session, consent-gated, bounded, audited per row.
 *
 * The command completes censored skeleton rows and inserts missing assistant
 * turns into trajectory.db (the standard evidence store — zero new wiring in
 * diagnosis assembly), writes the binding into the pain task payload, and
 * re-opens a terminal diagnosis family through the CR-06 reopen authority so
 * the evidence actually reaches a new diagnosis round.
 *
 * cli-4: dry-run is the default zero-mutation preview. cli-5: only
 * --confirm mutates, and every mutation step reports its own witness —
 * partial completion is reported as partial, never as success (EP-03).
 */
import { existsSync, readdirSync, appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Command } from 'commander';
import { RuntimeStateManager } from '@principles/core/runtime';
import {
  readSourceMaterialAuthorization,
  correlatePainSubmission,
  backfillSessionTurns,
  readOpenclawTranscriptTurns,
} from '@principles/host-runtime';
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
  if (exitCode !== 0) process.exitCode = exitCode;
}

function refuse(opts: RecoverOpts, detail: { reason: string; message: string; nextAction: string }): void {
  emit(opts, { status: 'refused', painId: opts.painId, reason: detail.reason, message: detail.message, nextAction: detail.nextAction }, 2);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Discover OpenClaw per-agent transcript stores (`agents/<name>/agent/openclaw-agent.sqlite`). */
function discoverOpenclawAgentDbs(): string[] {
  const agentsDir = join(homedir(), '.openclaw', 'agents');
  if (!existsSync(agentsDir)) return [];
  try {
    return readdirSync(agentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(agentsDir, entry.name, 'agent', 'openclaw-agent.sqlite'))
      .filter((candidate) => existsSync(candidate));
  } catch {
    return [];
  }
}

export async function runPainRecoverEvidence(opts: RecoverOpts): Promise<void> {
  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const taskId = `diagnosis_${opts.painId}`;
  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });
  try {
    await stateManager.initialize();
    const task = await stateManager.getTask(taskId);
    if (task === null) {
      refuse(opts, { reason: 'task_not_found', message: `No diagnosis task '${taskId}' in this workspace.`, nextAction: 'Check --pain-id and --workspace.' });
      return;
    }

    // ── Gate 1: current consent must be granted (fail-closed, re-read now) ──
    const authorization = readSourceMaterialAuthorization({ workspaceDir, hostKind: 'openclaw' });
    if (authorization.status !== 'authorized') {
      refuse(opts, { reason: 'consent_not_granted', message: `Host transcript recovery requires granted conversation-ingestion consent: ${authorization.reason} (${authorization.detail})`, nextAction: 'Grant consent first (pd openclaw setup --accept), or revoke-recovery is permanent by design.' });
      return;
    }

    // ── Step 1: correlate binding from PD's own tool_calls ──
    const trajectoryDbPath = join(workspaceDir, '.state', 'trajectory.db');
    if (!existsSync(trajectoryDbPath)) {
      refuse(opts, { reason: 'trajectory_db_missing', message: `No trajectory store at ${trajectoryDbPath}.`, nextAction: 'Run the host in this workspace first.' });
      return;
    }
    const correlation = correlatePainSubmission(trajectoryDbPath, opts.painId);
    if (correlation.status !== 'ok') {
      refuse(opts, { reason: 'submission_row_not_found', message: 'No submit_pain tool_call row carrying this pain id — binding cannot be recovered first-party.', nextAction: 'If the pain was submitted before trajectory capture existed, recovery is impossible without falsifying provenance; create a fresh pain instead.' });
      return;
    }

    // ── Step 2: locate the host transcript holding this session ──
    const agentDbs = discoverOpenclawAgentDbs();
    if (agentDbs.length === 0) {
      refuse(opts, { reason: 'host_transcript_missing', message: 'No OpenClaw agent transcript stores found under ~/.openclaw/agents.', nextAction: 'Verify the host kind — this recovery currently supports OpenClaw only.' });
      return;
    }
    let transcript = null;
    let transcriptDbPath: string | null = null;
    const unreadableStores: string[] = [];
    for (const dbPath of agentDbs) {
      const attempt = readOpenclawTranscriptTurns({ agentDbPath: dbPath, sessionId: correlation.sessionId });
      if (attempt.status === 'ok') {
        transcript = attempt;
        transcriptDbPath = dbPath;
        break;
      }
      if (attempt.status === 'db_unreadable') {
        unreadableStores.push(`${dbPath}: ${attempt.reason}`);
      }
    }
    if (transcript === null || transcriptDbPath === null) {
      if (unreadableStores.length > 0) {
        refuse(opts, { reason: 'host_transcript_unreadable', message: `Session ${correlation.sessionId} was not found and ${unreadableStores.length} transcript store(s) were unreadable (${unreadableStores[0]}).`, nextAction: 'Check file permissions; the store is opened read-only.' });
        return;
      }
      refuse(opts, { reason: 'session_not_in_host_transcript', message: `Session ${correlation.sessionId} not found in any OpenClaw transcript store.`, nextAction: 'The host may have purged the session; without contemporaneous evidence this pain cannot be evidence-recovered.' });
      return;
    }

    const userCount = transcript.turns.filter((t) => t.role === 'user').length;
    const assistantCount = transcript.turns.filter((t) => t.role === 'assistant').length;

    // ── Dry run: zero-mutation preview (cli-4) ──
    if (!opts.confirm) {
      emit(opts, {
        status: 'dry_run',
        painId: opts.painId,
        taskId,
        sessionId: correlation.sessionId,
        transcriptDb: transcriptDbPath,
        recoverableUserTurns: userCount,
        recoverableAssistantTurns: assistantCount,
        skippedRows: transcript.skippedRows,
        truncated: transcript.truncated,
        message: `Preview only — nothing was mutated. Up to ${userCount} skeleton user turns would be completed and up to ${assistantCount} assistant turns inserted; binding would be written into the pain payload; a terminal diagnosis family would be re-opened.`,
        nextAction: `Re-run with --confirm to execute: pd pain recover-evidence --pain-id ${opts.painId} --confirm`,
      }, 0);
      return;
    }

    // ── Execute (cli-5): each mutation reports its own witness ──
    const nowIso = new Date().toISOString();
    const mutations: Record<string, unknown> = {};

    // 1. backfill trajectory.db
    const backfill = backfillSessionTurns({ trajectoryDbPath, sessionId: correlation.sessionId, turns: transcript.turns, nowIso });
    if (backfill.status !== 'ok') {
      refuse(opts, { reason: 'backfill_failed', message: `Trajectory backfill failed: ${backfill.reason}`, nextAction: 'Inspect the trajectory store; zero rows were partially committed (transactional).' });
      return;
    }
    mutations.backfill = {
      userTurnsFilled: backfill.userTurnsFilled,
      assistantTurnsInserted: backfill.assistantTurnsInserted,
      userTurnsAlreadyPresent: backfill.userTurnsAlreadyPresent,
      assistantTurnsAlreadyPresent: backfill.assistantTurnsAlreadyPresent,
    };

    // 2. audit ledger — one entry per row, with provenance
    const auditPath = join(workspaceDir, '.state', 'recovery_actions.jsonl');
    try {
      mkdirSync(join(workspaceDir, '.state'), { recursive: true });
      for (const witness of backfill.witnesses) {
        appendFileSync(auditPath, `${JSON.stringify({
          action: 'pain_evidence_recovery_backfill',
          painId: opts.painId,
          taskId,
          source: 'openclaw_transcript',
          transcriptDb: transcriptDbPath,
          ...witness,
          recoveredAt: nowIso,
        })}\n`, 'utf8');
      }
      mutations.auditEntries = backfill.witnesses.length;
    } catch (err) {
      mutations.auditEntries = 'write_failed';
      mutations.auditWarning = String(err instanceof Error ? err.message : err).slice(0, 200);
    }

    // 3. write the binding into the pain payload
    let payloadParsed: Record<string, unknown> = {};
    try {
      const raw: unknown = JSON.parse(task.diagnosticJson ?? '{}');
      if (isPlainRecord(raw)) payloadParsed = raw;
    } catch {
      payloadParsed = {};
    }
    payloadParsed.sessionIdHint = correlation.sessionId;
    payloadParsed.hostKind = 'openclaw';
    if (correlation.turnId !== null) payloadParsed.targetTurnId = correlation.turnId;
    payloadParsed.evidenceRecovery = {
      recoveredAt: nowIso,
      source: 'openclaw_transcript',
      sessionId: correlation.sessionId,
      userTurnsFilled: backfill.userTurnsFilled,
      assistantTurnsInserted: backfill.assistantTurnsInserted,
    };
    const patchedJson = JSON.stringify(payloadParsed);

    // 4. re-open terminal family through the CR-06 authority; non-terminal
    //    tasks only need the payload patch.
    const terminal = task.status === 'succeeded' || task.status === 'failed';
    let reopened = false;
    if (terminal) {
      const reopen = await stateManager.reopenDiagnosticianFamilyAtomic({
        parentTaskId: taskId,
        stageTaskIds: [`diag_rootcause-${taskId}`, `diag_distiller-${taskId}`, `diag_router-${taskId}`],
        parentPatch: { diagnosticJson: patchedJson },
      });
      if (!reopen.reopened) {
        emit(opts, {
          status: 'partial',
          painId: opts.painId, taskId,
          reason: 'recovery_lease_conflict',
          mutations,
          message: `Evidence was recovered, but the family re-open was refused — live lease on: ${reopen.leased.join(', ')}.`,
          nextAction: `Wait for the running diagnosis to finish, then re-run this command (idempotent): pd pain recover-evidence --pain-id ${opts.painId} --confirm`,
        }, 1);
        return;
      }
      reopened = true;
    } else {
      await stateManager.updateTaskDiagnosticJson(taskId, patchedJson);
    }

    emit(opts, {
      status: 'recovered',
      painId: opts.painId,
      taskId,
      sessionId: correlation.sessionId,
      mutations,
      reopened,
      message: `Recovered ${backfill.userTurnsFilled} user turns + ${backfill.assistantTurnsInserted} assistant turns into the evidence store; binding written; ${reopened ? 'diagnosis family re-opened' : 'payload patched (family not terminal)'}.`,
      nextAction: reopened
        ? `Run the diagnosis with the recovered evidence: pd diagnose run --task-id ${taskId} -w <workspace> (the re-opened family is pending, not retryable)`
        : `Run the diagnosis: pd diagnose run --task-id ${taskId} -w <workspace>`,
    }, 0);
  } finally {
    await stateManager.close();
  }
}

export function registerPainRecoverEvidenceCommand(
  painCmd: Command,
  handler: (opts: RecoverOpts) => Promise<void> = runPainRecoverEvidence,
): Command {
  return painCmd
    .command('recover-evidence')
    .description('SPEC-PD-PAIN-EVIDENCE-RECOVERY-001: recover censored contemporaneous evidence for a pain from the authorized host transcript (dry-run preview by default; --confirm executes)')
    .requiredOption('-p, --pain-id <painId>', 'Pain ID to recover evidence for')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--dry-run', 'Zero-mutation preview (default when --confirm is absent)')
    .option('--confirm', 'Execute the recovery mutations')
    .option('--json', 'Emit one machine-parseable JSON result')
    .action(async (opts: RecoverOpts) => {
      await handler(opts);
    });
}
