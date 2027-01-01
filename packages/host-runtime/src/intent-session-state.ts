/**
 * SPEC-PD-INTENT-ACTIVATION-V2-001 Phase 2 — Shared session-level Intent
 * injection tracker for persistent-history CLI hosts (Codex & WorkBuddy).
 *
 * Why this exists:
 * - On OpenClaw, `appendSystemContext` rides the per-turn system prompt and is
 *   NOT persisted to conversation history.
 * - On Codex (`hook_runtime.rs:907–933`) and WorkBuddy (`model-request-injection-shapes.json`),
 *   both `SessionStart` and `UserPromptSubmit` `additionalContext` land inside
 *   persisted conversation history. Injecting on every turn duplicates up to
 *   4,000 chars per turn (O(N) context bloat).
 * - With this shared state tracker:
 *   1. `SessionStart` (`startup | clear | compact`, or absent source) injects
 *      the full bounded intent block once and records `(hostKind, sessionId) -> contentHash`.
 *   2. `SessionStart` (`resume | fork`) injects only if `contentHash` changed
 *      since the last recorded injection for that session (avoiding duplicates
 *      on resume while still picking up offline edits).
 *   3. `UserPromptSubmit` (`before_prompt_build`) injects ONLY when
 *      `contentHash` has not been injected in this session yet (fallback when
 *      `SessionStart` was skipped/absent) or changed mid-session (hot-reload).
 *
 * Failure discipline (rc-9):
 * - All filesystem errors fail-open (never block hooks) and emit a diagnostic
 *   via `warn` so degraded persistence stays observable.
 * - State file is bounded (max entries + TTL sweep) and written atomically.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GovernanceHostKind } from '@principles/core/runtime';
import type { ActiveIntentPromptResult } from './intent-doc-reader.js';

const STATE_FILE_NAME = 'intent-session-injections.json';
const MAX_TRACKED_SESSIONS = 200;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

interface SessionIntentEntry {
  readonly contentHash: string;
  readonly updatedAt: number;
}

type SessionIntentStateMap = Record<string, SessionIntentEntry>;

export type SessionIntentEventKind = 'session_start' | 'before_prompt_build';

export type SessionIntentDecisionReason =
  | 'no_authored_intent'
  | 'session_start_fresh'
  | 'session_start_changed'
  | 'session_start_already_injected'
  | 'first_turn_fallback'
  | 'content_changed'
  | 'already_injected_in_session';

export interface SessionIntentInjectionDecision {
  readonly shouldInject: boolean;
  readonly reason: SessionIntentDecisionReason;
  readonly previousContentHash?: string;
}

const FRESH_SESSION_START_SOURCES = new Set(['startup', 'clear', 'compact']);

function stateFilePath(workspaceDir: string): string {
  return path.join(workspaceDir, '.state', STATE_FILE_NAME);
}

function makeSessionKey(hostKind: GovernanceHostKind, sessionId: string): string {
  return `${hostKind}:${sessionId}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStateMap(
  workspaceDir: string,
  warn?: (message: string) => void,
): SessionIntentStateMap {
  const filePath = stateFilePath(workspaceDir);
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = err instanceof Error ? Object.getOwnPropertyDescriptor(err, 'code')?.value : undefined;
    if (code === 'ENOENT') return {};
    warn?.(`[PD:IntentSession] failed to read ${STATE_FILE_NAME}: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warn?.(`[PD:IntentSession] corrupt ${STATE_FILE_NAME}, ignoring cached hashes: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
  if (!isPlainRecord(parsed)) {
    warn?.(`[PD:IntentSession] invalid ${STATE_FILE_NAME} root shape, ignoring cached hashes`);
    return {};
  }
  const result: SessionIntentStateMap = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (!isPlainRecord(entry)) continue;
    const contentHash = Object.getOwnPropertyDescriptor(entry, 'contentHash')?.value;
    const updatedAt = Object.getOwnPropertyDescriptor(entry, 'updatedAt')?.value;
    if (typeof contentHash === 'string' && contentHash.length > 0 && typeof updatedAt === 'number' && Number.isFinite(updatedAt)) {
      result[key] = { contentHash, updatedAt };
    }
  }
  return result;
}

function pruneStateMap(map: SessionIntentStateMap, now: number): SessionIntentStateMap {
  const cutoff = now - SESSION_TTL_MS;
  const freshEntries = Object.entries(map)
    .filter(([, entry]) => entry.updatedAt >= cutoff)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_TRACKED_SESSIONS);
  const pruned: SessionIntentStateMap = {};
  for (const [key, entry] of freshEntries) {
    pruned[key] = entry;
  }
  return pruned;
}

export interface DecideSessionIntentInjectionInput {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceHostKind;
  readonly sessionId: string;
  readonly eventKind: SessionIntentEventKind;
  /** Codex/WorkBuddy SessionStart `source` (e.g. startup, resume, clear, compact, fork). */
  readonly sessionStartSource?: string;
  readonly intent: ActiveIntentPromptResult;
  readonly warn?: (message: string) => void;
}

