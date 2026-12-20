import { randomUUID } from 'node:crypto';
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
const PROTECTED_COMMAND = /\bpd\s+(?:status|activation\s+deactivate|activation\s+emergency-pause|review)\b/i;

const circuitStates = new Map<string, RuleCodeSafetyCircuitState>();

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

function stateKey(workspaceDir: string, activationId: string): string {
  return `${workspaceDir}\0${activationId}`;
}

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
 */
export async function observeRulePolicySafety(
  input: ObserveRulePolicySafetyInput,
): Promise<ObserveRulePolicySafetyResult> {
  const key = stateKey(input.workspaceDir, input.activationId);
  const current = circuitStates.get(key) ?? initialRuleCodeSafetyCircuitState();
  const hasValidScope = input.appliesTo.length > 0;
  const command = readCommandText(input.params);
  const protectedCapabilityMatched = input.matched && PROTECTED_COMMAND.test(command);
  const outsideApprovedScope = input.matched && hasValidScope && !input.appliesTo.includes(input.canonicalKind);
  const healthFailure = input.healthFailure ?? (hasValidScope ? undefined : 'compatibility');

  const evaluated = evaluateRuleCodeSafetyCircuit(current, {
    toolName: input.toolName,
    decision: input.decision,
    outsideApprovedScope,
    protectedCapabilityMatched,
    ...(healthFailure !== undefined ? { healthFailure } : {}),
  });
  circuitStates.set(key, evaluated.state);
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
    circuitStates.delete(key);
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
  circuitStates.clear();
}
