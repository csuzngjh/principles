/**
 * Codex ingestion catch-up (PRI-624 Slice C; SPEC §13/§15).
 *
 * Bounded non-destructive catch-up of transcript lag for rollouts the
 * authenticated Workspace hook already delivered. Live root prompts can
 * predate the first Stop checkpoint. Every checkpoint in the
 * workspace trajectory database names a rollout that once arrived with an
 * authenticated transcript_path. For each (bounded) checkpoint we resolve the
 * rollout's transcript by EXACT uuid (never a session scan), re-authorize the
 * path through the same validator the hook uses, run the same bounded
 * incremental delta from the checkpoint, and feed any admission candidates
 * through the same Slice B admission/continuation pass the hook runs.
 *
 * Gated by `host.codex` and the Codex conversation-ingestion consent ledger:
 * a non-granted or unreadable consent performs ZERO transcript filesystem
 * I/O — no checkpoint-to-path resolution, no sessions-tree lookup, no reads
 * (SPEC §10 hard privacy invariant; the port spy test covers the lookup path
 * too).
 */
import { computeFeatureFlagsFromConfig, SqliteConnection, SqliteReconciliationCursorStore } from '@principles/core/runtime';
import * as hostRuntime from '@principles/host-runtime';
import {
  deferGovernanceCheckpoint,
  loadPdConfigForPlugin,
  listGovernanceCheckpoints,
  readConversationIngestionConsent,
  readGovernanceCheckpoint,
  recordCodexCatchUpWarning,
  recordCodexCatchUpInitialIngest,
  listGovernanceUncheckpointedSessions,
} from '@principles/host-runtime';
import type { GovernanceIngestConflict } from '@principles/host-runtime';
import { resolveCodexHome } from './codex-home.js';
import { locateCodexTranscriptByRolloutIdentity } from './transcript-locate.js';
import { ingestCodexTranscriptFromPath, type CodexIngestionOutcome } from './ingestion.js';
import type { TranscriptPort } from './transcript-decoder.js';

export interface CodexCatchUpOptions {
  readonly workspaceDir: string;
  readonly env?: { CODEX_HOME?: string | undefined };
  readonly now?: Date;
  readonly port?: TranscriptPort;
  /** Bounded per invocation (default 8 rollouts × the 1 MiB batch bound). */
  readonly maxRollouts?: number;
}

export interface CodexCatchUpRolloutResult {
  readonly rolloutIdentity: string;
  readonly outcome: CodexIngestionOutcome;
  /** Admission degradations from this rollout's candidates (Stage 1 runs in the ingestion transaction). */
  readonly admissionDegradations: readonly { reason: string; nextAction: string }[];
  /**
   * PRI-1378: this rollout had no checkpoint when selected from the live-roots
   * queue. (A concurrent native Stop may establish one before its read.)
   * The successful `transcript_initial_ingest` warning additionally requires
   * a positive committed checkpoint; it does not claim the entire file was read.
   */
  readonly initial?: true;
}

export type CodexCatchUpResult =
  | { status: 'skipped'; reason: string; nextAction: string }
  | {
    status: 'ok' | 'degraded';
    /** Rollouts processed this invocation (bounded). */
    readonly rollouts: readonly CodexCatchUpRolloutResult[];
    /** Processed rollouts that still carry lag (degraded or lagBytes > 0). */
    readonly remainingLagRollouts: readonly string[];
    /** Checkpoints not examined this invocation because of the bound (rotation converges them over repeated passes). */
    readonly unexaminedRollouts: readonly string[];
    /** Additional live roots beyond this bounded page; their identities were not read. */
    readonly moreLiveRoots?: true;
    /**
     * PRI-1377: rollouts Codex archived (`.jsonl.zst`) this pass. The host
     * closed them; nothing more can or will be read. Reported on the success
     * path so an archive that overtook an unfinished tail stays visible.
     */
    readonly archivedRollouts?: readonly string[];
    /** Scan hints are not the trajectory checkpoint. Failure may repeat work, never imply progress. */
    readonly scanDegradation?: { reason: string; nextAction: string };
  };

