/**
 * Session-wide write-target lower bound (Requirements 1.1-1.4, 1.6).
 *
 * `computeSessionWriteTargets` is pure computation over an injected row reader:
 * it holds no database connection. Hosts supply a reader (Codex/WorkBuddy:
 * `createWorkspaceSessionWriteRowReader`; OpenClaw: task 3.8).
 *
 * The result is a LOWER BOUND on distinct non-exempt write targets. Anything
 * whose directory cannot be proven (basename-only `<path:...>` targets,
 * truncated patch headers, out-of-project paths, synthetic labels) is dropped,
 * never counted and never treated as an exemption, so the bound can only be low.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SessionWriteTargets } from '@principles/core/runtime/internalization/rule-context-v2';
import {
  extractFileHeaderPatchTargets,
  extractFilePathFromParams,
} from '@principles/core/runtime/internalization/rule-host-input-builder';
import { matchesAnyPrefix, toPolicyPathKey } from '@principles/core/runtime/internalization/rule-policy-paths';
import type { ToolSemanticRegistry } from '@principles/core/runtime';
import { defaultExemptPrefixes } from './rule-policy-host-defaults.js';
import { realPathForPolicyTarget } from './rule-policy-paths-fs.js';
import { readWorkspaceSessionWriteRowsBefore } from './workspace-behavior-evidence.js';

const MAX_REASON_LENGTH = 300;
const TRUNCATION_MARKER = '___TRUNCATED___';
const VALID_RULE_TOOL_OUTCOMES = new Set(['success', 'failure', 'blocked', 'unknown']);

export interface SessionWriteRow {
  id: number;
  toolName: string;
  outcome: string;
  paramsJson: string;
}

/**
 * Injected read-only row reader. Returns every row of `sessionId` strictly
 * before `beforeKey` whose tool name satisfies `isWriteTool`, oldest first, with
 * NO window limit. Host scoping (project_dir, host attribution, excluding the
 * current call) lives inside the reader. `beforeKey` is host-defined: an ISO
 * created_at cutoff for Codex/WorkBuddy, a tool_calls.id upper bound for OpenClaw.
 */
export type ReadSessionWriteRows = (
  sessionId: string,
  beforeKey: string | number,
  isWriteTool: (toolName: string) => boolean,
) => readonly SessionWriteRow[];

