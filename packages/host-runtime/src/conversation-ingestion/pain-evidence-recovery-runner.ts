/**
 * pain-evidence-recovery-runner.ts — SPEC-PD-PAIN-EVIDENCE-AUTORECOVERY-001 (D2).
 *
 * The SINGLE recovery authority: orchestrates correlate → locate → read →
 * backfill → audit → bind → reopen for one pain. Two callers share it:
 * `pd pain recover-evidence` (thin wrapper, adds preview/confirm semantics)
 * and the worker patrol (execute-only, automatic). Zero behavior divergence.
 *
 * Extraction of the logic that landed in PR #2964's CLI command, extended:
 *  - `mode: 'preview'` computes the zero-mutation preview;
 *  - `mode: 'execute'` performs the mutations (the CALLER owns confirmation
 *    semantics — the CLI requires --confirm, the worker acts under the
 *    standing Owner authorization);
 *  - detection helpers classify evidence incompleteness from existing data
 *    only (D1); persisted retry budgets enforce the never-suspended
 *    invariant's bound (D5).
 */
import { existsSync, readdirSync, appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { RuntimeStateManager } from '@principles/core/runtime';
import { readSourceMaterialAuthorization } from '../source-material-authorization.js';
import { correlatePainSubmission, readPainCaptureBinding, backfillSessionTurns, classifyPainSessionAnchor, applyPainSessionReanchor } from './pain-evidence-backfill.js';
import type { PainSessionAnchorDecision } from './pain-evidence-backfill.js';
import { readOpenclawTranscriptTurns } from './openclaw-transcript-reader.js';

const RECOVERY_ATTEMPTS_FILE = 'pain-evidence-recovery-attempts.json';
export const RECOVERY_MAX_ATTEMPTS = 3;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Discover OpenClaw per-agent transcript stores (`agents/<name>/agent/openclaw-agent.sqlite`). */
export function discoverOpenclawAgentDbs(): string[] {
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

// ── Detection (D1): evidence incompleteness derived from existing data ──────

export type EvidenceCompleteness =
  | { readonly status: 'incomplete_empty_skeletons'; readonly sessionId: string; readonly emptyRows: number }
  | { readonly status: 'incomplete_missing_turns'; readonly sessionId: string; readonly localRows: number; readonly transcriptTurns: number }
  | { readonly status: 'incomplete_unbound_but_correlatable'; readonly sessionId: string }
  | { readonly status: 'incomplete_sentinel_capture_rows'; readonly sessionId: string }
  | { readonly status: 'complete' }
  | { readonly status: 'unrecoverable_no_correlation' }
  /** The store could not be read — neither complete nor unrecoverable. The
   *  patrol skips the pain for this cycle; it must never become a terminal
   *  verdict (rc-9). */
  | { readonly status: 'unclassified'; readonly reason: string };

/**
 * Classify one pain's evidence completeness using only trajectory.db data
 * (cheap SQL — the host transcript is NOT consulted here):
 *  - empty skeleton rows in the pain's session → recoverable incompleteness;
 *  - pain bound to the 'cli' sentinel while a first-party submit row exists →
 *    binding recoverable;
 *  - neither → either complete or unrecoverable (no correlation anchor).
 */
export function classifyPainEvidenceCompleteness(input: {
  readonly trajectoryDbPath: string;
  readonly painId: string;
  /** The AUTHORITATIVE current binding — the task payload's sessionIdHint when
   * available, not the capture-time pain_events row (review P2, PR #2968).
   * Note: recovery DOES now re-anchor sentinel event rows to the verified
   * session (Owner decision 2026-12-08), but rows pre-dating that fix stay
   * stale until their next recovery pass — the payload hint remains the
   * authority this classifier must consult first. */
  readonly boundSessionId: string | null;
  /** Count-only transcript probe result (host user-message count for the
   * session), or null when the probe was unavailable/not consent-gated-in.
   * D1(b): zero or few LOCAL rows can never prove completeness on their own —
   * when the host holds strictly more user turns than the local store, turns
   * were never even skeletoned and are recoverable. */
  readonly transcriptUserTurnCount?: number | null;
}): EvidenceCompleteness {
  let db: Database.Database;
  try {
    db = new Database(input.trajectoryDbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    return { status: 'unclassified', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  }
  try {
    const correlation = correlatePainSubmission(input.trajectoryDbPath, input.painId);
    const sessionId = correlation.status === 'ok'
      ? correlation.sessionId
      : (input.boundSessionId !== null && input.boundSessionId !== 'cli' ? input.boundSessionId : null);
    if (sessionId === null) {
      return { status: 'unrecoverable_no_correlation' };
    }
    const counts = db.prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN raw_text IS NULL OR raw_text = '' THEN 1 ELSE 0 END) AS empty
       FROM user_turns WHERE session_id = ?`,
    ).get(sessionId) as { total: number; empty: number | null };
    const emptyRows = counts.empty ?? 0;
    if (emptyRows > 0) {
      return { status: 'incomplete_empty_skeletons', sessionId, emptyRows };
    }
    if (input.transcriptUserTurnCount !== null && input.transcriptUserTurnCount !== undefined
      && counts.total < input.transcriptUserTurnCount) {
      return { status: 'incomplete_missing_turns', sessionId, localRows: counts.total, transcriptTurns: input.transcriptUserTurnCount };
    }
    if ((input.boundSessionId === null || input.boundSessionId === 'cli') && correlation.status === 'ok') {
      return { status: 'incomplete_unbound_but_correlatable', sessionId };
    }
    // Owner decision 2026-12-08 (option A): sentinel capture rows are a
    // recoverable incompleteness of their own even when payload binding and
    // turn evidence are already complete — the behavior-example assembler
    // matches Owner selections against pain_events.session_id, so until the
    // rows are re-anchored the RuleCode evidence path stays structurally
    // impossible. Gated on correlation.status === 'ok': without the
    // first-party submit row there is no verified anchor target and recovery
    // would refuse — firing incomplete there would burn the retry budget
    // toward a wrong terminal verdict.
    if (correlation.status === 'ok'
      && classifyPainSessionAnchor(input.trajectoryDbPath, input.painId, correlation.sessionId).status === 'reanchorable') {
      return { status: 'incomplete_sentinel_capture_rows', sessionId };
    }
    return { status: 'complete' };
  } catch (err) {
    // A failed read is not proof that no anchor exists: the next cycle reads again.
    return { status: 'unclassified', reason: String(err instanceof Error ? err.message : err).slice(0, 200) };
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}

// ── Retry budget persistence (D5): survives worker restarts ─────────────────

export interface RecoveryAttemptRecord {
  readonly attempts: number;
  readonly lastAttemptAt: string;
  readonly terminalReason: string | null;
}

function isRecoveryAttemptRecord(value: unknown): value is RecoveryAttemptRecord {
  if (!isPlainRecord(value)) return false;
  return typeof value.attempts === 'number'
    && typeof value.lastAttemptAt === 'string'
    && (value.terminalReason === null || typeof value.terminalReason === 'string');
}

export function readRecoveryAttempts(workspaceDir: string): Record<string, RecoveryAttemptRecord> {
  const path = join(workspaceDir, '.state', RECOVERY_ATTEMPTS_FILE);
  try {
    if (!existsSync(path)) return {};
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isPlainRecord(parsed)) return {};
    // rc-1: the attempts file is untrusted input — validate every record's
    // shape; malformed entries are dropped (treated as no prior attempts),
    // never trusted blindly.
    const out: Record<string, RecoveryAttemptRecord> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (isRecoveryAttemptRecord(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeRecoveryAttempt(workspaceDir: string, painId: string, record: RecoveryAttemptRecord): void {
  const stateDir = join(workspaceDir, '.state');
  mkdirSync(stateDir, { recursive: true });
  const all = readRecoveryAttempts(workspaceDir);
  all[painId] = record;
  const targetPath = join(stateDir, RECOVERY_ATTEMPTS_FILE);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

// ── The recovery runner ─────────────────────────────────────────────────────

export type PainSessionReanchorOutcome =
  | { readonly status: 'reanchored'; readonly rowsUpdated: number }
  | { readonly status: 'already_anchored' }
  | { readonly status: 'conflict_real_session'; readonly currentSessionId: string }
  | { readonly status: 'pain_row_not_found' }
  | { readonly status: 'write_failed'; readonly reason: string };

export type PainRecoveryOutcome =
  | { readonly status: 'preview'; readonly sessionId: string; readonly recoverableUserTurns: number; readonly recoverableAssistantTurns: number; readonly skippedRows: number; readonly truncated: boolean; readonly transcriptDb: string; readonly painSessionReanchor: PainSessionAnchorDecision }
  | { readonly status: 'recovered'; readonly sessionId: string; readonly userTurnsFilled: number; readonly userTurnsInserted: number; readonly assistantTurnsInserted: number; readonly auditEntries: number; readonly reopened: boolean; readonly alreadyRecovered: boolean; readonly painSessionReanchor: PainSessionReanchorOutcome }
  | { readonly status: 'partial_lease_conflict'; readonly sessionId: string; readonly leased: readonly string[] }
  /** Nothing was mutated: the pain's diagnosis family is running right now. */
  | {
      readonly status: 'deferred';
      readonly reason: 'diagnosis_in_flight';
      readonly sessionId: string;
      readonly leased: readonly string[];
      readonly message: string;
      readonly nextAction: string;
    }
  | { readonly status: 'refused'; readonly reason: string; readonly message: string; readonly nextAction: string };

/** Which first-party record supplied the session a recovery works in. */
type RecoveryBindingAnchor = 'submit_tool_row' | 'capture_record';

type RecoveryAnchor =
  | { readonly status: 'ok'; readonly bindingAnchor: RecoveryBindingAnchor; readonly sessionId: string; readonly turnId: string | null }
  | { readonly status: 'refused'; readonly reason: string; readonly message: string; readonly nextAction: string };

/**
 * The sessions the task payload already vouches for: the verified ingress
 * binding and the top-level session hint. Untrusted JSON — shape-checked.
 */
function readPayloadSessionBindings(diagnosticJson: string | undefined): string[] {
  if (typeof diagnosticJson !== 'string' || diagnosticJson.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(diagnosticJson);
    if (!isPlainRecord(parsed)) return [];
    const ingress = isPlainRecord(parsed.painIngress) ? parsed.painIngress : null;
    const verified = ingress !== null && isPlainRecord(ingress.verifiedHostSession) ? ingress.verifiedHostSession : null;
    return [verified !== null ? verified.sessionId : undefined, parsed.sessionIdHint]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
  } catch {
    return [];
  }
}

/**
 * The session a recovery works in. First choice is the pain's own submit tool
 * row (an MCP submission: the row carries session, turn and tool-use identity).
 * A pain with no submit row falls back to the session PD's capture bound it to
 * — host-detected and Owner-approved Inbox pains, which never pass through the
 * submit tool. That fallback must agree with every session the task payload
 * vouches for: a disagreement is surfaced as a conflict, never settled by
 * picking a side (rc-6-lineage-consistency). A sentinel capture row (an
 * unverified MCP claim) is not a binding and stays unrecoverable here.
 */
function resolveRecoveryAnchor(trajectoryDbPath: string, painId: string, taskDiagnosticJson: string | undefined): RecoveryAnchor {
  const submission = correlatePainSubmission(trajectoryDbPath, painId);
  if (submission.status === 'ok') {
    return { status: 'ok', bindingAnchor: 'submit_tool_row', sessionId: submission.sessionId, turnId: submission.turnId };
  }
  const capture = readPainCaptureBinding(trajectoryDbPath, painId);
  if (capture.status === 'unreadable') {
    return {
      status: 'refused',
      reason: 'binding_unreadable',
      message: `The capture binding of pain ${painId} could not be read: ${capture.reason}`,
      nextAction: 'The trajectory store may be busy or damaged; the patrol retries next cycle. Inspect the store if this repeats.',
    };
  }
  if (capture.status === 'unbound') {
    if (capture.reason === 'ambiguous_sessions') {
      return {
        status: 'refused',
        reason: 'binding_conflict',
        message: `Pain ${painId} is recorded against more than one real session.`,
        nextAction: 'Review the pain in the Owner Console; recovery never picks between conflicting bindings.',
      };
    }
    return {
      status: 'refused',
      reason: 'binding_anchor_not_found',
      message: 'No submit_pain tool_call row carries this pain id and its capture record holds no real session - binding cannot be recovered first-party.',
      nextAction: 'A pain whose host session was never verified is evidence-unrecoverable without falsifying provenance.',
    };
  }
  const conflicting = readPayloadSessionBindings(taskDiagnosticJson).find((sessionId) => sessionId !== capture.sessionId);
  if (conflicting !== undefined) {
    return {
      status: 'refused',
      reason: 'binding_conflict',
      message: `Capture record binds pain ${painId} to session ${capture.sessionId} but the task payload claims ${conflicting}.`,
      nextAction: 'Review the pain in the Owner Console; recovery never picks between conflicting bindings.',
    };
  }
  return { status: 'ok', bindingAnchor: 'capture_record', sessionId: capture.sessionId, turnId: null };
}

/**
 * The live-lease rule the family reopen applies in the store
 * (sqlite-family-reopen.ts): a `leased` row whose lease has not expired. An
 * expired lease is not in flight — the reopen clears it.
 */
function isLeaseLive(status: string, leaseExpiresAt: string | null | undefined): boolean {
  if (status !== 'leased') return false;
  if (leaseExpiresAt === null || leaseExpiresAt === undefined || leaseExpiresAt.length === 0) return true;
  const expiresMs = Date.parse(leaseExpiresAt);
  return Number.isNaN(expiresMs) || expiresMs > Date.now();
}

/** The family members a running diagnosis holds a live lease on right now —
 *  the same set the family reopen checks. */
async function findLiveFamilyLease(
  stateManager: RuntimeStateManager,
  taskIds: readonly string[],
): Promise<string[] | null> {
  const live: string[] = [];
  for (const taskId of taskIds) {
    const row = await stateManager.getTask(taskId);
    if (row !== null && isLeaseLive(row.status, row.leaseExpiresAt)) live.push(taskId);
  }
  return live.length > 0 ? live : null;
}

const familyStageTaskIds = (taskId: string): string[] => [
  `diag_rootcause-${taskId}`,
  `diag_distiller-${taskId}`,
  `diag_router-${taskId}`,
];

export async function runPainEvidenceRecovery(input: {
  readonly workspaceDir: string;
  readonly painId: string;
  readonly mode: 'preview' | 'execute';
  readonly nowIso?: string;
  /** Test seam: override transcript-store discovery (production uses
   *  discoverOpenclawAgentDbs). Real variation axis — the store locations are
   *  machine-local state no test may depend on. */
  readonly openclawAgentDbs?: readonly string[];
}): Promise<PainRecoveryOutcome> {
  const {workspaceDir} = input;
  const taskId = `diagnosis_${input.painId}`;
  const nowIso = input.nowIso ?? new Date().toISOString();

  const stateManager = new RuntimeStateManager({ bootstrapIfMissing: false, workspaceDir });
  try {
    await stateManager.initialize();
    const task = await stateManager.getTask(taskId);
    if (task === null) {
      return { status: 'refused', reason: 'task_not_found', message: `No diagnosis task '${taskId}' in this workspace.`, nextAction: 'Check the pain id and workspace.' };
    }

    const authorization = readSourceMaterialAuthorization({ workspaceDir, hostKind: 'openclaw' });
    if (authorization.status !== 'authorized') {
      return { status: 'refused', reason: 'consent_not_granted', message: `Recovery requires granted consent: ${authorization.reason} (${authorization.detail})`, nextAction: 'Grant consent first; revoked consent is terminal by design.' };
    }

    const trajectoryDbPath = join(workspaceDir, '.state', 'trajectory.db');
    if (!existsSync(trajectoryDbPath)) {
      return { status: 'refused', reason: 'trajectory_db_missing', message: `No trajectory store at ${trajectoryDbPath}.`, nextAction: 'Run the host in this workspace first.' };
    }
    const anchor = resolveRecoveryAnchor(trajectoryDbPath, input.painId, task.diagnosticJson);
    if (anchor.status === 'refused') {
      return { status: 'refused', reason: anchor.reason, message: anchor.message, nextAction: anchor.nextAction };
    }
    // The recovery body reads one binding — the session, and for a submit row
    // also the turn. Which anchor supplied it is recorded on every mutation.
    const correlation = anchor;

    // A diagnosis that is running right now reads its evidence at some point
    // inside its lease. Writing recovered turns into that window leaves two
    // outcomes the system can no longer tell apart afterwards: the diagnosis
    // read the recovered turns (fine), or it read the pre-recovery store and
    // still finished `succeeded` — and since the patrol then sees complete
    // counts, nothing ever re-opens the family. So NOTHING is mutated while
    // the family is in flight: the next patrol cycle finds it finished, and
    // the reopen below runs together with the backfill. The deterministic
    // refusals above still win (an unrecoverable pain is reported as such,
    // not as "busy"). Preview is read-only and is never deferred.
    if (input.mode === 'execute') {
      const leased = await findLiveFamilyLease(stateManager, [taskId, ...familyStageTaskIds(taskId)]);
      if (leased !== null) {
        return {
          status: 'deferred',
          reason: 'diagnosis_in_flight',
          sessionId: correlation.sessionId,
          leased,
          message: `Nothing was mutated: the diagnosis of pain ${input.painId} is running right now (live lease on ${leased.join(', ')}). Its evidence is recovered together with the family re-open once it finishes — never behind a running diagnosis.`,
          nextAction: `The worker patrol retries by itself next cycle. Manually, re-run after the diagnosis finishes (idempotent): pd pain recover-evidence --pain-id ${input.painId} --confirm`,
        };
      }
    }

    const auditPath = join(workspaceDir, '.state', 'recovery_actions.jsonl');
    let auditLedgerFailed = false;

    // Execute-mode capture-record completion (Owner decision 2026-12-08,
    // option A) — placed BEFORE every transcript-dependent step on purpose:
    // the re-anchor needs only the first-party correlation, so it converges
    // even when the host transcript has since been purged. The reverse order
    // would drive an evidence-complete pain to a FALSE transcript-dependent
    // refusal (and eventually a wrong terminal verdict) for no reason of its
    // own — the classifier fired only because sentinel rows still needed
    // anchoring. Refusals after this point may follow a completed re-anchor;
    // the mutation's authoritative witness is the audit-ledger entry below
    // (RECOVERY-001's mutation-visibility contract), not the refusal outcome.
    let executeReanchor: PainSessionReanchorOutcome | undefined;
    if (input.mode === 'execute') {
      const anchorDecision = classifyPainSessionAnchor(trajectoryDbPath, input.painId, correlation.sessionId);
      if (anchorDecision.status === 'reanchorable') {
        const applied = applyPainSessionReanchor(trajectoryDbPath, input.painId, correlation.sessionId);
        executeReanchor = applied;
        if (applied.status === 'reanchored' && applied.rowsUpdated > 0) {
          try {
            mkdirSync(join(workspaceDir, '.state'), { recursive: true });
            appendFileSync(auditPath, `${JSON.stringify({
              action: 'pain_session_reanchor',
              painId: input.painId,
              taskId,
              source: correlation.bindingAnchor === 'submit_tool_row' ? 'submit_row_correlation' : 'capture_record_binding',
              sessionId: correlation.sessionId,
              rowsUpdated: applied.rowsUpdated,
              recoveredAt: nowIso,
            })}\n`, 'utf8');
          } catch {
            auditLedgerFailed = true;
          }
        }
      } else {
        executeReanchor = anchorDecision;
      }
    }

    const agentDbs = input.openclawAgentDbs ?? discoverOpenclawAgentDbs();
    if (agentDbs.length === 0) {
      return { status: 'refused', reason: 'host_transcript_missing', message: 'No OpenClaw agent transcript stores found.', nextAction: 'This recovery currently supports OpenClaw only.' };
    }
    let transcript = null;
    let transcriptDbPath: string | null = null;
    // Review P2 (PR #2968): a store that is unreadable must NOT stop the scan —
    // in multi-agent hosts the target session may live in a later healthy
    // store. Collect read failures and continue; report them aggregated only
    // when NO store yields the session.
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
      if (unreadableStores.length === agentDbs.length) {
        return { status: 'refused', reason: 'host_transcript_unreadable', message: `Every transcript store unreadable: ${unreadableStores.join('; ').slice(0, 300)}`, nextAction: 'Check file permissions; the stores are opened read-only.' };
      }
      return { status: 'refused', reason: 'session_not_in_host_transcript', message: `Session ${correlation.sessionId} not found in any Openclaw transcript store.${unreadableStores.length > 0 ? ` (${unreadableStores.length} store(s) unreadable — they were not searchable)` : ''}`, nextAction: 'The host may have purged the session; this pain is evidence-unrecoverable.' };
    }

    const userCount = transcript.turns.filter((t) => t.role === 'user').length;
    const assistantCount = transcript.turns.filter((t) => t.role === 'assistant').length;

    if (input.mode === 'preview') {
      return { status: 'preview', sessionId: correlation.sessionId, recoverableUserTurns: userCount, recoverableAssistantTurns: assistantCount, skippedRows: transcript.skippedRows, truncated: transcript.truncated, transcriptDb: transcriptDbPath, painSessionReanchor: classifyPainSessionAnchor(trajectoryDbPath, input.painId, correlation.sessionId) };
    }

    // ── execute ──
    const backfill = backfillSessionTurns({ trajectoryDbPath, sessionId: correlation.sessionId, turns: transcript.turns, nowIso });
    if (backfill.status !== 'ok') {
      return { status: 'refused', reason: 'backfill_failed', message: `Trajectory backfill failed: ${backfill.reason}`, nextAction: 'Inspect the trajectory store; the write is transactional.' };
    }

    // Never-skeletoned Owner turns (D1(b)) are evidence too: a run that only
    // inserted them DID change the material, so it must not report otherwise.
    const alreadyRecovered = backfill.userTurnsFilled === 0
      && backfill.userTurnsInserted === 0
      && backfill.assistantTurnsInserted === 0;

    // audit ledger — one entry per row, with provenance
    try {
      mkdirSync(join(workspaceDir, '.state'), { recursive: true });
      for (const witness of backfill.witnesses) {
        appendFileSync(auditPath, `${JSON.stringify({
          action: 'pain_evidence_recovery_backfill',
          painId: input.painId,
          taskId,
          source: 'openclaw_transcript',
          transcriptDb: transcriptDbPath,
          ...witness,
          recoveredAt: nowIso,
        })}\n`, 'utf8');
      }
    } catch {
      auditLedgerFailed = true;
    }
    const auditEntries: number = auditLedgerFailed ? -1 : backfill.witnesses.length;

    // The execute-mode re-anchor ran BEFORE the transcript-dependent steps
    // above (see the correlation-adjacent block); it is independent of the
    // diagnosis reopen below — it changes nothing diagnosis consumes, so it
    // never justifies a reopen on its own. Structural invariant the type
    // system cannot see: every path reaching this line passed the preview
    // early-return, so mode === 'execute' and the early block assigned the
    // outcome — the cast restates that invariant, it does not invent a value.
    const painSessionReanchor: PainSessionReanchorOutcome = executeReanchor as PainSessionReanchorOutcome;

    // write binding into the pain payload
    let payloadParsed: Record<string, unknown> = {};
    try {
      const raw: unknown = JSON.parse(task.diagnosticJson ?? '{}');
      if (isPlainRecord(raw)) payloadParsed = raw;
    } catch {
      payloadParsed = {};
    }
    // A reopen exists so diagnosis re-runs over NEW material. When neither the
    // evidence rows nor the binding facts change, reopening is pure destruction
    // of a healthy family state (incident 2026-12-07: a validation rerun reset
    // a completed family, and the worker stall hid it for hours).
    const priorIngress = isPlainRecord(payloadParsed.painIngress) ? payloadParsed.painIngress : undefined;
    const priorVerified = isPlainRecord(priorIngress?.verifiedHostSession) ? priorIngress.verifiedHostSession : undefined;
    const nothingChanged = alreadyRecovered
      && task.status !== 'needs_human_review'
      && payloadParsed.sessionIdHint === correlation.sessionId
      && (!priorIngress || priorVerified?.sessionId === correlation.sessionId);
    if (nothingChanged) {
      return {
        status: 'recovered',
        sessionId: correlation.sessionId,
        userTurnsFilled: backfill.userTurnsFilled,
        userTurnsInserted: backfill.userTurnsInserted,
        assistantTurnsInserted: backfill.assistantTurnsInserted,
        auditEntries,
        reopened: false,
        alreadyRecovered: true,
        painSessionReanchor,
      };
    }
    payloadParsed.sessionIdHint = correlation.sessionId;
    payloadParsed.hostKind = 'openclaw';
    if (correlation.turnId !== null) payloadParsed.targetTurnId = correlation.turnId;
    // Ingress consistency invariant: an unbound v1 block must not coexist with
    // a top-level session hint — the persisted-facts validator hard-rejects that
    // combination (ingress_payload_mismatch:unbound_session_hint) on every
    // re-entry, which silently stalls the pain forever. The receipt correlation
    // IS first-party verified evidence of the host-session association, so the
    // schema's verifiedHostSession channel is the honest carrier — writing it
    // also HEALS payloads already in the contradictory state.
    if (isPlainRecord(payloadParsed.painIngress)) {
      payloadParsed.painIngress = {
        ...payloadParsed.painIngress,
        verifiedHostSession: { status: 'verified', sessionId: correlation.sessionId },
      };
    }
    // Clear any stale validationFailure recorded prior to recovery so the
    // healed payload does not carry obsolete failure diagnostics forward.
    delete payloadParsed.validationFailure;
    payloadParsed.evidenceRecovery = {
      recoveredAt: nowIso,
      source: 'openclaw_transcript',
      bindingAnchor: correlation.bindingAnchor,
      sessionId: correlation.sessionId,
      userTurnsFilled: backfill.userTurnsFilled,
      userTurnsInserted: backfill.userTurnsInserted,
      assistantTurnsInserted: backfill.assistantTurnsInserted,
    };
    const patchedJson = JSON.stringify(payloadParsed);

    // needs_human_review is terminal-until-recovered by design (the wake scan
    // never picks it); recovery is exactly the explicit authority that may
    // reopen it — otherwise deterministic-invalid payloads would be a dead end.
    // A `succeeded` family with zero new evidence (`alreadyRecovered`) must
    // NEVER regress to `pending` just to heal binding metadata (S4).
    // A `leased` parent that reached this point carries no live lease (the
    // in-flight check above returned): the reopen clears the stale lease
    // instead of leaving the recovered evidence behind a dead diagnosis.
    const shouldReopen = (task.status === 'succeeded' && !alreadyRecovered)
      || task.status === 'failed'
      || task.status === 'needs_human_review'
      || task.status === 'leased';
    let reopened = false;
    if (shouldReopen) {
      // Reached only after the in-flight check above passed; a refusal here is
      // a diagnosis that took a lease in the moments since, reported as partial.
      const reopen = await stateManager.reopenDiagnosticianFamilyAtomic({
        parentTaskId: taskId,
        stageTaskIds: familyStageTaskIds(taskId),
        parentPatch: { diagnosticJson: patchedJson },
      });
      if (!reopen.reopened) {
        return { status: 'partial_lease_conflict', sessionId: correlation.sessionId, leased: reopen.leased };
      }
      reopened = true;
    } else {
      const updated = await stateManager.updateTaskIfDiagnosticJsonUnchanged(taskId, task.diagnosticJson ?? null, {
        diagnosticJson: patchedJson,
      }, {
        expectedStatus: task.status,
        expectedAttemptCount: task.attemptCount,
        expectedLeaseOwner: null,
        expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
        expectedLeaseGeneration: task.leaseGeneration ?? 0,
      });
      if (updated === null) {
        return { status: 'partial_lease_conflict', sessionId: correlation.sessionId, leased: [taskId] };
      }
    }

    return {
      status: 'recovered',
      sessionId: correlation.sessionId,
      userTurnsFilled: backfill.userTurnsFilled,
      userTurnsInserted: backfill.userTurnsInserted,
      assistantTurnsInserted: backfill.assistantTurnsInserted,
      auditEntries,
      reopened,
      alreadyRecovered,
      painSessionReanchor,
    };
  } finally {
    await stateManager.close();
  }
}

/** Recent pain ids submitted into the pipeline (patrol scan source). */
export function scanRecentPipelinePains(trajectoryDbPath: string, sinceDays: number): { painId: string; sessionId: string | null; createdAt: string }[] {
  let db: Database.Database;
  try {
    db = new Database(trajectoryDbPath, { readonly: true, fileMustExist: true });
  } catch {
    return [];
  }
  try {
    const rows = db.prepare(
      `SELECT canonical_pain_id, session_id, created_at FROM pain_events
       WHERE canonical_pain_id IS NOT NULL AND runtime_task_id IS NOT NULL
         AND created_at >= datetime('now', ?)
       ORDER BY created_at DESC LIMIT 100`,
    ).all(`-${Math.max(1, sinceDays)} days`) as { canonical_pain_id: string; session_id: string | null; created_at: string }[];
    const seen = new Set<string>();
    const out: { painId: string; sessionId: string | null; createdAt: string }[] = [];
    for (const row of rows) {
      if (seen.has(row.canonical_pain_id)) continue;
      seen.add(row.canonical_pain_id);
      out.push({ painId: row.canonical_pain_id, sessionId: row.session_id, createdAt: row.created_at });
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db.close(); } catch { /* readonly close failure immaterial */ }
  }
}
