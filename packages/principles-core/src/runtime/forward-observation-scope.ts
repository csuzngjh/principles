import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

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

function regularNonLink(file: string): boolean {
  try {
    return fs.statSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink();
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
 * E0 fixture scope guard. The workspace file declares intent and is bound to
 * the canonical workspace path; the process environment supplies the nonce
 * capability. Copying the file to another workspace is insufficient even when
 * the nonce is present. The .state directory and existing trajectory DB must
 * resolve inside that workspace so a host-managed junction/alias cannot turn
 * fixture authorization into writes outside the fixture. The file is read on
 * every event so deletion/corruption/expiry/replacement takes effect immediately.
 */
export function forwardObservationScopeAuthorized(workspaceDir: string): boolean {
  const stateDir = path.join(workspaceDir, '.state');
  const file = path.join(stateDir, 'forward-observation-authorization.json');
  try {
    if (!regularNonLink(file)) return false;
    if (!directoryInsideWorkspace(workspaceDir, stateDir)) return false;
    const dbPath = path.join(stateDir, 'trajectory.db');
    if (fs.existsSync(dbPath)) {
      if (fs.lstatSync(dbPath).isSymbolicLink() || !pathInside(workspaceDir, dbPath)) return false;
    }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const nonce = process.env[FORWARD_SYNTHETIC_NONCE_ENV];
    const expiresAtMs = typeof parsed.expiresAt === 'string' ? Date.parse(parsed.expiresAt) : Number.NaN;
    return parsed.schema === FORWARD_AUTHORIZATION_SCHEMA
      && parsed.synthetic === true
      && parsed.scope === 'synthetic_fixture'
      && typeof parsed.nonce === 'string'
      && parsed.nonce.length >= 16
      && nonce !== undefined
      && parsed.nonce === nonce
      && parsed.workspaceDigest === forwardObservationWorkspaceDigest(workspaceDir)
      && Number.isFinite(expiresAtMs)
      && expiresAtMs > Date.now();
  } catch {
    return false;
  }
}
