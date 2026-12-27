/**
 * Read-only RulePolicy replay evidence assembly.
 *
 * This module is the I/O boundary for Requirement 14: it opens the canonical
 * trajectory database read-only, reads complete session timelines once, closes it,
 * and reconstructs each decision point through the same production computation
 * pieces used by the live gate (`buildRuleHostAction`, `assembleBehaviorHistory`,
 * `computeSessionWriteTargets`, `assembleFacts`, and the shared realpath target
 * canonicalizer). The pure replay engine in core consumes only the in-memory result.
 */
import { openWorkspaceTrajectoryDatabase } from './workspace-database.js';
import { classifyBashRisk } from '@principles/core/runtime/internalization/bash-risk';
import { buildRuleHostAction, isSensitiveSystemPath } from '@principles/core/runtime/internalization/rule-host-input-builder';
import { assessRulePolicyProductionRoute } from './rule-policy-production-route.js';
import {
  effectiveExemptPrefixes,
  referencedFactIds,
  reconstructSourcePolicyTestCase,
  type ReplayTimelineCall,
  type RulePolicyV2,
  type SessionTimeline,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import type { GovernanceHostKind, ToolSemanticRegistry } from '@principles/core/runtime';
import type { FactId } from '@principles/core/runtime/internalization/rule-policy-facts';
import type { ModeStateFact } from '@principles/core/runtime/internalization/rule-context-v2';
import { assembleBehaviorHistory } from './behavior-history.js';
import { assembleFacts, normalizedPathTargetKeys } from './fact-assembler.js';
import { resolveWorkspaceHostToolSemantics } from './host-tool-semantic-resolver.js';
import { BUILTIN_EXEMPT_PREFIXES, defaultExemptPrefixes } from './rule-policy-host-defaults.js';
import { canonicalPolicyTargetPaths } from './rule-policy-paths-fs.js';
import { computeSessionWriteTargets } from './session-write-targets.js';

const HISTORY_LIMIT = 100;
const VALID_HOSTS: ReadonlySet<string> = new Set(['openclaw', 'codex', 'workbuddy']);

export interface PolicyReplayTrajectoryRow {
  readonly id: number;
  readonly sessionId: string;
  readonly toolName: string;
  readonly outcome: string;
  readonly paramsJson: string;
  readonly createdAt: string;
  readonly projectDir: string;
  readonly hostKind: string;
  readonly toolUseId?: string;
}

export interface PolicyReplayRowsResult {
  readonly rows: readonly PolicyReplayTrajectoryRow[];
  /** Rows that cannot be scoped to a proven project/host/session and are therefore never replayed. */
  readonly skippedUnscopedRows: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasUnsafeKey(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => key === '__proto__' || key === 'constructor' || key === 'prototype');
}

function parseParams(row: PolicyReplayTrajectoryRow): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.paramsJson);
  } catch (error: unknown) {
    throw new Error(`replay_row_params_invalid:${row.id}:${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!isRecord(parsed)) throw new Error(`replay_row_params_not_object:${row.id}`);
  if (hasUnsafeKey(parsed)) throw new Error(`replay_row_params_unsafe_key:${row.id}`);
  return parsed;
}

function validHost(value: string): value is GovernanceHostKind {
  return VALID_HOSTS.has(value);
}

/**
 * Read candidate rows in ascending time order. The DB is opened with
 * `readonly: true, fileMustExist: true`; no write transaction, migration,
 * checkpoint or state mutation is performed here.
 */
export function readPolicyReplayTrajectoryRows(
  workspaceDir: string,
  options: {
    readonly since?: string;
    readonly afterCursor?: { readonly createdAt: string; readonly id: number };
    /** Exact numeric declaration window; through is inclusive, before is exclusive. */
    readonly timeWindow?: { readonly fromMs: number; readonly throughMs?: number; readonly beforeMs?: number };
    readonly hostKinds?: readonly GovernanceHostKind[];
    readonly projectDir?: string;
    readonly toolCallId?: number;
    readonly maxRows?: number;
    readonly sessionId?: string;
    readonly newestFirst?: boolean;
  } = {},
): PolicyReplayRowsResult {
  const { since, afterCursor, timeWindow } = options;
  if (timeWindow !== undefined && (
    since !== undefined || afterCursor !== undefined
    || !Number.isSafeInteger(timeWindow.fromMs)
    || (timeWindow.throughMs !== undefined && !Number.isSafeInteger(timeWindow.throughMs))
    || (timeWindow.beforeMs !== undefined && !Number.isSafeInteger(timeWindow.beforeMs))
  )) throw new Error('replay_time_window_invalid');
  if (since !== undefined && !Number.isFinite(Date.parse(since))) throw new Error('replay_since_invalid');
  if (
    afterCursor !== undefined
    && (!Number.isFinite(Date.parse(afterCursor.createdAt)) || !Number.isSafeInteger(afterCursor.id) || afterCursor.id < 0)
  ) {
    throw new Error('replay_cursor_invalid');
  }
  if(options.maxRows!==undefined&&(!Number.isSafeInteger(options.maxRows)||options.maxRows<1||options.maxRows>10_000)){
    throw new Error('replay_max_rows_invalid');
  }
  const db = openWorkspaceTrajectoryDatabase(workspaceDir, { readonly: true, busyTimeoutMs: 100 });
  try {
    const where:string[]=[];
    const bindings:(string|number)[]=[];
    if (timeWindow !== undefined) {
      // Match the declaration evaluator's Date.parse semantics, including ISO
      // offsets, instead of assuming timestamps' text order is chronological.
      // This function is connection-local; no DB schema or writes are involved.
      db.function('pd_replay_time_ms', { deterministic: true }, (value: unknown) => {
        const ms = typeof value === 'string' ? Date.parse(value) : NaN;
        return Number.isFinite(ms) ? ms : null;
      });
      where.push('pd_replay_time_ms(created_at) >= ?');
      bindings.push(timeWindow.fromMs);
      if (timeWindow.throughMs !== undefined) {
        where.push('pd_replay_time_ms(created_at) <= ?');
        bindings.push(timeWindow.throughMs);
      }
      if (timeWindow.beforeMs !== undefined) {
        where.push('pd_replay_time_ms(created_at) < ?');
        bindings.push(timeWindow.beforeMs);
      }
    }
    if(since!==undefined){where.push('created_at>=?');bindings.push(since);}
    if (afterCursor !== undefined) {
      where.push(
        options.newestFirst === true
          ? '(created_at < ? OR (created_at = ? AND id < ?))'
          : '(created_at > ? OR (created_at = ? AND id > ?))',
      );
      bindings.push(afterCursor.createdAt, afterCursor.createdAt, afterCursor.id);
    }
    if(options.hostKinds!==undefined){
      if(options.hostKinds.length===0)return {rows:[],skippedUnscopedRows:0};
      where.push(`host_kind IN (${options.hostKinds.map(()=>'?').join(',')})`);
      bindings.push(...options.hostKinds);
    }
    if(options.projectDir!==undefined){where.push('project_dir=?');bindings.push(options.projectDir);}
    if(options.toolCallId!==undefined){where.push('id=?');bindings.push(options.toolCallId);}
    if(options.sessionId!==undefined){where.push('session_id=?');bindings.push(options.sessionId);}
    if(options.maxRows!==undefined)bindings.push(options.maxRows);
    const timeColumn = timeWindow === undefined ? 'created_at' : 'pd_replay_time_ms(created_at)';
    const direction = options.newestFirst === true ? 'DESC' : 'ASC';
    const sql = `
      SELECT id, session_id, tool_name, outcome, params_json, created_at, project_dir, host_kind, tool_use_id
      FROM tool_calls ${where.length===0?'':`WHERE ${where.join(' AND ')}`}
      ORDER BY ${timeColumn} ${direction}, id ${direction} ${options.maxRows===undefined?'':'LIMIT ?'}
    `;
    const rows:unknown[]=db.prepare(sql).all(...bindings);
    const valid: PolicyReplayTrajectoryRow[] = [];
    let skipped = 0;
    for (const value of rows) {
      if (!isRecord(value) || typeof value.id !== 'number' || !Number.isSafeInteger(value.id)
        || typeof value.session_id !== 'string' || typeof value.tool_name !== 'string'
        || typeof value.outcome !== 'string' || typeof value.params_json !== 'string'
        || typeof value.created_at !== 'string') {
        throw new Error('replay_trajectory_row_malformed');
      }
      if (typeof value.project_dir !== 'string' || typeof value.host_kind !== 'string') {
        skipped += 1;
        continue;
      }
      valid.push({
        id: value.id,
        sessionId: value.session_id,
        toolName: value.tool_name,
        outcome: value.outcome,
        paramsJson: value.params_json,
        createdAt: value.created_at,
        projectDir: value.project_dir,
        hostKind: value.host_kind,
        ...(typeof value.tool_use_id === 'string' && value.tool_use_id.length > 0 ? { toolUseId: value.tool_use_id } : {}),
      });
    }
    return { rows: valid, skippedUnscopedRows: skipped };
  } finally {
    db.close();
  }
}

function absentModeState(): ModeStateFact {
  return {
    version: 1,
    status: 'absent',
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: null,
    waiveHint: null,
    suggestedFile: null,
  };
}

function priorRowsFor(rows: readonly PolicyReplayTrajectoryRow[], row: PolicyReplayTrajectoryRow): readonly PolicyReplayTrajectoryRow[] {
  return rows.filter((candidate) => candidate.createdAt < row.createdAt
    && !(row.toolUseId !== undefined && candidate.toolUseId === row.toolUseId));
}

function activityRow(row: PolicyReplayTrajectoryRow): { id: number; toolName: string; outcome: string; paramsJson: string; createdAt: string } {
  return { id: row.id, toolName: row.toolName, outcome: row.outcome, paramsJson: row.paramsJson, createdAt: row.createdAt };
}

function writeRow(row: PolicyReplayTrajectoryRow): { id: number; toolName: string; outcome: string; paramsJson: string } {
  return { id: row.id, toolName: row.toolName, outcome: row.outcome, paramsJson: row.paramsJson };
}

/** Reconstruct one row exactly at its original cutoff; no current-row leakage. */
interface ReplayCallContext {
  readonly rows: readonly PolicyReplayTrajectoryRow[];
  readonly row: PolicyReplayTrajectoryRow;
  readonly sequence: number;
  readonly policy: RulePolicyV2;
  readonly toolSemantics: ToolSemanticRegistry;
  readonly platform: string;
  readonly neededFactIds?: ReadonlySet<FactId>;
  /** True for single-row source case reconstruction (e.g. golden communication rows). */
  readonly allowNonAdmittedRoute?: boolean;
}

function replayCall(context: ReplayCallContext): ReplayTimelineCall | string {
  const { rows, row, sequence, policy, toolSemantics, platform } = context;
  const params = parseParams(row);
  if (!validHost(row.hostKind)) throw new Error(`replay_host_kind_invalid:${row.id}`);
  const { hostKind } = row;
  const route = assessRulePolicyProductionRoute({
    toolName: row.toolName,
    params,
    projectDir: row.projectDir,
    toolSemantics,
    hostKind,
    platform,
  });
  if (!route.admitted && context.allowNonAdmittedRoute !== true) return route.reason;
  const { canonicalKind } = route;
  const action = route.admitted
    ? route.action
    : buildRuleHostAction(row.toolName, params, row.projectDir, {
        canonicalKind,
        writePayloadFormat: toolSemantics.resolveWritePayloadFormat(row.toolName),
        platform,
      });
  const inputTargetPaths = action.targetPaths ?? normalizedPathTargetKeys(action.normalizedPath, action.targetEvidence, platform);
  const targetPaths = canonicalKind === 'write' ? canonicalPolicyTargetPaths(inputTargetPaths, row.projectDir, platform) : inputTargetPaths;
  const input = {
    action: {
      toolName: row.toolName,
      normalizedPath: action.normalizedPath,
      paramsSummary: params,
      canonicalKind,
      targetEvidence: action.targetEvidence,
      ...(targetPaths === undefined ? {} : { targetPaths }),
      ...(action.commandClasses === undefined ? {} : { commandClasses: action.commandClasses }),
    },
    workspace: { isRiskPath: isSensitiveSystemPath(action.normalizedPath) },
    session: { sessionId: row.sessionId },
    evolution: { epTier: 0 },
    derived: { estimatedLineChanges: 0, bashRisk: classifyBashRisk(canonicalKind === 'execute', params) },
  };
  const prior = priorRowsFor(rows, row);
  const historyWindow = prior.slice(-HISTORY_LIMIT);
  const history = assembleBehaviorHistory(historyWindow.map((entry) => ({
    id: entry.id,
    toolName: entry.toolName,
    outcome: entry.outcome,
    paramsJson: entry.paramsJson,
    ...(entry.toolUseId === undefined ? {} : { toolUseId: entry.toolUseId }),
  })), prior.length > HISTORY_LIMIT, { projectDir: row.projectDir, toolSemantics, currentToolUseId: row.toolUseId ?? '' });
  const callExemptPrefixes = effectiveExemptPrefixes(policy, {
    builtin: BUILTIN_EXEMPT_PREFIXES,
    hostDefault: defaultExemptPrefixes(hostKind),
  });
  const sessionWriteTargets = computeSessionWriteTargets({
    readSessionWriteRows: (_sessionId, beforeKey, isWriteTool) => {
      if (typeof beforeKey !== 'string') throw new Error('replay_before_key_invalid');
      return prior.filter((entry) => entry.createdAt < beforeKey && isWriteTool(entry.toolName)).map(writeRow);
    },
    sessionId: row.sessionId,
    beforeKey: row.createdAt,
    currentTargets: inputTargetPaths ?? [],
    exemptPrefixes: defaultExemptPrefixes(hostKind),
    toolSemantics,
    projectRoot: row.projectDir,
    platform,
  });
  const facts = assembleFacts({
    needed: context.neededFactIds ?? referencedFactIds(policy),
    current: {
      isSensitivePath: input.workspace.isRiskPath,
      commandParams: params,
      kind: canonicalKind,
      toolName: row.toolName,
      normalizedPath: action.normalizedPath,
      targetEvidence: action.targetEvidence,
      ...(targetPaths === undefined ? {} : { targetPaths }),
      ...(action.commandClasses === undefined ? {} : { commandClasses: action.commandClasses }),
      bashRisk: classifyBashRisk(canonicalKind === 'execute', params),
    },
    sessionWriteTargets,
    readActivity: (_sessionId, beforeKey, limit) => {
      if (typeof beforeKey !== 'string') throw new Error('replay_before_key_invalid');
      const before = prior.filter((entry) => entry.createdAt < beforeKey).map(activityRow);
      return { rows: [...before].reverse().slice(0, limit), truncated: before.length > limit };
    },
    history,
    modeState: absentModeState(),
    designGate: undefined,
    toolSemantics,
    sessionId: row.sessionId,
    beforeKey: row.createdAt,
    projectRoot: row.projectDir,
    platform,
  });
  return { sequence, toolCallId: row.id, input, facts, effectiveExemptPrefixes: callExemptPrefixes };
}

/** Group rows by the composite session identity and reconstruct every call in ascending order. */
export function buildPolicyReplaySessionTimelines(
  rows: readonly PolicyReplayTrajectoryRow[],
  policy: RulePolicyV2,
  options: { readonly toolSemantics: ToolSemanticRegistry; readonly platform?: string; readonly neededFactIds?: ReadonlySet<FactId>; readonly sourceToolCallId?: number; readonly onSkipped?: (reason: string) => void; readonly allowNonAdmittedRoute?: boolean },
): readonly SessionTimeline[] {
  const platform = options.platform ?? process.platform;
  const groups = new Map<string, PolicyReplayTrajectoryRow[]>();
  for (const row of rows) {
    const key = `${row.hostKind}\0${row.projectDir}\0${row.sessionId}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const timelines: SessionTimeline[] = [];
  for (const group of groups.values()) {
    const ordered = [...group].sort((left, right) => left.createdAt === right.createdAt ? left.id - right.id : left.createdAt.localeCompare(right.createdAt));
    const [first] = ordered;
    if (first === undefined) continue;
    const calls: ReplayTimelineCall[] = [];
    for (const [index, row] of ordered.entries()) {
      const call = replayCall({ rows: ordered, row, sequence: index + 1, policy, toolSemantics: options.toolSemantics, platform, neededFactIds: options.neededFactIds, ...(options.allowNonAdmittedRoute === true ? { allowNonAdmittedRoute: true } : {}) });
      if (typeof call === 'string') options.onSkipped?.(call);
      else calls.push(call);
    }
    if (!calls.length) continue;
    timelines.push({
      sessionId: first.sessionId,
      calls,
      ...(options.sourceToolCallId !== undefined && ordered.some((row) => row.id === options.sourceToolCallId) ? { budgetExclusionReason: 'source_case_session' as const } : {}),
    });
  }
  return timelines.sort((left, right) => left.sessionId.localeCompare(right.sessionId));
}

/** One-call convenience composition used by the CLI; the DB close happens before evaluation. */
export function readPolicyReplaySessionTimelines(
  workspaceDir: string,
  policy: RulePolicyV2,
  options: { readonly since?: string; readonly platform?: string; readonly sourceToolCallId?: number } = {},
): { readonly timelines: readonly SessionTimeline[]; readonly skippedUnscopedRows: number; readonly skippedRoutes: Record<string, number> } {
  const semantics = resolveWorkspaceHostToolSemantics(workspaceDir);
  if (!semantics.ok) throw new Error(`replay_tool_semantics_unavailable:${semantics.reason}`);
  const rows = readPolicyReplayTrajectoryRows(workspaceDir, options);
  const skippedRoutes: Record<string, number> = {};
  return {
    timelines: buildPolicyReplaySessionTimelines(rows.rows, policy, { toolSemantics: semantics.registry, onSkipped: reason => { skippedRoutes[reason] = (skippedRoutes[reason] ?? 0) + 1; }, ...(options.platform === undefined ? {} : { platform: options.platform }), ...(options.sourceToolCallId === undefined ? {} : { sourceToolCallId: options.sourceToolCallId }) }),
    skippedRoutes,
    skippedUnscopedRows: rows.skippedUnscopedRows,
  };
}

/**
 * Reconstruct a source-case decision point from already-read rows (V15). Facts that
 * cannot be proven remain unknown inside the returned case; no field is inferred.
 */
export function replayNativeDecisionPointFromRows(args: {
  readonly rows: readonly PolicyReplayTrajectoryRow[];
  readonly toolCallId: number;
  readonly policy: RulePolicyV2;
  readonly options: { readonly toolSemantics: ToolSemanticRegistry; readonly platform?: string; readonly neededFactIds?: ReadonlySet<FactId>; readonly allowNonAdmittedRoute?: boolean };
}): ReplayTimelineCall | null {
  const { rows, toolCallId, policy, options } = args;
  const row = rows.find((candidate) => candidate.id === toolCallId);
  if (row === undefined) return null;
  const sessionRows = rows.filter((candidate) => candidate.sessionId === row.sessionId && candidate.projectDir === row.projectDir && candidate.hostKind === row.hostKind);
  const ordered = [...sessionRows].sort((left, right) => left.createdAt === right.createdAt ? left.id - right.id : left.createdAt.localeCompare(right.createdAt));
  const sequence = ordered.findIndex((candidate) => candidate.id === row.id) + 1;
  const call = replayCall({ rows: ordered, row, sequence, policy, toolSemantics: options.toolSemantics, platform: options.platform ?? process.platform, ...(options.allowNonAdmittedRoute === true ? { allowNonAdmittedRoute: true } : {}), ...(options.neededFactIds === undefined ? {} : { neededFactIds: options.neededFactIds }) });
  return typeof call === 'string' ? null : call;
}

export function reconstructPolicySourceCaseFromRows(args:Parameters<typeof replayNativeDecisionPointFromRows>[0]):
  ReturnType<typeof reconstructSourcePolicyTestCase> | null {
  const call=replayNativeDecisionPointFromRows(args);
  if(call===null)return null;
  const {toolCallId}=args;
  return reconstructSourcePolicyTestCase({
    id: `source-${toolCallId}`,
    description: `Reconstructed decision point from trajectory tool call ${toolCallId}`,
    facts: call.facts,
  });
}
