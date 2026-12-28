/**
 * WorkBuddy transcript catch-up (PRI-1171 P2, ticket ⑤).
 *
 * The Stop hook is the primary ingestion trigger, but a hook can time out or
 * a single 1 MiB bounded window can leave lag behind. The worker calls this
 * once per cycle: it walks the DURABLE workbuddy checkpoints (the exact set of
 * sessions the authenticated hook already delivered), locates each transcript
 * by its exact session id, and re-enters the SAME gated pipeline through
 * `ingestWorkbuddyConversation` (so consent is re-read and revocation takes
 * effect immediately).
 *
 * "No session discovery" means it never INVENTS an identity: it does not pick
 * a "latest" or "most interesting" session. It does enumerate the projects
 * directory (`readdirSync`) to find the one file whose name equals an already
 * checkpointed session id, because the host stores each project in a separate
 * directory and the checkpoint does not record which one.
 *
 * Locating is deterministic, not a "latest file" guess: only
 * `<projectsRoot>/<any-project>/<sessionId>.jsonl` with EXACTLY one match is
 * accepted, and `validateWorkbuddyTranscriptPath` re-applies containment,
 * main-session shape and regular-file checks before any read. No schema
 * change, no second source of truth — checkpoints stay the authority.
 */
import fs from 'node:fs';
import path from 'node:path';
import { deferGovernanceCheckpoint, listAwaitingEvidenceNativeTriggers, listGovernanceCheckpoints, parseWorkbuddyNativeTriggerKey, readConversationIngestionConsent } from '@principles/host-runtime';
import { ingestWorkbuddyConversation } from './ingestion.js';
import { resolveWorkbuddyProjectsRoot, validateWorkbuddyTranscriptPath, workbuddyProjectsRoot } from './transcript-path.js';

const DEFAULT_MAX_ROLLOUTS = 8;
/**
 * §5.1.1 wait bridge: how many waiting trigger keys one cycle reads before it
 * narrows them to workable sessions (the store's own hard bound). Distinct
 * generations of one session and sessions the checkpoint queue already covers
 * do not spend the cycle budget.
 */
const WAITING_SCAN_LIMIT = 32;
/** Rotation tick of the wait bridge (the waits' own re-check cadence). */
const WAIT_ROTATION_MS = 5 * 60 * 1000;

/** One session this cycle may read: a waiting session (`checkpoint: false`) or a checkpointed rollout. */
interface CatchUpTarget {
  readonly rolloutIdentity: string;
  readonly checkpoint: boolean;
}
/** Mirrors the locator's main-session file-name contract; refuse odd identities. */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface WorkbuddyCatchUpOptions {
  readonly workspaceDir: string;
  /** Resolved BEFORE any I/O: host.workbuddy AND workbuddy_conversation_ingestion. */
  readonly ingestionEnabled: boolean;
  readonly now?: Date;
  readonly home?: string;
  readonly maxRollouts?: number;
}

export interface WorkbuddyCatchUpResult {
  readonly status: 'ok' | 'skipped' | 'degraded';
  readonly reason?: string;
  readonly nextAction?: string;
  readonly examined: number;
  readonly ingested: number;
  readonly warnings: readonly string[];
}

/**
 * Find the ONE transcript file whose name equals an already checkpointed
 * session identity inside the projects root. Returns null for a non-contract
 * identity, an unreadable root, or zero/multiple matches — never a guess.
 *
 * Exported since PRI-1171 ticket ⑦: the `pd health` ingestion section stats
 * the SAME located file (size only, never content) for byte-lag — one
 * locator for both the writer (catch-up) and the reader (health), not a
 * second implementation of the same purpose.
 */
export function locateWorkbuddyTranscriptBySessionIdentity(projectsRoot: string, rolloutIdentity: string): string | null {
  if (!SESSION_ID_PATTERN.test(rolloutIdentity)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const fileName = `${rolloutIdentity}.jsonl`;
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projectsRoot, entry.name, fileName);
    try {
      if (fs.statSync(candidate).isFile()) matches.push(candidate);
    } catch {
      // This project does not carry that session — keep looking, never guess.
    }
  }
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/**
 * Re-enter the gated ingestion pipeline for every durable WorkBuddy
 * checkpoint, at most `maxRollouts` sessions per cycle.
 *
 * Flag-off and unreadable checkpoints return before any transcript scan.
 * Per-session locate/validate/ingest failures become bounded warnings and the
 * cycle reports `degraded`; a revoked consent is an intentional skip.
 */