/** A normal lagging or merely unexamined rollout is never evidence of a failure. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function successfulInitialIngest(row: unknown): boolean {
  if (!isRecord(row) || !Object.hasOwn(row, 'initial') || row.initial !== true || !Object.hasOwn(row, 'outcome')) return false;
  const {outcome} = row;
  return isRecord(outcome) && Object.hasOwn(outcome, 'status') && outcome.status === 'ok'
    && Object.hasOwn(outcome, 'warnings') && Array.isArray(outcome.warnings) && outcome.warnings.every(value => typeof value === 'string')
    && outcome.warnings.includes('transcript_initial_ingest');
}

/** Count successful initially uncheckpointed rollouts; archived or failed scans are not successful ingestion. */
export function countCodexInitialIngests(rollouts: unknown): number {
  if (!Array.isArray(rollouts)) return 0;
  const sessions = new Set<string>();
  for (const row of rollouts) {
    if (isRecord(row) && Object.hasOwn(row, 'rolloutIdentity') && typeof row.rolloutIdentity === 'string'
      && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.rolloutIdentity) && successfulInitialIngest(row))
      sessions.add(row.rolloutIdentity.toLowerCase());
  }
  return sessions.size;
}

export function summarizeCodexCatchUpFailures(result: CodexCatchUpResult): { reason: string; nextAction: string }[] {
  if (result.status !== 'degraded') return [];
  const failures: { reason: string; nextAction: string }[] = [];
  if (result.scanDegradation) failures.push(result.scanDegradation);
  for (const row of result.rollouts) {
    const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.rolloutIdentity) ? row.rolloutIdentity : 'unverified_rollout';
    const causes: readonly { reason: string; nextAction?: string; conflict?: GovernanceIngestConflict }[] = row.outcome.status === 'degraded' ? [row.outcome, ...row.admissionDegradations] : row.admissionDegradations;
    for (const cause of causes) {
      // Only stable reason codes, never interpolated exceptions, transcript text or commands.
      const code = /^([a-z][a-z0-9_]{0,79})(?:[: ]|$)/i.exec(cause.reason)?.[1] ?? 'unclassified_degradation';
      const { conflict } = cause;
      const { existingRecordId: recordId } = conflict ?? {};
      const nextAction = code.includes('conflict')
        // PRI-1377: name the exact kept row, so the Operator does not have to
        // diff the database to learn what to quarantine. Ids only, never text.
        ? (typeof recordId === 'number'
          ? `Verify record ${recordId} of rollout ${id} (transcript record ${conflict?.ordinal ?? '?'}), then preview \`pd codex ingest quarantine --workspace <path> --rollout ${id} --record ${recordId} --reason "<verified reason>"\` (dry-run by default).`
          : 'Compare the exact source, checkpoint and record identity. Use a read-only quarantine preview only after verifying the record ID.')
        : code.includes('missing') ? 'Check the authorized transcript source and retention; resume only from its verified checkpoint.'
        : code.includes('version') ? 'Verify that the installed Codex version is supported before retrying.'
        : code.includes('consent') ? 'Review the workspace conversation-ingestion consent before resuming.'
        : 'Inspect the workspace checkpoint or admission state for this cause; do not reset offsets or change model settings.';
      failures.push({reason: `${id}:${code}`, nextAction});
      if (failures.length >= 10) return failures;
    }
  }
  return failures;
}

function unavailableScan(reason: string, nextAction: string): CodexCatchUpResult {
  // This workspace authorized a read but no page could be verified. Do not
  // conflate it with an intentionally disabled or declined operation.
  const code = /^([a-z][a-z0-9_]{0,79})(?:[: ]|$)/i.exec(reason)?.[1] ?? 'catch_up_scan_failed';
  return { status:'degraded',rollouts:[],remainingLagRollouts:[],unexaminedRollouts:[],
    scanDegradation:{reason:code,nextAction} };
}

