import * as path from 'node:path';
import type Database from 'better-sqlite3';
import { SqliteConnection, SqliteActivationStateStore, SqlitePIArtifactStore, buildRuleHostAction, buildToolSemanticRegistry, filterPromptActivations, resolvePrincipleFromArtifact, type ToolSemanticRegistry } from '@principles/core/runtime';
import { readLedgerState } from '@principles/core/principle-tree-ledger';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { computeDeclarationCrossCheck, type CredibilityToolCall, type DeclarationCrossCheck, type ModeDeclarationV2, type PrincipleCrossCheckResult, type PrincipleCrossCheckStatus, type PrincipleReference } from '@principles/core/runtime/internalization/rule-policy-modes';
import { openSqliteDatabase } from './workspace-database.js';
import { resolveWorkspaceHostToolSemantics } from './host-tool-semantic-resolver.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type CrossCheckRead =
  | { ok: true; crossCheck: DeclarationCrossCheck | null }
  | { ok: false; refusal: { status: 'refused'; reason: 'cross_check_unavailable'; detail: string; nextAction: string } };

function baselineToolSemantics(): ToolSemanticRegistry {
  const built = buildToolSemanticRegistry();
  if (!built.ok) throw new Error(`baseline tool semantic registry failed to build: ${built.errors.join('; ')}`);
  return built.registry;
}

/**
 * Registry used only to interpret rows the trajectory proves happened. Workspace
 * host declarations are preferred; the core baseline is a conservative fallback
 * for generic host-neutral names. Unknown host-specific names then resolve to
 * `other` and simply cannot corroborate evidence (never overcredit).
 */
