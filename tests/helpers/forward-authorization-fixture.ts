import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const FORWARD_SYNTHETIC_NONCE_ENV = 'PD_FORWARD_SYNTHETIC_FIXTURE_NONCE';
const FORWARD_AUTHORIZATION_SCHEMA = 'pd-forward-observation-authorization.v4';

function canonicalFilesystemPath(value: string): string {
  const real = fs.realpathSync.native(path.resolve(value));
  const normalized = real.split(path.sep).join('/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Test-only serialization of the E0 synthetic authorization fixture. */
export function formatForwardObservationAuthorizationFixture(workspaceDir: string, nonce: string, expiresAt: string): string {
  const workspaceDigest = createHash('sha256').update(canonicalFilesystemPath(workspaceDir), 'utf8').digest('hex');
  return `${JSON.stringify({
    schema: FORWARD_AUTHORIZATION_SCHEMA,
    synthetic: true,
    scope: 'synthetic_fixture',
    nonce,
    expiresAt,
    workspaceDigest,
  }, null, 2)}
`;
}
