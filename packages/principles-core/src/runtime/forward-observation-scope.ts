import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveTrajectoryDbPath } from './storage-paths.js';

export const FORWARD_SYNTHETIC_NONCE_ENV = 'PD_FORWARD_SYNTHETIC_FIXTURE_NONCE';
export const FORWARD_OBSERVATION_DISABLED_ENV = 'PD_FORWARD_OBSERVATION_DISABLED';
export const FORWARD_OBSERVATION_DISABLED_MARKER = 'forward-observation-disabled';
export const FORWARD_AUTHORIZATION_SCHEMA = 'pd-forward-observation-authorization.v4';
export const FORWARD_REAL_SCOPE = 'bounded_forward_observation_pilot';
export const FORWARD_SYNTHETIC_SCOPE = 'synthetic_fixture';
export const FORWARD_HOST_KINDS = ['codex', 'openclaw', 'workbuddy'] as const;
export type ForwardAuthorizationHostKind = typeof FORWARD_HOST_KINDS[number];

export interface ForwardSyntheticCloseRuleFixture {
  ruleId: string;
  closeEvidenceKinds: readonly string[];
  painSettlement: 'close_boundary';
}

export interface ForwardObservationAuthorizationInspection {
  ok: boolean;
  mode: 'synthetic_fixture' | 'real_pilot' | 'local_owner_default' | 'disabled' | 'invalid' | 'absent';
  reason: string;
  decisionId?: string;
  purpose?: string;
  hostKinds?: string[];
  effectiveAt?: string;
  expiresAt?: string;
  /** Non-secret identity of this exact installed authorization generation. */
  generationDigest?: string;
}

function canonicalFilesystemPath(value: string): string {
  const real = fs.realpathSync.native(path.resolve(value));
  const normalized = real.split(path.sep).join('/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathInside(root: string, candidate: string): boolean {
  const canonicalRoot = canonicalFilesystemPath(root);
  const canonicalCandidate = canonicalFilesystemPath(candidate);
  return canonicalCandidate === canonicalRoot || canonicalCandidate.startsWith(`${canonicalRoot}/`);
}

export function forwardObservationWorkspaceDigest(workspaceDir: string): string {
  return createHash('sha256').update(canonicalFilesystemPath(workspaceDir), 'utf8').digest('hex');
}

/** Test-fixture serialization helper. Production code must not mint authorization. */
export function formatForwardObservationAuthorizationFixture(workspaceDir: string, nonce: string, expiresAt: string): string {
  return `${JSON.stringify({
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: true,
    scope: FORWARD_SYNTHETIC_SCOPE,
    nonce,
    expiresAt,
    workspaceDigest: forwardObservationWorkspaceDigest(workspaceDir),
  }, null, 2)}\n`;
}

/** Test-fixture serialization helper for authorization-bound synthetic close rules. */
export function formatForwardObservationAuthorizationWithCloseRules(input: {
  workspaceDir: string;
  nonce: string;
  expiresAt: string;
  closeRules: readonly ForwardSyntheticCloseRuleFixture[];
}): string {
  return `${JSON.stringify({
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: true,
    scope: FORWARD_SYNTHETIC_SCOPE,
    nonce: input.nonce,
    expiresAt: input.expiresAt,
    workspaceDigest: forwardObservationWorkspaceDigest(input.workspaceDir),
    closeRules: input.closeRules,
  }, null, 2)}
`;
}


/** Build the canonical real-pilot authorization object for an operator tool.
 * Validation/inspection remains fail-closed in this same module; host runtime
 * code never calls this builder. */
export function buildForwardObservationRealAuthorization(input: {
  workspaceDir: string;
  decisionId: string;
  purpose: string;
  hostKinds: readonly string[];
  effectiveAt: string;
  expiresAt: string;
  closeRules?: readonly ForwardSyntheticCloseRuleFixture[];
}): Record<string, unknown> {
  const authorization: Record<string, unknown> = {
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: false,
    scope: FORWARD_REAL_SCOPE,
    decisionId: input.decisionId,
    purpose: input.purpose,
    workspaceDigest: forwardObservationWorkspaceDigest(input.workspaceDir),
    hostKinds: [...input.hostKinds],
    effectiveAt: input.effectiveAt,
    expiresAt: input.expiresAt,
  };
  if (input.closeRules !== undefined && input.closeRules.length > 0) authorization.closeRules = [...input.closeRules];
  return authorization;
}

function isRecordRow(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function regularNonLink(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    // realpath cannot detect a hard-linked alias: every hard link has its own
    // canonical pathname while all names share one physical file. Authorization
    // must never write through such an alias into a DB or marker shared with
    // another workspace.
    return stat.isFile() && stat.nlink <= 1 && !fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function directoryInsideWorkspace(workspaceDir: string, directory: string): boolean {
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) return false;
    if (!fs.statSync(directory).isDirectory()) return false;
    return pathInside(workspaceDir, directory);
  } catch {
    return false;
  }
}

function nonEmptyString(value: unknown, maxLength = 500): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

function validIsoTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function closeRulesValid(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > 50) return false;
  return value.every((rule) => {
    if (!isRecordRow(rule)) return false;
    const keys = Object.keys(rule).sort();
    if (keys.join(',') !== 'closeEvidenceKinds,painSettlement,ruleId') return false;
    return nonEmptyString(rule.ruleId, 200)
      && Array.isArray(rule.closeEvidenceKinds)
      && rule.closeEvidenceKinds.length > 0
      && rule.closeEvidenceKinds.length <= 10
      && rule.closeEvidenceKinds.every((kind) => nonEmptyString(kind, 100))
      && rule.painSettlement === 'close_boundary';
  });
}