const DEFAULT_MAX_ROLLOUTS = 8;

const ADMISSION_DEGRADATION_NEXT_ACTION = 'Inspect the PD workspace governance admission state; observations and checkpoint are committed and retry is safe.';

/**
 * Admission degradations now ride the ingestion transaction as prefixed
 * warnings. Surface them in the report shape the CLI and worker already read
 * instead of dropping them when the outcome itself is `ok`.
 */
export function admissionDegradationsFromWarnings(
  warnings: readonly string[],
): readonly { reason: string; nextAction: string }[] {
  // Keep mixed installs loadable; an older runtime has no admission-warning protocol.
  const prefix = hostRuntime.GOVERNANCE_ADMISSION_DEGRADATION_WARNING;
  if (typeof prefix !== 'string' || prefix.length === 0) return [];
  const degradations: { reason: string; nextAction: string }[] = [];
  for (const warning of warnings) {
    if (!warning.startsWith(prefix)) continue;
    if (degradations.length >= 4) break;
    const reason = warning.slice(prefix.length).slice(0, 300);
    if (reason.length === 0) continue;
    degradations.push({ reason, nextAction: ADMISSION_DEGRADATION_NEXT_ACTION });
  }
  return degradations;
}
/**
 * Perform one bounded catch-up pass. `remainingLagRollouts` is derived from
 * each processed rollout's reported lag plus the checkpoints left unprocessed
 * by the bound — callers (worker cycle / CLI) repeat passes to converge.
 */
