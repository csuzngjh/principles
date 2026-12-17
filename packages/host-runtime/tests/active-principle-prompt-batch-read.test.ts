import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as yaml from 'js-yaml';
import {
  SqliteActivationStateStore,
  SqliteConnection,
  getDefaultPdConfig,
} from '@principles/core/runtime';
import { readPromptActivationCandidates } from '../src/active-principle-prompt.js';

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-batch-read-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.pd'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.pd', 'config.yaml'),
    yaml.dump(getDefaultPdConfig()),
    'utf8',
  );
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle drain */ }
  }
});

describe('readPromptActivationCandidates batched SQLite read', () => {
  it('batch-loads artifacts, title/applicability metadata, and approval authorities across multiple activations', async () => {
    const workspaceDir = makeTempWorkspace();
    const conn = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
    try {
      const db = conn.getDb();
      const now = '2026-12-17T00:00:00.000Z';
      const p1 = '11111111-1111-4111-8111-111111111111';
      const p2 = '22222222-2222-4222-8222-222222222222';
      const insertArtifact = db.prepare(`
        INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at)
        VALUES (?, 'principle', ?, ?, NULL, '[]', 'validated', ?, ?, ?)
      `);
      insertArtifact.run(
        'art-1',
        'task-batch-1',
        p1,
        JSON.stringify({
          principleDraft: {
            title: 'Confirm destructive actions',
            statement: 'Always confirm before irreversible file deletions.',
            applicability: ['Deleting directories', 'Overwriting files'],
          },
        }),
        now,
        now,
      );
      insertArtifact.run(
        'art-2',
        'task-batch-2',
        p2,
        JSON.stringify({
          principleDraft: {
            title: 'Lead with conclusions',
            statement: 'Start Owner updates with the conclusion first.',
            applicability: ['Owner status summaries'],
          },
        }),
        now,
        now,
      );

      const activationStore = new SqliteActivationStateStore(conn);
      await activationStore.recordActivation({
        activationId: 'act-1',
        idempotencyKey: 'art-1::prompt',
        artifactId: 'art-1',
        channel: 'prompt',
        action: 'prompt_activate',
        targetRef: `ledger://${p1}`,
        activatedAt: now,
        deactivatedAt: null,
      });
      await activationStore.recordActivation({
        activationId: 'act-2',
        idempotencyKey: 'art-2::prompt',
        artifactId: 'art-2',
        channel: 'prompt',
        action: 'prompt_activate',
        targetRef: `ledger://${p2}`,
        activatedAt: now,
        deactivatedAt: null,
      });
      // Stale activation pointing to a deleted/missing artifact should isolate into a warning.
      db.prepare(`
        INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at, deactivated_at)
        VALUES ('act-missing', 'art-missing::prompt', 'art-missing', 'prompt', 'prompt_activate', 'ledger://33333333-3333-4333-8333-333333333333', ?, NULL)
      `).run(now);

      // Only art-1 has an Owner approval row; art-2 should resolve as system_policy.
      db.prepare(`
        INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, confidence, requested_at, decided_at, decided_by)
        VALUES ('app-1', 'art-1', 'prompt', 'low', 'approved', 1, ?, ?, 'owner:wesley')
      `).run(now, now);
    } finally {
      conn.close();
    }

    const result = await readPromptActivationCandidates({
      workspaceDir,
      includeAuthority: true,
    });
    expect(result.aborted).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('artifact_not_found: artifactId=art-missing');
    expect(result.principles).toHaveLength(2);

    const first = result.principles.find((p) => p.activationId === 'act-1');
    const second = result.principles.find((p) => p.activationId === 'act-2');
    expect(first).toMatchObject({
      activationId: 'act-1',
      title: 'Confirm destructive actions',
      applicability: ['Deleting directories', 'Overwriting files'],
      authority: 'owner',
      approvedBy: 'owner:wesley',
    });
    expect(second).toMatchObject({
      activationId: 'act-2',
      title: 'Lead with conclusions',
      applicability: ['Owner status summaries'],
      authority: 'system_policy',
    });
    expect(second?.approvedBy).toBeUndefined();
  });
});
