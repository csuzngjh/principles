import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SqliteActivationSafetyStore,
  SqliteConnection,
  computeArtifactDigest,
  evaluateRuleCodeSafetyCircuit,
  initialRuleCodeSafetyCircuitState,
  mapPiArtifactRow,
  type PiArtifactRow,
  type RuleCodeSafetyCircuitState,
  type RuleCodeSafetyTripReason,
} from '@principles/core/runtime';
import type { CanonicalKind } from '@principles/core/runtime/internalization/rule-context-v2';

const SAFETY_CIRCUIT_POLICY_VERSION = 'rule-policy-circuit-v1';

/**
 * Durable circuit state lives beside the other workspace runtime state.
 *
 * Codex spawns one `pd-hook.js` subprocess per hook event (see
 * `packages/codex-adapter/src/host-adapter.ts`), so an in-memory map can never
 * accumulate `consecutiveErrors` or the blocking window: every process starts
 * from the initial state and `three_consecutive_errors` /
 * `broad_consecutive_blocking` would be unreachable in production. The file is
 * the cross-process source of truth; the in-process cache only avoids
 * rewriting identical state.
 */
const CIRCUIT_STATE_FILE = 'rule-policy-safety-circuit.json';
const MAX_PERSISTED_ACTIVATIONS = 64;

/**
 * Command-position recognition of the protected PD recovery capabilities.
 *
 * The previous implementation tested the whole command string, so any argument,
 * quoted string or comment containing `pd status` (for example
 * `printf 'pd status'; npm test`) counted as a recovery invocation. Matching a
 * legitimate block then isolated the activation and forced the call fail-open,
 * silently disabling the rule.
 */
const PROTECTED_SUBCOMMANDS: readonly (readonly string[])[] = [
  ['status'],
  ['activation', 'deactivate'],
  ['activation', 'emergency-pause'],
  ['review'],
];
/** Wrappers that still run the following token as the command. */
const COMMAND_WRAPPERS: readonly string[] = ['sudo', 'command', 'env', 'nohup', 'time', 'exec'];
const PD_EXECUTABLE = /^pd(?:\.(?:cmd|exe|bat|ps1))?$/i;

export interface ObserveRulePolicySafetyInput {
  workspaceDir: string;
  activationId: string;
  artifactId: string;
  ruleId: string;
  appliesTo: readonly string[];
  canonicalKind: CanonicalKind;
  toolName: string;
  params: Record<string, unknown>;
  decision: 'allow' | 'block' | 'error';
  matched: boolean;
  healthFailure?: 'load' | 'compatibility' | 'context' | 'invalid_result' | 'timeout' | 'exception';
  now?: () => string;
}

export interface ObserveRulePolicySafetyResult {
  tripped: boolean;
  tripReason?: RuleCodeSafetyTripReason;
  isolated?: boolean;
  isolationError?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isArtifactRowForDigest(value: unknown): value is PiArtifactRow {
  if (!isRecord(value)) return false;
  const requiredStrings = [
    'artifact_id',
    'artifact_kind',
    'source_task_id',
    'lineage_artifact_ids',
    'validation_status',
    'content_json',
    'created_at',
    'updated_at',
  ] as const;
  for (const key of requiredStrings) {
    if (!Object.hasOwn(value, key) || typeof value[key] !== 'string') return false;
  }
  for (const key of ['source_principle_id', 'source_rule_id'] as const) {
    if (Object.hasOwn(value, key) && value[key] !== null && typeof value[key] !== 'string') return false;
  }
  const lineageRaw = value.lineage_artifact_ids;
  if (typeof lineageRaw !== 'string') return false;
  try {
    const lineage: unknown = JSON.parse(lineageRaw);
    return Array.isArray(lineage) && lineage.every((item) => typeof item === 'string');
  } catch {
    return false;
  }
}

function readCommandText(params: Record<string, unknown>): string {
  if (Object.hasOwn(params, 'command') && typeof params.command === 'string') return params.command;
  if (Object.hasOwn(params, 'cmd') && typeof params.cmd === 'string') return params.cmd;
  if (Object.hasOwn(params, 'args')) {
    const { args } = params;
    if (typeof args === 'string') return args;
    if (Array.isArray(args) && args.every((item) => typeof item === 'string')) return args.join(' ');
  }
  if (Object.hasOwn(params, 'code') && typeof params.code === 'string') return params.code;
  return '';
}

/**
 * Split a shell command into its command-position segments. Separators inside
 * quotes are literal, and the quotes themselves are dropped, so a quoted string
 * can never become a command position.
 */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] as string;
    if (quote !== null) {
      if (char === '\\' && quote === '"') {
        index += 1;
        current += command[index] ?? '';
        continue;
      }
      if (char === quote) { quote = null; continue; }
      current += char;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '\\') {
      index += 1;
      current += command[index] ?? '';
      continue;
    }
    if (char === ';' || char === '&' || char === '|' || char === '\n' || char === '\r') {
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments;
}