export async function catchUpCodexIngestion(options: CodexCatchUpOptions): Promise<CodexCatchUpResult> {
  const { workspaceDir } = options;
  // Flag + consent gates FIRST — before resolveCodexHome, checkpoint listing, or any transcript FS I/O.
  const config = loadPdConfigForPlugin(workspaceDir);
  if (!config.ok) {
    const [first] = config.errors;
    return { status: 'skipped', reason: `pd_config_invalid:${first?.reason ?? 'unknown'}`, nextAction: first?.nextAction ?? 'Repair .pd/config.yaml.' };
  }
  const { flags } = computeFeatureFlagsFromConfig(config.effective);
  if (flags['host.codex']?.enabled !== true) {
    return { status: 'skipped', reason: 'host.codex_disabled', nextAction: 'Enable PD in the selected Workspace .pd/config.yaml — in the existing "features:" block set host.codex: {enabled: true} (one flat key, not nested).' };
  }
  const consent = readConversationIngestionConsent(workspaceDir, 'codex');
  if (!consent.ok) {
    return unavailableScan('consent_unreadable', 'Inspect the workspace consent record before resuming. No transcripts were read.');
  }
  const consentDecision = consent.record?.decision ?? 'not_present';
  if (consentDecision !== 'granted') {
    return {
      status: 'skipped',
      reason: `consent_not_granted:${consentDecision}`,
      nextAction: 'Run `pd codex setup` to review the disclosure and accept Codex conversation ingestion before running catch-up. Nothing was read.',
    };
  }

  const home = resolveCodexHome(options.env);
  if (!home.ok) return unavailableScan(home.reason, 'Check the authorized Codex home location and its availability. No transcript was read.');

  const listed = listGovernanceCheckpoints({ workspaceDir, hostKind: 'codex' });
  if (!listed.ok) return unavailableScan(listed.reason, 'Inspect the workspace trajectory.db before retrying the checkpoint scan.');

  const maxRollouts = Math.max(1, Math.min(options.maxRollouts ?? DEFAULT_MAX_ROLLOUTS, 32));
  // Reopen the existing state.db each cycle: --once is a fresh worker process.
  // Independently recoverable scan hints, never a second transcript checkpoint.
  const liveScope = 'codex-catch-up-live-root-position';
  const queueScope = 'codex-catch-up-last-queue';
  const withCursors = <T>(action: (cursors: SqliteReconciliationCursorStore) => T): T => {
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
    try { return action(new SqliteReconciliationCursorStore(conn)); }
    finally { conn.close(); }
  };
  const readPage = (afterRolloutIdentity: string) => listGovernanceUncheckpointedSessions({
    workspaceDir, hostKind: 'codex', codexLiveRootsOnly: true, afterRolloutIdentity, limit: maxRollouts,
  });
  let lastPosition = '';
  let lastQueue: string | null = null;
  let scanDegradation: { reason: string; nextAction: string } | undefined;
  const cursorFailure = (operation: 'read' | 'write') => ({
    reason: `catch_up_scan_cursor_${operation}_failed`,
    nextAction: 'Inspect workspace state.db. The next cycle may repeat a scan; trajectory checkpoints remain authoritative.',
  });
  try {
    [lastPosition, lastQueue] = withCursors(store => [
      store.get(liveScope)?.lastTaskId ?? '', store.get(queueScope)?.lastTaskId ?? null,
    ] as const);
  } catch { scanDegradation = cursorFailure('read'); }
  let live = readPage(lastPosition);
  if (live.ok && live.sessions.length === 0 && lastPosition) live = readPage('');
  if (!live.ok) return unavailableScan(live.reason, 'Inspect the workspace trajectory.db before retrying the live-root scan.');
  const pending = live.sessions.map(({rolloutIdentity}) => ({rolloutIdentity,rootSessionId:rolloutIdentity,initial:true}));
  const existing = listed.checkpoints.map(c=>({...c,initial:false}));
  const shared = maxRollouts === 1 && pending.length > 0 && existing.length > 0;
  const reserved = shared ? Number(lastQueue === 'live') : Math.floor(maxRollouts / 2);
  const queue = [...existing.slice(0,reserved), ...pending, ...existing.slice(reserved)];
  const checkpoints = queue.slice(0,maxRollouts);
  const unprocessed = queue.slice(maxRollouts);
  let completed = 0;

  const rollouts: CodexCatchUpRolloutResult[] = [];
  const remainingLagRollouts: string[] = [];
  const archived: string[] = [];
  const initialCheckpoints = new Map<string,number>();
  let initialReportUnverified = false;
  // The store lists oldest first. A failed rollout must yield its slot
  // without moving the committed byte offset or consuming later records.
  const deferFailure = (rolloutIdentity: string, failure: Extract<CodexIngestionOutcome, { status: 'degraded' }>) => {
    const currentConsent = readConversationIngestionConsent(workspaceDir, 'codex');
    if (!currentConsent.ok || currentConsent.record?.decision !== 'granted' || failure.reason.startsWith('consent_not_granted:')) {
      return failure;
    }
    const deferred = deferGovernanceCheckpoint({
      workspaceDir, hostKind: 'codex', rolloutIdentity, reason: failure.reason, now: (options.now ?? new Date()).toISOString(),
    });
    return deferred.ok ? failure : {
      ...failure,
      warnings: [...failure.warnings, `checkpoint_defer_failed:${deferred.reason}`],
    };
  };
  for (const checkpoint of checkpoints) {
    const currentConsent = readConversationIngestionConsent(workspaceDir, 'codex');
    if (!currentConsent.ok || currentConsent.record?.decision !== 'granted') {
      scanDegradation = { reason: currentConsent.ok ? 'consent_not_granted:revoked' : currentConsent.reason,
        nextAction: 'Review conversation-ingestion consent before resuming. No further transcripts were opened.' };
      unprocessed.unshift(...checkpoints.slice(completed));
      break;
    }
    completed++;
    const located = locateCodexTranscriptByRolloutIdentity(home.home, checkpoint.rolloutIdentity);
    if (!located.ok && located.reason === 'catch_up_transcript_archived') {
      // PRI-1377: the host closed this transcript (zstd archive). That is its
      // normal end of life, not a failure: the rollout leaves the lag set and
      // the worker is no longer degraded by it. Rotate its checkpoint updated_at
      // (without changing byteOffset/lastOrdinal or setting a degradation reason)
      // so archived rollouts yield bounded scan slots to live rollouts behind them.
      const archiveWarnings = ['incompleteTail' in checkpoint && checkpoint.incompleteTail ? 'transcript_archived_incomplete_tail' : 'transcript_archived'];
      if (!checkpoint.initial) {
        const rotated = deferGovernanceCheckpoint({
          workspaceDir, hostKind: 'codex', rolloutIdentity: checkpoint.rolloutIdentity,
          reason: null, now: (options.now ?? new Date()).toISOString(),
        });
        if (!rotated.ok) archiveWarnings.push(`checkpoint_defer_failed:${rotated.reason}`);
      }
      archived.push(checkpoint.rolloutIdentity);
      rollouts.push({
        rolloutIdentity: checkpoint.rolloutIdentity,
        outcome: {
          status: 'ok', inserted: 0, enriched: 0, duplicates: 0,
          warnings: archiveWarnings,
          lagBytes: 0, admissionCandidates: [], rolloutIdentity: checkpoint.rolloutIdentity,
        },
        admissionDegradations: [],
        ...(checkpoint.initial ? { initial: true as const } : {}),
      });
      continue;
    }
    if (!located.ok) {
      remainingLagRollouts.push(checkpoint.rolloutIdentity);
      rollouts.push({
        rolloutIdentity: checkpoint.rolloutIdentity,
        outcome: checkpoint.initial ? {status:'degraded', reason:located.reason, nextAction:located.nextAction,warnings:[]} : deferFailure(checkpoint.rolloutIdentity, {
          status: 'degraded', reason: located.reason, nextAction: located.nextAction, warnings: [],
        }),
        admissionDegradations: [],
        ...(checkpoint.initial ? { initial: true as const } : {}),
      });
      continue;
    }
    const outcome = ingestCodexTranscriptFromPath({
      workspaceDir,
      transcriptPath: located.transcriptPath,
      fallbackRootSessionId: checkpoint.rootSessionId,
      env: options.env,
      now: options.now,
      port: options.port,
    });
    if (outcome.status !== 'ok' || outcome.lagBytes > 0) {
      remainingLagRollouts.push(checkpoint.rolloutIdentity);
    }
    const initialIngest = checkpoint.initial === true;
    // PRI-1378: a from-zero ingestion because no checkpoint existed is
    // acceptable by design, but the decision must stay observable on the
    // SUCCESS path as a stable warning (ERR-204) — an ok result alone never
    // revealed that a re-read had happened, and replayed evidence rows used
    // to be indistinguishable from live writes in the report.
    if (initialIngest && outcome.status === 'ok') {
      // A successful probe of an empty tail is not a successful ingestion.
      // Pin the actual committed watermark once for CLI and event reporting.
      try {
        const watermark = readGovernanceCheckpoint({workspaceDir,hostKind:'codex',rolloutIdentity:checkpoint.rolloutIdentity,readonly:true});
        if (watermark && !('byteOffset' in watermark)) throw Error('checkpoint_unavailable');
        if (watermark && Number.isSafeInteger(watermark.byteOffset) && watermark.byteOffset > 0)
          initialCheckpoints.set(checkpoint.rolloutIdentity,watermark.byteOffset);
      } catch { initialReportUnverified = true; }
    }
    const stampedOutcome = initialIngest && outcome.status === 'ok' && initialCheckpoints.has(checkpoint.rolloutIdentity)
      ? { ...outcome, warnings: [...outcome.warnings, 'transcript_initial_ingest'] }
      : outcome;
    rollouts.push({
      rolloutIdentity: checkpoint.rolloutIdentity,
      outcome: !initialIngest && outcome.status === 'degraded' ? deferFailure(checkpoint.rolloutIdentity, outcome) : stampedOutcome,
      admissionDegradations: admissionDegradationsFromWarnings(outcome.warnings),
      ...(initialIngest ? { initial: true as const } : {}),
    });
  }
  const lastLive = checkpoints.filter(row => row.initial).at(-1);
  if (!scanDegradation && (lastLive || shared)) {
    const lastUpdatedAt = (options.now ?? new Date()).toISOString();
    try {
      withCursors(store => {
        if (lastLive) store.set(liveScope, { lastTaskId: lastLive.rolloutIdentity, lastUpdatedAt });
        if (shared) store.set(queueScope, { lastTaskId: lastLive ? 'live' : 'checkpoint', lastUpdatedAt });
      });
    } catch { scanDegradation = cursorFailure('write'); }
  }
  // Diagnostics can degrade the report, but cannot prevent an already completed
  // scan from yielding its slot. Transcript checkpoints are never advanced here.
  // Report the committed watermark AFTER each failed attempt, not the initial
  // queue position: a partial read can advance a prefix and fail further on.
  const degradedRows = rollouts.filter(row => row.outcome.status === 'degraded' || row.admissionDegradations.length);
  if (initialReportUnverified) scanDegradation ??= {reason:'catch_up_initial_checkpoint_unavailable',nextAction:'Inspect the committed checkpoint; the initial-ingestion report could not verify progress.'};
  const logConsent = degradedRows.length || initialCheckpoints.size ? readConversationIngestionConsent(workspaceDir, 'codex') : null;
  if (logConsent?.ok && logConsent.record?.decision === 'granted') {
    // Use the committed checkpoint as the witness. Empty/incomplete files
    // that have not advanced any checkpoint do not fabricate success history.
    for (const [session, checkpoint] of initialCheckpoints) {
      try {
        recordCodexCatchUpInitialIngest(workspaceDir, {session,checkpoint}, options.now);
      } catch {
        scanDegradation ??= { reason: 'catch_up_initial_log_unavailable', nextAction: 'Inspect workspace diagnostic log access; initial ingestion already completed and its checkpoint was not changed by the report writer.' };
      }
    }
    for (const row of degradedRows) {
      try {
        const watermark = readGovernanceCheckpoint({ workspaceDir, hostKind: 'codex', rolloutIdentity: row.rolloutIdentity, readonly:true });
        if (watermark && !('byteOffset' in watermark)) throw Error('checkpoint_unavailable'); // unknown is not offset zero
        const causes = row.outcome.status === 'degraded' ? [row.outcome.reason, ...row.admissionDegradations.map(x => x.reason)] : row.admissionDegradations.map(x => x.reason);
        recordCodexCatchUpWarning(workspaceDir, {session:row.rolloutIdentity, checkpoint:watermark?.byteOffset ?? null, causes}, options.now);
      } catch {
        scanDegradation ??= { reason: 'catch_up_warning_log_unavailable', nextAction: 'Inspect workspace diagnostic log access; the checkpoint was not changed by the warning writer.' };
      }
    }
  }
  const unexaminedRollouts = unprocessed.map((leftover) => leftover.rolloutIdentity);

  const anyDegraded = rollouts.some((entry) => entry.outcome.status === 'degraded' || entry.admissionDegradations.length > 0);
  return {
    status: anyDegraded || scanDegradation ? 'degraded' : 'ok',
    ...(live.truncated ? { moreLiveRoots: true as const } : {}),
    ...(archived.length > 0 ? { archivedRollouts: archived } : {}),
    ...(scanDegradation ? { scanDegradation } : {}),
    rollouts,
    remainingLagRollouts,
    unexaminedRollouts,
  };
}