function authorizationKeysValid(parsed: Record<string, unknown>, synthetic: boolean): boolean {
  const common = ['schema', 'synthetic', 'scope', 'expiresAt', 'workspaceDigest', 'closeRules', 'withdrawn', 'withdrawnAt'];
  const allowed = new Set(synthetic ? [...common, 'nonce'] : [...common, 'decisionId', 'purpose', 'effectiveAt', 'hostKinds']);
  return Object.keys(parsed).every((key) => allowed.has(key));
}

function invalid(reason: string): ForwardObservationAuthorizationInspection {
  return { ok: false, mode: 'invalid', reason };
}

function checkLocalWorkspaceSafety(workspaceDir: string): string | null {
  const stateDir = path.join(workspaceDir, '.state');
  if (fs.existsSync(stateDir) && !directoryInsideWorkspace(workspaceDir, stateDir)) {
    return 'state_dir_not_canonical_inside_workspace';
  }
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  try {
    const dbEntry = fs.lstatSync(dbPath);
    if (dbEntry.isSymbolicLink() || !regularNonLink(dbPath) || !pathInside(workspaceDir, dbPath)) {
      return 'trajectory_db_not_regular_nonlink_inside_workspace';
    }
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'ENOENT') return 'trajectory_db_stat_failed';
  }
  return null;
}

