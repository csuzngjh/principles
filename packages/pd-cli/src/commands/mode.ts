/**
 * pd mode — host-agent mode declarations and waivers
 * (SPEC-PD-RULE-POLICY-001 v0.4, Requirement 4; design.md §3).
 *
 * Subcommands:
 *   - declare : validate a declaration file under <project>/.principles/modes/ and record it
 *   - waive   : record a waiver against a rule (needs an active rule policy that allows it)
 *   - show    : read-only listing of recorded declarations and waivers
 *
 * Failure contract (cli-1, cli-2, cli-5, cli-6): every refusal is
 * `{ status: 'refused', reason, nextAction }`; with --json that is the only
 * object on stdout, otherwise it goes to stderr. A refusal sets exit code 1 and
 * the handler returns at once, before any state is opened for writing. The
 * checks run in the order of design.md §3, so the first failing check names the
 * reason and nothing is written.
 *
 * Active rule policies are read through the seam in mode-rule-policy-seam.ts
 * (the live RulePolicyV2 set of the governance workspace).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from '@principles/host-runtime/workspace-database';
import type { Command } from 'commander';
import {
  PDRuntimeError,
  SqliteActivationStateStore,
  SqliteConnection,
  SqlitePIArtifactStore,
  buildRuleHostAction,
  buildToolSemanticRegistry,
  filterPromptActivations,
  resolvePrincipleFromArtifact,
  type ToolSemanticRegistry,
} from '@principles/core/runtime';
import { readLedgerState } from '@principles/core/principle-tree-ledger';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  MODE_DECLARATION_MAX_BYTES,
  MODE_DECLARATION_DIR_KEY,
  ModeDeclarationStoreError,
  SqliteModeDeclarationStore,
  checkHostSessionId,
  computeDeclarationCrossCheck,
  isDeclarationFilePath,
  isWaiverReasonFilePath,
  validateModeDeclarationV2,
  validateWaiverV1,
  type CredibilityToolCall,
  type DeclarationCrossCheck,
  type ModeCrossCheck,
  type ModeDeclarationV2,
  type PrincipleCrossCheckResult,
  type PrincipleCrossCheckStatus,
  type PrincipleReference,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { realPathForPolicyTarget } from '@principles/host-runtime/rule-policy-paths-fs';
import { parseLang } from './intent.js';
import { ACTIVE_POLICY_SEAM, type ModePolicySeam } from './mode-rule-policy-seam.js';
import { resolveWorkspaceToolSemantics } from '../services/workspace-tool-semantics.js';

// ── Types ────────────────────────────────────────────────────────────────────

type ModeHostKind = Parameters<SqliteModeDeclarationStore['declare']>[0]['hostKind'];
type Locale = 'zh-CN' | 'en';
type ModeRecord = ReturnType<SqliteModeDeclarationStore['listForSession']>[number];

export type ModeRefusalReason =
  | 'missing_argument'
  | 'host_invalid'
  | 'host_ambiguous'
  | 'host_unattributed'
  | 'lang_invalid'
  | 'declaration_file_outside_modes_dir'
  | 'declaration_file_unreadable'
  | 'declaration_too_large'
  | 'declaration_json_invalid'
  | 'session_id_invalid'
  | 'rule_policy_unavailable'
  | 'cross_check_unavailable'
  | 'declaration_schema_invalid'
  | 'session_not_found'
  | 'waiver_not_allowed'
  | 'waiver_quota_exhausted'
  | 'waiver_reason_invalid'
  | 'waiver_rule_id_invalid'
  | 'waiver_reason_source_conflict'
  | 'waiver_reason_file_outside_modes_dir'
  | 'waiver_reason_file_unreadable'
  | 'waiver_reason_file_too_large'
  | 'store_unavailable'
  | 'store_write_failed'
  | 'store_read_failed'
  | 'store_busy'
  | 'revision_conflict'
  | 'record_corrupt'
  | 'sanitization_invalid'
  | 'invalid_input';

interface FieldIssue {
  path: string;
  message: string;
}

export interface ModeRefusal {
  status: 'refused';
  reason: ModeRefusalReason;
  nextAction: string;
  detail?: string;
  errors?: readonly FieldIssue[];
}

export interface ModeDeps {
  seam?: ModePolicySeam;
  now?: () => Date;
  platform?: string;
}

interface ModeCommonOptions {
  workspace?: string;
  project?: string;
  session?: string;
  host?: string;
  json?: boolean;
}

export interface ModeDeclareOptions extends ModeCommonOptions {
  file?: string;
}

export interface ModeWaiveOptions extends ModeCommonOptions {
  rule?: string;
  /** The reason on the command line. Every shell must pass it through untouched, so it cannot carry quotes, parentheses or `$`. */
  reason?: string;
  /** A `.txt` file under <project>/.principles/modes/ holding the reason: for any text at all. */
  reasonFile?: string;
  lang?: string;
}

export interface ModeShowOptions {
  workspace?: string;
  session?: string;
  json?: boolean;
}

// ── Constants ────────────────────────────────────────────────────────────────

