/**
 * Fact_Assembler (SPEC-PD-RULE-POLICY-001 Requirement 7.3-7.6; design.md §7).
 *
 * `assembleFacts` is a pure function over injected inputs: it holds no database
 * connection. It computes ONLY the facts in `needed`; every other key is absent.
 * Session-activity facts share one read of the session rows, and that reader is
 * not called at all when no activity fact is needed.
 *
 * Unknown is never a default (Requirement 7.6): a fact whose data is missing,
 * unreadable, cut by the scan limit or not provided by the host is
 * `{ unknown: true, reason }`. "Nothing there" is also reported as unknown with a
 * dedicated reason (`no_write_in_session`, `no_failure_streak`,
 * `no_previous_high_impact`) because the fact has no value to hold.
 */
import { classifyBashRisk, type BashRiskLevel } from '@principles/core/runtime/internalization/bash-risk';
import {
  classifyCommand,
  computeSessionSpiralRisk,
  type CommandClass,
  type FactId,
  type FactValue,
  type HistoryRow,
} from '@principles/core/runtime/internalization/rule-policy-facts';
import type {
  CanonicalKind,
  ModeStateFact,
  RuleHistoryWindow,
  SessionWriteTargets,
} from '@principles/core/runtime/internalization/rule-context-v2';
import type { DesignGateFact, ToolSemanticRegistry } from '@principles/core/runtime';
import { provableWriteTargetKeys, type WorkspaceSessionWriteRowReaderOptions } from './session-write-targets.js';
import { readWorkspaceSessionActivityRowsBefore } from './workspace-behavior-evidence.js';

export const DEFAULT_SCAN_LIMIT = 2000;
/** `action.targets` above this many entries is unknown, never truncated (bounds anyUnder/allUnder cost). */
export const MAX_ACTION_TARGETS = 500;
const MAX_REASON_LENGTH = 300;

export interface SessionActivityRow {
  id: number;
  toolName: string;
  outcome: string;
  paramsJson: string;
  createdAt: string | number;
}

export interface SessionActivityRows {
  /** Newest first. */
  rows: readonly SessionActivityRow[];
  /** True when older rows exist beyond the `limit` that was asked for. */
  truncated: boolean;
}

/**
 * Injected read-only reader: at most `limit` rows of `sessionId` strictly before
 * `beforeKey`, newest first, and whether older rows were cut. Host scoping
 * (project_dir, host attribution, excluding the current call) lives inside the
 * reader. `beforeKey` is host-defined (ISO created_at cutoff, or an id bound).
 */
export type ReadSessionActivityRows = (sessionId: string, beforeKey: string | number, limit: number) => SessionActivityRows;

/** Facts of the call being decided (from RuleHostInput.action and derived values). Absent field = unknown. */
export interface CurrentActionFacts {
  kind: CanonicalKind;
  toolName: string;
  targetPaths?: readonly string[];
  /** Single structured target of legacy/host inputs that do not carry targetPaths. */
  normalizedPath?: string | null;
  targetEvidence?: string;
  commandClasses?: readonly CommandClass[];
  commandParams?: Readonly<Record<string, unknown>>;
  bashRisk?: BashRiskLevel;
  isSensitivePath?: boolean;
}

/**
 * design.md ?11 fallback: `action.targetPaths ?? [normalizedPath-derived key]`.
 * `normalizedPath` is already project-relative when it is provably inside the
 * project. Reject absolute, escaping, synthetic and non-structured labels; never
 * turn an unproven or outside target into a policy key.
 */
export function normalizedPathTargetKeys(
  normalizedPath: string | null | undefined,
  targetEvidence: string | undefined,
  platform: string,
): readonly string[] | undefined {
  if (targetEvidence !== 'structured_path' || typeof normalizedPath !== 'string' || normalizedPath.length === 0) return undefined;
  if (normalizedPath.includes('\0') || normalizedPath.startsWith('<')) return undefined;
  let text = normalizedPath.replace(/\\/g, '/');
  if (text.startsWith('/') || (/^[A-Za-z]:/.test(text) && text.charAt(2) === '/')) return undefined;
  if (platform === 'win32') text = text.toLowerCase();
  const segments: string[] = [];
  for (const segment of text.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return undefined;
    segments.push(segment);
  }
  return segments.length === 0 ? undefined : [segments.join('/')];
}

function actionTargets(current: CurrentActionFacts, platform: string): readonly string[] | undefined {
  return current.targetPaths ?? normalizedPathTargetKeys(current.normalizedPath, current.targetEvidence, platform);
}

