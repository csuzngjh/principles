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
import { SqliteConnection, SqliteReconciliationCursorStore, computeFeatureFlagsFromConfig } from '@principles/core/runtime';
import * as hostRuntime from '@principles/host-runtime';
import {
  deferGovernanceCheckpoint,
  loadPdConfigForPlugin,
  listGovernanceCheckpoints,
  readConversationIngestionConsent,
  listGovernanceUncheckpointedSessions,
} from '@principles/host-runtime';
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
}

export type CodexCatchUpResult =
  | { status: 'skipped'; reason: string; nextAction: string }
  | {
    status: 'ok' | 'degraded';
    /** Rollouts processed this invocation (bounded). */
    readonly rollouts: readonly CodexCatchUpRolloutResult[];
    readonly scanIssue?: {reason:string; nextAction:string};
    readonly livePageTruncated?: boolean;
    /** Processed rollouts that still carry lag (degraded or lagBytes > 0). */
    readonly remainingLagRollouts: readonly string[];
    /** Checkpoints not examined this invocation because of the bound (rotation converges them over repeated passes). */
    readonly unexaminedRollouts: readonly string[];
  };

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
    return { status: 'skipped', reason: `consent_unreadable:${consent.reason}`, nextAction: consent.nextAction };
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
  if (!home.ok) return { status: 'skipped', reason: home.reason, nextAction: home.nextAction };

  const listed = listGovernanceCheckpoints({ workspaceDir, hostKind: 'codex' });
  if (!listed.ok) return { status: 'skipped', reason: listed.reason, nextAction: listed.nextAction };

  const maxRollouts = Math.max(1, Math.min(options.maxRollouts ?? DEFAULT_MAX_ROLLOUTS, 32));
  const scope = 'codex-live-root-scan';
  const fairness = 'codex-catch-up-next';
  function withCursors<T>(operation: (store: SqliteReconciliationCursorStore) => T): T {
    const state = new SqliteConnection({workspaceDir,bootstrapIfMissing:false});
    try { return operation(new SqliteReconciliationCursorStore(state)); }
    finally { state.close(); }
  }
  let rotateAfter = '';
  let checkpointNext = false;
  const unavailable = {
    status:'skipped' as const, reason:'catch_up_cursor_unavailable',
    nextAction:'Check state.db reconciliation cursor storage. Existing transcript checkpoints are preserved.',
  };
  try {
    withCursors(store => {
      rotateAfter = store.get(scope)?.lastTaskId ?? '';
      checkpointNext = store.get(fairness)?.lastTaskId === 'checkpoint';
    });
  } catch { return unavailable; }
  const live = listGovernanceUncheckpointedSessions({
    rotateAfter,
    workspaceDir, hostKind:'codex', codexLiveRootsOnly:true, limit:200,
  });
  if (!live.ok) return {status:'skipped',reason:live.reason,nextAction:live.nextAction};
  const pending = live.sessions.map(({rolloutIdentity}) => ({rolloutIdentity,rootSessionId:rolloutIdentity,initial:true}));
  const existing = listed.checkpoints.map(c=>({...c,initial:false}));
  const reserved = maxRollouts === 1 ? Number(checkpointNext) : Math.floor(maxRollouts/2);
  const queue = [...existing.slice(0,reserved),...pending,...existing.slice(reserved)];
  const checkpoints = queue.slice(0,maxRollouts);
  const unprocessed = queue.slice(maxRollouts);

  const rollouts: CodexCatchUpRolloutResult[] = [];
  const remainingLagRollouts: string[] = [];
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
    const located = locateCodexTranscriptByRolloutIdentity(home.home, checkpoint.rolloutIdentity);
    if (!located.ok) {
      remainingLagRollouts.push(checkpoint.rolloutIdentity);
      rollouts.push({
        rolloutIdentity: checkpoint.rolloutIdentity,
        outcome: checkpoint.initial ? {status:'degraded', reason:located.reason, nextAction:located.nextAction,warnings:[]} : deferFailure(checkpoint.rolloutIdentity, {
          status: 'degraded', reason: located.reason, nextAction: located.nextAction, warnings: [],
        }),
        admissionDegradations: [],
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
    rollouts.push({
      rolloutIdentity: checkpoint.rolloutIdentity,
      outcome: !checkpoint.initial && outcome.status === 'degraded' ? deferFailure(checkpoint.rolloutIdentity, outcome) : outcome,
      admissionDegradations: admissionDegradationsFromWarnings(outcome.warnings),
    });
  }
  const lastLive = checkpoints.filter(row => row.initial).at(-1);
  const shared = maxRollouts === 1 && pending.length > 0 && existing.length > 0;
  const lastUpdatedAt = (options.now ?? new Date()).toISOString();
  if (lastLive || shared) {
    try {
      withCursors(store => {
        if (lastLive) store.set(scope,{lastUpdatedAt,lastTaskId:lastLive.rolloutIdentity});
        if (shared) store.set(fairness,{lastUpdatedAt,lastTaskId:lastLive ? 'checkpoint' : 'live'});
      });
    } catch {
      // The scan cursor is not a transcript checkpoint. Already committed
      // evidence remains valid even if the next scan repeats this page.
      return {status:'degraded',rollouts,remainingLagRollouts,unexaminedRollouts:unprocessed.map(row => row.rolloutIdentity),
        scanIssue:unavailable};
    }
  }
  const unexaminedRollouts = unprocessed.map((leftover) => leftover.rolloutIdentity);

  const anyDegraded = rollouts.some((entry) => entry.outcome.status === 'degraded' || entry.admissionDegradations.length > 0);
  return {
    status: anyDegraded ? 'degraded' : 'ok',
    ...(live.truncated ? {livePageTruncated:true} : {}),
    rollouts,
    remainingLagRollouts,
    unexaminedRollouts,
  };
}