function tokenizeSegment(segment: string): string[] {
  return segment.split(/\s+/).filter((token) => token.length > 0);
}

function isEnvironmentAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isProtectedPdInvocation(tokens: readonly string[]): boolean {
  let index = 0;
  while (index < tokens.length && isEnvironmentAssignment(tokens[index] as string)) index += 1;
  while (index < tokens.length && COMMAND_WRAPPERS.includes((tokens[index] as string).toLowerCase())) index += 1;
  const executable = tokens[index];
  if (executable === undefined) return false;
  const base = executable.split(/[\\/]/).pop() ?? executable;
  if (!PD_EXECUTABLE.test(base)) return false;
  const rest = tokens.slice(index + 1).map((token) => token.toLowerCase());
  return PROTECTED_SUBCOMMANDS.some((subcommand) =>
    subcommand.every((expected, offset) => rest[offset] === expected));
}

/** True only when a segment really invokes a protected PD recovery capability. */
export function isProtectedRecoveryCommand(command: string): boolean {
  if (command.trim().length === 0) return false;
  return splitCommandSegments(command).some((segment) => isProtectedPdInvocation(tokenizeSegment(segment)));
}

function circuitStatePath(workspaceDir: string): string {
  return path.join(workspaceDir, '.state', CIRCUIT_STATE_FILE);
}

function sanitizeState(value: unknown): RuleCodeSafetyCircuitState | null {
  if (!isRecord(value)) return null;
  const { consecutiveErrors, consecutiveBlocks, latestEligible } = value;
  if (typeof consecutiveErrors !== 'number' || !Number.isSafeInteger(consecutiveErrors) || consecutiveErrors < 0) return null;
  if (!Array.isArray(consecutiveBlocks) || !Array.isArray(latestEligible)) return null;
  const blocks: { toolName: string }[] = [];
  for (const entry of consecutiveBlocks) {
    if (!isRecord(entry) || typeof entry.toolName !== 'string') return null;
    blocks.push({ toolName: entry.toolName });
  }
  const eligible: { blocked: boolean; outsideApprovedScope: boolean }[] = [];
  for (const entry of latestEligible) {
    if (!isRecord(entry) || typeof entry.blocked !== 'boolean' || typeof entry.outsideApprovedScope !== 'boolean') return null;
    eligible.push({ blocked: entry.blocked, outsideApprovedScope: entry.outsideApprovedScope });
  }
  return { consecutiveErrors, consecutiveBlocks: blocks, latestEligible: eligible };
}

function isTripRelevant(state: RuleCodeSafetyCircuitState): boolean {
  return state.consecutiveErrors > 0
    || state.consecutiveBlocks.length > 0
    || state.latestEligible.some((entry) => entry.blocked);
}

function readPersistedStates(workspaceDir: string): Record<string, RuleCodeSafetyCircuitState> {
  let raw: string;
  try {
    raw = fs.readFileSync(circuitStatePath(workspaceDir), 'utf8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  if (!isRecord(parsed) || !isRecord(parsed.states)) return {};
  const states: Record<string, RuleCodeSafetyCircuitState> = {};
  for (const [activationId, value] of Object.entries(parsed.states)) {
    const state = sanitizeState(value);
    if (state !== null) states[activationId] = state;
  }
  return states;
}

function writePersistedStates(workspaceDir: string, states: Record<string, RuleCodeSafetyCircuitState>): void {
  const file = circuitStatePath(workspaceDir);
  const entries = Object.entries(states).slice(-MAX_PERSISTED_ACTIVATIONS);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, states: Object.fromEntries(entries) }), 'utf8');
    fs.renameSync(temporary, file);
  } catch {
    // Persisting is best effort: a missing state file only resets the window,
    // and the circuit stays fail-open either way.
  }
}

/** Last state this process persisted, used only to skip redundant writes. */
const processWriteCache = new Map<string, string>();

