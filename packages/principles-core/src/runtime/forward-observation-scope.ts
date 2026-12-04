import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveTrajectoryDbPath } from './storage-paths.js';

export const FORWARD_SYNTHETIC_NONCE_ENV = 'PD_FORWARD_SYNTHETIC_FIXTURE_NONCE';
export const FORWARD_AUTHORIZATION_SCHEMA = 'pd-forward-observation-authorization.v3';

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
export interface ForwardSyntheticCloseRuleFixture {
  ruleId: string;
  closeEvidenceKinds: readonly string[];
  painSettlement: 'close_boundary';
}

export function formatForwardObservationAuthorizationFixture(workspaceDir: string, nonce: string, expiresAt: string): string {
  return `${JSON.stringify({
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: true,
    scope: 'synthetic_fixture',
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
    scope: 'synthetic_fixture',
    nonce: input.nonce,
    expiresAt: input.expiresAt,
    workspaceDigest: forwardObservationWorkspaceDigest(input.workspaceDir),
    closeRules: input.closeRules,
  }, null, 2)}
`;
}

function isRecordRow(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function regularNonLink(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    // realpath cannot detect a hard-linked alias: every hard link has its own
    // canonical pathname while all names share one physical file. Synthetic
    // authorization must never write through such an alias into a DB or marker
    // shared with another workspace.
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

/**
 * Read and validate the E0 fixture authorization exactly once. Callers that
 * need additional authorization claims (for example close rules) must consume
 * this same parsed object; validating one read and then re-reading the file
 * would create a filesystem replacement race.
 */
function readValidForwardObservationAuthorization(workspaceDir: string): Record<string, unknown> | null {
  const stateDir = path.join(workspaceDir, '.state');
  const file = path.join(stateDir, 'forward-observation-authorization.json');
  try {
    if (!regularNonLink(file)) return null;
    if (!directoryInsideWorkspace(workspaceDir, stateDir)) return null;
    const dbPath = resolveTrajectoryDbPath(workspaceDir);
    try {
      const dbEntry = fs.lstatSync(dbPath);
      if (dbEntry.isSymbolicLink() || !regularNonLink(dbPath) || !pathInside(workspaceDir, dbPath)) return null;
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') return null;
    }
    const parsedRow: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecordRow(parsedRow)) return null;
    const parsed = parsedRow;
    const nonce = process.env[FORWARD_SYNTHETIC_NONCE_ENV];
    const expiresAtMs = typeof parsed.expiresAt === 'string' ? Date.parse(parsed.expiresAt) : Number.NaN;
    const valid = parsed.schema === FORWARD_AUTHORIZATION_SCHEMA
      && parsed.synthetic === true
      && parsed.scope === 'synthetic_fixture'
      && typeof parsed.nonce === 'string'
      && parsed.nonce.length >= 16
      && nonce !== undefined
      && parsed.nonce === nonce
      && parsed.workspaceDigest === forwardObservationWorkspaceDigest(workspaceDir)
      && Number.isFinite(expiresAtMs)
      && expiresAtMs > Date.now();
    return valid ? parsed : null;
  } catch {
    return null;
  }
}

/** E0 fixture scope guard. The workspace file declares intent and is bound to
 * the canonical workspace path; the process environment supplies the nonce
 * capability. The file is read on every event so deletion/corruption/expiry/
 * replacement takes effect immediately. */
export function forwardObservationScopeAuthorized(workspaceDir: string): boolean {
  return readValidForwardObservationAuthorization(workspaceDir) !== null;
}

/** Verify that a synthetic-fixture close rule is explicitly approved by the
 * currently valid workspace authorization. The authorization file is read again
 * for each decision so replacement/expiry/revocation is immediate. */
export function forwardObservationCloseRuleApproved(workspaceDir: string, ruleId: string, closeEvidenceKind: string): boolean {
  const parsed = readValidForwardObservationAuthorization(workspaceDir);
  if (parsed === null || !Array.isArray(parsed.closeRules)) return false;
  return parsed.closeRules.some((rule) => {
    if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) return false;
    const record = rule as Record<string, unknown>;
    return typeof record.ruleId === 'string'
      && record.ruleId.length > 0
      && record.ruleId.length <= 200
      && record.ruleId === ruleId
      && Array.isArray(record.closeEvidenceKinds)
      && record.closeEvidenceKinds.every((kind) => typeof kind === 'string')
      && record.closeEvidenceKinds.includes(closeEvidenceKind)
      && record.painSettlement === 'close_boundary';
  });
}
