/**
 * owner_brief rows next to the RulePolicy challenger scan.
 *
 * `syncPolicyChallengerCandidates` reads every pi_artifacts row whose
 * validation_status is 'pending', of ANY kind, and tries to parse it as a policy
 * artifact. The owner-brief runner therefore writes its row as 'validated'.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { syncPolicyChallengerCandidates } from '../src/rule-policy-challenger.js';
import { createWorkspace, removeWorkspace, type Workspace } from './helpers/rule-policy-gate-fixture.js';

const workspaces: Workspace[] = [];
afterEach(() => { for (const workspace of workspaces.splice(0)) removeWorkspace(workspace); });

function insertBrief(workspace: Workspace, artifactId: string, validationStatus: 'validated' | 'pending'): void {
  workspace.connection.getDb().prepare(`
    INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
    VALUES (?, 'owner_brief', ?, '[]', ?, ?, '2026-12-17T10:00:00.000Z', '2026-12-17T10:00:00.000Z')
  `).run(artifactId, `task-${artifactId}`, validationStatus, JSON.stringify({ schemaVersion: 1, kind: 'owner_brief' }));
}

describe('RulePolicy challenger scan and owner_brief rows', () => {
  it('a validated owner_brief row is never looked at', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    insertBrief(workspace, 'brief-validated', 'validated');
    const result = await syncPolicyChallengerCandidates(workspace.gov);
    expect(result.started).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it('characterisation: a PENDING owner_brief row would be scanned and rejected on every cycle', async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    insertBrief(workspace, 'brief-pending', 'pending');
    const result = await syncPolicyChallengerCandidates(workspace.gov);
    expect(result.started).toEqual([]);
    expect(result.skipped).toEqual([{ artifactId: 'brief-pending', reason: 'policy_artifact_invalid' }]);
  });
});
