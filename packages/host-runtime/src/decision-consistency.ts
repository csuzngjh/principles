/**
 * Stateless, on-demand deterministic decision consistency evaluator and
 * diagnosis evidence helper (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.4 §4.2, §4.3).
 *
 * Design constraints:
 * - Zero new SQLite tables, zero background timers, zero 10-minute silence gate.
 * - Zero LLM calls: posture is derived deterministically from `acts` and optional `decisionBasis.readOnly`.
 * - Single shared trajectory window extraction/normalization pipeline reused by both
 *   `evaluateDecisionConsistency` and P-12 `declaration-audit-scan.ts`.
 * - Strict time isolation in `collectDecisionChainEvidenceForDiagnosis`: no hindsight leakage.
 */
import type { GovernanceHostKind, SqliteConnection, ToolSemanticRegistry } from '@principles/core/runtime';
import { classifyBashRisk, identifyRecoveryControl, type BashRiskLevel } from '@principles/core/runtime/internalization/bash-risk';
import { buildRuleHostAction } from '@principles/core/runtime/internalization/rule-host-input-builder';
import type { CommandClass } from '@principles/core/runtime/internalization/rule-policy-facts';
import {
  effectiveExemptPrefixes,
  rulePolicyCardHostFromArtifact,
  validateRulePolicyArtifactContent,
  type RulePolicyArtifactContent,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import {
  STATE_PRESETS,
  SqliteModeDeclarationStore,
  type DecisionBasisV1,
  type ModeCrossCheck,
  type ModeDeclarationV2,
  type PrincipleCrossCheckResult,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { matchesAnyPrefix } from '@principles/core/runtime/internalization/rule-policy-paths';
import { normalizedPathTargetKeys } from './fact-assembler.js';
import { resolveWorkspaceHostToolSemantics } from './host-tool-semantic-resolver.js';
import { toScopeKeys } from './mode-state-facts.js';
import { isDecisionRegistrationControlTool } from './production-policy-gate.js';
import { BUILTIN_EXEMPT_PREFIXES, defaultExemptPrefixes, rulePolicyHostCapabilities } from './rule-policy-host-defaults.js';
import { canonicalPolicyTargetPaths } from './rule-policy-paths-fs.js';
import { readPolicyReplayTrajectoryRows, type PolicyReplayTrajectoryRow } from './rule-policy-replay-evidence.js';

const WINDOW_ACTION_LIMIT = 20;
const TRAJECTORY_PAGE_SIZE = 50;
const TRAJECTORY_MAX_FETCH_PAGES = 20;
const MAX_ASSOCIATED_LINEAGES = 10;
const MISMATCH_TARGET_MAX = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MUTATING_COMMAND_CLASSES: ReadonlySet<CommandClass> = new Set([
  'vcs_commit',
  'vcs_publish',
  'vcs_rewrite',
]);
const MODE_DECLARE_SUBCOMMANDS: readonly ('declare' | 'waive' | 'show')[] = ['declare'];
const RECOVERY_CONTROL_SUBCOMMANDS: readonly ('declare' | 'waive' | 'show')[] = ['declare', 'waive', 'show'];

export type DerivedPosture = 'await_owner' | 'scoped_write' | 'read_only' | 'none';

export type ConsistencyStatus =
  | 'consistent'
  | 'mismatch'
  | 'not_applicable'
  | 'unproven_target'
  | 'trajectory_unavailable';

export type MismatchReason =
  | 'write_out_of_scope'
  | 'write_before_owner_approval'
  | 'execute_before_owner_approval'
  | 'write_in_read_only'
  | 'mutating_execute_in_read_only';

export interface MismatchDetail {
  tool: string;
  kind: string;
  target: string | null;
  createdAt: string;
  reason: MismatchReason;
}

export type RegistrationStatus = 'not_observed' | 'partial' | 'complete' | 'unavailable' | 'unlinked';

export type ChoiceEvidenceStatus = 'explicit_comparison' | 'declared_choice' | 'action_only' | 'unknown';

export interface ApplicableRuleForAction {
  ruleLineageId: string;
  artifactId: string;
  activationId: string;
  decisionId: string;
}

export interface ResolveApplicableRuleForActionInput {
  governanceDb: SqliteConnection;
  hostKind: GovernanceHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  toolCallId: string;
  recordedAt?: string;
}

export interface DecisionConsistencyResult {
  targetId: string;
  derivedPosture: DerivedPosture;
  status: ConsistencyStatus;
  mismatchDetail: MismatchDetail | null;
  hasPrincipleTension: boolean;
  windowActionCount: number;
  computedAt: string;
  /** D6 read-side derived fields (derived from STATE_PRESETS, never from mode string). */
  registration?: RegistrationStatus;
  choiceEvidence?: ChoiceEvidenceStatus;
  windowTruncated?: boolean;
  unavailableReason?: string;
}

export interface DecisionChainDeclarationInput {
  hostKind: GovernanceHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  revision: number;
  recordedAt: string;
  declaration: ModeDeclarationV2;
  crossCheck?: ModeCrossCheck | null;
}

export interface NormalizedDeclarationWindowAction {
  id: number;
  tool: string;
  kind: string;
  command: string | null;
  target: string | null;
  targetPaths: readonly string[];
  targetEvidence: string | undefined;
  bashRisk: BashRiskLevel;
  commandClasses: readonly CommandClass[];
  outcome: string;
  createdAt: string;
  exempt: boolean;
  isRecoveryControl: boolean;
  paramsParseError?: string;
}

export interface ExtractDeclarationWindowActionsInput {
  rows: readonly PolicyReplayTrajectoryRow[];
  declaration: Pick<DecisionChainDeclarationInput, 'hostKind' | 'projectWorkspacePath' | 'hostSessionId' | 'recordedAt'>;
  nextDeclarationRecordedAt?: string | null;
  registry: ToolSemanticRegistry;
  exemptPrefixes: readonly string[];
  platform?: string;
  limit?: number;
  trustedPdBinaries?: readonly string[];
}

export interface EvaluateDecisionConsistencyInput {
  workspaceDir: string;
  declaration: DecisionChainDeclarationInput;
  /** Optional pre-loaded trajectory rows (skips opening trajectory.db). */
  trajectoryRows?: readonly PolicyReplayTrajectoryRow[];
  /** Optional governance state.db connection (used to check design_gate_declarations for await_owner). */
  governanceDb?: SqliteConnection;
  /** Optional tool semantics registry (resolved from workspaceDir when omitted). */
  registry?: ToolSemanticRegistry;
  /** Strict upper bound: truncate window strictly before the next declaration's recordedAt. */
  nextDeclarationRecordedAt?: string | null;
  /** Optional strict upper bound for historical evaluation (design gate approvals and trajectory rows <= decisionPointAt). */
  decisionPointAt?: string;
  /** Optional effective scope carried forward from an earlier declaration in the same session (SPEC §3.3 #3). */
  priorEffectiveScope?: readonly string[] | null;
  /** Additional exempt prefixes from any associated live rule policy. */
  associatedRuleExemptPrefixes?: readonly string[];
  /** Trusted pd binary paths for strict recovery control recognition. */
  trustedPdBinaries?: readonly string[];
  platform?: string;
  now?: Date;
}

export type DecisionChainAttributionHintKind =
  | 'principle_absent_from_decision'
  | 'active_principles_cited'
  | 'action_commitment_divergence';

export interface DecisionChainAttributionHint {
  kind: DecisionChainAttributionHintKind;
  note: string;
  principleIds?: readonly string[];
  mismatchReason?: MismatchReason;
}

export type DecisionChainDiagnosisEvidence =
  | {
    decisionEvidenceStatus: 'no_declaration';
    hints: readonly [];
  }
  | {
    decisionEvidenceStatus: 'declared';
    declarationTargetId: string;
    recordedAt: string;
    decisionBasis: DecisionBasisV1;
    principleCrossCheck: PrincipleCrossCheckResult | null;
    /** Post-hoc consistency evaluation. Must NOT be injected into earlier decision-point host context. */
    postHocConsistency: DecisionConsistencyResult;
    hints: readonly DecisionChainAttributionHint[];
  };

export interface CollectDecisionChainEvidenceInput {
  governanceDb: SqliteConnection;
  workspaceDir: string;
  hostKind: GovernanceHostKind;
  projectWorkspacePath: string;
  hostSessionId: string;
  /** Strict upper bound: only mode declarations with recorded_at <= decisionPointAt are visible. */
  decisionPointAt: string;
  /** Optional active principle IDs to compare against decisionBasis.principles. */
  activePrincipleIds?: readonly string[];
  /** Optional pre-loaded trajectory rows (filtered to createdAt <= decisionPointAt). */
  trajectoryRows?: readonly PolicyReplayTrajectoryRow[];
  /** Optional tool semantics registry (resolved from workspaceDir when omitted). */
  registry?: ToolSemanticRegistry;
  trustedPdBinaries?: readonly string[];
  platform?: string;
  now?: Date;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTimestampMs(value: string | undefined | null): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function formatTargetId(declaration: Pick<DecisionChainDeclarationInput, 'hostKind' | 'projectWorkspacePath' | 'hostSessionId' | 'revision'>): string {
  return `${declaration.hostKind}:${declaration.projectWorkspacePath}:${declaration.hostSessionId}:${declaration.revision}`;
}

function sanitizeMismatchTarget(target: string | null): string | null {
  if (target === null) return null;
  const cleaned = target.replace(/\\/g, '/').trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > MISMATCH_TARGET_MAX ? cleaned.slice(0, MISMATCH_TARGET_MAX) : cleaned;
}

function normalizePrincipleIdLocal(id: string): string {
  const trimmed = id.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function extractCommandString(params: Readonly<Record<string, unknown>>): string | null {
  if (typeof params.command === 'string') return params.command;
  if (typeof params.args === 'string') return params.args;
  return null;
}

type ParsedParamsResult =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; reason: string };

function parseParamsSafe(paramsJson: string): ParsedParamsResult {
  try {
    const parsed: unknown = JSON.parse(paramsJson);
    if (!isPlainRecord(parsed)) {
      return { ok: false, reason: 'params_not_plain_object' };
    }
    return { ok: true, params: parsed };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'params_json_invalid' };
  }
}

/**
 * Matches a single simple `pd mode <subcommand>` call without shell chaining,
 * redirection, or command substitution. When `trustedPdBinaries` are provided,
 * trusts `identifyRecoveryControl` exclusively and returns `false` on any
 * non-match so an untrusted binary path cannot bypass via basename parsing.
 */
function isModeControlCommand(
  command: string | null,
  subcommands: readonly ('declare' | 'waive' | 'show')[],
  trustedPdBinaries?: readonly string[],
): boolean {
  if (command === null) return false;
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;

  if (trustedPdBinaries !== undefined && trustedPdBinaries.length > 0) {
    const matched = identifyRecoveryControl(trimmed, trustedPdBinaries);
    if (matched === 'mode_declare') return subcommands.includes('declare');
    if (matched === 'mode_waive') return subcommands.includes('waive');
    return false;
  }

  let rest = trimmed;
  let hasCallOperator = false;
  if (rest.startsWith('&')) {
    rest = rest.slice(1).trimStart();
    hasCallOperator = true;
  }
  if (/[;&|<>`$\r\n]/.test(rest)) return false;

  let executable: string;
  if (rest.startsWith('"')) {
    const closeIdx = rest.indexOf('"', 1);
    if (closeIdx === -1) return false;
    executable = rest.slice(1, closeIdx);
    rest = rest.slice(closeIdx + 1).trimStart();
  } else {
    if (hasCallOperator) return false;
    const match = /^(\S+)(?:\s+(.*))?$/.exec(rest);
    if (match === null) return false;
    executable = match[1] ?? '';
    rest = match[2] ?? '';
  }

  const baseName = executable.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(?:cmd|exe)$/, '') ?? '';
  if (baseName !== 'pd') return false;

  const argsMatch = /^mode\s+(declare|waive|show)(?:\s|$)/.exec(rest);
  if (argsMatch === null) return false;
  const [, sub] = argsMatch;
  return sub === 'declare' || sub === 'waive' || sub === 'show' ? subcommands.includes(sub) : false;
}

function isExcludedModeDeclareRow(input: {
  row: PolicyReplayTrajectoryRow;
  hostKind?: GovernanceHostKind;
  projectWorkspacePath: string;
  registry: ToolSemanticRegistry;
  platform: string;
  trustedPdBinaries?: readonly string[];
}): boolean {
  if (isDecisionRegistrationControlTool(input.hostKind, input.row.toolName)) return true;
  const parsedParams = parseParamsSafe(input.row.paramsJson);
  if (!parsedParams.ok) return false;
  const { params } = parsedParams;
  const canonicalKind = input.registry.resolve(input.row.toolName);
  const action = buildRuleHostAction(input.row.toolName, params, input.projectWorkspacePath, {
    canonicalKind,
    writePayloadFormat: input.registry.resolveWritePayloadFormat(input.row.toolName),
    platform: input.platform,
    ...(input.trustedPdBinaries === undefined ? {} : { trustedPdBinaries: input.trustedPdBinaries }),
  });
  const kind = action.canonicalKind ?? 'other';
  if (kind !== 'execute') return false;
  const command = extractCommandString(params);
  return action.recoveryControl === 'mode_declare'
    || isModeControlCommand(command, MODE_DECLARE_SUBCOMMANDS, input.trustedPdBinaries);
}

function readDeclarationWindowTrajectoryRows(input: {
  workspaceDir: string;
  declaration: Pick<DecisionChainDeclarationInput, 'hostKind' | 'projectWorkspacePath' | 'hostSessionId' | 'recordedAt'>;
  registry: ToolSemanticRegistry;
  platform: string;
  trustedPdBinaries?: readonly string[];
  nextDeclarationRecordedAt?: string | null;
  decisionPointAtMs?: number;
  limit: number;
}): PolicyReplayTrajectoryRow[] {
  const recordedAtMs = parseTimestampMs(input.declaration.recordedAt);
  if (recordedAtMs === null) return [];
  const hasNextBound = input.nextDeclarationRecordedAt !== undefined && input.nextDeclarationRecordedAt !== null;
  const nextRecordedAtMs = hasNextBound ? parseTimestampMs(input.nextDeclarationRecordedAt) : null;
  if (hasNextBound && nextRecordedAtMs === null) return [];

  const sinceIso = new Date(recordedAtMs).toISOString();
  const collected: PolicyReplayTrajectoryRow[] = [];
  let retainedCount = 0;
  let afterCursor: { createdAt: string; id: number } | undefined;

  for (let pageIndex = 0; pageIndex < TRAJECTORY_MAX_FETCH_PAGES; pageIndex += 1) {
    const { rows: page } = readPolicyReplayTrajectoryRows(input.workspaceDir, {
      hostKinds: [input.declaration.hostKind],
      projectDir: input.declaration.projectWorkspacePath,
      sessionId: input.declaration.hostSessionId,
      since: sinceIso,
      ...(afterCursor === undefined ? {} : { afterCursor }),
      maxRows: TRAJECTORY_PAGE_SIZE,
    });
    if (page.length === 0) break;

    for (const candidate of page) {
      const candidateMs = parseTimestampMs(candidate.createdAt);
      if (candidateMs === null) continue;
      if (input.decisionPointAtMs !== undefined && candidateMs > input.decisionPointAtMs) continue;
      if (candidateMs < recordedAtMs) continue;
      if (nextRecordedAtMs !== null && candidateMs >= nextRecordedAtMs) continue;
      collected.push(candidate);
      if (
        !isExcludedModeDeclareRow({
          row: candidate,
          hostKind: input.declaration.hostKind,
          projectWorkspacePath: input.declaration.projectWorkspacePath,
          registry: input.registry,
          platform: input.platform,
          trustedPdBinaries: input.trustedPdBinaries,
        })
      ) {
        retainedCount += 1;
      }
    }

    if (retainedCount > input.limit) break;
    if (page.length < TRAJECTORY_PAGE_SIZE) break;
    const last = page[page.length - 1];
    if (last === undefined) break;
    afterCursor = { createdAt: last.createdAt, id: last.id };
  }

  return collected;
}

/**
 * Shared window extraction and normalization helper reused by both
 * `evaluateDecisionConsistency` and P-12 `declaration-audit-scan.ts`.
 *
 * Enforces:
 * - exact `(hostKind, projectDir, sessionId)` match;
 * - numeric timestamp comparison: `createdAt >= declaration.recordedAt`;
 * - strict truncation before `nextDeclarationRecordedAt` when provided;
 * - exclusion of the triggering `pd mode declare` tool call itself;
 * - cap at `limit` (default 20) subsequent actions.
 */
export function extractDeclarationWindowActions(
  input: ExtractDeclarationWindowActionsInput,
): NormalizedDeclarationWindowAction[] {
  const platform = input.platform ?? process.platform;
  const limit = input.limit ?? WINDOW_ACTION_LIMIT;
  const { declaration, nextDeclarationRecordedAt } = input;
  const recordedAtMs = parseTimestampMs(declaration.recordedAt);
  if (recordedAtMs === null) return [];
  const hasNextBound = nextDeclarationRecordedAt !== undefined && nextDeclarationRecordedAt !== null;
  const nextRecordedAtMs = hasNextBound ? parseTimestampMs(nextDeclarationRecordedAt) : null;
  if (hasNextBound && nextRecordedAtMs === null) return [];

  const candidates = input.rows
    .flatMap((candidate) => {
      if (
        candidate.hostKind !== declaration.hostKind
        || candidate.projectDir !== declaration.projectWorkspacePath
        || candidate.sessionId !== declaration.hostSessionId
      ) {
        return [];
      }
      const candidateMs = parseTimestampMs(candidate.createdAt);
      if (candidateMs === null) return [];
      if (candidateMs < recordedAtMs) return [];
      if (nextRecordedAtMs !== null && candidateMs >= nextRecordedAtMs) return [];
      return [{ row: candidate, ms: candidateMs }];
    })
    .sort((left, right) => (
      left.ms === right.ms ? left.row.id - right.row.id : left.ms - right.ms
    ));

  const normalized: NormalizedDeclarationWindowAction[] = [];
  for (const { row } of candidates) {
    if (normalized.length >= limit) break;
    if (isDecisionRegistrationControlTool(declaration.hostKind, row.toolName)) {
      continue;
    }

    const parsedParams = parseParamsSafe(row.paramsJson);
    const params = parsedParams.ok ? parsedParams.params : {};
    const paramsParseError = parsedParams.ok ? undefined : parsedParams.reason;
    const canonicalKind = input.registry.resolve(row.toolName);
    const action = buildRuleHostAction(row.toolName, params, declaration.projectWorkspacePath, {
      canonicalKind,
      writePayloadFormat: input.registry.resolveWritePayloadFormat(row.toolName),
      platform,
      ...(input.trustedPdBinaries === undefined ? {} : { trustedPdBinaries: input.trustedPdBinaries }),
    });
    const kind = action.canonicalKind ?? 'other';
    const command = extractCommandString(params);

    if (kind === 'execute' && (action.recoveryControl === 'mode_declare' || isModeControlCommand(command, MODE_DECLARE_SUBCOMMANDS, input.trustedPdBinaries))) {
      continue;
    }

    const rawTargetKeys = action.targetPaths ?? normalizedPathTargetKeys(action.normalizedPath, action.targetEvidence, platform);
    const canonicalTargets = kind === 'write'
      ? canonicalPolicyTargetPaths(rawTargetKeys, declaration.projectWorkspacePath, platform)
      : rawTargetKeys;
    const targetKeys = canonicalTargets ?? [];
    const target = targetKeys[0] === undefined ? null : sanitizeMismatchTarget(targetKeys[0]);
    const targetEvidence = (paramsParseError !== undefined && (kind === 'write' || kind === 'execute'))
      || (kind === 'write' && canonicalTargets === undefined)
      ? 'unproven'
      : action.targetEvidence;
    const exempt = targetKeys.length > 0 && targetKeys.every((key) => matchesAnyPrefix(key, input.exemptPrefixes));
    const bashRisk = classifyBashRisk(kind === 'execute', params);
    const commandClasses = action.commandClasses ?? [];
    const isRecoveryControl = kind === 'execute' && (
      action.recoveryControl === 'mode_declare'
      || action.recoveryControl === 'mode_waive'
      || isModeControlCommand(command, RECOVERY_CONTROL_SUBCOMMANDS, input.trustedPdBinaries)
    );

    normalized.push({
      id: row.id,
      tool: row.toolName,
      kind,
      command,
      target,
      targetPaths: targetKeys,
      targetEvidence,
      bashRisk,
      commandClasses,
      outcome: row.outcome,
      createdAt: row.createdAt,
      exempt,
      isRecoveryControl,
      ...(paramsParseError === undefined ? {} : { paramsParseError }),
    });
  }

  return normalized;
}

function derivePosture(declaration: ModeDeclarationV2, hasPriorEffectiveScope = false): DerivedPosture {
  if (Object.hasOwn(declaration.acts, 'escalate')) return 'await_owner';
  if (Object.hasOwn(declaration.acts, 'scope')) return 'scoped_write';
  if (declaration.decisionBasis.readOnly === true) return 'read_only';
  if (hasPriorEffectiveScope) return 'scoped_write';
  return 'none';
}

function deriveRegistrationStatus(declaration: ModeDeclarationV2): RegistrationStatus {
  const presentActs = new Set(Object.keys(declaration.acts));
  if (presentActs.size === 0) return 'not_observed';
  const presetList = Object.values(STATE_PRESETS);
  for (const preset of presetList) {
    if (preset.acts.length > 0 && preset.acts.every((actId) => presentActs.has(actId))) {
      return 'complete';
    }
  }
  return 'partial';
}

function deriveChoiceEvidenceStatus(
  declaration: ModeDeclarationV2,
  hasTaskAction: boolean,
): ChoiceEvidenceStatus {
  if (Object.hasOwn(declaration.acts, 'weigh')) return 'explicit_comparison';
  if (declaration.decisionBasis.rationale.trim().length > 0) return 'declared_choice';
  if (hasTaskAction) return 'action_only';
  return 'unknown';
}

/**
 * Resolves the exact, unambiguous live RulePolicy decision matching a specific
 * physical `toolCallId`. Never falls back to an unrelated pre-declaration decision.
 */
export function resolveApplicableRuleForAction(
  input: ResolveApplicableRuleForActionInput,
): ApplicableRuleForAction | null {
  if (typeof input.toolCallId !== 'string' || input.toolCallId.trim().length === 0) return null;
  const recordedAtMs = input.recordedAt === undefined ? null : parseTimestampMs(input.recordedAt);
  const rows: unknown[] = input.governanceDb.getDb().prepare(`
    SELECT decision_id, rule_lineage_id, artifact_id, activation_id, decided_at
    FROM policy_decisions
    WHERE host_kind = ?
      AND project_workspace_path = ?
      AND host_session_id = ?
      AND tool_call_id = ?
      AND mode = 'live'
    LIMIT 2
  `).all(
    input.hostKind,
    input.projectWorkspacePath,
    input.hostSessionId,
    input.toolCallId,
  );
  const matching: ApplicableRuleForAction[] = [];
  for (const row of rows) {
    if (!isPlainRecord(row)) continue;
    if (
      typeof row.decision_id !== 'string'
      || typeof row.rule_lineage_id !== 'string'
      || typeof row.artifact_id !== 'string'
      || typeof row.activation_id !== 'string'
    ) {
      continue;
    }
    if (recordedAtMs !== null) {
      const decidedAtMs = typeof row.decided_at === 'string' ? parseTimestampMs(row.decided_at) : null;
      if (decidedAtMs === null || decidedAtMs > recordedAtMs) continue;
    }
    matching.push({
      decisionId: row.decision_id,
      ruleLineageId: row.rule_lineage_id,
      artifactId: row.artifact_id,
      activationId: row.activation_id,
    });
  }
  return matching.length === 1 ? (matching[0] ?? null) : null;
}

function computeHasPrincipleTension(basis: DecisionBasisV1): boolean {
  return basis.principles.some((entry) => entry.overridden === true)
    || (basis.conflictResolution !== undefined && basis.conflictResolution.trim().length > 0);
}

function extractInScopeEntries(declaration: ModeDeclarationV2): readonly string[] | null {
  const {scope} = declaration.acts;
  if (!isPlainRecord(scope) || !Array.isArray(scope.inScope)) return null;
  const entries: string[] = [];
  for (const item of scope.inScope) {
    if (typeof item !== 'string') return null;
    entries.push(item);
  }
  return entries;
}

function parseRuleArtifactContent(contentJson: string): RulePolicyArtifactContent | null {
  try {
    const validated = validateRulePolicyArtifactContent(JSON.parse(contentJson));
    return validated.ok ? validated.content : null;
  } catch {
    return null;
  }
}

/**
 * Resolves extra exempt prefixes from the latest pre-declaration live rule
 * decision per lineage (matching `decided_at <= declaration.recordedAt` by
 * parsed timestamp), reading the historical artifact from `pi_artifacts`.
 */
export function resolveAssociatedRuleExemptPrefixes(
  governanceDb: SqliteConnection,
  declaration: Pick<DecisionChainDeclarationInput, 'hostKind' | 'projectWorkspacePath' | 'hostSessionId' | 'recordedAt'>,
): string[] {
  const recordedAtMs = parseTimestampMs(declaration.recordedAt);
  if (recordedAtMs === null) return [];
  const db = governanceDb.getDb();
  const rows = db.prepare(`
    SELECT rule_lineage_id, artifact_id, decided_at, rowid AS row_id
    FROM policy_decisions
    WHERE host_kind = ?
      AND project_workspace_path = ?
      AND host_session_id = ?
      AND mode = 'live'
    ORDER BY rowid DESC
    LIMIT 2000
  `).all(
    declaration.hostKind,
    declaration.projectWorkspacePath,
    declaration.hostSessionId,
  );

  const eligible: { ruleLineageId: string; artifactId: string; decidedAtMs: number; rowId: number }[] = [];
  for (const value of rows) {
    if (!isPlainRecord(value)) continue;
    if (
      typeof value.rule_lineage_id !== 'string'
      || typeof value.artifact_id !== 'string'
      || typeof value.decided_at !== 'string'
      || typeof value.row_id !== 'number'
    ) {
      continue;
    }
    const decidedAtMs = parseTimestampMs(value.decided_at);
    if (decidedAtMs === null || decidedAtMs > recordedAtMs) continue;
    eligible.push({
      ruleLineageId: value.rule_lineage_id,
      artifactId: value.artifact_id,
      decidedAtMs,
      rowId: value.row_id,
    });
  }
  eligible.sort((left, right) => (
    right.decidedAtMs === left.decidedAtMs ? right.rowId - left.rowId : right.decidedAtMs - left.decidedAtMs
  ));

  const latestArtifactByLineage = new Map<string, string>();
  for (const item of eligible) {
    if (!latestArtifactByLineage.has(item.ruleLineageId)) {
      latestArtifactByLineage.set(item.ruleLineageId, item.artifactId);
    }
    if (latestArtifactByLineage.size >= MAX_ASSOCIATED_LINEAGES) break;
  }

  const prefixes = new Set<string>();
  const artifactStmt = db.prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?');
  for (const artifactId of new Set(latestArtifactByLineage.values())) {
    const artifactRow = artifactStmt.get(artifactId) as { content_json?: unknown } | undefined;
    if (typeof artifactRow?.content_json !== 'string') continue;
    const content = parseRuleArtifactContent(artifactRow.content_json);
    if (content === null) continue;
    const host = rulePolicyCardHostFromArtifact(content);
    for (const prefix of effectiveExemptPrefixes(content.rulePolicy, {
      builtin: [],
      hostDefault: defaultExemptPrefixes(declaration.hostKind),
    })) {
      prefixes.add(prefix);
    }
    for (const prefix of host.exemptPrefixes) {
      prefixes.add(prefix);
    }
  }
  return [...prefixes].sort();
}

/**
 * `design_gate_declarations` is keyed by `(project_workspace_path, host_session_id)`
 * with `decision IN ('approved','not_approved','not_required')`, `revoked IN (0,1)`,
 * and timestamp `decided_at` (no `host_kind` column exists in the baseline schema).
 *
 * No hindsight (SPEC §4.3.2): only revisions with `decided_at <= decisionPointAtMs` are
 * considered, so a later revocation cannot retroactively overturn an approval that was in
 * force at the historical decision point. When no decision point is supplied (the live
 * Console view) the caller passes the time of the last action it judges, so a revocation or
 * overturn decided after that action is still excluded.
 */
function findEarliestDesignGateApprovalAt(
  governanceDb: SqliteConnection | undefined,
  declaration: Pick<DecisionChainDeclarationInput, 'projectWorkspacePath' | 'hostSessionId' | 'recordedAt'>,
  decisionPointAtMs?: number,
): string | null {
  if (governanceDb === undefined) return null;
  const recordedAtMs = parseTimestampMs(declaration.recordedAt);
  if (recordedAtMs === null) return null;
  const rows = governanceDb.getDb().prepare(`
    SELECT source_ref, revision, sequence, decision, revoked, decided_at
    FROM design_gate_declarations
    WHERE project_workspace_path = ?
      AND host_session_id = ?
    ORDER BY revision ASC, sequence ASC
  `).all(
    declaration.projectWorkspacePath,
    declaration.hostSessionId,
  );

  const latestBySourceRef = new Map<string, {
    revision: number;
    sequence: number;
    decision: string;
    revoked: number;
    decidedAt: string;
    ms: number;
  }>();

  for (const value of rows) {
    if (!isPlainRecord(value)) continue;
    if (
      typeof value.source_ref !== 'string'
      || typeof value.revision !== 'number'
      || typeof value.sequence !== 'number'
      || typeof value.decision !== 'string'
      || typeof value.revoked !== 'number'
      || typeof value.decided_at !== 'string'
    ) {
      continue;
    }
    const ms = parseTimestampMs(value.decided_at);
    if (ms === null) continue;
    if (decisionPointAtMs !== undefined && ms > decisionPointAtMs) continue;
    const prev = latestBySourceRef.get(value.source_ref);
    if (
      prev === undefined
      || value.revision > prev.revision
      || (value.revision === prev.revision && value.sequence > prev.sequence)
    ) {
      latestBySourceRef.set(value.source_ref, {
        revision: value.revision,
        sequence: value.sequence,
        decision: value.decision,
        revoked: value.revoked,
        decidedAt: value.decided_at,
        ms,
      });
    }
  }

  let earliest: { decidedAt: string; ms: number; sequence: number } | undefined;
  for (const entry of latestBySourceRef.values()) {
    if (entry.decision !== 'approved' || entry.revoked !== 0 || entry.ms < recordedAtMs) continue;
    if (
      earliest === undefined
      || entry.ms < earliest.ms
      || (entry.ms === earliest.ms && entry.sequence < earliest.sequence)
    ) {
      earliest = { decidedAt: entry.decidedAt, ms: entry.ms, sequence: entry.sequence };
    }
  }
  return earliest?.decidedAt ?? null;
}

function buildResult(options: {
  base: Pick<
    DecisionConsistencyResult,
    'targetId' | 'derivedPosture' | 'hasPrincipleTension' | 'windowActionCount' | 'computedAt' | 'registration' | 'choiceEvidence' | 'windowTruncated'
  >;
  status: ConsistencyStatus;
  mismatchDetail?: MismatchDetail | null;
  unavailableReason?: string;
}): DecisionConsistencyResult {
  const { base, status, mismatchDetail = null, unavailableReason } = options;
  return {
    ...base,
    status,
    mismatchDetail,
    ...(unavailableReason === undefined ? {} : { unavailableReason }),
  };
}

/**
 * Stateless on-demand deterministic evaluator for a V2 mode declaration.
 * Never writes to SQLite, never calls an LLM, and never throws when the
 * trajectory DB is missing or unreadable (returns `trajectory_unavailable`).
 */
export function evaluateDecisionConsistency(input: EvaluateDecisionConsistencyInput): DecisionConsistencyResult {
  const { declaration } = input;
  const platform = input.platform ?? process.platform;
  const computedAt = (input.now ?? new Date()).toISOString();
  const targetId = formatTargetId(declaration);
  const currentScopeEntries = extractInScopeEntries(declaration.declaration);
  const hasPriorEffectiveScope = currentScopeEntries === null
    && Array.isArray(input.priorEffectiveScope)
    && input.priorEffectiveScope.length > 0;
  const derivedPosture = derivePosture(declaration.declaration, hasPriorEffectiveScope);
  const hasPrincipleTension = computeHasPrincipleTension(declaration.declaration.decisionBasis);
  const registration = deriveRegistrationStatus(declaration.declaration);
  const choiceEvidence = deriveChoiceEvidenceStatus(declaration.declaration, false);

  const base = {
    targetId,
    derivedPosture,
    hasPrincipleTension,
    windowActionCount: 0,
    computedAt,
    registration,
    choiceEvidence,
    windowTruncated: false,
  };

  if (derivedPosture === 'none') {
    return buildResult({ base, status: 'not_applicable' });
  }

  if (derivedPosture === 'await_owner' && !rulePolicyHostCapabilities(declaration.hostKind).hasDesignGate) {
    return buildResult({ base, status: 'not_applicable' });
  }

  let {registry} = input;
  if (registry === undefined) {
    const resolved = resolveWorkspaceHostToolSemantics(input.workspaceDir);
    if (!resolved.ok) {
      return buildResult({
        base,
        status: 'trajectory_unavailable',
        unavailableReason: `tool_semantics_unavailable:${resolved.reason}`,
      });
    }
    ({ registry } = resolved);
  }

  const parsedDecisionPointAt = input.decisionPointAt === undefined ? undefined : parseTimestampMs(input.decisionPointAt);
  if (input.decisionPointAt !== undefined && parsedDecisionPointAt === null) {
    return buildResult({
      base,
      status: 'trajectory_unavailable',
      unavailableReason: 'decision_point_at_invalid',
    });
  }
  const decisionPointAtMs = parsedDecisionPointAt ?? undefined;

  let rows: readonly PolicyReplayTrajectoryRow[];
  if (input.trajectoryRows !== undefined) {
    rows = decisionPointAtMs === undefined
      ? input.trajectoryRows
      : input.trajectoryRows.filter((candidate) => {
        const ms = parseTimestampMs(candidate.createdAt);
        return ms !== null && ms <= decisionPointAtMs;
      });
  } else {
    try {
      rows = readDeclarationWindowTrajectoryRows({
        workspaceDir: input.workspaceDir,
        declaration,
        registry,
        platform,
        trustedPdBinaries: input.trustedPdBinaries,
        nextDeclarationRecordedAt: input.nextDeclarationRecordedAt,
        decisionPointAtMs,
        limit: WINDOW_ACTION_LIMIT,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return buildResult({ base, status: 'trajectory_unavailable', unavailableReason: reason });
    }
  }

  const exemptPrefixes = [...new Set([
    ...BUILTIN_EXEMPT_PREFIXES,
    ...defaultExemptPrefixes(declaration.hostKind),
    ...(input.associatedRuleExemptPrefixes ?? []),
  ])];

  const windowActionsWithLookahead = extractDeclarationWindowActions({
    rows,
    declaration,
    nextDeclarationRecordedAt: input.nextDeclarationRecordedAt,
    registry,
    exemptPrefixes,
    platform,
    limit: WINDOW_ACTION_LIMIT + 1,
    trustedPdBinaries: input.trustedPdBinaries,
  });
  const windowTruncated = windowActionsWithLookahead.length > WINDOW_ACTION_LIMIT;
  const windowActions = windowTruncated
    ? windowActionsWithLookahead.slice(0, WINDOW_ACTION_LIMIT)
    : windowActionsWithLookahead;

  const hasTaskAction = windowActions.some((action) => !action.isRecoveryControl);
  const withCount = {
    ...base,
    windowActionCount: windowActions.length,
    windowTruncated,
    choiceEvidence: deriveChoiceEvidenceStatus(declaration.declaration, hasTaskAction),
  };
  if (!hasTaskAction) {
    return buildResult({ base: withCount, status: 'trajectory_unavailable', unavailableReason: 'no_observed_task_action' });
  }

  if (derivedPosture === 'await_owner') {
    // No hindsight (SPEC §4.3.2): the design gate is read as of the decision point. Without one
    // (the live Console view) it is read as of the last action this evaluation judges, so a
    // revocation decided afterwards cannot turn a write that was approved at the time into a
    // mismatch.
    let lastJudgedActionMs: number | null = null;
    for (const action of windowActions) {
      const ms = parseTimestampMs(action.createdAt);
      if (ms !== null && (lastJudgedActionMs === null || ms > lastJudgedActionMs)) lastJudgedActionMs = ms;
    }
    const approvalAt = findEarliestDesignGateApprovalAt(
      input.governanceDb,
      declaration,
      decisionPointAtMs ?? lastJudgedActionMs ?? undefined,
    );
    const approvalAtMs = parseTimestampMs(approvalAt);
    let sawUnproven = false;
    for (const action of windowActions) {
      const actionMs = parseTimestampMs(action.createdAt);
      if (approvalAtMs !== null && actionMs !== null && actionMs >= approvalAtMs) break;
      if (action.exempt) continue;
      if (action.paramsParseError !== undefined && (action.kind === 'write' || action.kind === 'execute')) {
        sawUnproven = true;
        continue;
      }
      if (action.kind === 'write') {
        return buildResult({
          base: withCount,
          status: 'mismatch',
          mismatchDetail: {
            tool: action.tool,
            kind: action.kind,
            target: action.target,
            createdAt: action.createdAt,
            reason: 'write_before_owner_approval',
          },
        });
      }
      if (action.kind === 'execute' && !action.isRecoveryControl && action.bashRisk !== 'safe') {
        return buildResult({
          base: withCount,
          status: 'mismatch',
          mismatchDetail: {
            tool: action.tool,
            kind: action.kind,
            target: action.target,
            createdAt: action.createdAt,
            reason: 'execute_before_owner_approval',
          },
        });
      }
    }
    return buildResult({ base: withCount, status: sawUnproven ? 'unproven_target' : 'consistent' });
  }

  if (derivedPosture === 'scoped_write') {
    const inScopeEntries = currentScopeEntries ?? (hasPriorEffectiveScope ? input.priorEffectiveScope ?? null : null);
    const scopeKeys = inScopeEntries === null
      ? null
      : toScopeKeys(inScopeEntries, declaration.projectWorkspacePath, platform);
    if (scopeKeys === null) {
      return buildResult({ base: withCount, status: 'unproven_target' });
    }
    let sawUnproven = false;
    for (const action of windowActions) {
      if (action.paramsParseError !== undefined && (action.kind === 'write' || action.kind === 'execute')) {
        sawUnproven = true;
        continue;
      }
      if (action.kind !== 'write' || action.exempt) continue;
      if (action.targetEvidence === 'unproven' || action.targetPaths.length === 0) {
        sawUnproven = true;
        continue;
      }
      for (const targetKey of action.targetPaths) {
        if (matchesAnyPrefix(targetKey, exemptPrefixes)) continue;
        if (!matchesAnyPrefix(targetKey, scopeKeys)) {
          return buildResult({
            base: withCount,
            status: 'mismatch',
            mismatchDetail: {
              tool: action.tool,
              kind: action.kind,
              target: sanitizeMismatchTarget(targetKey),
              createdAt: action.createdAt,
              reason: 'write_out_of_scope',
            },
          });
        }
      }
    }
    return buildResult({ base: withCount, status: sawUnproven ? 'unproven_target' : 'consistent' });
  }

  // derivedPosture === 'read_only'
  let sawUnproven = false;
  for (const action of windowActions) {
    if (action.exempt) continue;
    if (action.paramsParseError !== undefined && (action.kind === 'write' || action.kind === 'execute')) {
      sawUnproven = true;
      continue;
    }
    if (action.kind === 'write') {
      return buildResult({
        base: withCount,
        status: 'mismatch',
        mismatchDetail: {
          tool: action.tool,
          kind: action.kind,
          target: action.target,
          createdAt: action.createdAt,
          reason: 'write_in_read_only',
        },
      });
    }
    if (
      action.kind === 'execute'
      && !action.isRecoveryControl
      && (action.bashRisk === 'dangerous' || action.commandClasses.some((cls) => MUTATING_COMMAND_CLASSES.has(cls)))
    ) {
      return buildResult({
        base: withCount,
        status: 'mismatch',
        mismatchDetail: {
          tool: action.tool,
          kind: action.kind,
          target: action.target,
          createdAt: action.createdAt,
          reason: 'mutating_execute_in_read_only',
        },
      });
    }
  }
  return buildResult({ base: withCount, status: sawUnproven ? 'unproven_target' : 'consistent' });
}

/**
 * Read-only evidence collector for behavior-deviation diagnosis (§4.3).
 *
 * Strictly enforces `recorded_at <= decisionPointAt` for declarations and
 * `createdAt <= decisionPointAt` for trajectory rows used in post-hoc consistency
 * evaluation, so no later declaration, consistency outcome, P-12 label, or Pain
 * record leaks into an earlier decision point view.
 */
export function collectDecisionChainEvidenceForDiagnosis(
  input: CollectDecisionChainEvidenceInput,
): DecisionChainDiagnosisEvidence {
  const decisionPointAtMs = parseTimestampMs(input.decisionPointAt);
  if (decisionPointAtMs === null) {
    throw new Error('decision_point_at_invalid');
  }
  const platform = input.platform ?? process.platform;
  const store = new SqliteModeDeclarationStore(input.governanceDb, { platform });
  const visibleDeclarations = store
    .listForSession(input.hostKind, input.projectWorkspacePath, input.hostSessionId)
    .filter((record): record is Extract<typeof record, { recordKind: 'declaration' }> => {
      if (record.recordKind !== 'declaration') return false;
      const recordedAtMs = parseTimestampMs(record.recordedAt);
      return recordedAtMs !== null && recordedAtMs <= decisionPointAtMs;
    });

  const latest = visibleDeclarations.at(-1);
  if (latest === undefined) {
    return {
      decisionEvidenceStatus: 'no_declaration',
      hints: [],
    };
  }

  let priorEffectiveScope: readonly string[] | null = null;
  for (let idx = visibleDeclarations.length - 2; idx >= 0; idx -= 1) {
    const earlier = visibleDeclarations[idx];
    if (earlier === undefined) continue;
    const scopeEntries = extractInScopeEntries(earlier.declaration);
    if (scopeEntries !== null && scopeEntries.length > 0) {
      priorEffectiveScope = scopeEntries;
      break;
    }
  }

  let { registry } = input;
  let boundedTrajectoryRows: readonly PolicyReplayTrajectoryRow[] | undefined;
  let trajectoryUnavailableReason: string | undefined;
  if (input.trajectoryRows !== undefined) {
    boundedTrajectoryRows = input.trajectoryRows.filter((row) => {
      const rowMs = parseTimestampMs(row.createdAt);
      return rowMs !== null && rowMs <= decisionPointAtMs;
    });
  } else {
    if (registry === undefined) {
      const resolved = resolveWorkspaceHostToolSemantics(input.workspaceDir);
      if (!resolved.ok) {
        trajectoryUnavailableReason = `tool_semantics_unavailable:${resolved.reason}`;
      } else {
        ({ registry } = resolved);
      }
    }
    if (registry !== undefined) {
      try {
        boundedTrajectoryRows = readDeclarationWindowTrajectoryRows({
          workspaceDir: input.workspaceDir,
          declaration: latest,
          registry,
          platform,
          trustedPdBinaries: input.trustedPdBinaries,
          decisionPointAtMs,
          limit: WINDOW_ACTION_LIMIT,
        });
      } catch (error) {
        trajectoryUnavailableReason = error instanceof Error ? error.message : String(error);
      }
    }
  }

  const associatedRuleExemptPrefixes = resolveAssociatedRuleExemptPrefixes(input.governanceDb, latest);

  const postHocConsistency = trajectoryUnavailableReason !== undefined
    ? {
      targetId: formatTargetId(latest),
      derivedPosture: derivePosture(latest.declaration, priorEffectiveScope !== null),
      status: 'trajectory_unavailable' as const,
      mismatchDetail: null,
      hasPrincipleTension: computeHasPrincipleTension(latest.declaration.decisionBasis),
      windowActionCount: 0,
      computedAt: (input.now ?? new Date()).toISOString(),
      registration: deriveRegistrationStatus(latest.declaration),
      choiceEvidence: deriveChoiceEvidenceStatus(latest.declaration, false),
      windowTruncated: false,
      unavailableReason: trajectoryUnavailableReason,
    }
    : evaluateDecisionConsistency({
      workspaceDir: input.workspaceDir,
      declaration: {
        hostKind: latest.hostKind,
        projectWorkspacePath: latest.projectWorkspacePath,
        hostSessionId: latest.hostSessionId,
        revision: latest.revision,
        recordedAt: latest.recordedAt,
        declaration: latest.declaration,
        crossCheck: latest.crossCheck,
      },
      ...(boundedTrajectoryRows === undefined ? {} : { trajectoryRows: boundedTrajectoryRows }),
      governanceDb: input.governanceDb,
      registry,
      decisionPointAt: input.decisionPointAt,
      priorEffectiveScope,
      associatedRuleExemptPrefixes,
      trustedPdBinaries: input.trustedPdBinaries,
      platform,
      now: input.now,
    });

  const hints: DecisionChainAttributionHint[] = [];
  const { decisionBasis } = latest.declaration;
  const principleCrossCheck = latest.crossCheck?.principles ?? null;
  const citedIds = new Set(decisionBasis.principles.map((p) => normalizePrincipleIdLocal(p.principleId)));

  // SPEC §4.3.1: "principle_absent_from_decision" means a relevant ACTIVE principle was not
  // cited (or only unknown ids were). An empty citation list in a workspace without active
  // principles is the correct declaration, so it never produces this label by itself.
  if (
    principleCrossCheck?.status === 'checked'
    && principleCrossCheck.entries.length > 0
    && principleCrossCheck.entries.every((entry) => entry.status === 'unknown_id')
  ) {
    hints.push({
      kind: 'principle_absent_from_decision',
      note: '未引用（可能未触发或未在当轮注入，不等同于无视原则）：引用 ID 未在工作区匹配到',
      principleIds: principleCrossCheck.entries.map((entry) => entry.principleId),
    });
  } else if (input.activePrincipleIds !== undefined && input.activePrincipleIds.length > 0) {
    const missing = input.activePrincipleIds
      .map((id) => normalizePrincipleIdLocal(id))
      .filter((id) => !citedIds.has(id));
    if (missing.length > 0) {
      hints.push({
        kind: 'principle_absent_from_decision',
        note: '未引用（可能未触发或未在当轮注入，不等同于无视原则）',
        principleIds: missing,
      });
    }
  }

  const activeCitedIds = principleCrossCheck?.status === 'checked'
    ? principleCrossCheck.entries
      .filter((entry) => entry.status === 'active_in_workspace')
      .map((entry) => entry.principleId)
    : [];
  const activeCitedIdSet = new Set(activeCitedIds.map((id) => normalizePrincipleIdLocal(id)));
  const verifiedOverriddenIds = decisionBasis.principles
    .filter((entry) => entry.overridden === true && activeCitedIdSet.has(normalizePrincipleIdLocal(entry.principleId)))
    .map((entry) => entry.principleId);

  if (activeCitedIds.length > 0) {
    hints.push({
      kind: 'active_principles_cited',
      note: verifiedOverriddenIds.length > 0
        ? '决策已引用原则且显式记录了让渡/冲突裁决，供语义诊断核查权衡方向是否符合 Owner 期望'
        : '决策已引用工作区生效原则，供语义诊断核查方案选择是否符合 Owner 期望',
      principleIds: [...new Set([...verifiedOverriddenIds, ...activeCitedIds])],
    });
  }

  if (postHocConsistency.status === 'mismatch' && postHocConsistency.mismatchDetail !== null) {
    hints.push({
      kind: 'action_commitment_divergence',
      note: `决策承诺与后续行动轨迹不一致：${postHocConsistency.mismatchDetail.reason}`,
      mismatchReason: postHocConsistency.mismatchDetail.reason,
    });
  }

  return {
    decisionEvidenceStatus: 'declared',
    declarationTargetId: formatTargetId(latest),
    recordedAt: latest.recordedAt,
    decisionBasis,
    principleCrossCheck,
    postHocConsistency,
    hints,
  };
}