async function isolateTrippedActivation(params: {
  workspaceDir: string;
  activationId: string;
  tripReason: RuleCodeSafetyTripReason;
  decidedAt: string;
}): Promise<{ isolated: true } | { isolated: false; error: string }> {
  const { workspaceDir, activationId, tripReason, decidedAt } = params;
  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({ bootstrapIfMissing: false, workspaceDir, readonly: false });
    const row: unknown = connection.getDb().prepare(`
      SELECT a.artifact_id, a.activation_id, c.version,
             p.artifact_kind, p.source_task_id, p.source_principle_id, p.source_rule_id,
             p.lineage_artifact_ids, p.validation_status, p.content_json, p.created_at, p.updated_at
      FROM activations a
      JOIN pi_artifacts p ON p.artifact_id = a.artifact_id
      JOIN activation_control_states c ON c.activation_id = a.activation_id
      WHERE a.activation_id = ? AND a.deactivated_at IS NULL
    `).get(activationId);
    if (!isRecord(row) || !isArtifactRowForDigest(row)) {
      return { isolated: false, error: 'circuit_breaker_activation_facts_invalid' };
    }
    const version = Object.hasOwn(row, 'version') ? row.version : undefined;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      return { isolated: false, error: 'circuit_breaker_control_version_invalid' };
    }
    const artifactDigest = computeArtifactDigest(mapPiArtifactRow(row));
    await new SqliteActivationSafetyStore(connection).safetyIsolate({
      decisionId: `decision-${randomUUID()}`,
      subject: {
        kind: 'activation',
        activationId,
        artifactId: row.artifact_id,
        artifactDigest,
      },
      decision: 'safety_isolate',
      principal: { kind: 'system_safety', policyVersion: SAFETY_CIRCUIT_POLICY_VERSION },
      authentication: { method: 'system' },
      reasonCode: tripReason,
      note: 'Automatic fail-open isolation protected host liveness.',
      evidenceSnapshotId: null,
      decidedAt,
    }, version);
    return { isolated: true };
  } catch (error: unknown) {
    return {
      isolated: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      connection?.close();
    } catch {
      // Closing a failed connection must not replace the isolation outcome.
    }
  }
}

/**
 * Shared safety circuit breaker for live RulePolicyV2 activations across all hosts.
 * Uses @principles/core's circuit evaluation logic and persists durable safety
 * isolation through SqliteActivationSafetyStore.safetyIsolate.
 *
 * State is keyed by workspace + activation and persisted so the thresholds
 * survive the per-event Codex hook subprocess boundary.
 */
export async function observeRulePolicySafety(
  input: ObserveRulePolicySafetyInput,
): Promise<ObserveRulePolicySafetyResult> {
  const states = readPersistedStates(input.workspaceDir);
  const current = states[input.activationId] ?? initialRuleCodeSafetyCircuitState();
  const hasValidScope = input.appliesTo.length > 0;
  const command = readCommandText(input.params);
  const protectedCapabilityMatched = input.matched && isProtectedRecoveryCommand(command);
  const outsideApprovedScope = input.matched && hasValidScope && !input.appliesTo.includes(input.canonicalKind);
  const healthFailure = input.healthFailure ?? (hasValidScope ? undefined : 'compatibility');

  const evaluated = evaluateRuleCodeSafetyCircuit(current, {
    toolName: input.toolName,
    decision: input.decision,
    outsideApprovedScope,
    protectedCapabilityMatched,
    ...(healthFailure !== undefined ? { healthFailure } : {}),
  });

  const cacheKey = `${input.workspaceDir}\0${input.activationId}`;
  const nextStates = { ...states };
  if (evaluated.trip === null && !isTripRelevant(evaluated.state)) {
    delete nextStates[input.activationId];
  } else {
    nextStates[input.activationId] = evaluated.state;
  }
  const serialized = JSON.stringify(nextStates);
  if (processWriteCache.get(cacheKey) !== serialized) {
    writePersistedStates(input.workspaceDir, nextStates);
    processWriteCache.set(cacheKey, serialized);
  }

  if (!evaluated.trip) {
    return { tripped: false };
  }

  const decidedAt = input.now?.() ?? new Date().toISOString();
  const isolation = await isolateTrippedActivation({
    workspaceDir: input.workspaceDir,
    activationId: input.activationId,
    tripReason: evaluated.trip,
    decidedAt,
  });
  if (isolation.isolated) {
    const afterIsolation = { ...nextStates };
    delete afterIsolation[input.activationId];
    writePersistedStates(input.workspaceDir, afterIsolation);
    processWriteCache.set(cacheKey, JSON.stringify(afterIsolation));
    return { tripped: true, tripReason: evaluated.trip, isolated: true };
  }
  return {
    tripped: true,
    tripReason: evaluated.trip,
    isolated: false,
    isolationError: isolation.error,
  };
}

export function resetRulePolicySafetyCircuitsForTests(): void {
  processWriteCache.clear();
}