function credibilityToolSemantics(workspace: string): ToolSemanticRegistry {
  try {
    const resolved = resolveWorkspaceHostToolSemantics(workspace);
    if (resolved.ok) return resolved.registry;
  } catch {
    // Fall through to the baseline: classification failure must not invent a host.
  }
  return baselineToolSemantics();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTrajectoryParams(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function trajectoryCommand(params: Record<string, unknown>): string | undefined {
  if (typeof params.command === 'string') return params.command;
  if (typeof params.args === 'string') return params.args;
  if (Array.isArray(params.args) && params.args.every((value) => typeof value === 'string')) return params.args.join(' ');
  return undefined;
}

const LEDGER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DEGRADED_REASON_CHARS = 300;

function normalizePrincipleRefId(value: string): string {
  const trimmed = value.trim();
  return LEDGER_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/**
 * A principle lookup failure must not block the declaration, but it must not vanish
 * either: the reason goes to stderr (stdout keeps carrying exactly one JSON object)
 * while the result itself says `unavailable` instead of inventing `unknown_id`.
 */
function reportPrincipleCrossCheckUnavailable(reason: string): void {
  console.error(`pd mode declare: principle cross-check unavailable (${reason.replace(/\s+/g, ' ').trim().slice(0, MAX_DEGRADED_REASON_CHARS)})`);
}

/**
 * Checks referenced principles against the governance workspace's authoritative
 * principle ledger (`principles` table) and active prompt activations
 * (`activations` + `pi_artifacts` via `filterPromptActivations` /
 * `resolvePrincipleFromArtifact`). Runs for ALL 5 modes as a sibling of
 * `computeCrossCheckFromTrajectory`. Never blocks declaration: unreadable or
 * failing storage produces `{ status: 'unavailable', entries: [] }` and the
 * reason is reported on stderr.
 */
export async function computePrincipleCrossCheck(
  governanceWorkspace: string,
  principles: readonly PrincipleReference[],
): Promise<PrincipleCrossCheckResult> {
  if (principles.length === 0) return { status: 'checked', entries: [] };
  let connection: SqliteConnection | null = null;
  try {
    connection = new SqliteConnection({
      workspaceDir: governanceWorkspace,
      readonly: true,
      bootstrapIfMissing: false,
    });
    const ledgerResult = readLedgerState(path.join(governanceWorkspace, '.state'), connection);
    if (ledgerResult.availability.status === 'unreadable') {
      reportPrincipleCrossCheckUnavailable(ledgerResult.availability.problem);
      return { status: 'unavailable', entries: [] };
    }
    const ledgerStatusById = new Map<string, string>();
    for (const [id, principle] of Object.entries(ledgerResult.ledger.tree.principles)) {
      ledgerStatusById.set(normalizePrincipleRefId(id), principle.status);
    }

    const activationStore = new SqliteActivationStateStore(connection);
    const activations = filterPromptActivations(await activationStore.listPromptActivations());
    const activeIds = new Set<string>();
    if (activations.length > 0) {
      const artifactStore = new SqlitePIArtifactStore(connection);
      const artifactsById = await artifactStore.getArtifactsByIds(activations.map((a) => a.artifactId));
      for (const activation of activations) {
        const artifact = artifactsById.get(activation.artifactId);
        if (!artifact) continue;
        const resolved = resolvePrincipleFromArtifact({
          artifact_id: artifact.artifactId,
          artifact_kind: artifact.artifactKind,
          content_json: artifact.contentJson,
          validation_status: artifact.validationStatus,
          source_principle_id: artifact.sourcePrincipleId,
        }, activation);
        if (!resolved.ok) continue;
        activeIds.add(normalizePrincipleRefId(resolved.principle.principleId));
      }
    }

    const entries = principles.map((ref): { principleId: string; status: PrincipleCrossCheckStatus } => {
      const normalized = normalizePrincipleRefId(ref.principleId);
      const ledgerStatus = ledgerStatusById.get(normalized);
      if (ledgerStatus === 'active' || activeIds.has(normalized)) {
        return { principleId: ref.principleId, status: 'active_in_workspace' };
      }
      if (ledgerStatus !== undefined) {
        return { principleId: ref.principleId, status: 'inactive_in_workspace' };
      }
      return { principleId: ref.principleId, status: 'unknown_id' };
    });
    return { status: 'checked', entries };
  } catch (error: unknown) {
    // Same contract for a thrown storage/query failure: explicit `unavailable`,
    // never `unknown_id`, never a blocked declaration — and the reason is logged.
    reportPrincipleCrossCheckUnavailable(errorMessage(error));
    return { status: 'unavailable', entries: [] };
  } finally {
    connection?.close();
  }
}

/**
 * Reads this session's tool history oldest-first and converts it with the same
 * action snapshot builder used by production/replay. Malformed per-row params
 * are opaque evidence for that row only; an unreadable/corrupt history shape is
 * a structured pre-write refusal because Requirement 18 makes the score part of
 * the declaration record rather than an optional annotation.
 */
export function computeCrossCheckFromTrajectory(input: {
  governanceWorkspace: string;
  projectRoot: string;
  sessionId: string;
  hostKind: string;
  declaration: ModeDeclarationV2;
  platform: string;
}): CrossCheckRead {
  const needsInvestigate = Object.hasOwn(input.declaration.acts, 'investigate');
  const needsVerify = Object.hasOwn(input.declaration.acts, 'verify');
  if (!needsInvestigate && !needsVerify) return { ok: true, crossCheck: null };
  const unavailable = (detail: string): CrossCheckRead => ({
    ok: false,
    refusal: {
      status: 'refused',
      reason: 'cross_check_unavailable',
      detail,
      nextAction: 'Check that trajectory.db of the governance workspace has the current tool_calls schema and is readable, then declare again. Nothing was recorded.',
    },
  });

  const dbPath = resolveTrajectoryDbPath(input.governanceWorkspace);
  let db: Database.Database;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
  } catch (error) {
    return unavailable(`trajectory_db_unreadable: ${errorMessage(error)}`);
  }
  try {
    const registry = credibilityToolSemantics(input.governanceWorkspace);
    const rows = db.prepare(
      `SELECT id, tool_name, outcome, params_json
       FROM tool_calls
       WHERE session_id = ? AND project_dir = ? AND host_kind = ?
       ORDER BY created_at ASC, id ASC`,
    ).iterate(input.sessionId, input.projectRoot, input.hostKind);
    const calls: CredibilityToolCall[] = [];
    for (const row of rows) {
      if (typeof row !== 'object' || row === null) return unavailable('tool_calls row is not an object');
      const toolName: unknown = Reflect.get(row, 'tool_name');
      const outcome: unknown = Reflect.get(row, 'outcome');
      if (typeof toolName !== 'string' || typeof outcome !== 'string') return unavailable('tool_calls row lacks tool_name or outcome');
      const params = parseTrajectoryParams(Reflect.get(row, 'params_json'));
      const canonicalKind = registry.resolve(toolName);
      let action: ReturnType<typeof buildRuleHostAction>;
      try {
        action = buildRuleHostAction(toolName, params, input.projectRoot, {
          canonicalKind,
          writePayloadFormat: registry.resolveWritePayloadFormat(toolName),
          platform: input.platform,
        });
      } catch {
        action = { toolName, normalizedPath: null, targetEvidence: 'unproven', paramsSummary: {}, canonicalKind };
      }
      const accessPaths = canonicalKind === 'write'
        ? action.targetPaths
        : (canonicalKind === 'read' || canonicalKind === 'search') && action.targetEvidence === 'structured_path' && typeof action.normalizedPath === 'string'
          ? [action.normalizedPath]
          : undefined;
      calls.push({
        kind: canonicalKind,
        outcome,
        ...(canonicalKind === 'execute' ? { command: trajectoryCommand(params) } : {}),
        ...(accessPaths !== undefined ? { accessPaths } : {}),
      });
    }
    const crossCheck = computeDeclarationCrossCheck({
      declaration: input.declaration,
      calls,
      platform: input.platform,
    });
    return { ok: true, crossCheck: Object.keys(crossCheck).length === 0 ? null : crossCheck };
  } catch (error) {
    return unavailable(`tool_calls_unreadable: ${errorMessage(error)}`);
  } finally {
    db.close();
  }
}