function inspectParsedAuthorization(parsed: Record<string, unknown>, workspaceDir: string, hostKind?: string): ForwardObservationAuthorizationInspection {
  if (parsed.withdrawn === true || parsed.withdrawnAt !== undefined) return { ok: false, mode: 'disabled', reason: 'authorization_withdrawn' };
  if (parsed.schema !== FORWARD_AUTHORIZATION_SCHEMA) return invalid('schema_mismatch');
  if (parsed.workspaceDigest !== forwardObservationWorkspaceDigest(workspaceDir)) return invalid('workspace_digest_mismatch');
  if (!validIsoTime(parsed.expiresAt)) return invalid('expires_at_invalid');
  const expiresAtMs = Date.parse(parsed.expiresAt);
  if (expiresAtMs <= Date.now()) {
    if (parsed.synthetic === false) {
      const safetyError = checkLocalWorkspaceSafety(workspaceDir);
      if (safetyError !== null) return invalid(safetyError);
      return { ok: true, mode: 'local_owner_default', reason: 'expired_pilot_fallback_local_owner' };
    }
    return invalid('authorization_expired');
  }
  if (!closeRulesValid(parsed.closeRules)) return invalid('close_rules_invalid');
  if (parsed.synthetic === true) {
    if (!authorizationKeysValid(parsed, true)) return invalid('unexpected_or_missing_synthetic_fields');
    if (parsed.scope !== FORWARD_SYNTHETIC_SCOPE) return invalid('synthetic_scope_mismatch');
    const nonce = process.env[FORWARD_SYNTHETIC_NONCE_ENV];
    if (!nonEmptyString(parsed.nonce, 200) || parsed.nonce.length < 16 || nonce === undefined || parsed.nonce !== nonce) return invalid('synthetic_nonce_unavailable');
    return { ok: true, mode: 'synthetic_fixture', reason: 'synthetic_fixture_authorized', expiresAt: parsed.expiresAt };
  }
  if (parsed.synthetic !== false) return invalid('synthetic_flag_invalid');
  if (!authorizationKeysValid(parsed, false)) return invalid('unexpected_or_missing_real_fields');
  if (parsed.scope !== FORWARD_REAL_SCOPE) return invalid('real_scope_mismatch');
  if (!nonEmptyString(parsed.decisionId, 200)) return invalid('decision_id_required');
  if (!nonEmptyString(parsed.purpose, 500)) return invalid('purpose_required');
  if (!validIsoTime(parsed.effectiveAt)) return invalid('effective_at_invalid');
  const effectiveAtMs = Date.parse(parsed.effectiveAt);
  if (!(effectiveAtMs <= Date.now())) return invalid('authorization_not_yet_effective');
  if (!(effectiveAtMs < expiresAtMs)) return invalid('validity_window_inverted');
  if (!Array.isArray(parsed.hostKinds) || parsed.hostKinds.length === 0 || parsed.hostKinds.length > FORWARD_HOST_KINDS.length) return invalid('host_kinds_required');
  const hosts = parsed.hostKinds;
  if (new Set(hosts).size !== hosts.length || !hosts.every((host) => typeof host === 'string' && (FORWARD_HOST_KINDS as readonly string[]).includes(host))) return invalid('host_kinds_invalid');
  if (hostKind === undefined || !hosts.includes(hostKind)) return invalid('host_not_in_authorized_scope');
  return {
    ok: true,
    mode: 'real_pilot',
    reason: 'real_pilot_authorized',
    decisionId: parsed.decisionId,
    purpose: parsed.purpose,
    hostKinds: [...hosts],
    effectiveAt: parsed.effectiveAt,
    expiresAt: parsed.expiresAt,
  };
}

function fileGenerationTag(file: string): string {
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':');
}

function readAuthorizationFile(workspaceDir: string): { status: 'absent' } | { status: 'invalid'; reason: string } | {
  status: 'present'; parsed: Record<string, unknown>; generationDigest: string;
} {
  const stateDir = path.join(workspaceDir, '.state');
  const file = path.join(stateDir, 'forward-observation-authorization.json');
  try {
    if (!fs.existsSync(file)) return { status: 'absent' };
    if (!regularNonLink(file)) return { status: 'invalid', reason: 'authorization_file_not_regular_nonlink' };
    if (!directoryInsideWorkspace(workspaceDir, stateDir)) return { status: 'invalid', reason: 'state_dir_not_canonical_inside_workspace' };
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    try {
      const dbEntry = fs.lstatSync(dbPath);
      if (dbEntry.isSymbolicLink() || !regularNonLink(dbPath) || !pathInside(workspaceDir, dbPath)) return { status: 'invalid', reason: 'trajectory_db_not_regular_nonlink_inside_workspace' };
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') return { status: 'invalid', reason: 'trajectory_db_stat_failed' };
    }
    const before = fileGenerationTag(file);
    const authorizationBytes = fs.readFileSync(file, 'utf8');
    if (before !== fileGenerationTag(file)) return { status: 'invalid', reason: 'authorization_changed_during_read' };
    const parsedRow: unknown = JSON.parse(authorizationBytes);
    if (!isRecordRow(parsedRow)) return { status: 'invalid', reason: 'authorization_not_object' };
    const generationDigest = createHash('sha256').update(before).update('\0').update(authorizationBytes).digest('hex');
    return { status: 'present', parsed: parsedRow, generationDigest };
  } catch {
    return { status: 'invalid', reason: 'authorization_unreadable_or_malformed' };
  }
}

// The pause marker is shared by the console and all host processes. Never
// mutate the grant, delete evidence, or report a process override as resumed.
export function localObservationPause(workspaceDir: string, paused?: boolean): {
  paused: boolean; overridden: boolean; writable: boolean;
} {
  const dir = path.join(workspaceDir, '.state');
  const marker = path.join(dir, FORWARD_OBSERVATION_DISABLED_MARKER);
  const overridden = process.env[FORWARD_OBSERVATION_DISABLED_ENV] === '1';
  const writable = !overridden && directoryInsideWorkspace(workspaceDir, dir) && !checkLocalWorkspaceSafety(workspaceDir);
  if (paused !== undefined && !writable) throw new Error('local_observation_control_unavailable');
  const present = (): boolean => {
    const entry = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (!entry) return false;
    if (entry.isSymbolicLink() || !regularNonLink(marker) || !pathInside(workspaceDir, marker)) {
      throw new Error('unsafe_pause_marker');
    }
    return true;
  };
  if (paused === true && !present()) fs.writeFileSync(marker, 'paused\n', {flag:'wx', mode:0o600});
  if (paused === false && present()) fs.unlinkSync(marker);
  return {paused: overridden || present(), overridden, writable};
}