export interface SessionWriteTargetQuery {
  readSessionWriteRows: ReadSessionWriteRows;
  sessionId: string;
  beforeKey: string | number;
  /** Raw targets of the current call (absolute or project-relative, un-sanitized). */
  currentTargets: readonly string[];
  /** Exempt prefixes as policy keys (project-relative, '/' separated). */
  exemptPrefixes: readonly string[];
  toolSemantics: ToolSemanticRegistry;
  /** Absolute project root that history keys are relative to. */
  projectRoot: string;
  /** Path key platform; defaults to `process.platform`. */
  platform?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSessionWriteRow(value: unknown): value is SessionWriteRow {
  return isRecord(value) && typeof value.id === 'number' && typeof value.toolName === 'string'
    && typeof value.outcome === 'string' && typeof value.paramsJson === 'string';
}

/** Project-relative policy key, or null when the target's directory cannot be proven. */
interface ProvableKeyScope {
  readonly projectRoot: string;
  readonly platform: string;
  readonly realProjectRoot: string | null;
}

function provableKey(target: unknown, scope: ProvableKeyScope): string | null {
  const { projectRoot, platform, realProjectRoot } = scope;
  if (typeof target !== 'string' || target.length === 0) return null;
  if (target.includes(TRUNCATION_MARKER)) return null;
  // Redaction / synthetic labels: <path:basename>, <tool:name>.
  if (target.startsWith('<') && target.endsWith('>')) return null;
  // Drive-relative (`C:foo`) has no provable directory.
  if (/^[A-Za-z]:(?![\\/])/.test(target)) return null;
  const absolute = /^(?:[A-Za-z]:[\\/]|[\\/])/.test(target);
  const key = toPolicyPathKey(absolute ? target : `${projectRoot}/${target}`, projectRoot, platform);
  // '' is the project root itself, not a file.
  if (key === null || key === '') return null;
  if (realProjectRoot === null) return key;
  // When the project root exists on this host filesystem, resolve symlinks/junctions
  // so two aliases to one physical file never inflate lowerBound above the real count.
  const realTarget = realPathForPolicyTarget(path.resolve(projectRoot, ...key.split('/')));
  if (!realTarget.ok) return null;
  const realKey = toPolicyPathKey(realTarget.path, realProjectRoot, platform);
  return realKey === null || realKey === '' ? null : realKey;
}

function normalizeExemptPrefixes(prefixes: readonly string[], platform: string): string[] {
  return prefixes.map((prefix) => {
    const slashed = prefix.replace(/\\/g, '/');
    return platform === 'win32' ? slashed.toLowerCase() : slashed;
  });
}

function writeParamsTargets(toolName: string, params: Record<string, unknown>, registry: ToolSemanticRegistry): readonly string[] {
  if (registry.resolveWritePayloadFormat(toolName) === 'file-header-patch') {
    return extractFileHeaderPatchTargets(params) ?? [];
  }
  const single = extractFilePathFromParams(params, { isWriteTool: true, toolName, canonicalKind: 'write' });
  return single === null ? [] : [single];
}

function historyTargets(row: SessionWriteRow, registry: ToolSemanticRegistry): readonly string[] {
  const params: unknown = JSON.parse(row.paramsJson);
  if (!isRecord(params)) throw new Error(`session_write_row_params_not_object:${row.id}`);
  return writeParamsTargets(row.toolName, params, registry);
}

/**
 * Policy keys of the write targets of ONE history call whose directory can be
 * proven (same extraction and proof rules as the session lower bound, but with
 * no exemption filtering: the `history` fact shows what was touched). A target
 * that cannot be proven is omitted, never guessed. Non-write tools have none.
 */
export function provableWriteTargetKeys(
  toolName: string,
  params: Record<string, unknown>,
  scope: { registry: ToolSemanticRegistry; projectRoot: string; platform?: string },
): readonly string[] {
  const { registry, projectRoot } = scope;
  const platform = scope.platform ?? process.platform;
  if (registry.resolve(toolName) !== 'write') return [];
  let realProjectRoot: string | null = null;
  if (platform === process.platform && path.isAbsolute(projectRoot) && fs.existsSync(projectRoot)) {
    const resolvedRoot = realPathForPolicyTarget(path.resolve(projectRoot));
    if (resolvedRoot.ok) realProjectRoot = resolvedRoot.path;
  }
  const keys = new Set<string>();
  for (const target of writeParamsTargets(toolName, params, registry)) {
    const key = provableKey(target, { projectRoot, platform, realProjectRoot });
    if (key !== null) keys.add(key);
  }
  return [...keys];
}

function unavailableReason(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `session_write_targets_failed:${detail}`.slice(0, MAX_REASON_LENGTH);
}

export function computeSessionWriteTargets(query: SessionWriteTargetQuery): SessionWriteTargets {
  try {
    const platform = query.platform ?? process.platform;
    const registry = query.toolSemantics;
    const exempt = normalizeExemptPrefixes(query.exemptPrefixes, platform);
    let realProjectRoot: string | null = null;
    if (platform === process.platform && path.isAbsolute(query.projectRoot) && fs.existsSync(query.projectRoot)) {
      const resolvedRoot = realPathForPolicyTarget(path.resolve(query.projectRoot));
      if (!resolvedRoot.ok) throw new Error('session_write_project_root_unresolvable');
      realProjectRoot = resolvedRoot.path;
    }
    const keys = new Set<string>();
    const add = (target: unknown): void => {
      const key = provableKey(target, { projectRoot: query.projectRoot, platform, realProjectRoot });
      if (key !== null && !matchesAnyPrefix(key, exempt)) keys.add(key);
    };

    const rows = query.readSessionWriteRows(
      query.sessionId,
      query.beforeKey,
      (toolName) => registry.resolve(toolName) === 'write',
    );
    if (!Array.isArray(rows)) throw new Error('session_write_rows_not_array');
    const untrustedRows: readonly unknown[] = rows;
    for (const row of untrustedRows) {
      if (!isSessionWriteRow(row)) throw new Error('session_write_row_malformed');
      if (!VALID_RULE_TOOL_OUTCOMES.has(row.outcome)) {
        throw new Error(`session_write_row_invalid_outcome:${row.id}`);
      }
      if (row.outcome === 'blocked') continue;
      if (registry.resolve(row.toolName) !== 'write') continue;
      for (const target of historyTargets(row, registry)) add(target);
    }
    for (const target of query.currentTargets) add(target);
    return { status: 'available', lowerBound: keys.size, includesCurrent: true };
  } catch (error: unknown) {
    return { status: 'unavailable', reason: unavailableReason(error) };
  }
}

export interface WorkspaceSessionWriteRowReaderOptions {
  /** Exact stored `project_dir` scope (Codex cwd / WorkBuddy payload cwd). */
  projectDir: string;
  /** Host stamp the rows must carry (`tool_calls.host_kind`). */
  hostKind: string;
  /** Current call's host-authoritative tool_use_id, excluded even on timestamp ties. */
  excludeToolUseId: string;
}

/**
 * Reader for Codex / WorkBuddy: wraps the trajectory database of the governance
 * workspace. `beforeKey` must be the ISO created_at cutoff captured at PreToolUse.
 */
export function createWorkspaceSessionWriteRowReader(
  workspaceDir: string,
  options: WorkspaceSessionWriteRowReaderOptions,
): ReadSessionWriteRows {
  return (sessionId, beforeKey, isWriteTool) => {
    if (typeof beforeKey !== 'string') throw new Error('history_cutoff_invalid');
    return readWorkspaceSessionWriteRowsBefore(workspaceDir, {
      sessionId,
      projectDir: options.projectDir,
      hostKind: options.hostKind,
      beforeCreatedAt: beforeKey,
      excludeToolUseId: options.excludeToolUseId,
      isWriteTool,
    });
  };
}

/** Structured unavailable result: whitespace-normalized, capped like every other reason. */
export function unavailableSessionWriteTargets(reason: string): SessionWriteTargets {
  return { status: 'unavailable', reason: reason.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_LENGTH) || 'session_write_targets_unavailable' };
}

