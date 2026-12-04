import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';
import { formatForwardObservationAuthorizationFixture } from '../../../../tests/helpers/forward-authorization-fixture.js';

const forwardFixtureNonce = process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE ?? 'pri1333-e0-fixture-nonce-012345';
process.env.PD_FORWARD_SYNTHETIC_FIXTURE_NONCE = forwardFixtureNonce;

/** Initialize the same canonical runtime databases an explicitly initialized PD workspace has. */
export function initializeCodexRuntimeBaseline(workspaceDir: string): void {
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  const state = new SqliteConnection(workspaceDir);
  try {
    state.getDb();
  } finally {
    state.close();
  }
  fs.writeFileSync(path.join(workspaceDir, '.state', 'forward-observation-authorization.json'), formatForwardObservationAuthorizationFixture(workspaceDir, forwardFixtureNonce, '2099-01-01T00:00:00.000Z'));
  const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(trajectory);
  } finally {
    trajectory.close();
  }
}