const HOST_KINDS: readonly ModeHostKind[] = ['openclaw', 'codex', 'workbuddy'];
/** How many recent sessions `pd mode show` scans when no session id is given. */
const RECENT_SESSIONS_LIMIT = 20;
const MAX_ISSUE_LINES = 10;
/** Project-relative declaration file name offered in waiver hints (design.md §8 uses the state name). */
const SUGGESTED_FILE_STEM = 'mode';

// ── Output ───────────────────────────────────────────────────────────────────

function emit(json: boolean, value: object, formatText: () => string): void {
  console.log(json ? JSON.stringify(value, null, 2) : formatText());
}

/** Prints a refusal (stdout JSON or stderr text) and sets exit code 1. The caller must return right after. */
function refuse(json: boolean, refusal: ModeRefusal): void {
  if (json) {
    console.log(JSON.stringify(refusal, null, 2));
  } else {
    const lines = [`Error: ${refusal.reason}${refusal.detail === undefined ? '' : ` (${refusal.detail})`}`];
    for (const issue of (refusal.errors ?? []).slice(0, MAX_ISSUE_LINES)) lines.push(`  ${issue.path}: ${issue.message}`);
    const hidden = (refusal.errors?.length ?? 0) - MAX_ISSUE_LINES;
    if (hidden > 0) lines.push(`  ... and ${hidden} more`);
    lines.push(`→ ${refusal.nextAction}`);
    console.error(lines.join('\n'));
  }
  process.exitCode = 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isHostKind(value: string): value is ModeHostKind {
  return HOST_KINDS.some((kind) => kind === value);
}

function waiverIssuesToReason(issues: readonly FieldIssue[]): ModeRefusalReason {
  return issues.some((issue) => issue.path === 'reason') ? 'waiver_reason_invalid' : 'waiver_rule_id_invalid';
}

function storeCodeToReason(code: ModeDeclarationStoreError['code'], issues: readonly FieldIssue[]): ModeRefusalReason {
  switch (code) {
    case 'declaration_invalid': return 'declaration_schema_invalid';
    case 'waiver_invalid': return waiverIssuesToReason(issues);
    case 'invalid_input':
    case 'session_id_invalid':
    case 'sanitization_invalid':
    case 'store_busy':
    case 'revision_conflict':
    case 'record_corrupt':
      return code;
  }
}

/** Turns a store or runtime failure into a refusal; unknown failures use the caller's reason. */
function refusalFromError(error: unknown, fallback: { reason: ModeRefusalReason; nextAction: string }): ModeRefusal {
  if (error instanceof ModeDeclarationStoreError) {
    const refusal: ModeRefusal = {
      status: 'refused',
      reason: storeCodeToReason(error.code, error.issues),
      nextAction: error.nextAction,
      detail: error.message,
    };
    if (error.issues.length > 0) refusal.errors = error.issues;
    return refusal;
  }
  if (error instanceof PDRuntimeError) {
    const hint = error.details?.nextAction;
    return {
      status: 'refused',
      reason: 'store_unavailable',
      nextAction: typeof hint === 'string' ? hint : 'Run "pd runtime init --confirm --workspace <dir>" to initialize the governance workspace, then retry.',
      detail: error.message,
    };
  }
  return { status: 'refused', reason: fallback.reason, nextAction: fallback.nextAction, detail: errorMessage(error) };
}

// ── Argument and session checks ──────────────────────────────────────────────

function present(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function missingArgumentRefusal(args: Record<string, string | undefined>): ModeRefusal {
  const missing = Object.entries(args).filter(([, value]) => !present(value)).map(([flag]) => flag);
  return {
    status: 'refused',
    reason: 'missing_argument',
    detail: `missing: ${missing.join(', ')}`,
    nextAction: `Pass ${missing.join(', ')}. Usage: pd mode declare --workspace <gov> --project <proj> --session <id> --file <path> | pd mode waive --workspace <gov> --project <proj> --session <id> --rule <ruleId> (--reason <text> | --reason-file <path>) | pd mode show --workspace <gov> [--session <id>]`,
  };
}

function invalidSessionRefusal(reason: string): ModeRefusal {
  return {
    status: 'refused',
    reason: 'session_id_invalid',
    detail: reason,
    nextAction: 'Use the session id your host reports for this session (the same id its trajectory records use); do not guess one.',
  };
}

type SessionLookup = { found: true; hostKinds: readonly string[] } | { found: false; detail: string };

/** Host kinds the session's tool calls name. A read failure yields none; the host then comes from --host or the default and the output says so. */
function readObservedHostKinds(db: Database.Database, sessionId: string): readonly string[] {
  let rows: unknown[];
  try {
    rows = db.prepare('SELECT DISTINCT host_kind FROM tool_calls WHERE session_id = ? AND host_kind IS NOT NULL').all(sessionId);
  } catch {
    return [];
  }
  const kinds: string[] = [];
  for (const row of rows) {
    if (typeof row !== 'object' || row === null || !Object.hasOwn(row, 'host_kind')) continue;
    const kind: unknown = Reflect.get(row, 'host_kind');
    if (typeof kind === 'string') kinds.push(kind);
  }
  return kinds;
}

/**
 * Looks the session up in the governance workspace's trajectory.db. Reads only the
 * `sessions` and `tool_calls` tables: the conversation tables are consent-gated and
 * play no part in deciding whether a session exists. Every host upserts a `sessions`
 * row with its first recorded tool call.
 */
function lookupTrajectorySession(governanceWorkspace: string, sessionId: string): SessionLookup {
  const dbPath = resolveTrajectoryDbPath(governanceWorkspace);
  if (!fs.existsSync(dbPath)) return { found: false, detail: 'trajectory_db_missing' };
  let db: Database.Database;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
  } catch (error) {
    return { found: false, detail: `trajectory_db_unreadable: ${errorMessage(error)}` };
  }
  try {
    let row: unknown;
    try {
      row = db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sessionId);
    } catch (error) {
      return { found: false, detail: `sessions_table_unreadable: ${errorMessage(error)}` };
    }
    if (row === undefined) return { found: false, detail: 'session_not_present_in_trajectory' };
    return { found: true, hostKinds: readObservedHostKinds(db, sessionId) };
  } finally {
    db.close();
  }
}

