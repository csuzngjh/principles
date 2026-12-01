import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { applyTrajectorySchemaBase, SqliteConnection } from '@principles/core/runtime';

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
  const trajectory = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    applyTrajectorySchemaBase(trajectory);
  } finally {
    trajectory.close();
  }
}