export interface FactQuery {
  needed: ReadonlySet<FactId>;
  current: CurrentActionFacts;
  sessionWriteTargets: SessionWriteTargets;
  readActivity: ReadSessionActivityRows;
  history: RuleHistoryWindow | undefined;
  /** undefined = the host did not provide mode state. */
  modeState: ModeStateFact | undefined;
  designGate: DesignGateFact | undefined;
  toolSemantics: ToolSemanticRegistry;
  sessionId: string;
  beforeKey: string | number;
  /** Absolute project root that history target keys are relative to. */
  projectRoot: string;
  /** Path key platform; defaults to `process.platform`. */
  platform?: string;
  scanLimit?: number;
}

export type UnknownFact = { readonly unknown: true; readonly reason: string };

/** What the expression evaluator reads: `FactAssignment` plus the `history` rows (newest first). */
export type AssembledFacts = Readonly<Partial<Record<FactId, FactValue | readonly HistoryRow[]>>>;

function unknownFact(reason: string): UnknownFact {
  const text = reason.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_LENGTH);
  return { unknown: true, reason: text.length > 0 ? text : 'unknown' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toIso(value: string | number): string | null {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function timeFact(value: string | number): string | UnknownFact {
  return toIso(value) ?? unknownFact('created_at_unparseable');
}

// ─── session activity ─────────────────────────────────────────────────────────

type ActivityFactId =
  | 'session.hasWrites'
  | 'session.lastWriteAt'
  | 'session.toolFailureStreak'
  | 'session.toolFailureStreakStartAt'
  | 'session.failRate15'
  | 'session.spiralRiskScore'
  | 'session.previousHighImpactAt';

const ACTIVITY_FACT_IDS: readonly ActivityFactId[] = [
  'session.hasWrites',
  'session.lastWriteAt',
  'session.toolFailureStreak',
  'session.toolFailureStreakStartAt',
  'session.failRate15',
  'session.spiralRiskScore',
  'session.previousHighImpactAt',
];

type ActivityFacts = Readonly<Record<ActivityFactId, FactValue>>;

function allActivityUnknown(reason: string): ActivityFacts {
  const value = unknownFact(reason);
  return {
    'session.hasWrites': value,
    'session.lastWriteAt': value,
    'session.toolFailureStreak': value,
    'session.toolFailureStreakStartAt': value,
    'session.failRate15': value,
    'session.spiralRiskScore': value,
    'session.previousHighImpactAt': value,
  };
}

function isActivityRow(value: unknown): value is SessionActivityRow {
  return isRecord(value) && typeof value.id === 'number' && typeof value.toolName === 'string'
    && typeof value.outcome === 'string' && typeof value.paramsJson === 'string'
    && (typeof value.createdAt === 'string' || typeof value.createdAt === 'number');
}

function isClassified(value: ReturnType<typeof classifyCommand>): value is { readonly classes: readonly CommandClass[] } {
  return Object.hasOwn(value, 'classes');
}

function commandOf(params: Record<string, unknown>): string | undefined {
  if (typeof params.command === 'string') return params.command;
  return typeof params.args === 'string' ? params.args : undefined;
}

/** Bounded category hints only. Absence of a category is not an allow decision. */
export function classifiedCommandHints(params: Record<string, unknown>): readonly CommandClass[] {
  const command = commandOf(params);
  if (command === undefined) return [];
  const result = classifyCommand(command);
  return isClassified(result) ? result.classes : [];
}

type HighImpact = { result: 'yes' | 'no' } | { result: 'unknown'; reason: string };

/** Is this executed command dangerous or a history rewrite? Anything unprovable is unknown, not "no". */
function highImpactOf(paramsJson: string): HighImpact {
  let params: unknown;
  try {
    params = JSON.parse(paramsJson);
  } catch (error: unknown) {
    return { result: 'unknown', reason: `activity_row_params_invalid:${errorText(error)}` };
  }
  if (!isRecord(params)) return { result: 'unknown', reason: 'activity_row_params_invalid:not_object' };
  if (classifyBashRisk(true, params) === 'dangerous') return { result: 'yes' };
  const command = commandOf(params);
  if (command === undefined) return { result: 'no' };
  const classification = classifyCommand(command);
  if (!isClassified(classification)) return { result: 'unknown', reason: 'command_unparsed' };
  return { result: classification.classes.includes('vcs_rewrite') ? 'yes' : 'no' };
}

function deriveActivity(q: FactQuery): ActivityFacts {
  const scanLimit = q.scanLimit ?? DEFAULT_SCAN_LIMIT;
  if (!Number.isSafeInteger(scanLimit) || scanLimit < 1) return allActivityUnknown('scan_limit_invalid');
  if (q.sessionId.trim().length === 0) return allActivityUnknown('session_id_unavailable');

  let result: unknown;
  try {
    result = q.readActivity(q.sessionId, q.beforeKey, scanLimit);
  } catch (error: unknown) {
    return allActivityUnknown(`session_activity_read_failed:${errorText(error)}`);
  }
  if (!isRecord(result) || !Array.isArray(result.rows) || typeof result.truncated !== 'boolean') {
    return allActivityUnknown('session_activity_rows_malformed');
  }
  const rows: readonly unknown[] = result.rows;
  if (rows.length > scanLimit) return allActivityUnknown('session_activity_rows_exceed_limit');
  const typed: SessionActivityRow[] = [];
  for (const row of rows) {
    if (!isActivityRow(row)) return allActivityUnknown('session_activity_rows_malformed');
    typed.push(row);
  }
  const cut = result.truncated;
  const registry = q.toolSemantics;

  // Latest write: a blocked write never happened.
  const write = typed.find((row) => row.outcome !== 'blocked' && registry.resolve(row.toolName) === 'write');
  let hasWrites: FactValue;
  let lastWriteAt: FactValue;
  if (write !== undefined) {
    hasWrites = true;
    lastWriteAt = timeFact(write.createdAt);
  } else if (cut) {
    hasWrites = unknownFact('scan_limit_reached');
    lastWriteAt = unknownFact('scan_limit_reached');
  } else {
    hasWrites = false;
    lastWriteAt = unknownFact('no_write_in_session');
  }

  // Failure streak of the current tool: failure counts, success ends it, unknown/blocked do neither.
  let streak = 0;
  let streakStart: string | number | undefined;
  let streakEnded = false;
  for (const row of typed) {
    if (row.toolName !== q.current.toolName) continue;
    if (row.outcome === 'success') {
      streakEnded = true;
      break;
    }
    if (row.outcome === 'failure') {
      streak += 1;
      streakStart = row.createdAt;
    }
  }
  let toolFailureStreak: FactValue;
  let toolFailureStreakStartAt: FactValue;
  if (!streakEnded && cut) {
    toolFailureStreak = unknownFact('scan_limit_reached');
    toolFailureStreakStartAt = unknownFact('scan_limit_reached');
  } else {
    toolFailureStreak = streak;
    toolFailureStreakStartAt = streakStart === undefined ? unknownFact('no_failure_streak') : timeFact(streakStart);
  }

  // Previous high-impact command: first executed (non-blocked) execute row that qualifies.
  let previousHighImpactAt: FactValue | undefined;
  for (const row of typed) {
    if (row.outcome === 'blocked' || registry.resolve(row.toolName) !== 'execute') continue;
    const impact = highImpactOf(row.paramsJson);
    if (impact.result === 'unknown') {
      previousHighImpactAt = unknownFact(impact.reason);
      break;
    }
    if (impact.result === 'yes') {
      previousHighImpactAt = timeFact(row.createdAt);
      break;
    }
  }
  previousHighImpactAt ??= unknownFact(cut ? 'scan_limit_reached' : 'no_previous_high_impact');

  const beforeMs = typeof q.beforeKey === 'number' ? q.beforeKey : Date.parse(q.beforeKey);
  const spiral = computeSessionSpiralRisk({
    rowsNewestFirst: typed,
    truncated: cut,
    currentActionKind: q.current.kind,
    ...(Number.isFinite(beforeMs) ? { nowMs: beforeMs } : {}),
  });

  return {
    'session.hasWrites': hasWrites,
    'session.lastWriteAt': lastWriteAt,
    'session.toolFailureStreak': toolFailureStreak,
    'session.toolFailureStreakStartAt': toolFailureStreakStartAt,
    'session.failRate15': spiral.failRate15,
    'session.spiralRiskScore': spiral.spiralRiskScore,
    'session.previousHighImpactAt': previousHighImpactAt,
  };
}

// ─── history ──────────────────────────────────────────────────────────────────

function historyRowsOf(q: FactQuery): readonly HistoryRow[] | UnknownFact {
  const { history } = q;
  if (history === undefined) return unknownFact('host_did_not_provide');
  if (history.status !== 'available') return unknownFact(`history_unavailable:${history.unavailableReason ?? 'unspecified'}`);
  try {
    const rows: HistoryRow[] = [];
    // Window calls are oldest first; the fact is newest first. A blocked call did not happen.
    for (const call of [...history.calls].reverse()) {
      if (call.outcome === 'blocked') continue;
      const command = call.canonicalKind === 'execute' ? commandOf(call.paramsSummary) : undefined;
      const classification = command === undefined ? undefined : classifyCommand(command);
      rows.push({
        kind: call.canonicalKind,
        tool: call.toolName,
        outcome: call.outcome,
        commandClasses: classification !== undefined && isClassified(classification) ? classification.classes : [],
        targets: provableWriteTargetKeys(call.toolName, call.paramsSummary, { registry: q.toolSemantics, projectRoot: q.projectRoot, platform: q.platform }),
      });
    }
    return rows;
  } catch (error: unknown) {
    return unknownFact(`history_conversion_failed:${errorText(error)}`);
  }
}

// ─── entry point ──────────────────────────────────────────────────────────────

export function assembleFacts(q: FactQuery): AssembledFacts {
  const out: Partial<Record<FactId, FactValue | readonly HistoryRow[]>> = {};
  const wants = (id: FactId): boolean => q.needed.has(id);
  const { current } = q;

  if (wants('action.kind')) out['action.kind'] = current.kind;
  if (wants('action.tool')) out['action.tool'] = current.toolName;
  if (wants('action.targets')) {
    const targets = actionTargets(current, q.platform ?? process.platform);
    if (targets === undefined) out['action.targets'] = unknownFact('host_did_not_provide');
    else if (targets.length > MAX_ACTION_TARGETS) out['action.targets'] = unknownFact('targets_limit_exceeded');
    else out['action.targets'] = targets;
  }
  if (wants('action.commandClasses')) {
    const command = current.commandParams && commandOf(current.commandParams);
    if (command && /\[(?:REDACTED|TRUNCATED)\]|<(?:redacted|truncated)>/i.test(command)) {
      out['action.commandClasses'] = unknownFact('command_redacted_or_truncated');
    } else if (current.commandClasses !== undefined) {
      out['action.commandClasses'] = current.commandClasses;
    } else if (current.kind !== 'execute') {
      // Multi-kind rules referencing action.commandClasses on write/agent calls
      // are not applicable to that action kind — distinct from host omission.
      out['action.commandClasses'] = unknownFact('not_applicable_action_kind');
    } else if (!command) {
      out['action.commandClasses'] = unknownFact('host_did_not_provide');
    } else {
      out['action.commandClasses'] = unknownFact(/[$\x60]/.test(command) ? 'command_dynamic_unresolved' : 'command_unparsed');
    }
  }
  if (wants('action.bashRisk')) out['action.bashRisk'] = current.bashRisk ?? unknownFact('host_did_not_provide');
  if (wants('action.isSensitivePath')) {
    out['action.isSensitivePath'] = current.isSensitivePath ?? unknownFact('host_did_not_provide');
  }

  if (wants('session.writeTargets')) {
    out['session.writeTargets'] = q.sessionWriteTargets.status === 'available'
      ? q.sessionWriteTargets.lowerBound
      : unknownFact(q.sessionWriteTargets.reason);
  }

  if (ACTIVITY_FACT_IDS.some(wants)) {
    const activity = deriveActivity(q);
    for (const id of ACTIVITY_FACT_IDS) {
      if (wants(id)) out[id] = activity[id];
    }
  }

  if (wants('mode.latestSituationClass')) {
    if (q.modeState === undefined) out['mode.latestSituationClass'] = unknownFact('host_did_not_provide');
    else if (q.modeState.status === 'unavailable') out['mode.latestSituationClass'] = unknownFact('mode_state_unavailable');
    else if (q.modeState.status === 'absent') out['mode.latestSituationClass'] = unknownFact('no_declaration');
    else out['mode.latestSituationClass'] = q.modeState.latestSituationClass ?? unknownFact('no_declaration');
  }
  if (wants('designGate.resolution')) {
    out['designGate.resolution'] = q.designGate === undefined ? unknownFact('host_has_no_design_gate') : q.designGate.resolution;
  }
  if (wants('history')) out.history = historyRowsOf(q);

  return out;
}

// ─── Codex / WorkBuddy reader ─────────────────────────────────────────────────

/**
 * Reader for Codex / WorkBuddy over the governance workspace's trajectory
 * database. `beforeKey` must be the ISO created_at cutoff captured at PreToolUse.
 */
export function createWorkspaceSessionActivityRowReader(
  workspaceDir: string,
  options: WorkspaceSessionWriteRowReaderOptions,
): ReadSessionActivityRows {
  return (sessionId, beforeKey, limit) => {
    if (typeof beforeKey !== 'string') throw new Error('history_cutoff_invalid');
    return readWorkspaceSessionActivityRowsBefore(workspaceDir, {
      sessionId,
      projectDir: options.projectDir,
      hostKind: options.hostKind,
      beforeCreatedAt: beforeKey,
      excludeToolUseId: options.excludeToolUseId,
      limit,
    });
  };
}