export function inspectForwardObservationAuthorization(workspaceDir: string, hostKind?: string): ForwardObservationAuthorizationInspection {
  if (process.env[FORWARD_OBSERVATION_DISABLED_ENV] === '1') {
    return { ok: false, mode: 'disabled', reason: 'local_forward_observation_disabled' };
  }
  const disabledMarker = path.join(workspaceDir, '.state', FORWARD_OBSERVATION_DISABLED_MARKER);
  if (fs.existsSync(disabledMarker)) {
    return { ok: false, mode: 'disabled', reason: 'local_forward_observation_disabled' };
  }
  const loaded = readAuthorizationFile(workspaceDir);
  if (loaded.status === 'absent') {
    const safetyError = checkLocalWorkspaceSafety(workspaceDir);
    if (safetyError !== null) return invalid(safetyError);
    return {
      ok: true,
      mode: 'local_owner_default',
      reason: 'local_owner_default_enabled',
      generationDigest: 'local-owner-default',
    };
  }
  if (loaded.status === 'invalid') return invalid(loaded.reason);
  const inspected = inspectParsedAuthorization(loaded.parsed, workspaceDir, hostKind);
  return inspected.ok ? { ...inspected, generationDigest: loaded.generationDigest } : inspected;
}

function readValidForwardObservationAuthorization(workspaceDir: string, hostKind?: string, expectedGeneration?: string): Record<string, unknown> | null {
  try {
    const loaded = readAuthorizationFile(workspaceDir);
    if (loaded.status !== 'present') return null;
    const inspected = inspectForwardObservationAuthorization(workspaceDir, hostKind);
    if (!inspected.ok || inspected.generationDigest !== loaded.generationDigest
      || (expectedGeneration !== undefined && inspected.generationDigest !== expectedGeneration)) return null;
    return inspected.mode === 'real_pilot' || inspected.mode === 'synthetic_fixture' ? loaded.parsed : null;
  } catch {
    return null;
  }
}

/** Forward scope guard. Enabled by default for local single-owner workspaces unless explicitly paused via opt-out marker/env or withdrawn authorization. */
export function forwardObservationScopeAuthorized(workspaceDir: string, hostKind?: string): boolean {
  return inspectForwardObservationAuthorization(workspaceDir, hostKind).ok;
}

/**
 * Resolve a close rule only from the currently valid workspace grant. Natural
 * Stop hooks do not carry approval IDs; a unique applicable rule is enough.
 * The caller's expected generation is checked against the same validated read.
 */
export function resolveApprovedForwardObservationCloseRule(input: {
  workspaceDir: string;
  closeEvidenceKind: string;
  hostKind?: string;
  ruleId?: string;
  expectedGeneration?: string;
}): string | undefined {
  const { workspaceDir, ruleId, closeEvidenceKind, hostKind, expectedGeneration } = input;
  const parsed = readValidForwardObservationAuthorization(workspaceDir, hostKind, expectedGeneration);
  if (parsed === null || !Array.isArray(parsed.closeRules)) return undefined;
  const ids = new Set<string>();
  for (const rule of parsed.closeRules) {
    if (!isRecordRow(rule) || typeof rule.ruleId !== 'string') continue;
    if ((ruleId === undefined || ruleId === rule.ruleId)
      && Array.isArray(rule.closeEvidenceKinds)
      && rule.closeEvidenceKinds.includes(closeEvidenceKind)
      && rule.painSettlement === 'close_boundary') ids.add(rule.ruleId);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** Verify that a close rule is explicitly approved by the currently valid workspace authorization. */
export function forwardObservationCloseRuleApproved(input: {
  workspaceDir: string; ruleId: string; closeEvidenceKind: string; hostKind?: string; expectedGeneration?: string;
}): boolean {
  return resolveApprovedForwardObservationCloseRule(input) === input.ruleId;
}
