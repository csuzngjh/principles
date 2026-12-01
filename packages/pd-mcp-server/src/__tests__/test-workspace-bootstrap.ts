import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { applyTrajectorySchemaBase, RuntimeStateManager } from '@principles/core/runtime';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';

/**
 * Test-only equivalent of the explicit runtime-init boundary: create both
 * baseline databases before exercising a runtime ingress. Production MCP
 * paths must remain fail-closed and must not create these files implicitly.
 */
export async function bootstrapTestWorkspaceDatabases(workspaceDir: string): Promise<void> {
  const state = new RuntimeStateManager({ workspaceDir, bootstrapIfMissing: true });
  await state.initialize();
  try {
    state.connection.getDb();
  } finally {
    await state.close();
  }

  fs.mkdirSync(path.dirname(resolveTrajectoryDbPath(workspaceDir)), { recursive: true });
  const trajectory = new Database(resolveTrajectoryDbPath(workspaceDir));
  try {
    applyTrajectorySchemaBase(trajectory, { views: true });
  } finally {
    trajectory.close();
  }
}