/**
 * Decide whether the current Codex/WorkBuddy hook invocation should inject
 * `intent.block` into `additionalContext`.
 */
export function decideSessionIntentInjection(
  input: DecideSessionIntentInjectionInput,
): SessionIntentInjectionDecision {
  if (!input.intent.injected || !input.intent.contentHash || input.intent.block.length === 0) {
    return { shouldInject: false, reason: 'no_authored_intent' };
  }

  const normalizedSessionId = input.sessionId.trim();
  const state = normalizedSessionId.length > 0 ? pruneStateMap(readStateMap(input.workspaceDir, input.warn), Date.now()) : {};
  const previous = normalizedSessionId.length > 0
    ? state[makeSessionKey(input.hostKind, normalizedSessionId)]?.contentHash
    : undefined;

  if (input.eventKind === 'session_start') {
    const source = input.sessionStartSource?.trim().toLowerCase();
    // startup / clear / compact (or absent source) always inject into the fresh or compacted history.
    if (!source || FRESH_SESSION_START_SOURCES.has(source)) {
      return {
        shouldInject: true,
        reason: 'session_start_fresh',
        ...(previous !== undefined ? { previousContentHash: previous } : {}),
      };
    }
    // resume / fork carry prior conversation history; inject only if the intent doc changed.
    if (previous === input.intent.contentHash) {
      return {
        shouldInject: false,
        reason: 'session_start_already_injected',
        previousContentHash: previous,
      };
    }
    return {
      shouldInject: true,
      reason: 'session_start_changed',
      ...(previous !== undefined ? { previousContentHash: previous } : {}),
    };
  }

  // before_prompt_build (UserPromptSubmit):
  // Skip when this session already carries the exact same intent contentHash.
  if (previous === input.intent.contentHash) {
    return {
      shouldInject: false,
      reason: 'already_injected_in_session',
      previousContentHash: previous,
    };
  }
  return {
    shouldInject: true,
    reason: previous === undefined ? 'first_turn_fallback' : 'content_changed',
    ...(previous !== undefined ? { previousContentHash: previous } : {}),
  };
}

export interface RecordSessionIntentInjectedInput {
  readonly workspaceDir: string;
  readonly hostKind: GovernanceHostKind;
  readonly sessionId: string;
  readonly contentHash: string;
  readonly now?: number;
  readonly warn?: (message: string) => void;
}

/** History reset precedes delivery: if the new write fails, an old successful
 * handoff must not suppress the next UserPromptSubmit. Only this session is invalidated. */
export function invalidateFreshSessionIntent(
  input: Pick<RecordSessionIntentInjectedInput, 'workspaceDir' | 'hostKind' | 'sessionId' | 'warn'>,
  source: string | undefined,
): void {
  const normalized = source?.trim().toLowerCase();
  if (normalized && !FRESH_SESSION_START_SOURCES.has(normalized)) return;
  updateSessionIntentEntry(input, undefined, Date.now());
}

/** After a successful adapter stdout handoff; not a receipt from the native model. */
export function recordSessionIntentInjected(input: RecordSessionIntentInjectedInput): void {
  if (input.contentHash.length === 0) return;
  updateSessionIntentEntry(input, input.contentHash, input.now ?? Date.now());
}

function updateSessionIntentEntry(
  input: Pick<RecordSessionIntentInjectedInput, 'workspaceDir' | 'hostKind' | 'sessionId' | 'warn'>,
  contentHash: string | undefined,
  now: number,
): void {
  const normalizedSessionId = input.sessionId.trim();
  if (normalizedSessionId.length === 0) return;
  const key = makeSessionKey(input.hostKind, normalizedSessionId);
  const filePath = stateFilePath(input.workspaceDir);
  const stateDir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${now}.tmp`;
  try {
    const current = readStateMap(input.workspaceDir, input.warn);
    if (contentHash === undefined) {
      if (!Object.hasOwn(current, key)) return;
      delete current[key];
    } else {
      current[key] = { contentHash, updatedAt: now };
    }
    const next = pruneStateMap(current, now);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
    input.warn?.(`[PD:IntentSession] failed to persist ${STATE_FILE_NAME}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
