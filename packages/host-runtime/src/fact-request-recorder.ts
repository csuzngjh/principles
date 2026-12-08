/**
 * Workspace-scoped Fact_Request recorder factory. Keeps SQLite ownership in the
 * core store while giving runners a narrow synchronous-write port; each write
 * opens the existing state.db, writes one merged request, and closes the handle.
 */
import { SqliteConnection } from '@principles/core/runtime';
import { SqliteFactRequestStore, type FactRequestRecorder, type FactRequestWrite } from '@principles/core/runtime/internalization/rule-policy-modes';

export function createWorkspaceFactRequestRecorder(workspaceDir: string): FactRequestRecorder {
  return {
    recordFactRequest(input: FactRequestWrite) {
      const connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
      try {
        connection.getDb();
        return new SqliteFactRequestStore(connection).recordFactRequest(input);
      } finally {
        connection.close();
      }
    },
  };
}