export interface CurrentWriteRequest {
  toolName: string;
  targetPath: string;
  rawPayload: unknown;
}

function rawToolParams(rawPayload: unknown): Record<string, unknown> | null {
  if (!isRecord(rawPayload) || !isRecord(rawPayload.toolInput)) return null;
  return isRecord(rawPayload.toolInput.params) ? rawPayload.toolInput.params : null;
}

/**
 * Raw targets the CURRENT call will write: none unless it is a write tool, the
 * patch file headers for a `file-header-patch` tool, otherwise the request's
 * target path. Every host feeds this to `computeSessionWriteTargets` so the
 * current call is counted the same way everywhere.
 */
export function currentWriteTargetsOf(request: CurrentWriteRequest, registry: ToolSemanticRegistry): readonly string[] {
  if (registry.resolve(request.toolName) !== 'write') return [];
  if (registry.resolveWritePayloadFormat(request.toolName) === 'file-header-patch') {
    const params = rawToolParams(request.rawPayload);
    const headers = params === null ? undefined : extractFileHeaderPatchTargets(params);
    if (headers !== undefined && headers.length > 0) return headers;
  }
  return [request.targetPath];
}

export interface WorkspaceSessionWriteTargetsInput {
  workspaceDir: string;
  projectDir: string;
  hostKind: 'codex' | 'workbuddy';
  sessionId: string;
  /** Pre-event cutoff captured at PreToolUse. */
  cutoffAt: Date;
  currentToolUseId: string;
  request: CurrentWriteRequest;
  toolSemantics: ToolSemanticRegistry;
}

/**
 * Codex / WorkBuddy entry point: session-wide write-target lower bound from the
 * governance workspace's trajectory database. Never throws; any failure is a
 * structured `unavailable` (the caller keeps its own history verdict).
 */
export function resolveWorkspaceSessionWriteTargets(input: WorkspaceSessionWriteTargetsInput): SessionWriteTargets {
  try {
    return computeSessionWriteTargets({
      readSessionWriteRows: createWorkspaceSessionWriteRowReader(input.workspaceDir, {
        projectDir: input.projectDir,
        hostKind: input.hostKind,
        excludeToolUseId: input.currentToolUseId,
      }),
      sessionId: input.sessionId,
      beforeKey: input.cutoffAt.toISOString(),
      currentTargets: currentWriteTargetsOf(input.request, input.toolSemantics),
      exemptPrefixes: defaultExemptPrefixes(input.hostKind),
      toolSemantics: input.toolSemantics,
      projectRoot: input.projectDir,
    });
  } catch (error: unknown) {
    return { status: 'unavailable', reason: unavailableReason(error) };
  }
}