type CrossCheckRead =
  | { ok: true; crossCheck: DeclarationCrossCheck | null }
  | { ok: false; refusal: ModeRefusal };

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
    const resolved = resolveWorkspaceToolSemantics(workspace);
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

/** The bounded reason carried by an unreadable ledger availability, when it has one. */
function unreadableLedgerReason(availability: unknown): string {
  return typeof availability === 'object' && availability !== null && 'reason' in availability
    && typeof availability.reason === 'string' && availability.reason.trim() !== ''
    ? availability.reason
    : 'unknown error';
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
async function computePrincipleCrossCheck(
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
      reportPrincipleCrossCheckUnavailable(unreadableLedgerReason(ledgerResult.availability));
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
function computeCrossCheckFromTrajectory(input: {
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

function sessionNotFoundRefusal(sessionId: string, detail: string): ModeRefusal {
  return {
    status: 'refused',
    reason: 'session_not_found',
    detail: `${detail}; session ${sessionId}`,
    nextAction: 'Check that --workspace is the governance workspace the host records its trajectory in and that --session is the id the host reports, then retry. Nothing was recorded.',
  };
}

function hostInvalidRefusal(value: string): ModeRefusal {
  return {
    status: 'refused',
    reason: 'host_invalid',
    detail: `--host ${value}`,
    nextAction: `Use --host ${HOST_KINDS.join('|')}, or omit it.`,
  };
}

type HostResolution =
  | { ok: true; hostKind: ModeHostKind; source: 'flag' | 'trajectory' }
  | { ok: false; refusal: ModeRefusal };

function resolveHostKind(flag: string | undefined, observed: readonly string[]): HostResolution {
  if (flag !== undefined) {
    if (isHostKind(flag)) return { ok: true, hostKind: flag, source: 'flag' };
    return { ok: false, refusal: hostInvalidRefusal(flag) };
  }
  const kinds = [...new Set(observed.filter(isHostKind))];
  if (kinds.length > 1) {
    return {
      ok: false,
      refusal: {
        status: 'refused',
        reason: 'host_ambiguous',
        detail: `the session's tool calls name ${kinds.join(', ')}`,
        nextAction: `Pass --host ${HOST_KINDS.join('|')} to say which host this session belongs to.`,
      },
    };
  }
  const [only] = kinds;
  if (only !== undefined) return { ok: true, hostKind: only, source: 'trajectory' };
  return {
    ok: false,
    refusal: {
      status: 'refused',
      reason: 'host_unattributed',
      detail: "the session's trajectory does not attribute it to exactly one host",
      nextAction: `Pass --host ${HOST_KINDS.join('|')} explicitly; do not guess a host for an append-only mode record.`,
    },
  };
}

// ── Declaration file ─────────────────────────────────────────────────────────

type FileRead = { ok: true; text: string } | { ok: false; refusal: ModeRefusal };

/**
 * One bounded read of a modes-dir file, as facts: the two callers (declaration, waiver
 * reason) each name the failure for their own file. Never reads more than the limit plus
 * one byte, through one open handle, so the size check and the read cannot see two files.
 */
type BoundedRead =
  | { ok: true; text: string }
  | { ok: false; problem: 'unreadable'; detail: string }
  | { ok: false; problem: 'too_large'; bytes: number };

function readBoundedFile(realFile: string): BoundedRead {
  let fd: number;
  try {
    fd = fs.openSync(realFile, 'r');
  } catch (error) {
    return { ok: false, problem: 'unreadable', detail: errorMessage(error) };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, problem: 'unreadable', detail: 'not a regular file' };
    if (stat.size > MODE_DECLARATION_MAX_BYTES) return { ok: false, problem: 'too_large', bytes: stat.size };
    const buffer = Buffer.allocUnsafe(MODE_DECLARATION_MAX_BYTES + 1);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.byteLength, 0);
    if (bytesRead > MODE_DECLARATION_MAX_BYTES) return { ok: false, problem: 'too_large', bytes: bytesRead };
    return { ok: true, text: buffer.toString('utf8', 0, bytesRead) };
  } catch (error) {
    return { ok: false, problem: 'unreadable', detail: errorMessage(error) };
  } finally {
    fs.closeSync(fd);
  }
}

function unreadable(detail: string): FileRead {
  return {
    ok: false,
    refusal: {
      status: 'refused',
      reason: 'declaration_file_unreadable',
      detail,
      nextAction: 'Create the declaration file under <project>/.principles/modes/ as a regular, readable .json file, then declare again.',
    },
  };
}

function declarationReadAsFileRead(read: BoundedRead): FileRead {
  if (read.ok) return read;
  if (read.problem === 'unreadable') return unreadable(read.detail);
  return {
    ok: false,
    refusal: {
      status: 'refused',
      reason: 'declaration_too_large',
      detail: `${read.bytes} bytes; the limit is ${MODE_DECLARATION_MAX_BYTES}`,
      nextAction: `Shorten the declaration to at most ${MODE_DECLARATION_MAX_BYTES} bytes and declare again.`,
    },
  };
}

type DeclarationFile = { ok: true; parsed: unknown } | { ok: false; refusal: ModeRefusal };

/** Steps 2 and 3 of design.md §3: realpath containment first, then size, then JSON. */
function loadDeclarationFile(input: { project: string; file: string; platform: string }): DeclarationFile {
  const outside = (detail: string): DeclarationFile => ({
    ok: false,
    refusal: {
      status: 'refused',
      reason: 'declaration_file_outside_modes_dir',
      detail,
      nextAction: 'Put the declaration in <project>/.principles/modes/<name>.json (a .json file whose real path is inside that directory) and pass that path as --file.',
    },
  });
  // A relative --file is relative to the project, the same way the hint the gate prints is written.
  const realFile = realPathForPolicyTarget(path.resolve(input.project, input.file));
  const realProject = realPathForPolicyTarget(path.resolve(input.project));
  if (!realFile.ok || !realProject.ok) return outside('the file or project path cannot be resolved to a real path');
  if (!isDeclarationFilePath(realFile.path, realProject.path, input.platform)) {
    return outside('the real path of the file is not a .json file inside <project>/.principles/modes/');
  }
  const read = declarationReadAsFileRead(readBoundedFile(realFile.path));
  if (!read.ok) return read;
  try {
    const parsed: unknown = JSON.parse(read.text.replace(/^\uFEFF/, ''));
    return { ok: true, parsed };
  } catch {
    return {
      ok: false,
      refusal: {
        status: 'refused',
        reason: 'declaration_json_invalid',
        detail: 'the declaration file is not valid JSON',
        nextAction: 'Fix the JSON syntax of the declaration file and declare again.',
      },
    };
  }
}

type ReasonFile = { ok: true; reason: string } | { ok: false; refusal: ModeRefusal };

/**
 * The waiver reason as the text of a `.txt` file under <project>/.principles/modes/:
 * same directory, same realpath containment and size bound as a declaration file. Free
 * text on a command line is read differently by every shell — PowerShell drops the quotes
 * of an argument without a space, cmd.exe then acts on `( ) & < >` — so a reason that
 * carries ordinary punctuation travels in a file and never through a shell
 * (RulePolicy audit R1). Line breaks are folded to spaces: the reason is one line.
 */
function loadReasonFile(input: { project: string; file: string; platform: string }): ReasonFile {
  const inside = `a .txt file inside <project>/${MODE_DECLARATION_DIR_KEY}/`;
  // A relative --reason-file is relative to the project, the same way the hint the gate prints is written.
  const realFile = realPathForPolicyTarget(path.resolve(input.project, input.file));
  const realProject = realPathForPolicyTarget(path.resolve(input.project));
  if (!realFile.ok || !realProject.ok || !isWaiverReasonFilePath(realFile.path, realProject.path, input.platform)) {
    return {
      ok: false,
      refusal: {
        status: 'refused',
        reason: 'waiver_reason_file_outside_modes_dir',
        detail: `${input.file} does not name ${inside}`,
        nextAction: `Write the reason into ${inside} (its real path must stay inside that directory) and pass that path as --reason-file.`,
      },
    };
  }
  const read = readBoundedFile(realFile.path);
  if (!read.ok) {
    return {
      ok: false,
      refusal: read.problem === 'too_large'
        ? {
            status: 'refused',
            reason: 'waiver_reason_file_too_large',
            detail: `${read.bytes} bytes; the limit is ${MODE_DECLARATION_MAX_BYTES}`,
            nextAction: `Shorten the reason file to at most ${MODE_DECLARATION_MAX_BYTES} bytes and waive again.`,
          }
        : {
            status: 'refused',
            reason: 'waiver_reason_file_unreadable',
            detail: read.detail,
            nextAction: `Write your reason (20 to 1000 characters) into ${input.file}, then waive again.`,
          },
    };
  }
  return { ok: true, reason: read.text.replace(/^\uFEFF/, '').replace(/\s+/g, ' ').trim() };
}

// ── Store access ─────────────────────────────────────────────────────────────

/** Opens state.db of the governance workspace without creating it, runs `use`, and always closes the connection. */
function withStore<T>(
  options: { governanceWorkspace: string; readonly: boolean; platform: string | undefined },
  use: (store: SqliteModeDeclarationStore) => T,
): T {
  const connection = new SqliteConnection({
    workspaceDir: options.governanceWorkspace,
    readonly: options.readonly,
    bootstrapIfMissing: false,
  });
  try {
    connection.getDb();
    return use(new SqliteModeDeclarationStore(connection, options.platform === undefined ? {} : { platform: options.platform }));
  } finally {
    connection.close();
  }
}

// ── declare ──────────────────────────────────────────────────────────────────

export async function handleModeDeclare(opts: ModeDeclareOptions, deps: ModeDeps = {}): Promise<void> {
  const json = opts.json === true;
  const seam = deps.seam ?? ACTIVE_POLICY_SEAM;
  const platform = deps.platform ?? process.platform;

  // 1. Arguments.
  const { workspace, project, session, file } = opts;
  if (!present(workspace) || !present(project) || !present(session) || !present(file)) {
    refuse(json, missingArgumentRefusal({ '--workspace': workspace, '--project': project, '--session': session, '--file': file }));
    return;
  }
  if (opts.host !== undefined && !isHostKind(opts.host)) {
    refuse(json, hostInvalidRefusal(opts.host));
    return;
  }

  // 2-3. Declaration file: realpath containment, size, JSON.
  const loaded = loadDeclarationFile({ project, file, platform });
  if (!loaded.ok) {
    refuse(json, loaded.refusal);
    return;
  }

  // 4. Session id.
  const sessionCheck = checkHostSessionId(session);
  if (!sessionCheck.ok) {
    refuse(json, invalidSessionRefusal(sessionCheck.reason));
    return;
  }

  // 5. Follow-up questions the active rules attach to each act, then the declaration schema.
  const projectRoot = path.resolve(project);
  let required: ReturnType<ModePolicySeam['loadRequiredCustomCheckIds']>;
  try {
    required = seam.loadRequiredCustomCheckIds({ governanceWorkspace: workspace, projectWorkspace: projectRoot });
  } catch (error) {
    refuse(json, refusalFromError(error, {
      reason: 'rule_policy_unavailable',
      nextAction: 'The active rule policies could not be read, so the required follow-up answers are unknown. Nothing was recorded; ask the Owner to check the governance workspace, then declare again.',
    }));
    return;
  }
  const validated = validateModeDeclarationV2(loaded.parsed, { projectRoot, platform, requiredCustomCheckIds: required });
  if (!validated.ok) {
    refuse(json, {
      status: 'refused',
      reason: 'declaration_schema_invalid',
      detail: `${validated.errors.length} problem(s) in the declaration`,
      errors: validated.errors,
      nextAction: 'Fix the listed fields (including any missing follow-up answers) in the declaration file and declare again.',
    });
    return;
  }

  // 6. Session must exist in the governance workspace's trajectory.
  const lookup = lookupTrajectorySession(workspace, sessionCheck.sessionId);
  if (!lookup.found) {
    refuse(json, sessionNotFoundRefusal(sessionCheck.sessionId, lookup.detail));
    return;
  }
  const host = resolveHostKind(opts.host, lookup.hostKinds);
  if (!host.ok) {
    refuse(json, host.refusal);
    return;
  }

  // 7. Requirement 18 + SPEC v0.4 §4.1: score declaration evidence against the
  // session trajectory and check referenced principles against the governance
  // workspace before writing. A corrupt/unreadable trajectory history is a
  // pre-write refusal; principle lookup failures degrade to `unavailable`
  // without blocking the declaration.
  const crossCheck = computeCrossCheckFromTrajectory({
    governanceWorkspace: workspace,
    projectRoot,
    sessionId: sessionCheck.sessionId,
    hostKind: host.hostKind,
    declaration: validated.declaration,
    platform,
  });
  if (!crossCheck.ok) {
    refuse(json, crossCheck.refusal);
    return;
  }
  const principleCrossCheck = await computePrincipleCrossCheck(
    workspace,
    validated.declaration.decisionBasis.principles,
  );
  const combinedCrossCheck: ModeCrossCheck = {
    acts: crossCheck.crossCheck ?? {},
    principles: principleCrossCheck,
  };

  // 8. Write.
  let record: ReturnType<SqliteModeDeclarationStore['declare']>;
  try {
    record = withStore({ governanceWorkspace: workspace, readonly: false, platform: deps.platform }, (store) => store.declare({
      hostKind: host.hostKind,
      projectWorkspacePath: projectRoot,
      hostSessionId: sessionCheck.sessionId,
      declaration: loaded.parsed,
      requiredCustomCheckIds: required,
      crossCheck: combinedCrossCheck,
      now: (deps.now ?? (() => new Date()))(),
    }));
  } catch (error) {
    refuse(json, refusalFromError(error, {
      reason: 'store_write_failed',
      nextAction: 'Nothing was recorded. Check that state.db of the governance workspace is writable, then declare again.',
    }));
    return;
  }
  const output = {
    status: 'declared' as const,
    revision: record.revision,
    digest: record.digest,
    acts: record.actIds,
    scope: record.scopePaths,
    crossCheck: record.crossCheck,
    hostKind: record.hostKind,
    hostKindSource: host.source,
  };
  emit(json, output, () => {
    const lines = [
      `Declared revision ${output.revision} (digest ${output.digest.slice(0, 12)}).`,
      `Acts: ${output.acts.join(', ')}`,
      `Scope: ${output.scope === null ? 'none declared' : output.scope.join(', ')}`,
      `Host: ${output.hostKind} (${output.hostKindSource})`,
    ];
    if (output.crossCheck?.acts.investigate !== undefined) {
      const { score } = output.crossCheck.acts.investigate;
      lines.push(`Investigate reference score: ${score === null ? 'n/a' : score.toFixed(2)}`);
    }
    if (output.crossCheck?.acts.verify !== undefined) {
      const { score } = output.crossCheck.acts.verify;
      lines.push(`Verify command score: ${score === null ? 'n/a' : score.toFixed(2)}`);
    }
    if (output.crossCheck?.principles?.status === 'unavailable') {
      lines.push('Principle cross-check: unavailable');
    } else if ((output.crossCheck?.principles?.entries.length ?? 0) > 0) {
      const summary = output.crossCheck?.principles?.entries
        .map((entry) => `${entry.principleId}=${entry.status}`)
        .join(', ');
      lines.push(`Principles: ${summary}`);
    }
    return lines.join('\n');
  });
}

// ── waive ────────────────────────────────────────────────────────────────────

const WAIVE_TEXT = {
  'zh-CN': {
    recorded: (label: string, remaining: number): string => `已记录申辩。本次「${label}」不再要求，理由会交给 Owner 审阅。本会话该规则还剩 ${remaining} 次申辩。`,
    exhausted: (hint: string): string => `本会话该规则的申辩次数已用完。请完成要求的步骤并登记：${hint}`,
    notAllowed: (hint: string): string => `这条规则不允许申辩。请完成要求的步骤并登记：${hint}`,
  },
  en: {
    recorded: (label: string, remaining: number): string => `Waiver recorded. "${label}" is not required this time; the Owner will review your reason. ${remaining} waiver(s) left for this rule in this session.`,
    exhausted: (hint: string): string => `No waivers left for this rule in this session. Complete the required steps and declare: ${hint}`,
    notAllowed: (hint: string): string => `This rule does not allow waivers. Complete the required steps and declare: ${hint}`,
  },
} as const satisfies Record<Locale, unknown>;

function declareHint(input: { workspace: string; project: string; sessionId: string }): string {
  const stem = input.sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 8);
  return `pd mode declare --workspace "${input.workspace}" --project "${input.project}" --session "${input.sessionId}" --file "${MODE_DECLARATION_DIR_KEY}/${SUGGESTED_FILE_STEM}-${stem}.json"`;
}

type WaiveOutcome =
  | { ok: false; refusal: ModeRefusal }
  | { ok: true; record: ReturnType<SqliteModeDeclarationStore['waive']>; used: number };

export async function handleModeWaive(opts: ModeWaiveOptions, deps: ModeDeps = {}): Promise<void> {
  const json = opts.json === true;
  const seam = deps.seam ?? ACTIVE_POLICY_SEAM;

  // Arguments, language, session id. The reason comes from exactly one of --reason, --reason-file.
  const { workspace, project, session, rule, reason, reasonFile } = opts;
  if (!present(workspace) || !present(project) || !present(session) || !present(rule) || (!present(reason) && !present(reasonFile))) {
    refuse(json, missingArgumentRefusal({ '--workspace': workspace, '--project': project, '--session': session, '--rule': rule, '--reason | --reason-file': reason ?? reasonFile }));
    return;
  }
  if (present(reason) && present(reasonFile)) {
    refuse(json, { status: 'refused', reason: 'waiver_reason_source_conflict', detail: `--reason and --reason-file were both given`, nextAction: 'Pass either --reason or --reason-file, not both; nothing was recorded.' });
    return;
  }
  // The file is read before anything is opened: a reason file that is missing or misplaced is the first thing to fix.
  let reasonText = reason ?? '';
  if (present(reasonFile)) {
    const loaded = loadReasonFile({ project, file: reasonFile, platform: deps.platform ?? process.platform });
    if (!loaded.ok) {
      refuse(json, loaded.refusal);
      return;
    }
    reasonText = loaded.reason;
  }
  const lang = parseLang(opts.lang);
  if (lang === null) {
    refuse(json, { status: 'refused', reason: 'lang_invalid', detail: `--lang ${opts.lang ?? ''}`, nextAction: "--lang must be 'zh-CN' or 'en'." });
    return;
  }
  if (opts.host !== undefined && !isHostKind(opts.host)) {
    refuse(json, hostInvalidRefusal(opts.host));
    return;
  }
  const sessionCheck = checkHostSessionId(session);
  if (!sessionCheck.ok) {
    refuse(json, invalidSessionRefusal(sessionCheck.reason));
    return;
  }

  // Session must exist in the governance workspace's trajectory.
  const lookup = lookupTrajectorySession(workspace, sessionCheck.sessionId);
  if (!lookup.found) {
    refuse(json, sessionNotFoundRefusal(sessionCheck.sessionId, lookup.detail));
    return;
  }
  const host = resolveHostKind(opts.host, lookup.hostKinds);
  if (!host.ok) {
    refuse(json, host.refusal);
    return;
  }

  // The rule must be an active RulePolicyV2 that allows waivers.
  const projectRoot = path.resolve(project);
  const hint = declareHint({ workspace, project: projectRoot, sessionId: sessionCheck.sessionId });
  let policy: ReturnType<ModePolicySeam['loadWaiverPolicy']>;
  try {
    policy = seam.loadWaiverPolicy({ governanceWorkspace: workspace, ruleId: rule });
  } catch (error) {
    refuse(json, refusalFromError(error, {
      reason: 'rule_policy_unavailable',
      nextAction: 'The active rule policies could not be read, so this waiver cannot be judged. Nothing was recorded; ask the Owner to check the governance workspace, then waive again.',
    }));
    return;
  }
  if (policy === null) {
    refuse(json, { status: 'refused', reason: 'waiver_not_allowed', detail: `rule ${rule}`, nextAction: WAIVE_TEXT[lang].notAllowed(hint) });
    return;
  }

  // Quota, then reason, then write. The first quota read only preserves the
  // documented refusal ordering; waiveWithQuota repeats count+insert atomically.
  const write = (store: SqliteModeDeclarationStore): WaiveOutcome => {
    const waiver = { ruleId: rule, reason: reasonText };
    const usedBeforeValidation = store.countWaiversForRule({ hostKind: host.hostKind, projectWorkspacePath: projectRoot, hostSessionId: sessionCheck.sessionId, ruleId: rule });
    if (usedBeforeValidation >= policy.quota) {
      return { ok: false, refusal: { status: 'refused', reason: 'waiver_quota_exhausted', detail: `${usedBeforeValidation} of ${policy.quota} waiver(s) used for rule ${rule}`, nextAction: WAIVE_TEXT[lang].exhausted(hint) } };
    }
    const checked = validateWaiverV1(waiver);
    if (!checked.ok) {
      return { ok: false, refusal: { status: 'refused', reason: waiverIssuesToReason(checked.errors), detail: `${checked.errors.length} problem(s) in the waiver`, errors: checked.errors, nextAction: 'Give the exact rule id and a reason of 20 to 1000 characters that says why this step does not apply this time, then waive again.' } };
    }
    const result = store.waiveWithQuota({ hostKind: host.hostKind, projectWorkspacePath: projectRoot, hostSessionId: sessionCheck.sessionId, waiver, now: (deps.now ?? (() => new Date()))() }, policy.quota);
    if (result === null) {
      const used = store.countWaiversForRule({ hostKind: host.hostKind, projectWorkspacePath: projectRoot, hostSessionId: sessionCheck.sessionId, ruleId: rule });
      return { ok: false, refusal: { status: 'refused', reason: 'waiver_quota_exhausted', detail: `${used} of ${policy.quota} waiver(s) used for rule ${rule}`, nextAction: WAIVE_TEXT[lang].exhausted(hint) } };
    }
    return { ok: true, record: result.record, used: result.used };
  };
  let outcome: ReturnType<typeof write>;
  try {
    outcome = withStore({ governanceWorkspace: workspace, readonly: false, platform: deps.platform }, write);
  } catch (error) {
    refuse(json, refusalFromError(error, {
      reason: 'store_write_failed',
      nextAction: 'Nothing was recorded. Check that state.db of the governance workspace is writable, then waive again.',
    }));
    return;
  }
  if (!outcome.ok) {
    refuse(json, outcome.refusal);
    return;
  }
  const remaining = policy.quota - outcome.used - 1;
  const message = WAIVE_TEXT[lang].recorded(policy.obligationLabel[lang], remaining);
  emit(json, {
    status: 'waived',
    ruleId: rule,
    revision: outcome.record.revision,
    digest: outcome.record.digest,
    remaining,
    message,
    hostKind: outcome.record.hostKind,
    hostKindSource: host.source,
  }, () => message);
}

// ── show ─────────────────────────────────────────────────────────────────────

function describeRecord(record: ModeRecord): object {
  const base = { recordKind: record.recordKind, revision: record.revision, recordedAt: record.recordedAt, hostKind: record.hostKind, digest: record.digest };
  if (record.recordKind === 'waiver') return { ...base, ruleId: record.ruleId, reason: record.waiver.reason };
  return {
    ...base,
    situationClass: record.situationClass,
    mode: record.mode,
    acts: record.actIds,
    scope: record.scopePaths,
    crossCheck: record.crossCheck,
    declaration: record.declaration,
  };
}

function buildShowView(store: SqliteModeDeclarationStore, session: string | undefined): { sessions: object[]; text: string[] } {
  if (session === undefined) {
    const summaries = store.listRecentSessions(RECENT_SESSIONS_LIMIT);
    return {
      sessions: summaries,
      text: summaries.length === 0
        ? ['No mode declarations or waivers recorded.']
        : summaries.map((s) => `${s.hostSessionId}  ${s.hostKind}  ${s.recordCount} record(s), latest revision ${s.latestRevision}, ${s.lastRecordedAt}  ${s.projectWorkspacePath}`),
    };
  }
  const sessions: object[] = [];
  const text: string[] = [];
  for (const scope of store.listScopesForSession(session)) {
    const records = store.listForSession(scope.hostKind, scope.projectWorkspacePath, session);
    sessions.push({ projectWorkspacePath: scope.projectWorkspacePath, hostKind: scope.hostKind, hostSessionId: session, records: records.map(describeRecord) });
    text.push(`${session}  ${scope.hostKind}  ${scope.projectWorkspacePath}`);
    for (const record of records) {
      text.push(record.recordKind === 'waiver'
        ? `  r${record.revision} ${record.recordedAt} waiver ${record.ruleId}: ${record.waiver.reason}`
        : `  r${record.revision} ${record.recordedAt} declaration [${record.situationClass}] ${record.mode}: ${record.actIds.join(', ')}`);
    }
  }
  if (sessions.length === 0) text.push(`No mode declarations or waivers recorded for session ${session}.`);
  return { sessions, text };
}

export async function handleModeShow(opts: ModeShowOptions): Promise<void> {
  const json = opts.json === true;
  const { workspace } = opts;
  if (!present(workspace)) {
    refuse(json, missingArgumentRefusal({ '--workspace': workspace }));
    return;
  }
  if (opts.session !== undefined) {
    const check = checkHostSessionId(opts.session);
    if (!check.ok) {
      refuse(json, invalidSessionRefusal(check.reason));
      return;
    }
  }
  let view: { sessions: object[]; text: string[] };
  try {
    view = withStore({ governanceWorkspace: workspace, readonly: true, platform: undefined }, (store) => buildShowView(store, opts.session));
  } catch (error) {
    refuse(json, refusalFromError(error, {
      reason: 'store_read_failed',
      nextAction: 'Check that state.db of the governance workspace exists and is readable (pd runtime init --confirm creates it), then retry.',
    }));
    return;
  }
  emit(json, { status: 'ok', sessions: view.sessions }, () => view.text.join('\n'));
}

// ── Command registration ─────────────────────────────────────────────────────

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function registerModeCommand(parentCmd: Command): Command {
  const modeCmd = parentCmd
    .command('mode')
    .description('Host-agent mode declarations and waivers (declare, waive, show)');

  // Options use .option (not .requiredOption) so a missing flag produces a structured refusal from the handler.
  modeCmd
    .command('declare')
    .description('Record a mode declaration from a .json file under <project>/.principles/modes/')
    .option('-w, --workspace <path>', 'Governance workspace directory (holds state.db and trajectory.db)')
    .option('--project <path>', 'Project directory the session works in')
    .option('--session <id>', 'Host session id, as the host reports it')
    .option('--file <path>', 'Declaration file (relative paths are relative to --project)')
    .option('--host <kind>', `Host kind: ${HOST_KINDS.join(' | ')} (default: from the session's trajectory; required when unattributed)`)
    .option('--json', 'Output raw JSON')
    .action(async (opts) => {
      await handleModeDeclare({
        workspace: optionalString(opts.workspace),
        project: optionalString(opts.project),
        session: optionalString(opts.session),
        file: optionalString(opts.file),
        host: optionalString(opts.host),
        json: opts.json === true,
      });
    });

  modeCmd
    .command('waive')
    .description('Record a waiver: this rule does not apply this time (only for rules that allow waivers)')
    .option('-w, --workspace <path>', 'Governance workspace directory (holds state.db and trajectory.db)')
    .option('--project <path>', 'Project directory the session works in')
    .option('--session <id>', 'Host session id, as the host reports it')
    .option('--rule <ruleId>', 'Id of the rule to waive')
    .option('--reason <text>', 'Why the rule does not apply this time (20-1000 characters); cannot carry characters a shell would read')
    .option('--reason-file <path>', 'A .txt file under <project>/.principles/modes/ holding the reason (20-1000 characters): for any punctuation, quotes or $')
    .option('--host <kind>', `Host kind: ${HOST_KINDS.join(' | ')} (default: from the session's trajectory; required when unattributed)`)
    .option('--lang <lang>', 'Language of the result text: zh-CN or en (default: zh-CN)')
    .option('--json', 'Output raw JSON')
    .action(async (opts) => {
      await handleModeWaive({
        workspace: optionalString(opts.workspace),
        project: optionalString(opts.project),
        session: optionalString(opts.session),
        rule: optionalString(opts.rule),
        reason: optionalString(opts.reason),
        reasonFile: optionalString(opts.reasonFile),
        host: optionalString(opts.host),
        lang: optionalString(opts.lang),
        json: opts.json === true,
      });
    });

  modeCmd
    .command('show')
    .description('Show recorded declarations and waivers (read-only); without --session lists the 20 most recent sessions')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--session <id>', 'Host session id')
    .option('--json', 'Output raw JSON')
    .action(async (opts) => {
      await handleModeShow({
        workspace: optionalString(opts.workspace),
        session: optionalString(opts.session),
        json: opts.json === true,
      });
    });

  return modeCmd;
}