export function catchUpWorkbuddyIngestion(options: WorkbuddyCatchUpOptions): WorkbuddyCatchUpResult {
  // Flag gate FIRST — before checkpoint listing or any filesystem scan.
  if (!options.ingestionEnabled) {
    return {
      status: 'skipped',
      reason: 'feature_disabled',
      nextAction: 'Enable workbuddy_conversation_ingestion (and host.workbuddy) plus a granted consent record to start transcript catch-up.',
      examined: 0, ingested: 0, warnings: [],
    };
  }

  // Consent gate BEFORE any transcript I/O (P2 review): a revoked or absent
  // consent must not locate transcripts, stat them, or defer checkpoints. The
  // flag alone is not authority to touch the host's files.
  const consent = readConversationIngestionConsent(options.workspaceDir, 'workbuddy');
  if (!consent.ok) {
    return {
      status: 'degraded', reason: `consent_unreadable:${consent.reason}`, nextAction: consent.nextAction,
      examined: 0, ingested: 0, warnings: [],
    };
  }
  const consentDecision = consent.record?.decision ?? 'not_present';
  if (consentDecision !== 'granted') {
    return {
      status: 'skipped', reason: `consent_not_granted:${consentDecision}`,
      nextAction: 'Record consent with `pd workbuddy setup --accept` to start transcript catch-up. Nothing was read.',
      examined: 0, ingested: 0, warnings: [],
    };
  }

  const listed = listGovernanceCheckpoints({ workspaceDir: options.workspaceDir, hostKind: 'workbuddy' });
  if (!listed.ok) {
    return {
      status: 'degraded', reason: listed.reason, nextAction: listed.nextAction,
      examined: 0, ingested: 0, warnings: [],
    };
  }
  // An explicit home (worker env / test injection) keeps the historical
  // `<home>/.workbuddy/projects` derivation; the default follows the shared
  // PD Home authority so an experiment never reads the production WorkBuddy
  // transcript tree (rc-9: structured degradation, never a silent fallback).
  const projectsRootResolution = options.home !== undefined
    ? { ok: true as const, root: workbuddyProjectsRoot(options.home) }
    : resolveWorkbuddyProjectsRoot();
  if (!projectsRootResolution.ok) {
    return {
      status: 'degraded', reason: projectsRootResolution.reason, nextAction: projectsRootResolution.nextAction,
      examined: 0, ingested: 0, warnings: [],
    };
  }
  const projectsRoot = projectsRootResolution.root;
  const limit = Math.max(1, Math.min(options.maxRollouts ?? DEFAULT_MAX_ROLLOUTS, 32));

  // SPEC-PD-MULTI-HOST-GOVERNANCE-CONSOLE-001 §5.1.1: a live correction that is
  // still WAITING for its evidence has no checkpoint yet — its Stop hook may
  // never have fired. That session identity was announced by the authenticated
  // live hook and is durable in the wait row, so locating its transcript by
  // EXACT session id is the same deterministic lookup, never a discovery guess.
  // The wait's own deadline bounds the attempt, and a transcript the host has
  // not flushed yet is an expected state — not a degradation. These sessions
  // go first, within the share of the cycle below: their evidence is what the
  // wait is missing.
  const waiting = listAwaitingEvidenceNativeTriggers({ workspaceDir: options.workspaceDir, hostKind: 'workbuddy', limit: WAITING_SCAN_LIMIT });
  // The wait bridge is one more SOURCE of targets, not a precondition of the
  // catch-up: when it cannot be read, that is reported and the ordinary
  // checkpointed rollouts are still walked in this cycle.
  const warnings: string[] = waiting.ok
    ? []
    : [`awaiting_evidence_targets_unavailable:${waiting.reason}`];
  // The scan reads WIDER than the cycle budget and narrows BEFORE counting:
  // generations of one session share one transcript (one target per session),
  // and a session the queue below already walks needs no wait target. Cut to
  // the budget first, these used to crowd out a wait that could be worked.
  const checkpointed = new Set(listed.checkpoints.map((checkpoint) => checkpoint.rolloutIdentity));
  const waitingSessions: string[] = [];
  for (const key of waiting.ok ? waiting.nativeTriggerKeys : []) {
    const parsed = parseWorkbuddyNativeTriggerKey(key);
    if (parsed === null || checkpointed.has(parsed.sessionId) || waitingSessions.includes(parsed.sessionId)) continue;
    waitingSessions.push(parsed.sessionId);
  }
  // The wait bridge never starves the ordinary queue: it takes at most half of
  // the cycle (all of it when nothing is checkpointed). A single-slot cycle
  // with both kinds of work alternates by tick, and the starting point rotates
  // with the same tick so a fixed key order cannot keep the same unready waits
  // in front of the rest until their deadline.
  const tick = Math.floor((options.now?.getTime() ?? Date.now()) / WAIT_ROTATION_MS);
  const waitCount = listed.checkpoints.length === 0
    ? Math.min(waitingSessions.length, limit)
    : limit === 1
      ? (waitingSessions.length > 0 && tick % 2 === 0 ? 1 : 0)
      : Math.min(waitingSessions.length, Math.max(1, Math.floor(limit / 2)));
  const offset = waitCount < waitingSessions.length ? tick % waitingSessions.length : 0;
  const waitTargets: CatchUpTarget[] = Array.from({ length: waitCount }, (_, index) => {
    const rolloutIdentity = waitingSessions[(index + offset) % waitingSessions.length];
    return rolloutIdentity === undefined ? [] : { rolloutIdentity, checkpoint: false };
  }).flat();
  const targets: CatchUpTarget[] = [
    ...waitTargets,
    ...listed.checkpoints.map((checkpoint) => ({ rolloutIdentity: checkpoint.rolloutIdentity, checkpoint: true })),
  ].slice(0, limit);

  let ingested = 0;
  const nowIso = (options.now ?? new Date()).toISOString();
  // A failed session must not hold the oldest-first prefix forever (P2 review):
  // bump ONLY its retry position so the next cycle can reach the rollouts
  // behind it. Byte offset/ordinal stay untouched, so the work is still
  // pending and retryable.
  const defer = (rolloutIdentity: string, reason: string): void => {
    // A failed defer leaves the checkpoint at the head of the queue; report it
    // instead of silently promising a retry-slot rotation (P2 review).
    const deferred = deferGovernanceCheckpoint({ workspaceDir: options.workspaceDir, hostKind: 'workbuddy', rolloutIdentity, reason, now: nowIso });
    if (!deferred.ok) warnings.push(`checkpoint_defer_failed:${rolloutIdentity}:${deferred.reason}`);
  };
  for (const target of targets) {
    const located = locateWorkbuddyTranscriptBySessionIdentity(projectsRoot, target.rolloutIdentity);
    if (located === null) {
      if (target.checkpoint) {
        warnings.push(`transcript_unavailable:${target.rolloutIdentity}`);
        defer(target.rolloutIdentity, 'transcript_unavailable');
      }
      continue;
    }
    const validated = validateWorkbuddyTranscriptPath(located, projectsRoot);
    if (!validated.ok) {
      // A located transcript that is REFUSED is a read rejection for either
      // kind of target and is always reported; only a checkpoint has a retry
      // position to move.
      warnings.push(`${validated.reason}:${target.rolloutIdentity}`);
      if (target.checkpoint) defer(target.rolloutIdentity, validated.reason);
      continue;
    }
    const outcome = ingestWorkbuddyConversation({
      workspaceDir: options.workspaceDir,
      rawPayload: { transcript_path: validated.canonicalPath },
      sessionId: target.rolloutIdentity,
      ingestionEnabled: true,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.home !== undefined ? { home: options.home } : {}),
    });
    if (outcome.status === 'ingested') ingested += outcome.inserted;
    else if (outcome.status === 'degraded') {
      warnings.push(`${outcome.reason}:${target.rolloutIdentity}`);
      if (target.checkpoint) defer(target.rolloutIdentity, outcome.reason);
    }
    // 'skipped' = consent revoked/absent: intentional, never a warning.
  }
  if (warnings.length > 0) {
    return {
      status: 'degraded', reason: 'catch_up_degraded',
      nextAction: 'Inspect the WorkBuddy transcript store and the governance trajectory checkpoints; the worker retries on the next cycle.',
      examined: targets.length, ingested, warnings,
    };
  }
  return { status: 'ok', examined: targets.length, ingested, warnings };
}
